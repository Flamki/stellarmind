import fs from 'node:fs/promises'
import path from 'node:path'
import crypto from 'node:crypto'
import { summarizeUsageByPhase } from '../agents/usage.js'
import {
  reconcilePaymentAttempt,
  selectPendingAttempts,
  summarizePaymentAttempts,
  upsertPaymentAttempt,
} from '../agents/payment-attempts.js'
import { countSteps, deriveRunOutcome } from '../agents/outcomes.js'
import { selectRunPage, toRunSummary } from './run-query.js'

// Schema versioning constants
const CURRENT_SCHEMA_VERSION = 1
const LEGACY_VERSION = 0 // Unversioned files

// Machine-readable recovery reason (issue #139). A run left `status:
// 'running'` in persisted history when the store is (re)initialized never
// had its in-process orchestration work survive the restart — there is no
// promise, no timer, nothing left executing it — so it must not be allowed
// to look like it is still progressing forever.
export const INTERRUPTED_REASON_SERVER_RESTART = 'server_restart'

// How long an Idempotency-Key stays bound to its run (issue #132). Within the
// window a matching resubmission returns the original run; a mismatching one is
// a 409. After it, the key is free to be reused.
export const DEFAULT_IDEMPOTENCY_TTL_MS = 24 * 60 * 60 * 1000

// Retention defaults (issue #138). History retention is a *terminal* concern:
// an active run is live execution state, not a history record, so it is never
// evicted to make room for newer entries.
export const DEFAULT_MAX_ACTIVE_RUNS = 50
export const DEFAULT_MAX_TERMINAL_EVENTS = 500
export const DEFAULT_MAX_TERMINAL_EVENT_BYTES = 512 * 1024

// Explicit admission rules: an active run is never dropped silently, so a new
// run that would exceed `maxActiveRuns` is rejected instead. Callers get a
// machine-readable 503 (`ACTIVE_RUN_CAPACITY_EXCEEDED`) rather than a history
// hole or an evicted run that still has work in flight.
export class ActiveRunCapacityError extends Error {
  constructor({ limit, activeRuns }) {
    super(
      `Active run capacity exceeded: ${activeRuns} run(s) already active, limit is ${limit}. ` +
        'Wait for an active run to finish before submitting another.'
    )
    this.name = 'ActiveRunCapacityError'
    this.code = 'ACTIVE_RUN_CAPACITY_EXCEEDED'
    this.status = 503
    // Admission is transient: an active run finishing frees a slot.
    this.retryAfter = 5
    // The message is an operational admission rule, safe to surface in prod.
    this.expose = true
    this.limit = limit
    this.activeRuns = activeRuns
    this.details = [
      {
        field: 'activeRuns',
        reason: 'Active orchestration runs are never evicted to admit new work',
        limit,
        activeRuns,
      },
    ]
  }
}

/** An active run is execution in progress, not a history record. */
function isActiveRun(run) {
  return run?.status === 'running'
}

function toOptionalLimit(value, fallback, minimum) {
  const parsed = Number.parseInt(value, 10)
  if (!Number.isFinite(parsed)) return fallback
  return Math.max(minimum, parsed)
}

function sortableMs(value) {
  const parsed = Date.parse(value)
  return Number.isFinite(parsed) ? parsed : Number.NEGATIVE_INFINITY
}

/**
 * Terminal ordering key: completion time, then last update, then creation.
 * Explicit timestamps (not array position) make eviction deterministic across
 * restarts, where the file may hold runs in any stored order.
 */
function terminalOrderKey(run) {
  return {
    completedMs: sortableMs(run?.completedAt),
    updatedMs: sortableMs(run?.updatedAt),
    createdMs: sortableMs(run?.createdAt),
    id: String(run?.id ?? ''),
  }
}

/**
 * Recency only: newest terminal run first, by completion, update, then creation
 * time. Returns 0 when all three tie — the caller supplies the final tie-break
 * (insertion order), which keeps runs created within the same millisecond in
 * the order they were actually created (issue #138).
 */
function compareTerminalRecency(a, b) {
  const aKey = terminalOrderKey(a)
  const bKey = terminalOrderKey(b)
  if (aKey.completedMs !== bKey.completedMs) return bKey.completedMs - aKey.completedMs
  if (aKey.updatedMs !== bKey.updatedMs) return bKey.updatedMs - aKey.updatedMs
  if (aKey.createdMs !== bKey.createdMs) return bKey.createdMs - aKey.createdMs
  return 0
}

function eventBytes(event) {
  try {
    return Buffer.byteLength(JSON.stringify(event) ?? '', 'utf8')
  } catch {
    return 0
  }
}

function createRunId() {
  return `run_${Date.now()}_${crypto.randomBytes(4).toString('hex')}`
}

