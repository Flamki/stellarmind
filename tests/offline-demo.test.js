/**
 * Offline demo mode tests (issue #155).
 *
 * Validates that the opt-in offline composition:
 * - runs deterministic planning, responses, balances and synthetic receipts
 * - covers successful, partial and budget-limited fixtures
 * - marks receipts as synthetic and never links to a real explorer transaction
 * - reports offline mode in status, events and outputs
 * - makes no external requests and submits no live transactions
 *
 * Network access is blocked: global fetch throws for any non-loopback URL.
 * Run: node tests/offline-demo.test.js
 */

import assert from 'node:assert'
import fs from 'node:fs/promises'
import path from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

// Opt in before importing application modules so no live client is created.
process.env.DEMO_MODE = 'offline'
process.env.OFFLINE_DEMO = '1'
delete process.env.ANTHROPIC_API_KEY
delete process.env.ORCHESTRATOR_STELLAR_SECRET
delete process.env.SERVER_STELLAR_SECRET
delete process.env.BUYER_STELLAR_SECRET
delete process.env.SERVER_STELLAR_ADDRESS
delete process.env.ORCHESTRATOR_STELLAR_ADDRESS

const __dirname = path.dirname(fileURLToPath(import.meta.url))
const realFetch = globalThis.fetch.bind(globalThis)
let externalFetchAttempts = 0
let blockExternalNetwork = true

globalThis.fetch = async (input, init) => {
  const url = typeof input === 'string' ? input : input?.url || String(input)
  const isLocal = /^https?:\/\/(127\.0\.0\.1|localhost)(:|\/|$)/.test(url)
  if (blockExternalNetwork && !isLocal) {
    externalFetchAttempts += 1
    throw new Error(`Network access blocked in offline demo test: ${url}`)
  }
  return realFetch(input, init)
}

const failures = []
let passed = 0

async function test(name, fn) {
  try {
    await fn()
    passed += 1
    console.log(`  ✓ ${name}`)
  } catch (err) {
    failures.push({ name, err })
    console.error(`  ✗ ${name}\n      ${err.message.replace(/\n/g, '\n      ')}`)
  }
}

const {
  OFFLINE_FIXTURES,
  OFFLINE_RECEIPT_LABEL,
  createOfflinePlan,
  createOfflineBalances,
  createSyntheticReceipt,
} = await import('../src/offline/fixtures.js')
const { createOfflineApp, createOfflineOrchestration } = await import('../src/offline/index.js')

// ─── Determinism helper ──────────────────────────────────────────
const VOLATILE_KEYS = new Set([
  'timestamp',
  'createdAt',
  'updatedAt',
  'completedAt',
  'elapsed',
  'startedAt',
  'finishedAt',
  'runId',
  'id',
])

function stable(value) {
  if (Array.isArray(value)) return value.map(stable)
  if (value && typeof value === 'object') {
    const out = {}
    for (const [key, val] of Object.entries(value)) {
      if (VOLATILE_KEYS.has(key)) continue
      out[key] = stable(val)
    }
    return out
  }
  return value
}

async function runFixture(fixture) {
  const events = []
  const orchestration = createOfflineOrchestration()
  const result = await orchestration.orchestrate(
    fixture.task,
    fixture.budget,
    (event) => events.push(event),
    { runId: `fixture-${fixture.id}` }
  )
  return { result, events }
}

// ─── Fixture workflows ───────────────────────────────────────────
console.log('offline fixtures')

