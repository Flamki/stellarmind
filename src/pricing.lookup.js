/**
 * Agent Price Lookup
 *
 * Maps each agent ID to the price configured for it in the pricing
 * configuration, so the agent registry, cost estimates and fallback planning
 * read the same price the x402 paywall quotes.
 *
 * The pricing configuration is keyed by endpoint ('GET /api/premium/research')
 * and carries prices as '$X.XX'. Budget arithmetic works on plain decimal
 * amounts in a named asset, so each entry here exposes both forms.
 *
 * This module has no dependencies, so it can be checked in isolation.
 */

/** Asset the configured '$X.XX' prices are charged in. */
export const AGENT_PRICE_CURRENCY = 'USDC'

const PRICE_PATTERN = /^\$(\d+(?:\.\d+)?)$/

/**
 * Raised when the agent registry and the pricing configuration do not describe
 * exactly one price per agent.
 */
export class AgentPriceMappingError extends Error {
  /**
   * @param {string[]} errors - One message per mapping problem
   */
  constructor(errors) {
    super(
      `Agent price mapping is invalid:\n${errors.map((e, i) => `  ${i + 1}. ${e}`).join('\n')}\n` +
        'Every agent in src/agents/registry.js needs exactly one endpoint entry in src/pricing.config.js.'
    )
    this.name = 'AgentPriceMappingError'
    this.code = 'AGENT_PRICE_MAPPING_INVALID'
    this.errors = errors
  }
}

/**
 * Group the configured endpoint entries by the agent they price.
 * @param {Object} pricingConfig - Pricing configuration (`endpoints`)
 * @returns {Map<string, Array<{ endpoint: string, price: * }>>}
 */
function entriesByAgent(pricingConfig) {
  const byAgent = new Map()
  for (const [endpoint, info] of Object.entries(pricingConfig?.endpoints || {})) {
    const agentId = info?.agent
    if (typeof agentId !== 'string' || agentId === '') continue
    if (!byAgent.has(agentId)) byAgent.set(agentId, [])
    byAgent.get(agentId).push({ endpoint, price: info.price })
  }
  return byAgent
}

/**
 * Check that every agent has exactly one usable price and that every priced
 * agent exists.
 *
 * Reports:
 * - an agent ID listed more than once
 * - an agent with no entry in the pricing configuration
 * - an agent priced by more than one endpoint entry (which price applies is
 *   ambiguous)
 * - a price that is not in '$X.XX' form
 * - a pricing entry for an agent that is not registered
 *
 * @param {Object} pricingConfig - Pricing configuration (`endpoints`)
 * @param {string[]} agentIds - IDs of the registered agents
 * @returns {{ valid: boolean, errors: string[] }}
 */
export function validateAgentPriceMappings(pricingConfig, agentIds) {
  const errors = []
  const byAgent = entriesByAgent(pricingConfig)
  const seen = new Set()

  for (const agentId of agentIds) {
    if (seen.has(agentId)) {
      errors.push(`Agent '${agentId}' is registered more than once`)
      continue
    }
    seen.add(agentId)

    const entries = byAgent.get(agentId) || []
    if (entries.length === 0) {
      errors.push(`Agent '${agentId}' has no price in the pricing configuration`)
    } else if (entries.length > 1) {
      const where = entries.map((e) => `'${e.endpoint}' (${e.price})`).join(', ')
      errors.push(`Agent '${agentId}' is priced by more than one endpoint: ${where}`)
    } else if (typeof entries[0].price !== 'string' || !PRICE_PATTERN.test(entries[0].price)) {
      errors.push(
        `Agent '${agentId}' has an invalid price '${entries[0].price}' at '${entries[0].endpoint}' (expected '$X.XX')`
      )
    }
  }

  for (const [agentId, entries] of byAgent) {
    if (!seen.has(agentId)) {
      errors.push(
        `Pricing entry '${entries[0].endpoint}' is for agent '${agentId}', which is not registered`
      )
    }
  }

  return { valid: errors.length === 0, errors }
}

/**
 * Build the agent price lookup for a set of registered agents.
 *
 * @param {Object} pricingConfig - Pricing configuration (`endpoints`)
 * @param {string[]} agentIds - IDs of the registered agents
 * @returns {Map<string, { agentId: string, endpoint: string, price: string, amount: string, currency: string }>}
 *   Keyed by agent ID. `price` is the configured '$X.XX' string, `amount` the
 *   same value as a plain decimal string in `currency`.
 * @throws {AgentPriceMappingError} If any agent is missing a price, or a
 *   mapping is duplicated or otherwise ambiguous
 */
export function createAgentPriceLookup(pricingConfig, agentIds) {
  const validation = validateAgentPriceMappings(pricingConfig, agentIds)
  if (!validation.valid) {
    throw new AgentPriceMappingError(validation.errors)
  }

  const lookup = new Map()
  for (const [agentId, [{ endpoint, price }]] of entriesByAgent(pricingConfig)) {
    lookup.set(
      agentId,
      Object.freeze({
        agentId,
        endpoint,
        price,
        amount: price.match(PRICE_PATTERN)[1],
        currency: AGENT_PRICE_CURRENCY,
      })
    )
  }
  return lookup
}
