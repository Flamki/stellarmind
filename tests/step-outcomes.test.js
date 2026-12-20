/**
 * Structured step and run outcomes (issue #134).
 *
 * Drives the real orchestrator with successful, failed, skipped and mixed
 * fixtures, then checks downstream context, payment preservation, run
 * summaries, persisted history, and the labels rendered by both dashboard
 * copies (the inline script in index.html and the modular scripts).
 *
 * Run: node tests/step-outcomes.test.js
 */

import assert from 'node:assert/strict'
import fs from 'node:fs/promises'
import path from 'node:path'
import vm from 'node:vm'
import { fileURLToPath } from 'node:url'

import { orchestrate } from '../src/agents/orchestrator.js'
import {
  countSteps,
  derivePaymentStatus,
  deriveRunOutcome,
  nextStepContext,
  stepExecutionStatus,
} from '../src/agents/outcomes.js'
import { InMemoryRunHistoryStore } from '../src/storage/run-history.js'

const publicDir = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'public')
let passed = 0
const failures = []

async function test(name, fn) {
  try {
    await fn()
    passed += 1
    console.log(`  ✓ ${name}`)
  } catch (err) {
    failures.push(name)
    console.error(`  ✗ ${name}\n${err.stack}`)
  }
}

// ─── Fixtures ────────────────────────────────────────────────────
const step = (agentId, i) => ({ agentId, input: `${agentId} input`, stepId: `step-${i}` })
const threeSteps = ['research-bot', 'summary-bot', 'analyst-bot'].map(step)

const settledDirect = async () => ({ success: true, outcome: 'confirmed', txHash: 'xlm-tx' })

function remoteResponse(body, { status = 200, settlement = null } = {}) {
  return {
    ok: status < 400,
    status,
    headers: {
      get(name) {
        const key = name.toLowerCase()
        if (key === 'content-type') return 'application/json'
        return key === 'payment-response' && settlement ? JSON.stringify(settlement) : null
      },
    },
    json: async () => body,
  }
}

/** Runs the orchestrator; agents listed in `failing` throw. */
async function run({ subtasks = threeSteps, failing = [], budget = 1, services = {}, ...context }) {
  const events = []
  const inputs = {}
  const paymentCalls = []
  const serviceMap = {}
  for (const id of ['research-bot', 'summary-bot', 'analyst-bot', 'code-bot']) {
    serviceMap[id] = async (input) => {
      inputs[id] = input
      if (failing.includes(id)) throw new Error(`${id} exploded`)
      return services[id] ? services[id](input) : `${id} output`
    }
  }
  const sendPayment = context.sendPayment || settledDirect
  const result = await orchestrate('task', budget, (event) => events.push(event), {
    x402Fetch: null,
    ...context,
    plan: { plan: 'fixture', subtasks },
    serviceMap,
    sendPayment: async (...args) => {
      paymentCalls.push(args[3])
      return sendPayment(...args)
    },
  })
  return { result, events, inputs, paymentCalls }
}

async function persist({ result, events }) {
  const store = new InMemoryRunHistoryStore(5)
  const { id } = await store.createRun({ task: 'task', budget: 1 })
  for (const event of events) await store.appendEvent(id, event)
  await store.completeRun(id, result)
  return { detail: await store.getRun(id), summary: (await store.listRuns()).runs[0] }
}

const statuses = (result) => result.results.map((r) => [r.executionStatus, r.paymentStatus])

// ─── Pure derivation ─────────────────────────────────────────────
console.log('outcome derivation')

await test('run outcome is derived from step execution statuses', () => {
  const of = (...list) => deriveRunOutcome(list.map((executionStatus) => ({ executionStatus })))
  assert.equal(of('success', 'success'), 'completed')
  assert.equal(of('success', 'failed'), 'partial')
  assert.equal(of('success', 'skipped'), 'partial')
  assert.equal(of('failed', 'failed'), 'failed')
  assert.equal(of('skipped', 'skipped'), 'failed')
  assert.equal(of('failed', 'skipped'), 'failed')
  assert.equal(of(), 'failed')
})