function normalizeLimit(limit, fallback = 20, max = 200) {
  const parsed = Number.parseInt(limit, 10)
  if (!Number.isFinite(parsed) || parsed <= 0) return fallback
  return Math.min(parsed, max)
}

function toAuditEvent(event) {
  return {
    type: event.type || 'unknown',
    timestamp: event.timestamp || new Date().toISOString(),
    agentId: event.agentId || null,
    agent: event.agent || null,
    cost: event.cost || null,
    // The settled asset and amount travel with the persisted event so a
    // payment proof keeps its asset across a restart (#130). `cost` above stays
    // the quoted price.
    amount: event.amount ?? null,
    asset: event.asset || event.settledAsset || null,
    issuer: event.issuer || event.settledIssuer || null,
    network: event.network || event.settledNetwork || null,
    quotedAmount: event.quotedAmount ?? null,
    quotedAsset: event.quotedAsset || event.currency || null,
    paidVia: event.paidVia || null,
    txHash: event.txHash || null,
    explorerUrl: event.explorerUrl || null,
    status: event.status || null,
    // Step and run outcomes (#134), separate from the payment fields above.
    executionStatus: event.executionStatus || null,
    paymentStatus: event.paymentStatus || null,
    outcome: event.outcome || null,
    error: event.error || null,
    totalSpent: event.totalSpent || null,
    quotedTotal: event.quotedTotal || null,
    reason: event.reason || null,
  }
}

/**
 * Outcome of a stored run (#134). `status` is the lifecycle (did orchestration
 * finish?); `outcome` says whether its steps succeeded. Runs saved before the
 * field existed are derived from their steps, or `null` when none were stored.
 */
function resolveRunOutcome(run, results) {
  if (run.outcome) return run.outcome
  if (run.status === 'failed') return 'failed'
  if (run.status === 'completed' && results.length > 0) return deriveRunOutcome(results)
  return null
}

function hasPersistedRunOutput(run) {
  if (!run || typeof run !== 'object') return false

  const outputCandidates = [run.output, run.result?.output, run.result?.results, run.plan]

  return outputCandidates.some((value) => {
    if (Array.isArray(value)) return value.length > 0
    if (value && typeof value === 'object') return true
    return Boolean(value)
  })
}

function normalizeRunRecord(run) {
  if (!run || typeof run !== 'object') return run

  const hasExplicitOutput = Object.prototype.hasOwnProperty.call(run, 'output')
  const explicitOutput = hasExplicitOutput ? run.output : undefined
  const outputFromRun = hasExplicitOutput
    ? Array.isArray(explicitOutput)
      ? explicitOutput
      : (explicitOutput ?? null)
    : Array.isArray(run.result?.output)
      ? run.result.output
      : Array.isArray(run.result?.results)
        ? run.result.results
        : Array.isArray(run.results) && run.results.length > 0
          ? run.results
          : null

  const activeWithoutResults =
    run.results === null && (run.status === 'running' || run.status === 'interrupted')
  const normalizedResults = Array.isArray(run.results)
    ? run.results
    : activeWithoutResults
      ? null
      : (outputFromRun ?? [])
  const paymentAttempts = Array.isArray(run.paymentAttempts) ? run.paymentAttempts : []

  const normalized = {
    ...run,
    plan: run.plan ?? run.result?.plan ?? null,
    results: normalizedResults,
    output: outputFromRun ?? null,
    error: run.error ?? null,
    summary: run.summary ?? null,
    usage: run.usage ?? null,
    txProofs: Array.isArray(run.txProofs) ? run.txProofs : [],
    events: Array.isArray(run.events) ? run.events : [],
    // Always a boolean: a client must be able to tell "nothing was dropped"
    // from "this field is simply absent" (issue #138).
    eventsTruncated: run.eventsTruncated === true,
    paymentAttempts,
    pendingPaymentAttempts: selectPendingAttempts(paymentAttempts),
    paymentAttemptSummary: summarizePaymentAttempts(paymentAttempts),
  }

  normalized.outcome = resolveRunOutcome(run, normalized.results)

  normalized.outputAvailable = Boolean(
    run.outputAvailable ?? (run.status === 'completed' && hasPersistedRunOutput(normalized))
  )

  if (normalized.status === 'failed') {
    normalized.outputAvailable = false
  }

  if (!normalized.output && normalized.status !== 'completed') {
    normalized.output = null
  }

  if (!normalized.results && normalized.status === 'completed' && !normalized.output) {
    normalized.results = []
  }

  return normalized
}

