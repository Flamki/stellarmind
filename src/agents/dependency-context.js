/**
 * Deterministic dependency context assembly for orchestration steps (Issue #147).
 *
 * `orchestrator.js` used to overwrite a single `accumulatedContext` string with
 * each step's output and truncate it to 3,000 characters, so a later summary or
 * analysis step saw only the most recent findings. This module assembles context
 * from the outputs of the step IDs explicitly declared in `dependsOn`, in
 * declaration order, using a documented character budget.
 *
 * Size budget (`CONTEXT_CHAR_BUDGET = 3000`):
 *  - `CONTEXT_NOTICE_RESERVE` chars (or 40% for smaller budgets) are reserved
 *    for a deterministic notice naming every omitted, truncated, or excluded
 *    dependency.
 *  - The remainder is shared evenly across the included sections in declared
 *    order; unused share rolls forward to later sections.
 *  - Any section that does not fit is omitted explicitly, and any output longer
 *    than its share is truncated explicitly — never silently.
 *
 * Failure contract (aligned with Issue #134):
 *  - Failed or skipped dependencies never contribute their `Error: ...` output
 *    as context. Their placeholder section names the step and status only.
 *  - The caller applies the step's `onDependencyFailure` policy ('skip' or
 *    'continue') before deciding whether to run the dependent step at all.
 *
 * Dependency-free (no SDK, network, or config imports) so the contract can be
 * unit-tested deterministically in isolation.
 */

export const CONTEXT_CHAR_BUDGET = 3000
export const CONTEXT_NOTICE_RESERVE = 240

/**
 * Classify a recorded step result into a structured execution outcome.
 * @param {object|null|undefined} result
 * @returns {'missing' | 'skipped' | 'failed' | 'completed'}
 */
export function classifyStepOutcome(result) {
  if (!result) return 'missing'
  if (
    result.executionStatus === 'skipped' ||
    result.skipped === true ||
    result.status === 'skipped'
  ) {
    return 'skipped'
  }
  if (
    result.executionStatus === 'failed' ||
    result.status === 'failed' ||
    Boolean(result.error) ||
    result.provenance?.source === 'error' ||
    (typeof result.output === 'string' && result.output.startsWith('Error: '))
  ) {
    return 'failed'
  }
  return 'completed'
}

/**
 * Find declared dependencies whose outcome is not `completed`.
 * @param {string[]} dependsOn
 * @param {Map<string, object>|Record<string, object>} outputsByStepId
 * @returns {Array<{ stepId: string, status: string }>}
 */
export function failedDependenciesFor(dependsOn, outputsByStepId) {
  const failed = []
  for (const stepId of dependsOn || []) {
    const result = getStepResult(outputsByStepId, stepId)
    const status = classifyStepOutcome(result)
    if (status !== 'completed') failed.push({ stepId, status })
  }
  return failed
}

function getStepResult(outputsByStepId, stepId) {
  return outputsByStepId instanceof Map ? outputsByStepId.get(stepId) : outputsByStepId?.[stepId]
}

/**
 * Assemble deterministic context from declared dependency outputs.
 *
 * @param {object} options
 * @param {string[]} [options.dependsOn] - earlier step IDs, in declaration order
 * @param {Map<string, object>|Record<string, object>} [options.outputsByStepId]
 * @param {number} [options.budget=CONTEXT_CHAR_BUDGET]
 * @returns {{
 *   text: string,
 *   meta: {
 *     budget: number,
 *     used: number,
 *     dependsOn: string[],
 *     included: string[],
 *     omitted: Array<{ stepId: string, reason: string }>,
 *     truncated: Array<{ stepId: string, originalLength: number, includedLength: number }>,
 *     failed: Array<{ stepId: string, status: string, reason: string|null }>,
 *     hasSignals: boolean,
 *   },
 * }}
 */
