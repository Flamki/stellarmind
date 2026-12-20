/**
 * Step and run outcome labels (issue #134).
 *
 * A classic script that defines `RunOutcome` on the global object, shared by
 * the page and the modular scripts, and loadable by tests/step-outcomes.test.js.
 * It mirrors the derivation rules of src/agents/outcomes.js so the dashboard
 * never labels a run with no successful step as complete.
 */
;(function (root) {
  const EXECUTION_STATUSES = ['success', 'failed', 'skipped']

  const VIEWS = {
    completed: {
      label: 'Complete',
      tone: 'green',
      icon: '🏁',
      feedClass: 'ok',
      statusLine: 'Execution complete. Final answer and per-agent outputs are shown below.',
      liveLine: 'Final answer generated',
    },
    partial: {
      label: 'Partial',
      tone: 'amber',
      icon: '⚠️',
      feedClass: 'bgt',
      statusLine:
        'Run partially completed. Some steps failed or were skipped; the available outputs are shown below.',
      liveLine: 'Partial answer generated',
    },
    failed: {
      label: 'Failed',
      tone: 'red',
      icon: '❌',
      feedClass: 'bgt',
      statusLine: 'Run failed. No agent step completed successfully; see the details below.',
      liveLine: 'Run failed: no successful steps',
    },
  }

  const PAYMENT_LABELS = {
    settled: 'payment settled',
    pending: 'payment pending reconciliation',
    failed: 'payment failed',
    unpaid: 'unpaid',
    not_attempted: 'no payment attempted',
  }

  function escapeHtml(value) {
    return String(value ?? '')
      .replaceAll('&', '&amp;')
      .replaceAll('<', '&lt;')
      .replaceAll('>', '&gt;')
      .replaceAll('"', '&quot;')
      .replaceAll("'", '&#39;')
  }

  /** Steps saved before #134 have no `executionStatus`; read older markers. */
  function stepStatus(step) {
    if (EXECUTION_STATUSES.includes(step?.executionStatus)) return step.executionStatus
    if (step?.skipped) return 'skipped'
    if (!step || step.error || step.provenance?.source === 'error') return 'failed'
    return 'success'
  }

  function countSteps(results) {
    const counts = { total: 0, success: 0, failed: 0, skipped: 0 }
    for (const step of results || []) {
      counts.total += 1
      counts[stepStatus(step)] += 1
    }
    return counts
  }

  function runOutcome(run) {
    if (VIEWS[run?.outcome]) return run.outcome
    const { total, success } = countSteps(run?.results)
    if (success === 0) return 'failed'
    return success === total ? 'completed' : 'partial'
  }

  function view(outcome) {
    return VIEWS[outcome] || VIEWS.failed
  }

  /** Text and class of a run-history badge: the outcome once a run finished. */
  function historyStatus(run) {
    const status = run?.status || 'unknown'
    if (status !== 'completed') return status
    if (VIEWS[run.outcome]) return run.outcome
    return run.results?.length ? runOutcome(run) : status
  }

  function errorMessage(error) {
    return (typeof error === 'string' ? error : error?.message) || 'unknown error'
  }

  /** Output of the best successful step, or `null` when nothing succeeded. */
  function preferredOutput(results) {
    const successful = (results || []).filter((step) => stepStatus(step) === 'success')
    const preferred =
      successful.find((step) => step.agentId === 'summary-bot') ||
      successful.find((step) => step.agentId === 'analyst-bot') ||
      successful[0]
    return preferred?.output || null
  }

  function finalAnswerFallback(outcome) {
    return outcome === 'failed'
      ? 'No final answer: no agent step completed successfully.'
      : 'No final answer returned.'
  }

  /** Plain-text block for one step. `heading` is used for successful steps. */
  function stepDetails(step, heading, settlementLabel) {
    const status = stepStatus(step)
    if (status === 'skipped') return `\n[SKIPPED] ${step.agentId}: ${step.reason}\n`
    if (status === 'failed') {
      const name = step.agentName || step.agentId
      const payment = PAYMENT_LABELS[step.paymentStatus]
      const settled = step.paymentStatus === 'settled' ? ` ${settlementLabel}` : ''
      return `\n[FAILED] ${name}: ${errorMessage(step.error || step.provenance)}${
        payment ? ` (${payment}${settled})` : ''
      }\n`
    }
    return `\n--- ${heading} ---\n${step.output}\n`
  }

  /** "2/3 agents succeeded · 1 failed" */
  function countsLabel(counts) {
    const parts = [`${counts.success}/${counts.total} agents succeeded`]
    if (counts.failed) parts.push(`${counts.failed} failed`)
    if (counts.skipped) parts.push(`${counts.skipped} skipped`)
    return parts.join(' · ')
  }

  /** Feed entry for a failed `agent_response`, HTML-escaped; `null` otherwise. */
  function failedStepFeed(ev) {
    if (stepStatus(ev) !== 'failed') return null
    const payment = PAYMENT_LABELS[ev.paymentStatus]
    return {
      icon: '❌',
      feedClass: 'bgt',
      label: `${escapeHtml(ev.agent || ev.agentId)} failed`,
      detail: escapeHtml(
        `${errorMessage(ev.error).substring(0, 60)}${payment ? ` | ${payment}` : ''}`
      ),
    }
  }

  root.RunOutcome = {
    stepStatus,
    countSteps,
    runOutcome,
    view,
    historyStatus,
    errorMessage,
    preferredOutput,
    finalAnswerFallback,
    stepDetails,
    countsLabel,
    failedStepFeed,
  }
})(globalThis)
