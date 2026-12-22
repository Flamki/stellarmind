// Issue #138: active runs are never evicted by history retention, active-run
// capacity is enforced at admission (503 ACTIVE_RUN_CAPACITY_EXCEEDED), and a
// terminal run's event list is bounded by count and bytes and marked when
// truncated.
import assert from 'node:assert/strict'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import {
  ActiveRunCapacityError,
  InMemoryRunHistoryStore,
  FileRunHistoryStore,
  createRunHistoryStore,
  DEFAULT_MAX_ACTIVE_RUNS,
  DEFAULT_MAX_TERMINAL_EVENTS,
  DEFAULT_MAX_TERMINAL_EVENT_BYTES,
} from '../src/storage/run-history.js'
import { toRunSummary } from '../src/storage/run-query.js'
import { errorHandler } from '../src/middleware/errorHandler.js'

let failures = 0

async function test(name, fn) {
  try {
    await fn()
    console.log(`  ✓ ${name}`)
  } catch (err) {
    failures++
    console.error(`  ✗ ${name}`)
    console.error(`    ${err.stack || err.message}`)
  }
}

async function withTempDir(fn) {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'stellarmind-retention-'))
  try {
    await fn(dir)
  } finally {
    await fs.rm(dir, { recursive: true, force: true })
  }
}

function completionResult() {
  return {
    totalSpent: '0.03',
    budget: '1',
    budgetExhausted: false,
    paymentProtocol: 'x402',
    txCount: 1,
    x402PaymentCount: 1,
    xlmFallbackCount: 0,
    unpaidCount: 0,
    elapsed: 10,
    plan: [],
    results: [{ agent: 'research-bot', output: 'ok' }],
    payments: [],
  }
}

async function completeRun(store, task) {
  const run = await store.createRun({ task, budget: '1' })
  await store.completeRun(run.id, completionResult())
  return run
}

/** Fake express req/res pair for error-handler assertions. */
function fakeExchange() {
  const captured = { status: null, headers: {}, body: null }
  return {
    captured,
    req: {
      requestId: 'req-test',
      method: 'POST',
      originalUrl: '/api/orchestrate',
      path: '/api/orchestrate',
    },
    res: {
      setHeader(name, value) {
        captured.headers[name.toLowerCase()] = value
      },
      status(code) {
        captured.status = code
        return this
      },
      json(body) {
        captured.body = body
        return this
      },
    },
  }
}

console.log('Testing run-history retention and admission (issue #138)...\n')

await test('retains every active run even when the terminal limit is exceeded', async () => {
  const store = new InMemoryRunHistoryStore(2)
  const active = []
  for (let i = 0; i < 3; i++) {
    active.push(await store.createRun({ task: `active ${i}`, budget: '1' }))
  }
  for (let i = 0; i < 5; i++) {
    await completeRun(store, `terminal ${i}`)
  }

  assert.equal(store.activeRunCount, 3)
  for (const run of active) {
    const found = await store.getRun(run.id)
    assert.ok(found, `active run ${run.id} must survive terminal retention`)
    assert.equal(found.status, 'running')
  }
  const listed = await store.listRuns({ limit: 50 })
  const terminal = listed.runs.filter((run) => run.status === 'completed')
  assert.equal(terminal.length, 2, 'only two terminal runs are retained')
})

await test('terminal retention keeps the newest terminal runs', async () => {
  const store = new InMemoryRunHistoryStore(2)
  const runs = []
  for (let i = 0; i < 4; i++) {
    runs.push(await completeRun(store, `t${i}`))
  }
  assert.equal(await store.getRun(runs[0].id), null, 'oldest terminal run is evicted')
  assert.equal(await store.getRun(runs[1].id), null, 'second oldest terminal run is evicted')
  assert.ok(await store.getRun(runs[2].id))
  assert.ok(await store.getRun(runs[3].id))
})

await test('admission rejects a new run once active capacity is reached', async () => {
  const store = new InMemoryRunHistoryStore(200, { maxActiveRuns: 2 })
  await store.createRun({ task: 'one', budget: '1' })
  await store.createRun({ task: 'two', budget: '1' })

  await assert.rejects(
    () => store.createRun({ task: 'three', budget: '1' }),
    (err) => {
      assert.ok(err instanceof ActiveRunCapacityError)
      assert.equal(err.code, 'ACTIVE_RUN_CAPACITY_EXCEEDED')
      assert.equal(err.status, 503)
      assert.equal(err.limit, 2)
      assert.equal(err.activeRuns, 2)
      assert.equal(err.expose, true)
      assert.ok(err.details.length > 0)
      return true
    }
  )

  // Nothing was evicted to make room: both active runs are still there.
  assert.equal(store.activeRunCount, 2)
  const listed = await store.listRuns({ limit: 50 })
  assert.equal(listed.runs.length, 2)
})

