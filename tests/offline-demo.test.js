import assert from 'node:assert/strict'
import http from 'node:http'
import { createApp } from '../src/app.js'
import { config } from '../src/config.js'
import { pricingConfig } from '../src/pricing.config.js'
import { createRunHistoryStore } from '../src/storage/run-history.js'
import { orchestrate } from '../src/agents/orchestrator.js'
import { isOfflineDemoEnabled } from '../src/offline-demo.js'

function httpGetJson(server, urlPath) {
  return new Promise((resolve, reject) => {
    const addr = server.address()
    const port = typeof addr === 'object' && addr ? addr.port : 0
    const req = http.request({ host: '127.0.0.1', port, path: urlPath, method: 'GET' }, (res) => {
      let raw = ''
      res.setEncoding('utf8')
      res.on('data', (chunk) => {
        raw += chunk
      })
      res.on('end', () => {
        try {
          resolve({ status: res.statusCode, body: JSON.parse(raw) })
        } catch (err) {
          reject(err)
        }
      })
    })
    req.on('error', reject)
    req.end()
  })
}

// 1. Offline mode is opt-in by default
{
  assert.equal(isOfflineDemoEnabled({}, []), false)
  assert.equal(isOfflineDemoEnabled({ OFFLINE_DEMO: 'true' }, []), true)
  assert.equal(isOfflineDemoEnabled({}, ['node', 'src/server.js', '--offline']), true)
}

// 2. Full app startup + status + wallet balances + readiness in offline mode with fetch blocked
{
  const originalFetch = globalThis.fetch
  const externalFetches = []
  globalThis.fetch = async (url) => {
    externalFetches.push(String(url))
    throw new Error(`Network blocked in offline demo test: ${url}`)
  }

  let server
  try {
    const offlineConfig = {
      ...config,
      offlineDemo: true,
      anthropicApiKey: '',
      orchestratorSecret: '',
    }
    const store = await createRunHistoryStore({ ...offlineConfig, runHistoryStorage: 'memory' })
    const { app, close } = createApp({
      config: offlineConfig,
      pricingConfig,
      runHistoryStore: store,
      paymentMiddleware: null,
    })

    server = http.createServer(app)
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))

    const statusRes = await httpGetJson(server, '/api/status')
    assert.equal(statusRes.status, 200)
    assert.equal(statusRes.body.offlineDemo, true)

    const balRes = await httpGetJson(server, '/api/wallet/balances')
    assert.equal(balRes.status, 200)
    assert.equal(balRes.body.offlineDemo, true)
    assert.equal(balRes.body.synthetic, true)
    assert.equal(balRes.body.wallets.orchestrator.available, true)

    const readyRes = await httpGetJson(server, '/api/wallet/readiness')
    assert.equal(readyRes.status, 200)
    assert.equal(readyRes.body.offlineDemo, true)
    assert.equal(readyRes.body.synthetic, true)

    assert.equal(externalFetches.length, 0)
    await close()
  } finally {
    if (server) await new Promise((resolve) => server.close(resolve))
    globalThis.fetch = originalFetch
  }
}

// 3. Deterministic successful, partial, and budget-limited fixture runs with synthetic receipts
{
  const events = []
  const successRun = await orchestrate('Test offline success', 0.15, (ev) => events.push(ev), {
    offlineDemo: true,
    runId: 'offline-success-1',
  })

  assert.equal(successRun.offlineDemo, true)
  assert.equal(successRun.syntheticReceipts, true)
  assert.equal(successRun.agentsUsed, 4)
  assert.equal(successRun.payments.length, 4)
  for (const payment of successRun.payments) {
    assert.equal(payment.synthetic, true)
    assert.equal(payment.explorerUrl, null)
    assert.equal(payment.paidVia, 'offline-demo-stub')
    assert.ok(payment.txHash.startsWith('offline_stub_'))
  }
  assert.ok(events.some((e) => e.type === 'orchestrator_start' && e.offlineDemo === true))
  assert.ok(
    events.some((e) => e.type === 'payment' && e.synthetic === true && e.explorerUrl === null)
  )
  assert.ok(events.some((e) => e.type === 'orchestrator_complete' && e.offlineDemo === true))

  // Partial fixture run
  const partialRun = await orchestrate('Test offline partial', 0.05, null, {
    offlineDemo: true,
    runId: 'offline-partial-1',
    plan: {
      plan: 'Two-step partial fixture',
      subtasks: [
        { stepId: 'step-0', agentId: 'research-bot', input: 'step 0' },
        { stepId: 'step-1', agentId: 'summary-bot', input: 'step 1' },
      ],
    },
    offlineFixtures: {
      'step-1': {
        partial: true,
        result: 'Partial truncated summary',
        responseMeta: { truncated: true, empty: false, stopReason: 'max_tokens' },
      },
    },
  })
  assert.equal(partialRun.results[1].partial, true)
  assert.equal(partialRun.results[1].responseMeta.truncated, true)

  // Budget-limited fixture run
  const limitedRun = await orchestrate('Test offline budget limit', 0.01, null, {
    offlineDemo: true,
    runId: 'offline-budget-1',
    plan: {
      plan: 'Budget limit fixture',
      subtasks: [
        { stepId: 'step-0', agentId: 'research-bot', input: 'within budget' },
        { stepId: 'step-1', agentId: 'analyst-bot', input: 'exceeds budget' },
      ],
    },
  })
  assert.equal(limitedRun.agentsUsed, 1)
  assert.equal(limitedRun.agentsSkipped, 1)
  assert.equal(limitedRun.budgetExhausted, true)
}

console.log('All offline-demo tests passed!')
