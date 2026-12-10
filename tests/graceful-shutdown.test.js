import assert from 'node:assert/strict'
import fs from 'node:fs/promises'
import http from 'node:http'
import os from 'node:os'
import path from 'node:path'
import { createApp } from '../src/app.js'
import { config } from '../src/config.js'
import { pricingConfig } from '../src/pricing.config.js'
import { createRunHistoryStore } from '../src/storage/run-history.js'
import { createShutdownCoordinator } from '../src/shutdown.js'

function httpReq(server, method, urlPath, body = null) {
  return new Promise((resolve, reject) => {
    const addr = server.address()
    const port = typeof addr === 'object' && addr ? addr.port : 0
    const payload = body ? JSON.stringify(body) : null
    const req = http.request(
      {
        host: '127.0.0.1',
        port,
        path: urlPath,
        method,
        headers: payload
          ? { 'content-type': 'application/json', 'content-length': Buffer.byteLength(payload) }
          : {},
      },
      (res) => {
        let raw = ''
        res.setEncoding('utf8')
        res.on('data', (c) => {
          raw += c
        })
        res.on('end', () => {
          resolve({ status: res.statusCode, body: raw ? JSON.parse(raw) : null })
        })
      }
    )
    req.on('error', reject)
    if (payload) req.write(payload)
    req.end()
  })
}

const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'stellarmind-shutdown-'))