for (const fixture of OFFLINE_FIXTURES) {
  await test(`fixture "${fixture.id}" runs deterministically with synthetic receipts`, async () => {
    const first = await runFixture(fixture)
    const second = await runFixture(fixture)

    assert.deepStrictEqual(
      stable(first.result),
      stable(second.result),
      'two runs of the same fixture must produce the same result'
    )
    assert.deepStrictEqual(
      stable(first.events),
      stable(second.events),
      'two runs of the same fixture must produce the same events'
    )

    const { result, events } = first
    assert.strictEqual(result.outcome, fixture.expectedOutcome)
    assert.strictEqual(result.offline, true)
    assert.strictEqual(result.mode, 'offline')
    assert.strictEqual(result.syntheticReceipts, true)
    assert.strictEqual(result.paymentProtocol, 'offline-synthetic')
    assert.strictEqual(result.x402Configured, false)

    // Every event reports offline mode consistently.
    assert.ok(events.length > 0)
    for (const event of events) {
      assert.strictEqual(event.offline, true, `event ${event.type} must be marked offline`)
      assert.strictEqual(event.mode, 'offline', `event ${event.type} must report mode offline`)
    }

    // Every step response is an offline demo fixture, marked as illustrative.
    for (const step of result.results) {
      if (step.executionStatus === 'success') {
        assert.strictEqual(step.provenance.source, 'demo')
        assert.strictEqual(step.provenance.offline, true)
        assert.strictEqual(step.provenance.illustrative, true)
        assert.match(step.output, /^\[OFFLINE DEMO\]/)
        assert.strictEqual(step.synthetic, true)
        assert.strictEqual(step.explorerUrl, null)
        assert.ok(step.txHash.startsWith('SYNTHETIC-'))
        assert.strictEqual(step.receiptLabel, OFFLINE_RECEIPT_LABEL)
        assert.strictEqual(step.settlement.synthetic, true)
        assert.strictEqual(step.settlement.explorerUrl, null)
      } else if (step.executionStatus === 'failed') {
        assert.strictEqual(step.error.code, 'OFFLINE_SIMULATED_FAILURE')
        assert.strictEqual(step.paymentSuccess, false)
        assert.strictEqual(step.txHash, null)
      } else if (step.executionStatus === 'skipped') {
        assert.strictEqual(step.paymentStatus, 'not_attempted')
      }
    }

    // Payments carry synthetic receipts and no explorer link.
    assert.ok(result.payments.length > 0)
    for (const payment of result.payments) {
      assert.strictEqual(payment.paidVia, 'offline-synthetic')
      assert.strictEqual(payment.synthetic, true)
      assert.strictEqual(payment.explorerUrl, null)
      assert.ok(payment.txHash.startsWith('SYNTHETIC-'))
      assert.strictEqual(payment.receiptLabel, OFFLINE_RECEIPT_LABEL)
      assert.strictEqual(payment.settlement.explorerUrl, null)
    }

    const paymentEvents = events.filter((event) => event.type === 'payment')
    assert.strictEqual(paymentEvents.length, result.payments.length)
    for (const event of paymentEvents) {
      assert.strictEqual(event.synthetic, true)
      assert.strictEqual(event.explorerUrl, null)
      assert.ok(event.txHash.startsWith('SYNTHETIC-'))
    }
  })
}

await test('successful fixture completes all planned steps', async () => {
  const fixture = OFFLINE_FIXTURES.find((f) => f.id === 'successful')
  const { result } = await runFixture(fixture)
  assert.strictEqual(result.plan.startsWith('Offline deterministic workflow'), true)
  assert.deepStrictEqual(result.stepCounts, { total: 4, success: 4, failed: 0, skipped: 0 })
  assert.strictEqual(result.offlinePaymentCount, 4)
  assert.strictEqual(result.txCount, 4)
  assert.strictEqual(result.budgetExhausted, true)
})

await test('partial fixture fails one step and succeeds on the others', async () => {
  const fixture = OFFLINE_FIXTURES.find((f) => f.id === 'partial')
  const { result, events } = await runFixture(fixture)
  assert.strictEqual(result.outcome, 'partial')
  assert.deepStrictEqual(result.stepCounts, { total: 4, success: 3, failed: 1, skipped: 0 })
  const failed = result.results.find((step) => step.executionStatus === 'failed')
  assert.strictEqual(failed.agentId, 'analyst-bot')
  assert.strictEqual(result.payments.length, 3)
  assert.ok(
    events.some((event) => event.type === 'agent_response' && event.executionStatus === 'failed')
  )
})

