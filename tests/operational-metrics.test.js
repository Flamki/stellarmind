import assert from 'node:assert/strict'
import http from 'node:http'
import { createApp } from '../src/app.js'
import { config } from '../src/config.js'
import { pricingConfig } from '../src/pricing.config.js'
import { createRunHistoryStore } from '../src/storage/run-history.js'
import { createMetricsRegistry } from '../src/metrics.js'

function httpJson(server, method, urlPath, body = null) {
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
          const parsed = res.headers['content-type']?.includes('json') ? JSON.parse(raw) : raw
          resolve({ status: res.statusCode, body: parsed, text: raw })
        })
      }
    )
    req.on('error', reject)
    if (payload) req.write(payload)
    req.end()
  })
}

// 1. Registry bounded label cardinality enforcement
{
  const reg = createMetricsRegistry()
  reg.recordRunAccepted('live')
  reg.recordRunAccepted('demo')
  reg.recordRunTerminal('live', 'completed')
  reg.recordRunTerminal('demo', 'failed')
  reg.recordPhaseDuration('planning', 'live', 42)
  reg.recordPaymentOutcome('x402', 'confirmed', 'live')
  reg.recordPersistenceError('create')

  const prom = reg.renderPrometheus({ activeCount: 1, queuedCount: 2 })
  assert.ok(prom.includes('stellarmind_runs_accepted_total{mode="live"} 1'))
  assert.ok(prom.includes('stellarmind_runs_accepted_total{mode="demo"} 1'))
  assert.ok(prom.includes('stellarmind_runs_terminal_total{mode="live",outcome="completed"} 1'))
  assert.ok(prom.includes('stellarmind_runs_terminal_total{mode="demo",outcome="failed"} 1'))
  assert.ok(prom.includes('stellarmind_queue_active 1'))
  assert.ok(prom.includes('stellarmind_queue_depth 2'))
  assert.ok(
    prom.includes(
      'stellarmind_payment_outcomes_total{method="x402",mode="live",outcome="confirmed"} 1'
    )
  )
  assert.ok(prom.includes('stellarmind_persistence_errors_total{operation="create"} 1'))
}

// 2. HTTP integration across successful demo, failed run, queued run, and persistence error
{
  const metrics = createMetricsRegistry()
  const store = await createRunHistoryStore({ ...config, runHistoryStorage: 'memory' })

  const originalAppend = store.appendEvent.bind(store)
  let failAppendOnce = true
  store.appendEvent = async (id, ev) => {
    if (failAppendOnce) {
      failAppendOnce = false
      throw new Error('Disk temporarily busy')
    }
    return originalAppend(id, ev)
  }

  let runCounter = 0
  const stubOrchestrate = async (task, budget, broadcastFn) => {
    runCounter += 1
    if (task.includes('FAIL_NOW')) {
      throw new Error('Simulated orchestrator failure')
    }
    broadcastFn?.({ type: 'orchestrator_start', task, budget })
    await new Promise((r) => setTimeout(r, 25))
    return {
      plan: 'Demo plan',
      results: [{ agentId: 'research-bot', provenance: { illustrative: true } }],
      payments: [],
      paymentAttempts: [
        {
          id: `att_${runCounter}`,
          outcome: 'confirmed',
          settlement: { method: 'x402' },
        },
      ],
      timings: { planningMs: 8, executionMs: 17, totalMs: 25 },
      totalSpent: '0.01',
      quotedTotal: '0.01',
      settledTotals: [],
      usage: { entries: [], summary: {} },
    }
  }

  const { app } = createApp({
    config: {
      ...config,
      anthropicApiKey: '',
      orchestrationQueue: { maxConcurrent: 1, queueCapacity: 5, queueTimeoutMs: 5000 },
    },
    pricingConfig,
    runHistoryStore: store,
    metrics,
    orchestrate: stubOrchestrate,
  })

  const server = http.createServer(app)
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))

  try {
    // Drive 2 concurrent demo runs (1 runs immediately, 1 queues) + 1 failing run
    const r1 = httpJson(server, 'POST', '/api/orchestrate', {
      task: 'SENSITIVE_PROMPT_NEVER_IN_LABELS_1',
      budget: 0.1,
    })
    const r2 = httpJson(server, 'POST', '/api/orchestrate', {
      task: 'SENSITIVE_PROMPT_NEVER_IN_LABELS_2',
      budget: 0.1,
    })
    await Promise.all([r1, r2])

    const failRes = await httpJson(server, 'POST', '/api/orchestrate', {
      task: 'FAIL_NOW prompt text',
      budget: 0.1,
    })
    assert.equal(failRes.status, 500)

    const promRes = await httpJson(server, 'GET', '/metrics')
    assert.equal(promRes.status, 200)
    assert.ok(!promRes.text.includes('SENSITIVE_PROMPT_NEVER_IN_LABELS'))
    assert.ok(!promRes.text.includes('FAIL_NOW'))

    const snapRes = await httpJson(server, 'GET', '/api/metrics')
    assert.equal(snapRes.status, 200)
    const snap = snapRes.body
    assert.equal(snap.runsAccepted.find((r) => r.labels.mode === 'demo')?.value, 3)
    assert.equal(
      snap.runsTerminal.find((r) => r.labels.mode === 'demo' && r.labels.outcome === 'completed')
        ?.value,
      2
    )
    assert.equal(
      snap.runsTerminal.find((r) => r.labels.mode === 'demo' && r.labels.outcome === 'failed')
        ?.value,
      1
    )
    assert.equal(
      snap.persistenceErrors.find((e) => e.labels.operation === 'append_event')?.value,
      1
    )
    assert.ok(snap.phaseDurations.some((h) => h.labels.phase === 'total' && h.count === 3))
  } finally {
    await new Promise((resolve) => server.close(resolve))
  }
}

console.log('All operational-metrics tests passed!')