try {
  // 1. Idle server drains cleanly and closes HTTP + SSE
  {
    const historyFile = path.join(tmpDir, 'idle-history.json')
    const store = await createRunHistoryStore({
      ...config,
      runHistoryStorage: 'file',
      runHistoryFile: historyFile,
    })
    const { app, close, beginShutdown, getActiveExecutions } = createApp({
      config: { ...config, anthropicApiKey: 'sk-ant-test', serverAddress: '' },
      pricingConfig,
      runHistoryStore: store,
    })

    const server = http.createServer(app)
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))

    const beforeReady = await httpReq(server, 'GET', '/readyz')
    assert.equal(beforeReady.status, 200)
    assert.equal(beforeReady.body.ready, true)

    // Open an SSE stream
    const port = server.address().port
    let sseEnded = false
    await new Promise((resolve) => {
      const sseReq = http.get(`http://127.0.0.1:${port}/api/events`, (res) => {
        res.on('data', () => resolve())
        res.on('end', () => {
          sseEnded = true
        })
      })
      sseReq.on('error', () => {})
    })

    const coordinator = createShutdownCoordinator({
      server,
      beginDrain: beginShutdown,
      getActiveExecutions,
      runHistoryStore: store,
      closeApp: close,
      drainTimeoutMs: 500,
    })

    const summary = await coordinator.shutdown('SIGTERM')
    assert.equal(summary.drainedCleanly, true)
    assert.equal(summary.remainingRunIds.length, 0)
    await new Promise((r) => setTimeout(r, 30))
    assert.equal(sseEnded, true)
  }

  // 2. Active run finishes within drain window while new requests receive 503
  {
    const historyFile = path.join(tmpDir, 'active-history.json')
    const store = await createRunHistoryStore({
      ...config,
      runHistoryStorage: 'file',
      runHistoryFile: historyFile,
    })

    let releaseRun
    const stubOrchestrate = async (task, budget, broadcastFn) => {
      broadcastFn?.({
        type: 'agent_call',
        paymentAttempt: { id: 'run_ok:step-0', outcome: 'confirmed' },
      })
      await new Promise((resolve) => {
        releaseRun = resolve
      })
      return {
        plan: 'Drain test plan',
        results: [{ agentId: 'research-bot', output: 'Done in drain' }],
        payments: [],
        paymentAttempts: [{ id: 'run_ok:step-0', outcome: 'confirmed' }],
        totalSpent: '0.01',
        quotedTotal: '0.01',
        settledTotals: [],
        usage: { entries: [], summary: {} },
      }
    }

    const { app, close, beginShutdown, getActiveExecutions } = createApp({
      config: { ...config, anthropicApiKey: 'sk-ant-test', serverAddress: '' },
      pricingConfig,
      runHistoryStore: store,
      orchestrate: stubOrchestrate,
    })

    const server = http.createServer(app)
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))

    const runPromise = httpReq(server, 'POST', '/api/orchestrate', {
      task: 'Finish inside drain',
      budget: 0.1,
    })
    await new Promise((r) => setTimeout(r, 30))

    const coordinator = createShutdownCoordinator({
      server,
      beginDrain: beginShutdown,
      getActiveExecutions,
      runHistoryStore: store,
      closeApp: close,
      drainTimeoutMs: 1000,
    })

    // Flip to draining and confirm /readyz and new orchestration calls return 503
    beginShutdown()

    const readyDuringDrain = await httpReq(server, 'GET', '/readyz')
    assert.equal(readyDuringDrain.status, 503)
    assert.equal(readyDuringDrain.body.status, 'draining')

    const rejectedRun = await httpReq(server, 'POST', '/api/orchestrate', {
      task: 'Should reject during drain',
      budget: 0.1,
    })
    assert.equal(rejectedRun.status, 503)
    assert.equal(rejectedRun.body.code, 'SERVER_SHUTTING_DOWN')

    const drainPromise = coordinator.shutdown('SIGTERM')
    await new Promise((r) => setTimeout(r, 20))
    assert.equal(coordinator.isDraining(), true)

    releaseRun()
    const [runRes, drainSummary] = await Promise.all([runPromise, drainPromise])
    assert.equal(runRes.status, 200)
    assert.equal(drainSummary.drainedCleanly, true)
  }

  // 3. Timed-out run preserves unknown payment attempt and recovers interrupted history on reload
  {
    const historyFile = path.join(tmpDir, 'timeout-history.json')
    const store = await createRunHistoryStore({
      ...config,
      runHistoryStorage: 'file',
      runHistoryFile: historyFile,
    })

    const stubNeverFinish = async (_task, _budget, broadcastFn) => {
      broadcastFn?.({
        type: 'payment_reconciliation_required',
        paymentAttempt: {
          id: 'stuck_run:research-bot',
          outcome: 'unknown',
          failureReason: 'transport_error',
        },
      })
      return new Promise(() => {})
    }

    const { app, close, beginShutdown, getActiveExecutions } = createApp({
      config: { ...config, anthropicApiKey: 'sk-ant-test', serverAddress: '' },
      pricingConfig,
      runHistoryStore: store,
      orchestrate: stubNeverFinish,
    })

    const server = http.createServer(app)
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))

    // Submit async run so POST returns 202 and stays active in background
    const accepted = await httpReq(server, 'POST', '/api/orchestrate?async=true', {
      task: 'Never finishes in time',
      budget: 0.1,
    })
    assert.equal(accepted.status, 202)
    await new Promise((r) => setTimeout(r, 30))

    const coordinator = createShutdownCoordinator({
      server,
      beginDrain: beginShutdown,
      getActiveExecutions,
      runHistoryStore: store,
      closeApp: close,
      drainTimeoutMs: 50,
    })

    const summary = await coordinator.shutdown('SIGINT')
    assert.equal(summary.drainedCleanly, false)
    assert.equal(summary.timedOut, true)
    assert.deepEqual(summary.remainingRunIds, [accepted.body.runId])

    // Reload from disk and verify run was marked interrupted and uncertain payment attempt survived
    const reloaded = await createRunHistoryStore({
      ...config,
      runHistoryStorage: 'file',
      runHistoryFile: historyFile,
    })
    const recoveredRun = await reloaded.getRun(accepted.body.runId)
    assert.ok(recoveredRun)
    assert.equal(recoveredRun.status, 'interrupted')
    assert.equal(recoveredRun.pendingPaymentAttempts.length, 1)
    assert.equal(recoveredRun.pendingPaymentAttempts[0].outcome, 'unknown')
  }

  console.log('All graceful-shutdown tests passed!')
} finally {
  await fs.rm(tmpDir, { recursive: true, force: true })
}
