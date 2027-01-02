/**
 * Plan Validator — enforces a strict contract on model-generated orchestration
 * plans before any agent or payment call is made (Issues #145, #147).
 *
 * A valid plan looks like:
 *   {
 *     plan: string,
 *     subtasks: [{
 *       stepId?: string,
 *       agentId: string,
 *       input: string,
 *       dependsOn?: string[],
 *       onDependencyFailure?: 'skip' | 'continue',
 *     }, ...]
 *   }
 *
 * Only known agent IDs (from the registry), bounded input strings, and an
 * array of subtasks within the size limit are accepted. Any model-supplied
 * `cost` field is dropped entirely — pricing always comes from the registry
 * via agentCost(), never from the plan itself.
 *
 * Dependency references (#147):
 *  - `stepId` is stable and unique; generated as `step-<index>` when omitted.
 *  - `dependsOn` lists earlier step IDs whose outputs feed this step's context.
 *    When omitted, a step implicitly depends on the immediately preceding step,
 *    preserving the sequential context relay of earlier plans.
 *  - Unknown, forward, self, or cyclic references are rejected before execution.
 *  - `onDependencyFailure` is an explicit policy ('skip' by default, or
 *    'continue'); see docs/architecture.md for the runtime contract.
 */
import { getAgentById } from './registry.js'
import { selectFallbackSubtasks } from './fallback-plan.js'

export const MAX_SUBTASKS = 6
export const MAX_INPUT_LENGTH = 4000
export const MAX_DEPENDENCIES = 6
export const STEP_ID_PATTERN = /^[A-Za-z0-9_-]{1,64}$/
export const DEPENDENCY_FAILURE_POLICIES = ['skip', 'continue']
export const DEFAULT_DEPENDENCY_FAILURE_POLICY = 'skip'

function isValidStepId(value) {
  return typeof value === 'string' && STEP_ID_PATTERN.test(value)
}

/** Detect cycles in the declared dependency graph (including self edges). */
function hasCycle(dependsOnByStepId) {
  const visiting = new Set()
  const visited = new Set()

  function visit(stepId) {
    if (visiting.has(stepId)) return true
    if (visited.has(stepId)) return false
    visiting.add(stepId)
    for (const dep of dependsOnByStepId[stepId] || []) {
      if (dependsOnByStepId[dep] && visit(dep)) return true
    }
    visiting.delete(stepId)
    visited.add(stepId)
    return false
  }

  return Object.keys(dependsOnByStepId).some(visit)
}

/**
 * Validates a raw parsed plan object and returns a normalized, safe plan.
 * @param {*} rawPlan - parsed JSON (or fallback-built) plan
 * @param {{ allowUnknownAgents?: boolean }} [options] - internal callers may
 *   pass `allowUnknownAgents` so an unknown agent becomes a failed step with
 *   `AGENT_NOT_FOUND` at execution time instead of rejecting the whole plan
 * @returns {{ valid: true, plan: { plan: string, subtasks: Array } } | { valid: false, reason: string }}
 */