await test('a finished run frees an admission slot', async () => {
  const store = new InMemoryRunHistoryStore(200, { maxActiveRuns: 1 })
  const first = await store.createRun({ task: 'one', budget: '1' })
  await assert.rejects(() => store.createRun({ task: 'two', budget: '1' }))

  await store.completeRun(first.id, completionResult())
  const second = await store.createRun({ task: 'two', budget: '1' })
  assert.equal(second.status, 'running')
  assert.equal(store.activeRunCount, 1)
})

await test('admission rejects a failed/incomplete run without leaving a partial record', async () => {
  const store = new InMemoryRunHistoryStore(200, { maxActiveRuns: 1 })
  await store.createRun({ task: 'one', budget: '1' })
  await assert.rejects(() => store.createRun({ task: 'two', budget: '1' }))
  const listed = await store.listRuns({ limit: 50 })
  assert.deepEqual(
    listed.runs.map((run) => run.task),
    ['one']
  )
})

await test('capacity error maps to 503 ACTIVE_RUN_CAPACITY_EXCEEDED over HTTP', async () => {
  const { captured, req, res } = fakeExchange()
  const err = new ActiveRunCapacityError({ limit: 50, activeRuns: 50 })
  errorHandler(err, req, res)

  assert.equal(captured.status, 503)
  assert.equal(captured.body.code, 'ACTIVE_RUN_CAPACITY_EXCEEDED')
  assert.match(captured.body.message, /Active run capacity exceeded/)
  assert.equal(captured.body.requestId, 'req-test')
  assert.equal(captured.headers['retry-after'], '5')
  assert.equal(captured.body.details[0].limit, 50)
  assert.equal(captured.body.details[0].activeRuns, 50)
})

await test('terminal event history is truncated by count and marked', async () => {
  const store = new InMemoryRunHistoryStore(200, { maxTerminalEvents: 5 })
  const run = await store.createRun({ task: 'chatty', budget: '1' })
  for (let i = 0; i < 12; i++) {
    await store.appendEvent(run.id, { type: 'agent_step', reason: `step-${i}` })
  }

  // Still active: nothing is trimmed while the run is producing events.
  const whileActive = await store.getRun(run.id)
  assert.equal(whileActive.events.length, 12)
  assert.equal(whileActive.eventsTruncated, false)

  await store.completeRun(run.id, completionResult())
  const after = await store.getRun(run.id)
  assert.equal(after.events.length, 5)
  assert.equal(after.eventsTruncated, true)
  // The newest events survive, in their original order.
  assert.deepEqual(
    after.events.map((event) => event.reason),
    ['step-7', 'step-8', 'step-9', 'step-10', 'step-11']
  )
  assert.equal(after.eventRetention.droppedEvents, 7)
  assert.equal(after.eventRetention.retainedEvents, 5)
  assert.equal(after.eventRetention.maxEvents, 5)
})

await test('terminal event history is truncated by serialized bytes', async () => {
  const store = new InMemoryRunHistoryStore(200, {
    maxTerminalEventBytes: 2048,
  })
  const run = await store.createRun({ task: 'verbose', budget: '1' })
  for (let i = 0; i < 10; i++) {
    await store.appendEvent(run.id, { type: 'agent_step', reason: `step-${i}-` + 'x'.repeat(600) })
  }
  await store.completeRun(run.id, completionResult())

  const after = await store.getRun(run.id)
  assert.equal(after.eventsTruncated, true)
  assert.ok(after.events.length < 10)
  const bytes = after.events.reduce(
    (sum, event) => sum + Buffer.byteLength(JSON.stringify(event)),
    0
  )
  assert.ok(bytes <= 2048, `retained ${bytes} bytes must fit the configured bound`)
  // Still the newest window, not an arbitrary sample.
  assert.equal(after.events[after.events.length - 1].reason.startsWith('step-9'), true)
})

await test('truncation never touches summary, results, output or txProofs', async () => {
  const store = new InMemoryRunHistoryStore(200, { maxTerminalEvents: 2 })
  const run = await store.createRun({ task: 'proofs', budget: '1' })
  for (let i = 0; i < 6; i++) {
    await store.appendEvent(run.id, { type: 'agent_step', reason: `step-${i}` })
  }
  await store.completeRun(run.id, {
    ...completionResult(),
    payments: [
      {
        paymentSuccess: true,
        paidVia: 'x402',
        txHash: 'abc123',
        settledAmount: '0.01',
        settledAsset: 'USDC',
      },
    ],
  })

  const after = await store.getRun(run.id)
  assert.equal(after.eventsTruncated, true)
  assert.equal(after.summary.totalSpent, '0.03')
  assert.equal(after.txProofs.length, 1)
  assert.equal(after.txProofs[0].txHash, 'abc123')
  assert.ok(Array.isArray(after.results) && after.results.length === 1)
  assert.ok(after.outputAvailable)
})

