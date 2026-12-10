/**
 * Verified Backup & Restore Workflow for File-Based Run History (Issue #183).
 */
import crypto from 'node:crypto'
import fs from 'node:fs/promises'
import path from 'node:path'

export const BACKUP_FORMAT_VERSION = 1
export const SUPPORTED_HISTORY_SCHEMA_VERSION = 1

export function countPaymentProofs(runs) {
  let count = 0
  for (const run of Array.isArray(runs) ? runs : []) {
    const seen = new Set()
    for (const attempt of run.paymentAttempts || []) {
      if (attempt?.txHash || attempt?.proof) {
        seen.add(attempt.id || attempt.txHash || JSON.stringify(attempt.proof))
      }
    }
    for (const ev of run.events || []) {
      if (ev?.txHash) seen.add(`ev:${ev.txHash}`)
    }
    for (const p of run.txProofs || []) {
      if (p?.txHash) seen.add(`proof:${p.txHash}`)
    }
    for (const p of run.result?.payments || []) {
      if (p?.txHash) seen.add(`pay:${p.txHash}`)
    }
    count += seen.size
  }
  return count
}

function sha256Hex(text) {
  return crypto.createHash('sha256').update(text, 'utf8').digest('hex')
}

async function writeAtomicJson(targetPath, data) {
  await fs.mkdir(path.dirname(targetPath), { recursive: true })
  const tempPath = `${targetPath}.${Date.now()}.${crypto.randomBytes(4).toString('hex')}.tmp`
  try {
    await fs.writeFile(tempPath, JSON.stringify(data, null, 2), 'utf8')
    await fs.rename(tempPath, targetPath)
  } catch (err) {
    await fs.unlink(tempPath).catch(() => {})
    throw err
  }
}

function validateHistoryPayload(payload) {
  if (!payload || typeof payload !== 'object' || Array.isArray(payload)) {
    throw new Error('Incompatible history payload: expected versioned object')
  }
  if (payload.version !== SUPPORTED_HISTORY_SCHEMA_VERSION) {
    throw new Error(
      `Unsupported history schema version: ${String(payload.version)} (expected ${SUPPORTED_HISTORY_SCHEMA_VERSION})`
    )
  }
  if (!Array.isArray(payload.runs)) {
    throw new Error('Incompatible history payload: runs must be an array')
  }
  if (payload.idempotency !== undefined && !Array.isArray(payload.idempotency)) {
    throw new Error('Incompatible history payload: idempotency must be an array')
  }
}

export async function createHistoryBackup({ sourceFile, backupFile, store = null }) {
  if (!sourceFile || !backupFile) {
    throw new Error('Both sourceFile and backupFile are required')
  }

  if (store && typeof store.flush === 'function') {
    await store.flush()
  }

  const raw = await fs.readFile(sourceFile, 'utf8')
  const payload = JSON.parse(raw)
  validateHistoryPayload(payload)

  const canonicalPayload = JSON.stringify(payload)
  const runCount = payload.runs.length
  const paymentProofCount = countPaymentProofs(payload.runs)

  const envelope = {
    backupFormatVersion: BACKUP_FORMAT_VERSION,
    createdAt: new Date().toISOString(),
    schemaVersion: payload.version,
    runCount,
    paymentProofCount,
    sha256: sha256Hex(canonicalPayload),
    payload,
  }

  await writeAtomicJson(backupFile, envelope)

  return {
    backupFile,
    schemaVersion: payload.version,
    runCount,
    paymentProofCount,
    sha256: envelope.sha256,
  }
}

export async function verifyHistoryBackup(backupFile) {
  const raw = await fs.readFile(backupFile, 'utf8')
  let envelope
  try {
    envelope = JSON.parse(raw)
  } catch {
    throw new Error('Damaged backup: invalid JSON')
  }

  if (!envelope || typeof envelope !== 'object' || Array.isArray(envelope)) {
    throw new Error('Damaged backup: expected backup envelope object')
  }
  if (envelope.backupFormatVersion !== BACKUP_FORMAT_VERSION) {
    throw new Error(`Unsupported backup format version: ${String(envelope.backupFormatVersion)}`)
  }
  if (envelope.schemaVersion !== SUPPORTED_HISTORY_SCHEMA_VERSION) {
    throw new Error(`Incompatible backup schema version: ${String(envelope.schemaVersion)}`)
  }

  validateHistoryPayload(envelope.payload)

  const expectedHash = sha256Hex(JSON.stringify(envelope.payload))
  if (envelope.sha256 !== expectedHash) {
    throw new Error('Backup integrity check failed: sha256 mismatch')
  }

  const runCount = envelope.payload.runs.length
  const paymentProofCount = countPaymentProofs(envelope.payload.runs)
  if (envelope.runCount !== runCount || envelope.paymentProofCount !== paymentProofCount) {
    throw new Error('Backup metadata mismatch: run or proof counts do not match payload')
  }

  return {
    valid: true,
    schemaVersion: envelope.schemaVersion,
    runCount,
    paymentProofCount,
    sha256: expectedHash,
    envelope,
  }
}

export async function restoreHistoryBackup({ backupFile, targetFile, overwrite = false }) {
  if (!backupFile || !targetFile) {
    throw new Error('Both backupFile and targetFile are required')
  }

  const verified = await verifyHistoryBackup(backupFile)

  let existingStat = null
  try {
    existingStat = await fs.stat(targetFile)
  } catch {
    existingStat = null
  }

  let previousPreservedAt = null
  if (existingStat) {
    if (!overwrite) {
      throw new Error(
        `Refusing to overwrite existing history file at ${targetFile}; pass --overwrite to confirm replacement`
      )
    }
    previousPreservedAt = `${targetFile}.pre-restore.bak`
    await fs.copyFile(targetFile, previousPreservedAt)
  }

  await writeAtomicJson(targetFile, verified.envelope.payload)

  return {
    restored: true,
    targetFile,
    schemaVersion: verified.schemaVersion,
    runCount: verified.runCount,
    paymentProofCount: verified.paymentProofCount,
    previousPreservedAt,
  }
}