export function validatePlan(rawPlan, options = {}) {
  if (!rawPlan || typeof rawPlan !== 'object' || Array.isArray(rawPlan)) {
    return { valid: false, reason: 'plan_not_object' }
  }

  if (!Array.isArray(rawPlan.subtasks)) {
    return { valid: false, reason: 'subtasks_not_array' }
  }

  if (rawPlan.subtasks.length === 0) {
    return { valid: false, reason: 'subtasks_empty' }
  }

  if (rawPlan.subtasks.length > MAX_SUBTASKS) {
    return { valid: false, reason: 'too_many_subtasks' }
  }

  // First pass: validate step contents and resolve stable, unique step IDs.
  const usedStepIds = new Set()
  const explicitIds = new Set()
  for (let i = 0; i < rawPlan.subtasks.length; i++) {
    const raw = rawPlan.subtasks[i]

    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
      return { valid: false, reason: `subtask_${i}_not_object` }
    }

    if (
      typeof raw.agentId !== 'string' ||
      (!options.allowUnknownAgents && !getAgentById(raw.agentId))
    ) {
      return { valid: false, reason: `subtask_${i}_unknown_agent` }
    }

    if (typeof raw.input !== 'string' || raw.input.length === 0) {
      return { valid: false, reason: `subtask_${i}_invalid_input` }
    }

    if (raw.input.length > MAX_INPUT_LENGTH) {
      return { valid: false, reason: `subtask_${i}_input_too_long` }
    }

    if (raw.stepId !== undefined) {
      if (!isValidStepId(raw.stepId)) {
        return { valid: false, reason: `subtask_${i}_invalid_step_id` }
      }
      if (explicitIds.has(raw.stepId)) {
        return { valid: false, reason: `subtask_${i}_duplicate_step_id:${raw.stepId}` }
      }
      explicitIds.add(raw.stepId)
      usedStepIds.add(raw.stepId)
    }
  }

  // Generate missing step IDs deterministically without colliding with
  // explicitly declared IDs.
  const stepIds = rawPlan.subtasks.map((raw, i) => {
    if (raw.stepId !== undefined) return raw.stepId
    let candidate = `step-${i}`
    let suffix = 1
    while (usedStepIds.has(candidate)) {
      candidate = `step-${i}-${suffix}`
      suffix += 1
    }
    usedStepIds.add(candidate)
    return candidate
  })

  const indexByStepId = new Map(stepIds.map((id, i) => [id, i]))

  // Second pass: validate explicit dependency references and failure policies.
  const dependsOnByStepId = Object.create(null)
  const steps = []
  for (let i = 0; i < rawPlan.subtasks.length; i++) {
    const raw = rawPlan.subtasks[i]
    const stepId = stepIds[i]

    let declaredDeps
    const implicitDependencies =
      raw.implicitDependencies === true || raw.dependsOn === undefined || raw.dependsOn === null
    if (raw.dependsOn === undefined || raw.dependsOn === null) {
      // Implicit sequential relay: every step after the first reads the
      // immediately preceding step's output unless declared otherwise.
      declaredDeps = i > 0 ? [stepIds[i - 1]] : []
    } else {
      if (!Array.isArray(raw.dependsOn)) {
        return { valid: false, reason: `subtask_${i}_depends_on_not_array` }
      }
      if (raw.dependsOn.length > MAX_DEPENDENCIES) {
        return { valid: false, reason: `subtask_${i}_too_many_dependencies` }
      }
      for (const dep of raw.dependsOn) {
        if (!isValidStepId(dep)) {
          return { valid: false, reason: `subtask_${i}_invalid_depends_on` }
        }
        if (!indexByStepId.has(dep)) {
          return { valid: false, reason: `subtask_${i}_unknown_dependency:${dep}` }
        }
      }
      // Deterministic order, with repeated references collapsed.
      declaredDeps = [...new Set(raw.dependsOn)]
    }

    const policy = raw.onDependencyFailure ?? DEFAULT_DEPENDENCY_FAILURE_POLICY
    if (!DEPENDENCY_FAILURE_POLICIES.includes(policy)) {
      return { valid: false, reason: `subtask_${i}_invalid_dependency_policy` }
    }

    dependsOnByStepId[stepId] = declaredDeps
    // Model-supplied `cost` is intentionally dropped here. Payment always
    // resolves from the registry via agentCost(agent) in orchestrator.js.
    steps.push({
      stepId,
      agentId: raw.agentId,
      input: raw.input,
      dependsOn: declaredDeps,
      onDependencyFailure: policy,
      // Preserved across re-validation (e.g. plan preview -> execute) so
      // omitted dependencies keep the sequential #134 relay behavior.
      ...(implicitDependencies ? { implicitDependencies: true } : {}),
    })
  }

  if (hasCycle(dependsOnByStepId)) {
    return { valid: false, reason: 'cyclic_dependency' }
  }

  // Execution is sequential for this increment: only strictly earlier step
  // IDs can be referenced (forward and self references are rejected here).
  for (let i = 0; i < steps.length; i++) {
    for (const dep of steps[i].dependsOn) {
      const depIndex = indexByStepId.get(dep)
      if (depIndex >= i) {
        return { valid: false, reason: `subtask_${i}_forward_dependency:${dep}` }
      }
    }
  }

  return {
    valid: true,
    plan: {
      plan: typeof rawPlan.plan === 'string' ? rawPlan.plan : '',
      subtasks: steps,
    },
  }
}

/**
 * Builds a bounded, budget-aware fallback plan using only known agents.
 * Used when the model's plan is missing, malformed, or fails validatePlan().
 * Routed back through validatePlan() so the fallback carries the same
 * stable step IDs, dependency contract, and guarantees as a model plan.
 * @param {string} task
 * @param {number} budget
 * @returns {{ plan: string, subtasks: Array }}
 */
export function buildFallbackPlan(task, budget) {
  const subtasks = selectFallbackSubtasks(task, budget)

  const built = {
    plan: `Multi-agent workflow: ${subtasks.map((s) => s.agentId).join(' → ')} (${subtasks.length} agents, ${budget} USDC budget)`,
    subtasks,
  }

  const result = validatePlan(built)
  return result.valid ? result.plan : { plan: built.plan, subtasks: [] }
}
