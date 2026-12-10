import assert from 'node:assert/strict'
import express from 'express'
import http from 'node:http'
import { orchestrate } from '../src/agents/orchestrator.js'
import {
  buildCorrelationHeaders,
  extractCorrelationFromRequest,
} from '../src/agents/correlation.js'
import { requestId, requestLogger } from '../src/middleware/errorHandler.js'
import { createRunHistoryStore } from '../src/storage/run-history.js'
import { config } from '../src/config.js'

// 1. Header builder never emits task text, secrets, or invalid characters
{
  const headers = buildCorrelationHeaders({
    correlationId: 'corr-123',
    runId: 'run_abc_1',
    stepId: 'step-0',
    attempt: 2,
  })
  assert.deepEqual(headers, {
    'x-correlation-id': 'corr-123',
    'x-run-id': 'run_abc_1',
    'x-step-id': 'step-0',
    'x-attempt-number': '2',
  })

  const unsafe = buildCorrelationHeaders({
    correlationId: 'Secret prompt text with spaces',
    runId: 'Bearer sk-ant-secret',
    stepId: 'step-1',
    attempt: 1,
  })
  assert.equal(unsafe['x-correlation-id'], undefined)
  assert.equal(unsafe['x-run-id'], undefined)
  assert.equal(unsafe['x-step-id'], 'step-1')
}

// 2. Two-step orchestration with retry propagates correlation through HTTP, logs, and audit history
{
  const capturedRequests = []
  const store = await createRunHistoryStore({ ...config, runHistoryStorage: 'memory' })
  const run = await store.createRun({ task: 'Secret user prompt never in headers', budget: 0.1 })

  const miniApp = express()
  miniApp.use(requestId)
  miniApp.use(requestLogger)
  miniApp.get('/api/premium/research', (req, res) => {
    const meta = extractCorrelationFromRequest(req)
    capturedRequests.push({ url: req.originalUrl, headers: req.headers, meta })
    res.json({ result: 'Research output' })
  })
  miniApp.get('/api/premium/summarize', (req, res) => {
    const meta = extractCorrelationFromRequest(req)
    capturedRequests.push({ url: req.originalUrl, headers: req.headers, meta })
    res.json({ result: 'Summary output' })
  })

  const server = http.createServer(miniApp)
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))

  try {
    const port = server.address().port
    let summaryCalls = 0
    const stubX402Fetch = async (url, init = {}) => {
      const targetUrl = new URL(url)
      targetUrl.port = String(port)
      targetUrl.protocol = 'http:'
      targetUrl.hostname = '127.0.0.1'

      if (targetUrl.pathname.includes('summarize') && summaryCalls === 0) {
        summaryCalls += 1
        // Simulate attempt 1 followed by attempt 2 retry keeping the same stepId
        await fetch(targetUrl, {
          headers: { ...init.headers, 'x-attempt-number': '1' },
        })
        return fetch(targetUrl, {
          headers: { ...init.headers, 'x-attempt-number': '2' },
        })
      }
      return fetch(targetUrl, init)
    }

    const events = []
    await orchestrate(
      'Secret user prompt never in headers',
      0.1,
      (ev) => {
        events.push(ev)
        void store.appendEvent(run.id, ev)
      },
      {
        correlationId: 'corr-outer-99',
        runId: run.id,
        x402Fetch: stubX402Fetch,
        plan: {
          plan: 'Two-step correlated run',
          subtasks: [
            { stepId: 'step-0', agentId: 'research-bot', input: 'research topic' },
            { stepId: 'step-1', agentId: 'summary-bot', input: 'summarize topic' },
          ],
        },
      }
    )

    assert.equal(capturedRequests.length, 3)
    assert.deepEqual(
      capturedRequests.map((r) => ({
        correlationId: r.meta.correlationId,
        runId: r.meta.runId,
        stepId: r.meta.stepId,
        attempt: r.meta.attempt,
      })),
      [
        { correlationId: 'corr-outer-99', runId: run.id, stepId: 'step-0', attempt: 1 },
        { correlationId: 'corr-outer-99', runId: run.id, stepId: 'step-1', attempt: 1 },
        { correlationId: 'corr-outer-99', runId: run.id, stepId: 'step-1', attempt: 2 },
      ]
    )

    // No prompt or secret text in forwarded headers
    for (const r of capturedRequests) {
      const serializedHeaders = JSON.stringify(r.headers)
      assert.ok(!serializedHeaders.includes('Secret user prompt'))
    }

    const storedRun = await store.getRun(run.id)
    const callEvents = storedRun.events.filter((e) => e.type === 'agent_call')
    assert.equal(callEvents.length, 2)
    assert.equal(callEvents[0].correlationId, 'corr-outer-99')
    assert.equal(callEvents[0].runId, run.id)
    assert.equal(callEvents[0].stepId, 'step-0')
    assert.equal(callEvents[1].stepId, 'step-1')
  } finally {
    await new Promise((resolve) => server.close(resolve))
  }
}

console.log('All correlation-propagation tests passed!')
