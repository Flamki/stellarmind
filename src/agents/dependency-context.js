/**
 * Explicit dependency context assembly and failure-policy evaluation
 * for sequential multi-step orchestration (Issue #147).
 */

export const DEFAULT_CONTEXT_BUDGET = 3000
const TRUNCATION_MARKER = '\n...[truncated]'

/**
 * Evaluates whether a subtask should run or be skipped based on the outcomes
 * of its declared dependencies and its `onDependencyFailure` policy.
 *
 * @param {{ dependsOn?: string[], onDependencyFailure?: 'skip' | 'continue' }} subtask
 * @param {Map<string, 'completed' | 'failed' | 'skipped'>} stepOutcomesById
 * @returns {{ action: 'run' | 'skip', failedDependencies: string[] }}
 */
export function evaluateDependencies(subtask, stepOutcomesById) {
  const deps = Array.isArray(subtask.dependsOn) ? subtask.dependsOn : []
  const failedDependencies = []

  for (const depId of deps) {
    const outcome = stepOutcomesById.get(depId)
    if (outcome !== 'completed') {
      failedDependencies.push(depId)
    }
  }

  if (failedDependencies.length === 0) {
    return { action: 'run', failedDependencies: [] }
  }

  const policy = subtask.onDependencyFailure === 'continue' ? 'continue' : 'skip'
  return {
    action: policy === 'continue' ? 'run' : 'skip',
    failedDependencies,
  }
}

/**
 * Deterministically assembles prompt context from explicit dependency outputs
 * within a documented character budget, signaling any truncated or omitted steps.
 *
 * @param {{ stepId?: string, dependsOn?: string[] }} subtask
 * @param {Map<string, string>} stepOutputsById
 * @param {object} [options]
 * @param {Map<string, 'completed' | 'failed' | 'skipped'>} [options.stepOutcomesById]
 * @param {string} [options.legacyContext]
 * @param {number} [options.budget]
 * @returns {{
 *   context: string,
 *   truncated: boolean,
 *   omittedSteps: string[],
 *   includedSteps: string[],
 *   totalChars: number,
 *   budget: number,
 * }}
 */
export function assembleDependencyContext(subtask, stepOutputsById, options = {}) {
  const budget =
    typeof options.budget === 'number' && Number.isFinite(options.budget) && options.budget > 0
      ? Math.floor(options.budget)
      : DEFAULT_CONTEXT_BUDGET

  const deps = Array.isArray(subtask.dependsOn) ? subtask.dependsOn : []

  if (deps.length === 0) {
    const legacy = typeof options.legacyContext === 'string' ? options.legacyContext : ''
    if (!legacy) {
      return {
        context: '',
        truncated: false,
        omittedSteps: [],
        includedSteps: [],
        totalChars: 0,
        budget,
      }
    }
    if (legacy.length <= budget) {
      return {
        context: legacy,
        truncated: false,
        omittedSteps: [],
        includedSteps: [],
        totalChars: legacy.length,
        budget,
      }
    }
    const sliceLen = Math.max(0, budget - TRUNCATION_MARKER.length)
    const clipped = legacy.slice(0, sliceLen) + TRUNCATION_MARKER.slice(0, budget - sliceLen)
    return {
      context: clipped,
      truncated: true,
      omittedSteps: [],
      includedSteps: [],
      totalChars: clipped.length,
      budget,
    }
  }

  const outcomes = options.stepOutcomesById
  const separator = '\n\n'
  const availableForSections = Math.max(0, budget - separator.length * Math.max(0, deps.length - 1))
  const perDepBase = Math.floor(availableForSections / deps.length)

  const sections = []
  const includedSteps = []
  const omittedSteps = []
  let truncated = false
  let remainingBudget = budget

  for (let i = 0; i < deps.length; i++) {
    const depId = deps[i]
    const outcome = outcomes?.get(depId)
    const rawOutput = stepOutputsById.get(depId)
    const header =
      outcome && outcome !== 'completed' ? `[${depId} (${outcome})]:\n` : `[${depId}]:\n`
    const body =
      typeof rawOutput === 'string' && rawOutput.length > 0
        ? rawOutput
        : outcome && outcome !== 'completed'
          ? `(dependency ${outcome}; no output)`
          : '(no output)'

    const fullSection = `${header}${body}`
    const sepCost = sections.length > 0 ? separator.length : 0
    const remainingDeps = deps.length - i
    const fairCap = Math.max(perDepBase, Math.floor((remainingBudget - sepCost) / remainingDeps))
    const maxForThis = Math.min(remainingBudget - sepCost, fairCap)

    if (maxForThis <= header.length) {
      truncated = true
      omittedSteps.push(depId)
      continue
    }

    let chosen = fullSection
    if (fullSection.length > maxForThis) {
      truncated = true
      const bodySpace = maxForThis - header.length
      if (bodySpace > TRUNCATION_MARKER.length) {
        chosen = header + body.slice(0, bodySpace - TRUNCATION_MARKER.length) + TRUNCATION_MARKER
      } else {
        chosen = fullSection.slice(0, maxForThis)
      }
    }

    sections.push(chosen)
    includedSteps.push(depId)
    remainingBudget -= sepCost + chosen.length
  }

  const context = sections.join(separator)
  return {
    context,
    truncated,
    omittedSteps,
    includedSteps,
    totalChars: context.length,
    budget,
  }
}