export class InMemoryRunHistoryStore {
  constructor(
    maxRuns = 200,
    {
      idempotencyTtlMs = DEFAULT_IDEMPOTENCY_TTL_MS,
      maxActiveRuns = DEFAULT_MAX_ACTIVE_RUNS,
      maxTerminalEvents = DEFAULT_MAX_TERMINAL_EVENTS,
      maxTerminalEventBytes = DEFAULT_MAX_TERMINAL_EVENT_BYTES,
    } = {}
  ) {
    // Retained terminal runs (issue #138). Active runs are bounded separately
    // by admission, never by this limit.
    this.maxRuns = toOptionalLimit(maxRuns, 200, 1)
    this.idempotencyTtlMs = idempotencyTtlMs
    this.maxActiveRuns = toOptionalLimit(maxActiveRuns, DEFAULT_MAX_ACTIVE_RUNS, 1)
    this.maxTerminalEvents = toOptionalLimit(maxTerminalEvents, DEFAULT_MAX_TERMINAL_EVENTS, 1)
    this.maxTerminalEventBytes = toOptionalLimit(
      maxTerminalEventBytes,
      DEFAULT_MAX_TERMINAL_EVENT_BYTES,
      1
    )
    this.runs = []
    this.idempotencyMap = new Map()
  }

  /**
   * Runs to keep in history: every active run, plus the newest `maxRuns`
   * terminal runs in deterministic terminal order. Pure — `_applyRetention`
   * is what assigns the result.
   */
  _selectRetainedRuns() {
    const active = []
    const terminal = []
    this.runs.forEach((run, index) => {
      // `this.runs` is newest-first, so the array index is the final
      // deterministic tie-break: runs created within the same millisecond are
      // still ordered as they were inserted, newest first.
      if (isActiveRun(run)) active.push(run)
      else terminal.push({ run, index })
    })

    terminal.sort((a, b) => compareTerminalRecency(a.run, b.run) || a.index - b.index)
    const retainedTerminal = terminal.slice(0, this.maxRuns).map((entry) => entry.run)
    const retainedIds = new Set([...active, ...retainedTerminal].map((run) => run.id))

    // Preserve the store's existing order (newest created at the head); the
    // selection above decides *what* survives, not where it sits.
    return this.runs.filter((run) => retainedIds.has(run.id))
  }

  /**
   * Enforces terminal retention without touching active runs.
   * @returns {number} how many terminal runs were evicted
   */
  _applyRetention() {
    const before = this.runs.length
    this.runs = this._selectRetainedRuns()
    return before - this.runs.length
  }

  /** Active runs currently in the store (diagnostics/assertions). */
  get activeRunCount() {
    return this.runs.reduce((count, run) => count + (isActiveRun(run) ? 1 : 0), 0)
  }

  /**
   * Bounds one terminal run's event list by count and serialized UTF-8 bytes
   * (issue #138). The newest events are kept, in their original order, and
   * truncation is recorded on the run. `summary`, `txProofs`, `results` and
   * `paymentAttempts` are never touched — the proofs and totals stay readable
   * after history is trimmed.
   *
   * Active runs are left alone: their events are still being produced.
   *
   * @returns {boolean} whether this pass dropped anything
   */
  _applyEventRetention(run) {
    if (!run || isActiveRun(run)) return false
    const events = Array.isArray(run.events) ? run.events : []
    if (events.length === 0) {
      if (run.eventsTruncated === undefined) run.eventsTruncated = false
      return false
    }

    let keptCount = 0
    let keptBytes = 0
    // Walk newest → oldest and stop at the first event that no longer fits
    // either bound, so the retained set is always a contiguous newest window.
    for (let index = events.length - 1; index >= 0; index--) {
      const bytes = eventBytes(events[index])
      if (keptCount >= this.maxTerminalEvents) break
      if (keptBytes + bytes > this.maxTerminalEventBytes) break
      keptCount += 1
      keptBytes += bytes
    }

    const dropped = events.length - keptCount
    if (dropped === 0) {
      if (run.eventsTruncated === undefined) run.eventsTruncated = false
      return false
    }

    const droppedBytes = events.slice(0, dropped).reduce((sum, event) => sum + eventBytes(event), 0)
    run.events = events.slice(dropped)
    run.eventsTruncated = true
    run.eventRetention = {
      maxEvents: this.maxTerminalEvents,
      maxBytes: this.maxTerminalEventBytes,
      retainedEvents: keptCount,
      droppedEvents: dropped,
      retainedBytes: keptBytes,
      droppedBytes,
      truncatedAt: run.completedAt || run.updatedAt || new Date().toISOString(),
    }
    return true
  }

  /** Applies terminal event bounds to every terminal run. */
  _applyEventRetentionToAll() {
    let changed = false
    for (const run of this.runs) {
      if (this._applyEventRetention(run)) changed = true
    }
    return changed
  }

  _isIdempotencyExpired(record, now = Date.now()) {
    const createdMs = Date.parse(record?.createdAt)
    if (!Number.isFinite(createdMs)) return false
    return now - createdMs >= this.idempotencyTtlMs
  }

