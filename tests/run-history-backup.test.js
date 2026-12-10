import assert from 'node:assert/strict'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { createRunHistoryStore } from '../src/storage/run-history.js'
import {
  createHistoryBackup,
  restoreHistoryBackup,
  verifyHistoryBackup,
} from '../src/storage/run-history-backup.js'

const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'stellarmind-backup-'))

try {
  const sourceFile = path.join(tmpDir, 'source', 'run-history.json')
  const backupFile = path.join(tmpDir, 'backups', 'history.backup.json')
  const restoreDir = path.join(tmpDir, 'restored')
  const restoredFile = path.join(restoreDir, 'run-history.json')

  const store = await createRunHistoryStore({
    runHistoryStorage: 'file',
    runHistoryFile: sourceFile,
    runHistoryMaxRuns: 50,
  })
  const run = await store.createRun({ task: 'Backup fixture run', budget: 0.1 })
  await store.recordPaymentAttempt(run.id, {
    id: `${run.id}:step-0`,
    runId: run.id,
    stepId: 'step-0',
    agentId: 'research-bot',
    outcome: 'confirmed',
    txHash: 'a'.repeat(64),
    proof: { source: 'x402', hash: 'a'.repeat(64) },
  })
  await store.completeRun(run.id, {
    output: [{ stepId: 'step-0', output: 'Verified research output' }],
    results: [{ stepId: 'step-0', output: 'Verified research output' }],
    payments: [{ txHash: 'a'.repeat(64), paymentSuccess: true }],
  })

  // 1. Create and verify backup after flushing writes
  const backupMeta = await createHistoryBackup({ sourceFile, backupFile, store })
  assert.equal(backupMeta.schemaVersion, 1)
  assert.equal(backupMeta.runCount, 1)
  assert.ok(backupMeta.paymentProofCount >= 1)

  const verified = await verifyHistoryBackup(backupFile)
  assert.equal(verified.valid, true)
  assert.equal(verified.runCount, 1)

  // 2. Restore into a fresh directory and verify run ID, output, and payment proofs match
  const restoredMeta = await restoreHistoryBackup({
    backupFile,
    targetFile: restoredFile,
  })
  assert.equal(restoredMeta.restored, true)
  assert.equal(restoredMeta.runCount, 1)
  assert.equal(restoredMeta.paymentProofCount, backupMeta.paymentProofCount)

  const reloaded = await createRunHistoryStore({
    runHistoryStorage: 'file',
    runHistoryFile: restoredFile,
    runHistoryMaxRuns: 50,
  })
  const reloadedRun = await reloaded.getRun(run.id)
  assert.ok(reloadedRun)
  assert.deepEqual(reloadedRun.output, [{ stepId: 'step-0', output: 'Verified research output' }])
  assert.equal(reloadedRun.paymentAttempts[0].txHash, 'a'.repeat(64))

  // 3. Refuses overwrite unless overwrite=true, and preserves previous file when confirmed
  await assert.rejects(
    () => restoreHistoryBackup({ backupFile, targetFile: restoredFile, overwrite: false }),
    /Refusing to overwrite/
  )
  const replaced = await restoreHistoryBackup({
    backupFile,
    targetFile: restoredFile,
    overwrite: true,
  })
  assert.ok(replaced.previousPreservedAt)
  const prevStat = await fs.stat(replaced.previousPreservedAt)
  assert.ok(prevStat.isFile())

  // 4. Rejects tampered/damaged backup and incompatible schema
  const corruptedFile = path.join(tmpDir, 'backups', 'tampered.json')
  const parsed = JSON.parse(await fs.readFile(backupFile, 'utf8'))
  parsed.payload.runs[0].output = 'TAMPERED'
  await fs.writeFile(corruptedFile, JSON.stringify(parsed), 'utf8')
  await assert.rejects(
    () =>
      restoreHistoryBackup({
        backupFile: corruptedFile,
        targetFile: path.join(tmpDir, 'never.json'),
      }),
    /integrity check failed/
  )

  const incompatibleFile = path.join(tmpDir, 'backups', 'bad-schema.json')
  parsed.schemaVersion = 99
  await fs.writeFile(incompatibleFile, JSON.stringify(parsed), 'utf8')
  await assert.rejects(() => verifyHistoryBackup(incompatibleFile), /Incompatible backup schema/)

  console.log('All run-history-backup tests passed!')
} finally {
  await fs.rm(tmpDir, { recursive: true, force: true })
}