await test('list summaries report eventsTruncated so a short eventCount is not read as complete', async () => {
  const store = new InMemoryRunHistoryStore(200, { maxTerminalEvents: 3 })
  const tiny = await store.createRun({ task: 'tiny', budget: '1' })
  await store.appendEvent(tiny.id, { type: 'agent_step', reason: 'step-0' })
  await store.completeRun(tiny.id, completionResult())

  const big = await store.createRun({ task: 'big', budget: '1' })
  for (let i = 0; i < 8; i++) {
    await store.appendEvent(big.id, { type: 'agent_step', reason: `step-${i}` })
  }
  await store.completeRun(big.id, completionResult())

  const page = await store.listRuns({ limit: 50 })
  const byTask = new Map(page.runs.map((run) => [run.task, run]))
  assert.equal(byTask.get('tiny').eventsTruncated, false)
  assert.equal(byTask.get('big').eventsTruncated, true)
  assert.equal(byTask.get('big').eventCount, 3)

  const summary = toRunSummary({ id: 'x', events: [], eventsTruncated: true })
  assert.equal(summary.eventsTruncated, true)
})

await test('file store trims an oversized legacy history on load and persists the trimmed shape', async () => {
  await withTempDir(async (dir) => {
    const file = path.join(dir, 'history.json')
    const events = Array.from({ length: 30 }, (_, i) => ({
      id: `evt_${i}`,
      type: 'agent_step',
      timestamp: '2024-01-01T00:00:00.000Z',
      reason: `step-${i}`,
    }))
    const legacy = {
      version: 1,
      runs: [
        {
          id: 'run_active',
          task: 'still running',
          budget: 1,
          status: 'running',
          createdAt: '2024-01-01T00:00:00.000Z',
          updatedAt: '2024-01-01T00:00:01.000Z',
          events: [],
          txProofs: [],
        },
        ...[1, 2, 3].map((n) => ({
          id: `run_done_${n}`,
          task: `done ${n}`,
          budget: 1,
          status: 'completed',
          createdAt: `2024-01-0${n}T00:00:00.000Z`,
          completedAt: `2024-01-0${n}T00:00:10.000Z`,
          updatedAt: `2024-01-0${n}T00:00:10.000Z`,
          events,
          txProofs: [],
        })),
      ],
      idempotency: [],
    }
    await fs.writeFile(file, JSON.stringify(legacy, null, 2), 'utf8')

    const store = new FileRunHistoryStore(file, 2, { maxTerminalEvents: 4 })
    await store.init()

    const active = await store.getRun('run_active')
    assert.ok(active, 'an active run is kept even beyond the terminal limit')
    assert.equal(await store.getRun('run_done_1'), null)

    const onDisk = JSON.parse(await fs.readFile(file, 'utf8'))
    const ids = onDisk.runs.map((run) => run.id)
    assert.ok(ids.includes('run_active'))
    assert.ok(!ids.includes('run_done_1'))
    const trimmed = onDisk.runs.find((run) => run.id === 'run_done_2' || run.id === 'run_done_3')
    assert.equal(trimmed.events.length, 4)
    assert.equal(trimmed.eventsTruncated, true)
    assert.deepEqual(
      trimmed.events.map((event) => event.reason),
      ['step-26', 'step-27', 'step-28', 'step-29']
    )
  })
})

await test('file store applies retention on every save, not just at load', async () => {
  await withTempDir(async (dir) => {
    const file = path.join(dir, 'history.json')
    const store = new FileRunHistoryStore(file, 2, { maxActiveRuns: 10 })
    await store.init()

    const active = await store.createRun({ task: 'active', budget: '1' })
    await store.createRun({ task: 'second', budget: '1' })
    for (let i = 0; i < 4; i++) {
      await completeRun(store, `done ${i}`)
    }

    const onDisk = JSON.parse(await fs.readFile(file, 'utf8'))
    assert.ok(
      onDisk.runs.some((run) => run.id === active.id),
      'active run is persisted'
    )
    assert.equal(onDisk.runs.filter((run) => run.status === 'completed').length, 2)
    assert.equal(onDisk.runs.length, 4)
  })
})

await test('createRunHistoryStore wires configured limits and keeps defaults when unset', async () => {
  const configured = await createRunHistoryStore({
    runHistoryStorage: 'memory',
    runHistoryMaxRuns: 25,
    runHistoryMaxActiveRuns: 3,
    runHistoryMaxTerminalEvents: 7,
    runHistoryMaxTerminalEventBytes: 4096,
  })
  assert.equal(configured.maxRuns, 25)
  assert.equal(configured.maxActiveRuns, 3)
  assert.equal(configured.maxTerminalEvents, 7)
  assert.equal(configured.maxTerminalEventBytes, 4096)

  const unset = await createRunHistoryStore({ runHistoryStorage: 'memory', runHistoryMaxRuns: 25 })
  assert.equal(unset.maxActiveRuns, DEFAULT_MAX_ACTIVE_RUNS)
  assert.equal(unset.maxTerminalEvents, DEFAULT_MAX_TERMINAL_EVENTS)
  assert.equal(unset.maxTerminalEventBytes, DEFAULT_MAX_TERMINAL_EVENT_BYTES)
})

if (failures > 0) {
  console.error(`\n${failures} test(s) failed.`)
  process.exit(1)
}
console.log('\nAll tests passed! ✓')
