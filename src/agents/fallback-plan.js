/**
 * Fallback plan selection — the deterministic plan used when the planning
 * model is unavailable or returns a plan that cannot be used.
 *
 * Agents are tried in a fixed order and added while they still fit in the
 * budget. Each step is priced from the agent registry (which reads the pricing
 * configuration) and compared in exact asset amounts, so a configured price
 * change moves the selection boundary with it.
 */
import { getAgentById } from './registry.js'
import { AssetAmount, DEFAULT_ASSET, agentCost } from './budget.js'

const FALLBACK_STEPS = [
  { agentId: 'research-bot', input: (task) => task },
  { agentId: 'summary-bot', input: (task) => `Summarize findings about: ${task}` },
  { agentId: 'analyst-bot', input: (task) => task },
  { agentId: 'code-bot', input: (task) => `Write an implementation related to: ${task}` },
]

/**
 * Select the fallback subtasks that fit within a budget.
 *
 * A step whose price exactly equals the remaining budget is selected; one
 * base unit less and it is left out. Later, cheaper steps are still considered
 * after a step that did not fit.
 *
 * @param {string} task
 * @param {AssetAmount|number|string} budget - Budget in USDC
 * @param {(agentId: string) => Object|undefined} [getAgent] - Agent resolver
 *   (defaults to the production registry)
 * @returns {Array<{ agentId: string, input: string, cost: string }>}
 */
export function selectFallbackSubtasks(task, budget, getAgent = getAgentById) {
  const subtasks = []
  let remaining = AssetAmount.from(budget, DEFAULT_ASSET)

  for (const step of FALLBACK_STEPS) {
    const agent = getAgent(step.agentId)
    const cost = agentCost(agent)
    // agentCost returns NaN for an unknown agent or an unusable price.
    if (!(cost instanceof AssetAmount)) continue

    if (remaining.isGreaterThanOrEqualTo(cost)) {
      subtasks.push({ agentId: agent.id, input: step.input(task), cost: agent.price })
      remaining = remaining.minus(cost)
    }
  }

  return subtasks
}