await test('records saved before #134 are classified from their older markers', () => {
  assert.equal(stepExecutionStatus({ skipped: true }), 'skipped')
  assert.equal(stepExecutionStatus({ error: 'Agent not found' }), 'failed')
  assert.equal(
    stepExecutionStatus({ output: 'Error: x', provenance: { source: 'error' } }),
    'failed'
  )
  assert.equal(stepExecutionStatus({ output: 'ok' }), 'success')
})

await test('payment status distinguishes settled, pending, failed and unpaid', () => {
  assert.equal(derivePaymentStatus({ paymentSuccess: true }), 'settled')
  assert.equal(derivePaymentStatus({ paymentReconciliationRequired: true }), 'pending')
  assert.equal(derivePaymentStatus({ directPaymentOutcome: 'unknown' }), 'pending')
  assert.equal(derivePaymentStatus({ directPaymentOutcome: 'rejected' }), 'failed')
  assert.equal(derivePaymentStatus({ paymentAttempt: { outcome: 'failed' } }), 'failed')
  assert.equal(derivePaymentStatus({ paymentAttempt: { outcome: 'pending' } }), 'unpaid')
})

await test('an unrecognised failed-output policy excludes failed output', () => {
  const failed = { agentId: 'a', executionStatus: 'failed', error: { message: 'x' } }
  assert.equal(nextStepContext('previous', failed, 'typo'), 'previous')
})

// ─── Orchestrator fixtures ───────────────────────────────────────
console.log('orchestrated runs')

await test('all steps succeed: completed, and each step is paid', async () => {
  const { result, events } = await run({})
  assert.equal(result.outcome, 'completed')
  assert.deepEqual(result.stepCounts, { total: 3, success: 3, failed: 0, skipped: 0 })
  assert.deepEqual(statuses(result), Array(3).fill(['success', 'settled']))
  assert.equal(events.at(-1).type, 'orchestrator_complete')
  assert.equal(events.at(-1).outcome, 'completed')
})

await test('a failed step is structured, starts no payment, and is not downstream context', async () => {
  const { result, events, inputs, paymentCalls } = await run({ failing: ['summary-bot'] })
  const failed = result.results[1]
  assert.equal(result.outcome, 'partial')
  assert.deepEqual(statuses(result), [
    ['success', 'settled'],
    ['failed', 'unpaid'],
    ['success', 'settled'],
  ])
  assert.equal(failed.output, null)
  assert.deepEqual(failed.error, {
    code: 'AGENT_EXECUTION_FAILED',
    message: 'summary-bot exploded',
  })
  assert.deepEqual(paymentCalls, ['pay:research-bot', 'pay:analyst-bot'])
  // The analyst still receives the last successful output.
  assert.match(inputs['analyst-bot'], /research-bot output/)
  assert.doesNotMatch(inputs['analyst-bot'], /exploded|Error:/)
  const event = events.find((e) => e.type === 'agent_response' && e.agentId === 'summary-bot')
  assert.equal(event.executionStatus, 'failed')
  assert.equal(event.resultPreview, '')
})

await test('a failed first step leaves later steps with their plain input', async () => {
  const { inputs } = await run({ failing: ['research-bot'] })
  assert.equal(inputs['summary-bot'], 'summary-bot input')
})

await test('failed output reaches later steps only under the explicit policy', async () => {
  const { inputs } = await run({ failing: ['summary-bot'], failedOutputPolicy: 'include' })
  assert.match(inputs['analyst-bot'], /research-bot output/)
  assert.match(inputs['analyst-bot'], /\[FAILED STEP summary-bot: summary-bot exploded\]/)
})

await test('all steps fail: the run outcome is failed', async () => {
  const { result, paymentCalls } = await run({ failing: threeSteps.map((s) => s.agentId) })
  assert.equal(result.outcome, 'failed')
  assert.deepEqual(result.stepCounts, { total: 3, success: 0, failed: 3, skipped: 0 })
  assert.deepEqual(paymentCalls, [])
})