  /**
   * Drop mappings that are past the retention window or whose run has left
   * the bounded history (a mapping without its run cannot be replayed).
   */
  _pruneIdempotency() {
    const now = Date.now()
    const liveRunIds = new Set(this.runs.map((run) => run.id))
    for (const [key, record] of this.idempotencyMap) {
      if (this._isIdempotencyExpired(record, now) || !liveRunIds.has(record.runId)) {
        this.idempotencyMap.delete(key)
      }
    }
  }

  async init() {}

  async createRun({ task, budget, source, idempotencyKey, idempotencyFingerprint }) {
    // Admission (issue #138): an active run is never evicted to make room, so
    // capacity is enforced before the new record exists. Terminal retention
    // below can only evict finished runs.
    const activeRuns = this.activeRunCount
    if (activeRuns >= this.maxActiveRuns) {
      throw new ActiveRunCapacityError({ limit: this.maxActiveRuns, activeRuns })
    }

    const now = new Date().toISOString()
    const run = {
      id: createRunId(),
      task,
      budget,
      source: source || 'api',
      status: 'running',
      outcome: null,
      createdAt: now,
      updatedAt: now,
      completedAt: null,
      summary: null,
      plan: null,
      results: null,
      output: null,
      outputAvailable: false,
      error: null,
      events: [],
      // Set by terminal event retention when older events are dropped, so a
      // short event list is never mistaken for the complete history (#138).
      eventsTruncated: false,
      txProofs: [],
      // Payment attempts for this run (#131). Each entry is one logical
      // charge; an `unknown` attempt stays here until reconciliation
      // resolves it, so it is never silently settled twice.
      paymentAttempts: [],
      // Provider token usage — kept separate from `summary` (settled
      // marketplace charges) so it never alters or masquerades as those
      // totals. Absent/unknown usage is represented explicitly, not as 0.
      usage: null,
      idempotencyKey: idempotencyKey || null,
      idempotencyFingerprint: idempotencyFingerprint || null,
    }
    this.runs.unshift(run)
    this._applyRetention()
    if (idempotencyKey) {
      this.idempotencyMap.set(idempotencyKey, {
        runId: run.id,
        fingerprint: idempotencyFingerprint,
        createdAt: now,
      })
    }
    this._pruneIdempotency()
    return { ...run, runId: run.id }
  }

  async getRun(runId) {
    const run = this.runs.find((entry) => entry.id === runId)
    if (!run) return null
    return normalizeRunRecord({
      ...run,
      runId: run.id,
    })
  }

  async getIdempotencyRecord(key) {
    if (!key) return null
    const record = this.idempotencyMap.get(key)
    if (!record) return null
    if (this._isIdempotencyExpired(record)) {
      this.idempotencyMap.delete(key)
      return null
    }
    return record
  }

  async appendEvent(runId, event) {
    const run = this.runs.find((entry) => entry.id === runId)
    if (!run) return
    run.events.push(toAuditEvent(event))
    run.updatedAt = new Date().toISOString()
    // A terminal run's event list is history, so it stays bounded even if a
    // late event (e.g. an interruption notice) is appended after completion.
    this._applyEventRetention(run)
  }

  /**
   * Persists one payment attempt, upserted by its id.
   *
   * Upsert-by-id is what keeps "one logical charge, one record" true across
   * retries, recovery, and restarts: a recovered settlement replaces the
   * original attempt instead of appending a second one.
   */
  async recordPaymentAttempt(runId, attempt) {
    const run = this.runs.find((entry) => entry.id === runId)
    if (!run || !attempt) return null
    run.paymentAttempts = upsertPaymentAttempt(run.paymentAttempts, attempt)
    run.pendingPaymentAttempts = selectPendingAttempts(run.paymentAttempts)
    run.paymentAttemptSummary = summarizePaymentAttempts(run.paymentAttempts)
    run.updatedAt = new Date().toISOString()
    return attempt
  }

  /** Every attempt still awaiting reconciliation, newest run first. */
  async getPendingPayments() {
    return this.runs.flatMap((run) =>
      selectPendingAttempts(run.paymentAttempts).map((attempt) => ({
        runId: run.id,
        task: run.task,
        attempt,
      }))
    )
  }

  /**
   * Runs one reconciliation pass over attempts that are still pending.
   *
   * `probe(attempt)` is read-only by contract: it answers whether the earlier
   * settlement completed and never starts a new one. Attempts it cannot
   * resolve stay pending, which is what keeps a later fallback settlement
   * from charging the same logical call twice.
   */
  async reconcilePendingPayments(probe, { runId } = {}) {
    const runs = runId ? this.runs.filter((entry) => entry.id === runId) : this.runs
    const reconciled = []
    for (const run of runs) {
      for (const attempt of selectPendingAttempts(run.paymentAttempts)) {
        const resolved = await reconcilePaymentAttempt(attempt, { probe })
        if (resolved && resolved !== attempt) {
          run.paymentAttempts = upsertPaymentAttempt(run.paymentAttempts, resolved)
          reconciled.push(resolved)
        }
      }
      if (reconciled.length > 0) {
        run.pendingPaymentAttempts = selectPendingAttempts(run.paymentAttempts)
        run.paymentAttemptSummary = summarizePaymentAttempts(run.paymentAttempts)
        run.updatedAt = new Date().toISOString()
      }
    }
    return reconciled
  }

