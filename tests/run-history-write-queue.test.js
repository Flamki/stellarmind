// Issue #135: serialized file-history writes, error propagation, and flush.
import assert from 'node:assert/strict'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { FileRunHistoryStore } from '../src/storage/run-history.js'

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
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'stellarmind-history-'))
  try {
    await fn(dir)
  } finally {
    await fs.rm(dir, { recursive: true, force: true })
  }
}

function completionResult(runId) {
  return {
    runId,
    totalSpent: '0.03',
    budget: '1',
    budgetExhausted: false,
    paymentProtocol: 'x402',
    txCount: 1,
    x402PaymentCount: 1,
    xlmFallbackCount: 0,
    unpaidCount: 0,
    elapsed: 10,
    plan: [{ agent: 'research-bot' }],
    results: [{ agent: 'research-bot', output: 'ok' }],
    payments: [],
  }
}

console.log('Testing run-history write queue (issue #135)...\n')

await test('interleaved appends for many runs persist complete order and terminal summary', async () => {
  await withTempDir(async (dir) => {
    const file = path.join(dir, 'history.json')
    const store = new FileRunHistoryStore(file)
    await store.init()

    const runs = await Promise.all(
      Array.from({ length: 5 }, (_, i) => store.createRun({ task: `task ${i}`, budget: '1' }))
    )
    const EVENTS = 40

    // Fire every append without awaiting, interleaved across runs, exactly
    // like the server's broadcast callback does.
    const writes = []
    for (let e = 0; e < EVENTS; e++) {
      for (const run of runs) {
        writes.push(store.appendEvent(run.id, { type: 'step', reason: `e${e}` }))
      }
    }
    for (const run of runs) writes.push(store.completeRun(run.id, completionResult(run.id)))
    await Promise.all(writes)
    await store.flush()
    assert.equal(store.pendingWrites, 0)

    // No temp files left behind.
    const leftovers = (await fs.readdir(dir)).filter((name) => name.endsWith('.tmp'))
    assert.deepEqual(leftovers, [])

    const reloaded = new FileRunHistoryStore(file)
    await reloaded.init()
    for (const run of runs) {
      const persisted = await reloaded.getRun(run.id)
      assert.equal(persisted.status, 'completed')
      assert.equal(persisted.summary.totalSpent, '0.03')
      assert.deepEqual(
        persisted.events.map((event) => event.reason),
        Array.from({ length: EVENTS }, (_, e) => `e${e}`)
      )
    }
  })
})

await test('a failed write rejects its caller and does not stall later writes', async () => {
  await withTempDir(async (dir) => {
    const file = path.join(dir, 'history.json')
    const store = new FileRunHistoryStore(file)
    await store.init()
    const run = await store.createRun({ task: 'fail once', budget: '1' })

    // Inject a single rename failure.
    const realRename = fs.rename
    let injected = false
    fs.rename = async (...args) => {
      if (!injected) {
        injected = true
        const err = new Error('injected write failure')
        err.code = 'EIO'
        throw err
      }
      return realRename(...args)
    }

    let failed, second, completed
    try {
      failed = store.appendEvent(run.id, { type: 'step', reason: 'first' })
      second = store.appendEvent(run.id, { type: 'step', reason: 'second' })
      completed = store.completeRun(run.id, completionResult(run.id))
      await assert.rejects(failed, /injected write failure/)
      await second
      await completed
      await store.flush()
    } finally {
      fs.rename = realRename
    }

    const leftovers = (await fs.readdir(dir)).filter((name) => name.endsWith('.tmp'))
    assert.deepEqual(leftovers, [], 'failed write must clean up its temp file')

    const reloaded = new FileRunHistoryStore(file)
    await reloaded.init()
    const persisted = await reloaded.getRun(run.id)
    assert.equal(persisted.status, 'completed')
    assert.deepEqual(
      persisted.events.map((event) => event.reason),
      ['first', 'second'],
      'later writes re-persist the state the failed write missed'
    )
  })
})

await test('flush rejects when the latest write failed, then recovers on the next write', async () => {
  await withTempDir(async (dir) => {
    const file = path.join(dir, 'history.json')
    const store = new FileRunHistoryStore(file)
    await store.init()
    const run = await store.createRun({ task: 'flush error', budget: '1' })

    const realRename = fs.rename
    fs.rename = async () => {
      const err = new Error('disk full')
      err.code = 'ENOSPC'
      throw err
    }
    try {
      await assert.rejects(
        store.appendEvent(run.id, { type: 'step', reason: 'lost?' }),
        /disk full/
      )
      await assert.rejects(store.flush(), /disk full/)
    } finally {
      fs.rename = realRename
    }

    await store.appendEvent(run.id, { type: 'step', reason: 'after' })
    await store.flush()

    const reloaded = new FileRunHistoryStore(file)
    await reloaded.init()
    const persisted = await reloaded.getRun(run.id)
    assert.deepEqual(
      persisted.events.map((event) => event.reason),
      ['lost?', 'after']
    )
  })
})

await test('flush waits for writes queued while it is draining', async () => {
  await withTempDir(async (dir) => {
    const file = path.join(dir, 'history.json')
    const store = new FileRunHistoryStore(file)
    await store.init()
    const run = await store.createRun({ task: 'late writes', budget: '1' })

    store.appendEvent(run.id, { type: 'step', reason: 'a' })
    const flushed = store.flush()
    store.appendEvent(run.id, { type: 'step', reason: 'b' })
    await flushed
    assert.equal(store.pendingWrites, 0)

    const persisted = JSON.parse(await fs.readFile(file, 'utf8'))
    assert.deepEqual(
      persisted.runs[0].events.map((event) => event.reason),
      ['a', 'b']
    )
  })
})

if (failures > 0) {
  console.error(`\n${failures} test(s) failed`)
  process.exit(1)
}
console.log('\nAll run-history write queue tests passed')