await test('budget-limited fixture skips steps that exceed the budget', async () => {
  const fixture = OFFLINE_FIXTURES.find((f) => f.id === 'budget-limited')
  const { result, events } = await runFixture(fixture)
  assert.strictEqual(result.outcome, 'partial')
  assert.strictEqual(result.budgetExhausted, true)
  assert.deepStrictEqual(result.stepCounts, { total: 4, success: 2, failed: 0, skipped: 2 })
  assert.strictEqual(result.agentsSkipped, 2)
  const budgetEvents = events.filter((event) => event.type === 'budget_limit')
  assert.strictEqual(budgetEvents.length, 2)
  for (const event of budgetEvents) assert.strictEqual(event.offline, true)
})

await test('planning is deterministic for the same task', () => {
  const a = createOfflinePlan('same task')
  const b = createOfflinePlan('same task')
  assert.deepStrictEqual(a, b)
  assert.strictEqual(a.subtasks.length, 4)
  assert.notDeepStrictEqual(createOfflinePlan('other task'), a)
})

await test('synthetic receipts are stable, marked, and never link to an explorer', () => {
  const first = createSyntheticReceipt({ agentId: 'research-bot', amount: '0.01' })
  const second = createSyntheticReceipt({ agentId: 'research-bot', amount: '0.01' })
  assert.deepStrictEqual(first, second)
  assert.strictEqual(first.synthetic, true)
  assert.strictEqual(first.explorerUrl, null)
  assert.ok(first.receiptId.startsWith('SYNTHETIC-'))
  assert.match(first.receiptLabel, /SYNTHETIC/)
  assert.match(first.receiptLabel, /not an on-chain transaction/)
  assert.ok(!JSON.stringify(first).includes('stellar.expert'))
})

await test('offline balances are deterministic and marked synthetic', () => {
  const a = createOfflineBalances('address-1')
  const b = createOfflineBalances('address-1')
  assert.deepStrictEqual(a, b)
  assert.strictEqual(a.success, true)
  assert.strictEqual(a.synthetic, true)
  assert.strictEqual(a.offline, true)
  assert.ok(a.balances.some((entry) => entry.asset === 'USDC'))
})

// ─── Full app / dashboard API ────────────────────────────────────
console.log('offline dashboard API')

async function withOfflineServer(fn) {
  const offline = createOfflineApp()
  const server = await new Promise((resolve) => {
    const s = offline.app.listen(0, '127.0.0.1', () => resolve(s))
  })
  const { port } = server.address()
  const baseUrl = `http://127.0.0.1:${port}`
  try {
    await fn(baseUrl, offline)
  } finally {
    await new Promise((resolve, reject) => server.close((err) => (err ? reject(err) : resolve())))
    offline.close()
  }
}

async function requestJson(baseUrl, endpoint, options = {}) {
  const res = await realFetch(`${baseUrl}${endpoint}`, {
    ...options,
    headers: { 'content-type': 'application/json', ...(options.headers || {}) },
  })
  const body = await res.json()
  return { status: res.status, body }
}

await test('status, readiness and wallet endpoints report offline fixtures', async () => {
  await withOfflineServer(async (baseUrl) => {
    const status = await requestJson(baseUrl, '/api/status')
    assert.strictEqual(status.status, 200)
    assert.strictEqual(status.body.offline, true)
    assert.strictEqual(status.body.mode, 'offline')
    assert.strictEqual(status.body.syntheticReceipts, true)
    assert.strictEqual(status.body.x402.enabled, false)
    assert.strictEqual(status.body.claudeEnabled, false)
    assert.match(status.body.notice, /Offline demo mode/)

    const ready = await requestJson(baseUrl, '/readyz')
    assert.strictEqual(ready.status, 200)
    assert.strictEqual(ready.body.ready, true)
    assert.strictEqual(ready.body.offline, true)
    assert.strictEqual(ready.body.mode, 'offline')

    const balances = await requestJson(baseUrl, '/api/wallet/balances')
    assert.strictEqual(balances.status, 200)
    assert.strictEqual(balances.body.synthetic, true)
    assert.strictEqual(balances.body.offline, true)
    for (const key of ['server', 'orchestrator', 'buyer']) {
      assert.strictEqual(balances.body.wallets[key].available, true)
      assert.ok(balances.body.wallets[key].balances.some((entry) => entry.asset === 'USDC'))
    }

    const readiness = await requestJson(baseUrl, '/api/wallet/readiness')
    assert.strictEqual(readiness.status, 200)
    assert.strictEqual(readiness.body.ready, true)
    assert.strictEqual(readiness.body.synthetic, true)
    assert.strictEqual(readiness.body.offline, true)
  })
})