  async completeRun(runId, result) {
    const run = this.runs.find((entry) => entry.id === runId)
    if (!run) return

    // A proof is only useful if it names the asset and amount that settled,
    // not the quote the run reserved (#130). Unpaid/pending steps never reach
    // this list because they are filtered out here.
    const txProofs = (result.payments || [])
      .filter((payment) => payment.paymentSuccess)
      .map((payment) => ({
        method: payment.paidVia || payment.paymentMethod || 'unknown',
        txHash: payment.txHash || null,
        explorerUrl: payment.explorerUrl || null,
        amount: payment.settledAmount ?? payment.settlement?.amount ?? null,
        amountExact: payment.settledAmountExact ?? payment.settlement?.amountExact ?? null,
        asset: payment.settledAsset ?? payment.settlement?.asset ?? null,
        issuer: payment.settledIssuer ?? payment.settlement?.issuer ?? null,
        network: payment.settledNetwork ?? payment.settlement?.network ?? null,
        quotedAmount: payment.quotedAmount ?? null,
        quotedAsset: payment.quotedAsset ?? null,
        quotedServiceCharge: payment.quotedServiceCharge ?? null,
        settledTransfer: payment.settledTransfer ?? null,
        networkFee: payment.networkFee ?? null,
        feeCharged: payment.feeCharged ?? payment.networkFee?.stroops ?? null,
        settlementPolicy: payment.settlement?.policy ?? null,
      }))

    const completedOutput = Array.isArray(result.output)
      ? result.output
      : Array.isArray(result.results)
        ? result.results
        : null

    const steps = Array.isArray(result.results) ? result.results : completedOutput || []

    // `completed` is the lifecycle state: orchestration finished. `outcome`
    // records whether its steps succeeded (#134).
    run.status = 'completed'
    run.outcome = result.outcome || (steps.length > 0 ? deriveRunOutcome(steps) : null)
    run.completedAt = new Date().toISOString()
    run.updatedAt = run.completedAt
    run.summary = {
      outcome: run.outcome,
      stepCounts: result.stepCounts || countSteps(steps),
      // `totalSpent` stays the quoted/reserved amount the budget guardrail
      // tracked. The per-asset settled totals below are the money that moved.
      totalSpent: result.totalSpent,
      quotedTotal: result.quotedTotal ?? result.totalSpent,
      settledTotals: result.settledTotals || [],
      settledSummary: result.settledSummary || 'none',
      networkFeeSummary: result.networkFeeSummary || null,
      settlementConversionPolicy: result.settlementConversionPolicy || {
        applied: false,
        reason: 'No cross-asset conversion is configured.',
      },
      budget: result.budget,
      budgetExhausted: result.budgetExhausted,
      paymentProtocol: result.paymentProtocol,
      txCount: result.txCount,
      x402PaymentCount: result.x402PaymentCount,
      xlmFallbackCount: result.xlmFallbackCount,
      unpaidCount: result.unpaidCount,
      elapsed: result.elapsed,
    }
    run.plan = result.plan || null
    run.results = steps
    run.output = completedOutput || run.results || null
    run.result = result
    run.outputAvailable = true
    run.txProofs = txProofs
    // Attempts produced by this run. `unknown` ones stay pending so a later
    // reconciliation pass can resolve them without a second settlement
    // (#131) — they are never reported as settled charges.
    run.paymentAttempts = (result.paymentAttempts || []).reduce(
      (list, attempt) => upsertPaymentAttempt(list, attempt),
      run.paymentAttempts || []
    )
    run.pendingPaymentAttempts = selectPendingAttempts(run.paymentAttempts)
    run.paymentAttemptSummary = summarizePaymentAttempts(run.paymentAttempts)
    // Persist provider usage as its own field — never folded into
    // `run.summary`'s settled marketplace totals above. If the orchestrator
    // result carries no usage (defensive default), fall back to an
    // explicitly-empty summary rather than fabricating zeros for a run that
    // may well have made real provider calls.
    run.usage = {
      entries: result.usage?.entries || [],
      summary: result.usage?.summary || summarizeUsageByPhase([]),
    }
    // This run is terminal now: bound its event history and admit it into
    // terminal retention without ever touching runs that are still active.
    this._applyEventRetention(run)
    this._applyRetention()
  }