await test('budget-skipped steps are skipped, never paid, and keep their stepId', async () => {
  const { result } = await run({ budget: 0.02 })
  assert.equal(result.outcome, 'partial')
  const skipped = result.results[2]
  assert.equal(skipped.executionStatus, 'skipped')
  assert.equal(skipped.paymentStatus, 'not_attempted')
  assert.equal(skipped.stepId, 'step-2')
  assert.equal(skipped.skipped, true)
})

await test('a run whose every step is skipped is not completed', async () => {
  const { result } = await run({ subtasks: [step('analyst-bot', 0)], budget: 0.01 })
  assert.equal(result.outcome, 'failed')
  assert.equal(result.stepCounts.skipped, 1)
})

await test('mixed success, failure and skip is partial', async () => {
  const { result } = await run({ failing: ['summary-bot'], budget: 0.02 })
  assert.equal(result.outcome, 'partial')
  assert.deepEqual(result.stepCounts, { total: 3, success: 1, failed: 1, skipped: 1 })
})

await test('an unknown agent is a failed step with a structured error', async () => {
  const { result } = await run({ subtasks: [step('ghost-bot', 0), step('research-bot', 1)] })
  assert.equal(result.results[0].executionStatus, 'failed')
  assert.equal(result.results[0].error.code, 'AGENT_NOT_FOUND')
  assert.equal(result.outcome, 'partial')
})

await test('empty output is a failure, not a successful blank result', async () => {
  const { result, paymentCalls } = await run({
    subtasks: [step('research-bot', 0)],
    services: { 'research-bot': () => ({ text: '', provenance: { source: 'live' } }) },
  })
  assert.equal(result.results[0].error.code, 'EMPTY_OUTPUT')
  assert.equal(result.outcome, 'failed')
  assert.deepEqual(paymentCalls, [])
})

// ─── Payment is independent of execution ─────────────────────────
console.log('payment preservation')

await test('a successful step whose payment fails stays successful', async () => {
  const { result } = await run({
    subtasks: [step('research-bot', 0)],
    sendPayment: async () => ({ success: false, outcome: 'rejected' }),
  })
  assert.deepEqual(statuses(result), [['success', 'failed']])
  assert.equal(result.outcome, 'completed')
})

await test('an uncertain direct payment is pending, not failed', async () => {
  const { result } = await run({
    subtasks: [step('research-bot', 0)],
    sendPayment: async () => ({ success: false, outcome: 'unknown' }),
  })
  assert.deepEqual(statuses(result), [['success', 'pending']])
})

await test('a settled x402 charge survives a failed remote execution', async () => {
  const { result, events, paymentCalls } = await run({
    subtasks: [step('research-bot', 0)],
    x402Fetch: async () =>
      remoteResponse({ error: 'model offline' }, { settlement: { transaction: 'x402-tx' } }),
  })
  assert.deepEqual(statuses(result), [['failed', 'settled']])
  assert.equal(result.outcome, 'failed')
  assert.equal(result.results[0].txHash, 'x402-tx')
  assert.equal(result.payments.length, 1)
  assert.equal(result.settledSummary, '0.01 USDC')
  assert.deepEqual(paymentCalls, [])

  const { detail } = await persist({ result, events })
  assert.equal(detail.txProofs[0].txHash, 'x402-tx')
  assert.equal(detail.outcome, 'failed')
})

await test('a charge confirmed by reconciliation survives a local execution failure', async () => {
  const { result, paymentCalls } = await run({
    subtasks: [step('research-bot', 0)],
    failing: ['research-bot'],
    x402Fetch: async () => {
      throw new Error('socket closed')
    },
    paymentProbe: async () => ({ settled: true, txHash: 'recovered-tx' }),
  })
  assert.deepEqual(statuses(result), [['failed', 'settled']])
  assert.equal(result.results[0].txHash, 'recovered-tx')
  assert.deepEqual(paymentCalls, [])
})

await test('an unresolved x402 charge stays pending when execution fails', async () => {
  const { result } = await run({
    subtasks: [step('research-bot', 0)],
    failing: ['research-bot'],
    x402Fetch: async () => remoteResponse({}, { status: 503 }),
  })
  assert.deepEqual(statuses(result), [['failed', 'pending']])
  assert.equal(result.pendingPaymentCount, 1)
})