await test('orchestration API persists offline run with synthetic receipts only', async () => {
  const fixture = OFFLINE_FIXTURES.find((f) => f.id === 'successful')
  externalFetchAttempts = 0

  await withOfflineServer(async (baseUrl) => {
    const submitted = await requestJson(baseUrl, '/api/orchestrate', {
      method: 'POST',
      body: JSON.stringify({ task: fixture.task, budget: fixture.budget }),
    })
    assert.strictEqual(submitted.status, 200)
    const result = submitted.body
    assert.strictEqual(result.offline, true)
    assert.strictEqual(result.mode, 'offline')
    assert.strictEqual(result.outcome, 'completed')
    assert.strictEqual(result.syntheticReceipts, true)
    assert.strictEqual(result.txCount, 4)
    for (const payment of result.payments) {
      assert.strictEqual(payment.synthetic, true)
      assert.strictEqual(payment.explorerUrl, null)
      assert.ok(payment.txHash.startsWith('SYNTHETIC-'))
    }

    const run = await requestJson(baseUrl, `/api/runs/${result.runId}`)
    assert.strictEqual(run.status, 200)
    assert.strictEqual(run.body.summary.offline, true)
    assert.strictEqual(run.body.summary.mode, 'offline')
    assert.strictEqual(run.body.txProofs.length, 4)
    for (const proof of run.body.txProofs) {
      assert.strictEqual(proof.synthetic, true)
      assert.strictEqual(proof.explorerUrl, null)
      assert.ok(proof.receiptId.startsWith('SYNTHETIC-'))
      assert.strictEqual(proof.receiptLabel, OFFLINE_RECEIPT_LABEL)
    }
    const paymentEvents = run.body.events.filter((event) => event.type === 'payment')
    assert.ok(paymentEvents.length > 0)
    for (const event of paymentEvents) {
      assert.strictEqual(event.offline, true)
      assert.strictEqual(event.synthetic, true)
      assert.strictEqual(event.explorerUrl, null)
    }
  })

  assert.strictEqual(externalFetchAttempts, 0, 'offline run must make no external requests')
})

await test('preview and execute plan use offline fixtures', async () => {
  const fixture = OFFLINE_FIXTURES.find((f) => f.id === 'budget-limited')
  await withOfflineServer(async (baseUrl) => {
    const preview = await requestJson(baseUrl, '/api/orchestrate/preview', {
      method: 'POST',
      body: JSON.stringify({ task: fixture.task, budget: fixture.budget }),
    })
    assert.strictEqual(preview.status, 200)
    assert.strictEqual(preview.body.offline, true)
    assert.strictEqual(preview.body.mode, 'offline')
    assert.strictEqual(preview.body.steps.length, 4)

    const executed = await requestJson(baseUrl, '/api/orchestrate/execute', {
      method: 'POST',
      body: JSON.stringify({ planId: preview.body.planId }),
    })
    assert.strictEqual(executed.status, 200)
    assert.strictEqual(executed.body.offline, true)
    assert.strictEqual(executed.body.outcome, 'partial')
    assert.strictEqual(executed.body.budgetExhausted, true)
    assert.strictEqual(executed.body.agentsSkipped, 2)
  })
})