  async failRun(runId, err) {
    const run = this.runs.find((entry) => entry.id === runId)
    if (!run) return
    run.status = 'failed'
    run.outcome = 'failed'
    run.completedAt = new Date().toISOString()
    run.updatedAt = run.completedAt
    run.summary = {
      outcome: run.outcome,
      error: err?.message || 'unknown error',
    }
    run.error = {
      message: err?.message || 'unknown error',
      code: err?.code || 'EXECUTION_FAILED',
    }
    run.output = null
    run.results = Array.isArray(run.results) ? run.results : []
    run.outputAvailable = false
    this._applyEventRetention(run)
    this._applyRetention()
  }

  /**
   * Recover runs that were left `status: 'running'` when this store was
   * (re)initialized — orphaned by a previous process exiting or crashing
   * mid-orchestration (issue #139).
   *
   * This never replays or re-drives agent/payment work (out of scope for
   * this issue) and never touches anything already captured for the run —
   * `events`, `results`, `plan`, `usage`, `txProofs` are left exactly as
   * they were, so confirmed payment proofs and completed step outputs
   * survive untouched and any payment whose outcome was still uncertain at
   * the time of the crash remains visible for manual/future reconciliation
   * rather than being overwritten or silently discarded. Only a terminal
   * `status` plus a timestamped, machine-readable reason are added, so the
   * run stops looking like it is executing forever and no automatic new
   * charge or retry is triggered.
   *
   * @returns {Promise<string[]>} ids of runs that were recovered
   */
  async recoverInterruptedRuns() {
    const recoveredIds = []
    const now = new Date().toISOString()

    for (const run of this.runs) {
      if (run.status !== 'running') continue

      run.status = 'interrupted'
      run.interruptedAt = now
      run.interruptedReason = INTERRUPTED_REASON_SERVER_RESTART
      run.updatedAt = now
      run.events.push(
        toAuditEvent({
          type: 'run_interrupted',
          reason: INTERRUPTED_REASON_SERVER_RESTART,
          status: 'interrupted',
          timestamp: now,
        })
      )
      recoveredIds.push(run.id)
    }

    if (recoveredIds.length > 0) {
      this._applyEventRetentionToAll()
      this._applyRetention()
    }

    return recoveredIds
  }

  async listRecent(limit = 20) {
    return this.runs
      .slice(0, normalizeLimit(limit, 20, this.maxRuns))
      .map((run) => normalizeRunRecord({ ...run, runId: run.id }))
  }

  /**
   * One page of lightweight run summaries (issue #141): deterministic
   * newest-first order, keyset pagination, and status/date filters.
   *
   * Selection and projection both run synchronously against the live array,
   * so a page is always a consistent snapshot even while runs are being
   * created. See `./run-query.js` for the ordering and cursor contract.
   *
   * @param {object} [query] see `selectRunPage`
   * @returns {Promise<{ runs: object[], hasMore: boolean, nextPosition: object|null, limit: number }>}
   */
  async listRuns(query = {}) {
    const page = selectRunPage(this.runs, query)
    return {
      ...page,
      runs: page.runs.map((run) => toRunSummary(normalizeRunRecord({ ...run, runId: run.id }))),
    }
  }

  async flush() {
    return Promise.resolve()
  }
}

export class FileRunHistoryStore extends InMemoryRunHistoryStore {
  constructor(filePath, maxRuns = 200, options = {}) {
    super(maxRuns, options)
    this.filePath = filePath
    this._writeQueue = Promise.resolve()
    this._writeSeq = 0
    this._pendingWrites = 0
    this._lastWriteError = null
  }

