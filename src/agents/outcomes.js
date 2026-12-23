/**
 * Structured step and run outcomes (issue #134).
 *
 * Two independent questions are answered for every step:
 *
 * - `executionStatus`: did the agent produce a usable output?
 *     - `success`: it produced output
 *     - `failed`:  it was attempted (or could not be dispatched) and produced none
 *     - `skipped`: it was deliberately not run (e.g. the budget guardrail)
 * - `paymentStatus`: what happened to the money?
 *     - `settled`:       a charge was confirmed, even if execution then failed
 *     - `pending`:       a charge may have happened; reconciliation is required
 *     - `failed`:        a payment was attempted and is known not to have settled
 *     - `unpaid`:        the step ran but no payment was attempted
 *     - `not_attempted`: the step never reached the payment stage
 *
 * Neither is derived from the other: a failed step can be settled and a
 * successful step can be unpaid. The run outcome is derived from execution
 * statuses only.
 *
 * This module is pure and dependency-free. `public/assets/js/run-outcome.js`
 * mirrors the derivation rules for the dashboard; keep them in step.
 */

export const EXECUTION_STATUSES = Object.freeze(['success', 'failed', 'skipped'])
export const PAYMENT_STATUSES = Object.freeze([
  'settled',
  'pending',
  'failed',
  'unpaid',
  'not_attempted',
])
export const RUN_OUTCOMES = Object.freeze(['completed', 'partial', 'failed'])

/**
 * What a failed step contributes to the context of later steps.
 * `exclude` (default): nothing, so the last successful output stays in place.
 * `include`: a note naming the failed step and its error, explicitly labelled
 * as a failure. Must be opted into through the orchestration context.
 */
export const FAILED_OUTPUT_POLICIES = Object.freeze(['exclude', 'include'])
export const DEFAULT_FAILED_OUTPUT_POLICY = 'exclude'

/** Structured error attached to a failed step. */
export function stepError(code, message) {
  return { code: code || 'AGENT_EXECUTION_FAILED', message: message || 'unknown error' }
}

/**
 * Execution status of a step record. Records persisted before #134 have no
 * `executionStatus`, so their older markers are read instead.
 */
export function stepExecutionStatus(step) {
  if (EXECUTION_STATUSES.includes(step?.executionStatus)) return step.executionStatus
  if (step?.skipped) return 'skipped'
  if (!step || step.error || step.provenance?.source === 'error') return 'failed'
  return 'success'
}

/** Payment status of an agent call, independent of whether it executed. */
export function derivePaymentStatus({
  paymentSuccess = false,
  paymentReconciliationRequired = false,
  paymentAttempt = null,
  directPaymentOutcome = null,
} = {}) {
  if (paymentSuccess) return 'settled'
  if (paymentReconciliationRequired || directPaymentOutcome === 'unknown') return 'pending'
  if (paymentAttempt?.outcome === 'failed' || directPaymentOutcome) return 'failed'
  return 'unpaid'
}

/** Step counts per execution status. */
export function countSteps(results) {
  const counts = { total: 0, success: 0, failed: 0, skipped: 0 }
  for (const step of results || []) {
    counts.total += 1
    counts[stepExecutionStatus(step)] += 1
  }
  return counts
}

/**
 * Run outcome derived from its steps.
 * - `completed`: every step succeeded
 * - `partial`:   at least one step succeeded and at least one did not
 * - `failed`:    no step succeeded (all failed, all skipped, or no steps)
 */
export function deriveRunOutcome(results) {
  const { total, success } = countSteps(results)
  if (success === 0) return 'failed'
  return success === total ? 'completed' : 'partial'
}

/**
 * Context handed to the steps after `step`. Returns `previousContext`
 * unchanged unless the step succeeded or the policy admits failed output.
 */
export function nextStepContext(previousContext, step, policy = DEFAULT_FAILED_OUTPUT_POLICY) {
  const status = stepExecutionStatus(step)
  if (status === 'success') {
    if (!step.output) return previousContext
    return typeof step.output === 'string' ? step.output : JSON.stringify(step.output)
  }
  if (status === 'failed' && policy === 'include') {
    const note = `[FAILED STEP ${step.agentId}: ${step.error?.message || 'unknown error'}]`
    return previousContext ? `${previousContext}\n\n${note}` : note
  }
  return previousContext
}