await test('premium and free endpoints return offline fixture responses', async () => {
  await withOfflineServer(async (baseUrl) => {
    const premium = await requestJson(baseUrl, '/api/premium/research?topic=offline-test')
    assert.strictEqual(premium.status, 200)
    assert.strictEqual(premium.body.offline, true)
    assert.strictEqual(premium.body.mode, 'offline')
    assert.strictEqual(premium.body.synthetic, true)
    assert.strictEqual(premium.body.paidVia, 'offline-synthetic')
    assert.match(premium.body.result, /^\[OFFLINE DEMO\]/)

    const free = await requestJson(baseUrl, '/api/summarize?text=offline-test')
    assert.strictEqual(free.status, 200)
    assert.strictEqual(free.body.offline, true)
    assert.strictEqual(free.body.mode, 'offline')
    assert.match(free.body.result, /^\[OFFLINE DEMO\]/)
  })
})

// ─── Dashboard rendering ─────────────────────────────────────────
console.log('dashboard rendering of synthetic receipts')

await test('dashboard shows synthetic receipts without explorer links', async () => {
  const fixture = OFFLINE_FIXTURES.find((f) => f.id === 'successful')
  const { result, events } = await runFixture(fixture)
  const sourcePath = path.join(__dirname, '..', 'public', 'assets', 'js', 'rendering.js')
  const source = await fs.readFile(sourcePath, 'utf8')
  const tempPath = path.join(__dirname, `.rendering-offline-${process.pid}-${Date.now()}.mjs`)
  await fs.writeFile(tempPath, `${source}\nexport { showResult, renderRunDetail }\n`, 'utf8')

  const elements = new Map()
  const makeElement = (id) => ({
    id,
    textContent: '',
    innerHTML: '',
    style: {},
    children: [],
    scrollTop: 0,
    scrollHeight: 0,
    classList: { add() {}, remove() {} },
    prepend() {},
    appendChild() {},
    removeChild() {},
  })
  globalThis.document = {
    getElementById(id) {
      if (!elements.has(id)) elements.set(id, makeElement(id))
      return elements.get(id)
    },
    createElement: (tag) => makeElement(tag),
  }
  globalThis.escapeHtml = (value) => String(value ?? '')
  globalThis.stopRunHeartbeat = () => {}
  globalThis.renderLiveChips = () => {}
  globalThis.pushLiveLine = () => {}
  globalThis.activeRun = null
  globalThis.RunOutcome = undefined

  try {
    await import(pathToFileURL(path.join(__dirname, '../public/assets/js/run-outcome.js')).href)
    const rendering = await import(pathToFileURL(tempPath).href)
    rendering.showResult(result)
    const chips = elements.get('result-chips').innerHTML
    assert.match(chips, /Offline · Synthetic Receipts/)
    assert.match(chips, /SYNTHETIC/)
    assert.ok(!chips.includes('stellar.expert'))

    rendering.renderRunDetail({
      id: 'run-offline',
      status: 'completed',
      outcome: result.outcome,
      task: result.task,
      results: result.results,
      summary: {
        offline: true,
        quotedTotal: result.quotedTotal,
        settledSummary: result.settledSummary,
        settledTotals: result.settledTotals,
        budget: result.budget,
      },
      txProofs: result.payments.map((payment) => ({
        method: payment.paidVia,
        txHash: payment.txHash,
        explorerUrl: payment.explorerUrl,
        amount: payment.settledAmount,
        asset: payment.settledAsset,
        synthetic: true,
        receiptLabel: payment.receiptLabel,
      })),
      events,
    })
    const payments = elements.get('detail-payments').innerHTML
    assert.match(payments, /SYNTHETIC/)
    assert.ok(!payments.includes('stellar.expert'))
    assert.ok(!payments.includes('<a href'))
  } finally {
    await fs.unlink(tempPath).catch(() => {})
    delete globalThis.document
    delete globalThis.escapeHtml
    delete globalThis.stopRunHeartbeat
    delete globalThis.renderLiveChips
    delete globalThis.pushLiveLine
    delete globalThis.activeRun
  }
})

console.log(`\n${passed} passed, ${failures.length} failed`)
if (failures.length > 0) {
  for (const { name, err } of failures) {
    console.error(`\n${name}:\n${err.stack}`)
  }
  process.exit(1)
}