  async init() {
    await fs.mkdir(path.dirname(this.filePath), { recursive: true })

    // Step 1: read the file. Distinguish "doesn't exist yet" (first startup)
    // from permission/I-O failures (fail-start, never overwrite) from a
    // readable-but-corrupt file (recovery mode, see below).
    let raw
    try {
      raw = await fs.readFile(this.filePath, 'utf8')
    } catch (err) {
      if (err.code === 'ENOENT') {
        // First startup: nothing to preserve, safe to create a fresh store.
        await this.persist()
        return
      }
      // Inaccessible file (permissions, I/O error, etc). This is NOT a
      // first startup and NOT corruption we can safely recover from — the
      // file may be perfectly readable once the underlying problem is
      // fixed. Fail loudly, leave the file untouched, and let the operator
      // decide instead of silently replacing it with an empty history.
      this.failStart(
        `unable to read history file at ${this.filePath} (${err.code || err.name || 'read error'}). ` +
          'Check file permissions/disk health and restart; the file was left untouched.',
        err
      )
    }

    // Step 2: parse. A read that succeeds but doesn't parse is malformed
    // JSON — preserve the original bytes before attempting recovery.
    let parsed
    try {
      parsed = JSON.parse(raw)
    } catch (err) {
      await this.handleCorruptedFile('malformed JSON', err)
      await this.persist()
      return
    }

    // Step 3: validate/migrate. An incompatible-but-newer schema fails
    // without touching the file; anything else that fails validation is
    // treated like corruption — preserved, then recovered.
    let version, runs, idempotency
    try {
      ;({ version, runs, idempotency } = this.validateAndMigrate(parsed))
    } catch (err) {
      if (err.message?.includes('Unsupported schema version')) {
        // Newer format than we understand - fail without rewriting.
        console.error(`  run history: ${err.message}`)
        throw err
      }
      await this.handleCorruptedFile('invalid schema', err)
      await this.persist()
      return
    }

    if (Array.isArray(runs)) {
      this.runs = runs.slice()
    }
    if (Array.isArray(idempotency)) {
      for (const [key, record] of idempotency) {
        this.idempotencyMap.set(key, record)
      }
    }
    for (const run of this.runs) {
      if (run.idempotencyKey && !this.idempotencyMap.has(run.idempotencyKey)) {
        this.idempotencyMap.set(run.idempotencyKey, {
          runId: run.id,
          fingerprint: run.idempotencyFingerprint,
          createdAt: run.createdAt,
        })
      }
    }
    // Loaded history is trimmed with the same rules as a live store (issue
    // #138): terminal runs are evicted oldest-first up to the configured
    // limits, active runs are kept, and oversized terminal event lists are
    // truncated (and marked) instead of being carried whole in memory.
    // Startup recovery below is what turns orphaned `running` entries
    // terminal, so they stay protected until then.
    let retentionChanged = false
    if (this._applyRetention() > 0) retentionChanged = true
    if (this._applyEventRetentionToAll()) retentionChanged = true
    if (retentionChanged) {
      console.warn(`  run history: applied configured retention while loading ${this.filePath}`)
    }
    this._pruneIdempotency()
    // If migration occurred, persist the new format
    if (version === LEGACY_VERSION || retentionChanged) {
      await this.persist()
    }
  }

  /**
   * Raises an actionable, task-content-free error for conditions the
   * operator must resolve manually (permissions, I/O failures). Never
   * includes file contents — only path and error code/name.
   * @param {string} message
   * @param {Error} [cause]
   */
  failStart(message, cause) {
    const actionable = new Error(`run history: ${message}`)
    if (cause) actionable.cause = cause
    if (cause?.code) actionable.code = cause.code
    console.error(actionable.message)
    throw actionable
  }

  /**
   * Validates schema version and migrates if needed
   * @param {object} data - Parsed file content
   * @returns {object} { version, runs } - Validated and potentially migrated data
   */
  validateAndMigrate(data) {
    // Check for version field
    if (data.version === undefined) {
      // Legacy unversioned format (version 0)
      console.warn('  run history: migrating legacy unversioned format to version 1')
      return {
        version: LEGACY_VERSION,
        runs: (data.runs || []).map((run) => normalizeRunRecord(run)),
        idempotency: data.idempotency || [],
      }
    }

    // Validate version is a number
    const version = Number.parseInt(data.version, 10)
    if (!Number.isFinite(version)) {
      throw new Error(`Invalid schema version: ${data.version}`)
    }

    // Check if version is newer than what we support
    if (version > CURRENT_SCHEMA_VERSION) {
      throw new Error(
        `Unsupported schema version ${version}. Current supported version is ${CURRENT_SCHEMA_VERSION}. ` +
          'Please upgrade the application to support this format.'
      )
    }

    // Version is within supported range
    return {
      version,
      runs: (data.runs || []).map((run) => normalizeRunRecord(run)),
      idempotency: data.idempotency || [],
    }
  }

  /**
   * Preserves a readable-but-unusable file (malformed JSON or an
   * incompatible/invalid schema) before recovery starts a fresh store.
   * The original bytes are moved aside, never discarded, so an operator
   * can inspect or repair them later. Only the error's category/code is
   * logged — never file contents — since a run's `task` field may hold
   * arbitrary operator-supplied text.
   * @param {string} reason - short category, e.g. "malformed JSON"
   * @param {Error} err - the error that occurred
   */
  async handleCorruptedFile(reason, err) {
    const timestamp = new Date().toISOString().replace(/[:.]/g, '-')
    const backupPath = `${this.filePath}.corrupted.${timestamp}`
    console.error(`  run history: ${reason} detected, preserving original at ${backupPath}`)
    console.error(`  run history: reason: ${err.code || err.name || err.message}`)
    try {
      await fs.rename(this.filePath, backupPath)
    } catch (renameErr) {
      // Could not move the original aside — refuse to overwrite it with a
      // fresh empty store, since that would destroy the only copy.
      this.failStart(
        `failed to preserve unreadable file before recovery (${renameErr.code || renameErr.message}). ` +
          `Refusing to overwrite ${this.filePath}; move or fix it manually and restart.`,
        renameErr
      )
    }
  }