export function assembleDependencyContext(options = {}) {
  const { dependsOn = [], outputsByStepId = new Map(), budget = CONTEXT_CHAR_BUDGET } = options
  const uniqueDeps = [...new Set(dependsOn || [])]
  const meta = {
    budget,
    used: 0,
    dependsOn: uniqueDeps,
    included: [],
    omitted: [],
    truncated: [],
    failed: [],
    hasSignals: false,
  }

  if (uniqueDeps.length === 0 || budget <= 0) {
    if (uniqueDeps.length > 0) {
      meta.omitted = uniqueDeps.map((stepId) => ({ stepId, reason: 'context_budget_exceeded' }))
      meta.hasSignals = true
    }
    return { text: '', meta }
  }

  const candidates = []
  for (const stepId of uniqueDeps) {
    const result = getStepResult(outputsByStepId, stepId)
    const status = classifyStepOutcome(result)
    if (status === 'missing') {
      meta.omitted.push({ stepId, reason: 'missing_output' })
      continue
    }

    const agentLabel = result.agentId || 'agent'
    if (status !== 'completed') {
      meta.failed.push({
        stepId,
        status,
        reason: result.reason || result.error || null,
      })
      candidates.push({
        stepId,
        header: `--- Dependency ${stepId} (${agentLabel}): ${status} ---\n`,
        content: 'Output excluded (dependency did not complete).',
      })
      continue
    }

    const rawOutput = result.output
    const content = typeof rawOutput === 'string' ? rawOutput : JSON.stringify(rawOutput ?? '')
    candidates.push({
      stepId,
      header: `--- Dependency ${stepId} (${agentLabel}) ---\n`,
      content,
    })
  }

  function buildNotice() {
    const signals = []
    if (meta.omitted.length > 0) {
      signals.push(`omitted: ${meta.omitted.map((o) => `${o.stepId} (${o.reason})`).join(', ')}`)
    }
    if (meta.truncated.length > 0) {
      const truncatedList = meta.truncated
        .map((t) => `${t.stepId} (${t.includedLength}/${t.originalLength} chars)`)
        .join(', ')
      signals.push(`truncated: ${truncatedList}`)
    }
    if (meta.failed.length > 0) {
      const failedList = meta.failed
        .map((f) => `${f.stepId} (${f.status}; output excluded)`)
        .join(', ')
      signals.push(`failed dependencies: ${failedList}`)
    }
    return signals.length > 0 ? `\n[dependency budget ${budget} chars: ${signals.join('; ')}]` : ''
  }

  const noticeReserve = Math.min(CONTEXT_NOTICE_RESERVE, Math.floor(budget * 0.4))
  const available = budget - noticeReserve
  const sections = []
  let used = 0

  for (let i = 0; i < candidates.length; i++) {
    const candidate = candidates[i]
    const share = Math.floor((available - used) / (candidates.length - i))
    if (share < candidate.header.length + 1) {
      meta.omitted.push({ stepId: candidate.stepId, reason: 'context_budget_exceeded' })
      continue
    }

    const room = share - candidate.header.length
    let includedContent = candidate.content
    if (candidate.content.length > room) {
      includedContent = candidate.content.slice(0, room)
      meta.truncated.push({
        stepId: candidate.stepId,
        originalLength: candidate.content.length,
        includedLength: includedContent.length,
      })
    }

    sections.push({
      stepId: candidate.stepId,
      header: candidate.header,
      content: candidate.content,
      text: `${candidate.header}${includedContent}`,
    })
    used += candidate.header.length + includedContent.length + 1
    meta.included.push(candidate.stepId)
  }

  let text = sections.map((s) => s.text).join('\n')
  let notice = buildNotice()

  // Guarantee the full notice fits inside the budget. If sections consume too
  // much, shrink the trailing section deterministically and record the extra
  // truncation rather than cutting silently.
  while (notice && text.length + notice.length > budget && sections.length > 0) {
    const last = sections[sections.length - 1]
    const overflow = text.length + notice.length - budget
    const currentContentLen = last.text.length - last.header.length
    const nextContentLen = Math.max(0, currentContentLen - overflow)
    if (nextContentLen === currentContentLen) break

    const record = meta.truncated.find((t) => t.stepId === last.stepId)
    if (record) record.includedLength = nextContentLen
    else {
      meta.truncated.push({
        stepId: last.stepId,
        originalLength: last.content.length,
        includedLength: nextContentLen,
      })
    }
    last.text = last.header + last.content.slice(0, nextContentLen)
    text = sections.map((s) => s.text).join('\n')
    notice = buildNotice()
  }

  if (notice && text.length + notice.length <= budget) text += notice
  else if (notice) {
    const room = Math.max(0, budget - text.length)
    text = text.slice(0, room) + notice.slice(0, Math.max(0, budget - room))
  }
  if (text.length > budget) text = text.slice(0, budget)

  meta.used = text.length
  meta.hasSignals = meta.omitted.length > 0 || meta.truncated.length > 0 || meta.failed.length > 0
  return { text, meta }
}