// ─── Run history ─────────────────────────────────────────────────
console.log('run history')

await test('detail, summary and list expose the outcome separately from status', async () => {
  for (const [failing, expected] of [
    [[], 'completed'],
    [['summary-bot'], 'partial'],
    [threeSteps.map((s) => s.agentId), 'failed'],
  ]) {
    const { detail, summary } = await persist(await run({ failing }))
    assert.equal(detail.status, 'completed', 'status is the lifecycle')
    assert.equal(detail.outcome, expected)
    assert.equal(detail.summary.outcome, expected)
    assert.equal(summary.outcome, expected)
    assert.equal(summary.stepCounts.failed, failing.length)
    const complete = detail.events.find((e) => e.type === 'orchestrator_complete')
    assert.equal(complete.outcome, expected)
  }
})

await test('running runs have no outcome and aborted runs are failed', async () => {
  const store = new InMemoryRunHistoryStore(5)
  const { id } = await store.createRun({ task: 'task', budget: 1 })
  assert.equal((await store.getRun(id)).outcome, null)
  await store.failRun(id, new Error('boom'))
  assert.equal((await store.getRun(id)).outcome, 'failed')
})

await test('a run persisted before #134 gets its outcome from its steps', async () => {
  const store = new InMemoryRunHistoryStore(5)
  store.runs = [
    {
      id: 'legacy',
      status: 'completed',
      results: [{ agentId: 'a', output: 'Error: x', provenance: { source: 'error' } }],
    },
    { id: 'no-steps', status: 'completed' },
  ]
  assert.equal((await store.getRun('legacy')).outcome, 'failed')
  assert.equal((await store.getRun('no-steps')).outcome, null)
})

// ─── Dashboard labels ────────────────────────────────────────────
console.log('dashboard labels')

async function surfaceSources() {
  const read = (file) => fs.readFile(path.join(publicDir, file), 'utf8')
  const html = await read('index.html')
  const inline = [...html.matchAll(/<script>([\s\S]*?)<\/script>/g)].map((m) => m[1])
  const shared = ['tx-render.js', 'run-outcome.js']
  for (const file of shared) assert.ok(html.includes(`/assets/js/${file}`), `${file} is loaded`)
  const js = (files) => Promise.all(files.map((file) => read(`assets/js/${file}`)))
  return {
    'index.html': [...(await js(shared)), ...inline],
    'modular scripts': await js([
      ...shared,
      'agents.js',
      'pages.js',
      'rendering.js',
      'orchestration.js',
      'sse.js',
    ]),
  }
}

/** Loads one dashboard copy into a sandbox with a minimal DOM. */
function loadDashboard(sources) {
  const elements = new Map()
  const feed = []
  const makeElement = (id) => ({
    id,
    value: '1',
    textContent: '',
    innerHTML: '',
    className: '',
    style: {},
    dataset: {},
    children: [],
    classList: { add() {}, remove() {}, toggle() {}, contains: () => false },
    addEventListener() {},
    setAttribute() {},
    appendChild() {},
    removeChild() {},
    querySelector: () => null,
    querySelectorAll: () => [],
    prepend(child) {
      if (id === 'feed') feed.unshift(child.innerHTML)
    },
  })
  const get = (id) => {
    if (!elements.has(id)) elements.set(id, makeElement(id))
    return elements.get(id)
  }
  const context = vm.createContext({
    console,
    document: {
      getElementById: get,
      createElement: () => makeElement(null),
      querySelector: () => null,
      querySelectorAll: () => [],
      addEventListener() {},
    },
    addEventListener() {},
    fetch: async () => {
      throw new Error('offline')
    },
    EventSource: class {},
    setInterval: () => 0,
    clearInterval() {},
    setTimeout: () => 0,
    clearTimeout() {},
  })
  context.window = context
  for (const source of sources) vm.runInContext(source, context)
  return { context, get, feed }
}