  /**
   * Serializes the current in-memory state to disk (issue #135).
   *
   * Every call is chained onto a per-store write queue, so at most one write
   * is in flight at a time and writes land in the order they were requested.
   * Each write snapshots the full state when it runs, so a later write always
   * contains every event accepted before it.
   *
   * Replacement is atomic: the payload goes to a temp file unique to this
   * write, is fsynced, and is then renamed over the history file. Concurrent
   * persists never share a temp path.
   *
   * The returned promise rejects if *this* write fails, so the caller sees
   * the error. A failed write never stalls the queue: the next write still
   * runs and, because it snapshots full state, re-persists whatever the
   * failed one missed.
   */
  persist() {
    const writeOp = async () => {
      this._pruneIdempotency()
      const payload = JSON.stringify(
        {
          version: CURRENT_SCHEMA_VERSION,
          // Persist only what retention allows: active runs plus the retained
          // terminal window, never a positional slice that could drop an
          // active run (issue #138).
          runs: this._selectRetainedRuns(),
          idempotency: Array.from(this.idempotencyMap.entries()),
        },
        null,
        2
      )
      const tempPath = `${this.filePath}.${process.pid}.${++this._writeSeq}.${crypto
        .randomBytes(4)
        .toString('hex')}.tmp`
      try {
        const handle = await fs.open(tempPath, 'w')
        try {
          await handle.writeFile(payload, 'utf8')
          await handle.sync()
        } finally {
          await handle.close()
        }
        await fs.rename(tempPath, this.filePath)
      } catch (err) {
        await fs.unlink(tempPath).catch(() => {})
        throw err
      }
    }

    // Chain onto the previous write regardless of how it settled: its caller
    // already received that error, and later writes must not stall on it.
    const write = this._writeQueue.then(writeOp, writeOp)
    this._writeQueue = write
    this._pendingWrites++
    write.then(
      () => {
        this._pendingWrites--
        this._lastWriteError = null
      },
      (err) => {
        this._pendingWrites--
        this._lastWriteError = err
      }
    )
    return write
  }

  /**
   * Waits until every write requested so far has settled. Resolves when the
   * latest requested state is on disk; rejects with the error of the most
   * recent write if it failed (earlier failures are superseded by later
   * successful writes, since each write contains the full state).
   *
   * Call before sending a final response for a run and during shutdown.
   */
  async flush() {
    // Loop in case new writes are queued while we wait.
    let tail
    do {
      tail = this._writeQueue
      await tail.catch(() => {})
    } while (tail !== this._writeQueue)
    if (this._lastWriteError) throw this._lastWriteError
  }

  /** Number of queued or in-flight writes (diagnostics/tests). */
  get pendingWrites() {
    return this._pendingWrites
  }

  async createRun(payload) {
    const run = await super.createRun(payload)
    await this.persist()
    return run
  }

  async appendEvent(runId, event) {
    await super.appendEvent(runId, event)
    await this.persist()
  }

  async recordPaymentAttempt(runId, attempt) {
    const result = await super.recordPaymentAttempt(runId, attempt)
    await this.persist()
    return result
  }

  async reconcilePendingPayments(probe, options) {
    const reconciled = await super.reconcilePendingPayments(probe, options)
    if (reconciled.length > 0) await this.persist()
    return reconciled
  }

  async completeRun(runId, result) {
    await super.completeRun(runId, result)
    await this.persist()
  }

  async failRun(runId, err) {
    await super.failRun(runId, err)
    await this.persist()
  }

  async recoverInterruptedRuns() {
    const recoveredIds = await super.recoverInterruptedRuns()
    if (recoveredIds.length > 0) {
      await this.persist()
    }
    return recoveredIds
  }
}

export async function createRunHistoryStore(config) {
  const storage = (config.runHistoryStorage || 'file').toLowerCase()
  // Only forward explicitly configured values so the store's own defaults stay
  // authoritative for anything unset (issue #138).
  const storeOptions = {
    idempotencyTtlMs: config.idempotencyTtlMs > 0 ? config.idempotencyTtlMs : undefined,
    maxActiveRuns: config.runHistoryMaxActiveRuns ?? undefined,
    maxTerminalEvents: config.runHistoryMaxTerminalEvents ?? undefined,
    maxTerminalEventBytes: config.runHistoryMaxTerminalEventBytes ?? undefined,
  }
  for (const [key, value] of Object.entries(storeOptions)) {
    if (value === undefined) delete storeOptions[key]
  }
  const store =
    storage === 'memory'
      ? new InMemoryRunHistoryStore(config.runHistoryMaxRuns, storeOptions)
      : new FileRunHistoryStore(config.runHistoryFile, config.runHistoryMaxRuns, storeOptions)

  await store.init()

  // Startup recovery (issue #139): any run still `status: 'running'` at this
  // point belongs to a process that no longer exists.
  const recoveredIds = await store.recoverInterruptedRuns()
  if (recoveredIds.length > 0) {
    console.warn(
      `  run history: recovered ${recoveredIds.length} interrupted run(s) left "running" by a previous restart: ${recoveredIds.join(', ')}`
    )
  }

  return store
}