const surfaces = await surfaceSources()
const fixtures = {
  completed: await run({}),
  partial: await run({ failing: ['summary-bot'], budget: 0.02 }),
  failed: await run({ failing: threeSteps.map((s) => s.agentId) }),
}
const EXPECTED = {
  completed: ['Complete', 'tag green', /^Execution complete/],
  partial: ['Partial', 'tag amber', /^Run partially completed/],
  failed: ['Failed', 'tag red', /^Run failed/],
}

for (const [surface, sources] of Object.entries(surfaces)) {
  for (const [outcome, fixture] of Object.entries(fixtures)) {
    await test(`${surface}: a ${outcome} run is labelled ${EXPECTED[outcome][0]}`, () => {
      const { context, get, feed } = loadDashboard(sources)
      context.startLiveRun('task', 1)
      for (const event of fixture.events) context.addFeed(event)
      const [label, className, statusLine] = EXPECTED[outcome]
      assert.ok(feed[0].includes(`${label} - quoted`), feed[0])
      assert.ok(get('progress-label').textContent.startsWith(`${label} ·`))

      context.showResult(fixture.result)
      const { success, total } = fixture.result.stepCounts
      assert.equal(get('result-tag').textContent, label)
      assert.equal(get('result-tag').className, className)
      assert.match(get('result-status-line').textContent, statusLine)
      assert.equal(
        get('progress-label').textContent.startsWith(
          `${label} · ${success}/${total} agents succeeded`
        ),
        true
      )
      const failedFeed = feed.filter((html) => html.includes('exploded'))
      assert.equal(failedFeed.length, fixture.result.stepCounts.failed)
      assert.ok(failedFeed.every((html) => html.includes('failed') && !html.includes('✅')))
    })
  }

  await test(`${surface}: step details name failed and skipped steps once`, () => {
    const { context, get } = loadDashboard(sources)
    context.showResult(fixtures.partial.result)
    const text = get('result-out').textContent
    assert.match(text, /^FINAL ANSWER\nresearch-bot output/)
    assert.equal(text.match(/\[FAILED\]/g).length, 1)
    assert.match(text, /\[FAILED\] .*Summary Agent: summary-bot exploded \(unpaid\)/)
    assert.equal(text.match(/\[SKIPPED\]/g).length, 1)

    context.showResult(fixtures.failed.result)
    assert.match(get('result-out').textContent, /^FINAL ANSWER\nNo final answer: no agent step/)
  })

  await test(`${surface}: agent error text is escaped in the feed`, () => {
    const { context, feed } = loadDashboard(sources)
    context.addFeed({
      type: 'agent_response',
      agent: 'Agent',
      executionStatus: 'failed',
      error: { message: '<img src=x onerror=alert(1)>' },
    })
    assert.ok(feed[0].includes('&lt;img'))
    assert.ok(!feed[0].includes('<img'))
  })

  await test(`${surface}: a body without any step is never shown as complete`, () => {
    const { context, get } = loadDashboard(sources)
    context.showResult({ code: 'EXECUTION_FAILED', message: 'boom' })
    assert.equal(get('result-tag').textContent, 'Failed')
  })
}

await test('run history badges show the outcome of finished runs', () => {
  const { context } = loadDashboard(surfaces['modular scripts'])
  const { historyStatus } = context.RunOutcome
  assert.equal(historyStatus({ status: 'completed', outcome: 'failed' }), 'failed')
  assert.equal(historyStatus({ status: 'completed', outcome: 'partial' }), 'partial')
  assert.equal(historyStatus({ status: 'running', outcome: null }), 'running')
  assert.equal(historyStatus({ status: 'completed', outcome: null }), 'completed')
})

await test('browser and server derive the same outcome and counts', () => {
  const { context } = loadDashboard(surfaces['modular scripts'])
  for (const { result } of Object.values(fixtures)) {
    assert.equal(context.RunOutcome.runOutcome({ results: result.results }), result.outcome)
    assert.deepEqual(
      { ...context.RunOutcome.countSteps(result.results) },
      countSteps(result.results)
    )
  }
})

console.log(`\n${passed} passed, ${failures.length} failed`)
process.exit(failures.length > 0 ? 1 : 0)
