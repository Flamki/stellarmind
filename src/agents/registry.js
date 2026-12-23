/**
 * Agent Registry — Marketplace service catalog
 * Each agent is a Claude-powered AI service with its own capability and pricing
 */
import { MODEL_LABELS } from './services.js'
import { AssetAmount, DEFAULT_ASSET } from './amount.js'
import { pricingConfig } from '../pricing.config.js'
import { createAgentPriceLookup } from '../pricing.lookup.js'

// Agent metadata only. Prices are not written here: they come from the pricing
// configuration through the agent price lookup, so the catalog, cost estimates
// and budget planning always match what the x402 paywall charges.
const AGENT_DEFINITIONS = [
  {
    id: 'research-bot',
    name: '🔬 Research Agent',
    endpoint: '/api/research',
    model: MODEL_LABELS.research,
    capability: 'Deep web research and fact-finding on any topic',
    description:
      'Uses Claude Haiku for fast, accurate research synthesis. Returns well-sourced analysis.',
    status: 'online',
  },
  {
    id: 'summary-bot',
    name: '📝 Summary Agent',
    endpoint: '/api/summarize',
    model: MODEL_LABELS.summary,
    capability: 'Text summarization and key insight extraction',
    description: 'Condenses long texts into concise, actionable summaries powered by Claude Haiku.',
    status: 'online',
  },
  {
    id: 'analyst-bot',
    name: '📊 Analysis Agent',
    endpoint: '/api/analyze',
    model: MODEL_LABELS.analysis,
    capability: 'Deep strategic analysis with structured insights',
    description:
      'Uses Claude Sonnet for premium-tier analysis with automatic Haiku fallback when needed.',
    status: 'online',
  },
  {
    id: 'code-bot',
    name: '💻 Code Agent',
    endpoint: '/api/code',
    model: MODEL_LABELS.code,
    capability: 'Code generation, review, and debugging',
    description: 'Generates, reviews, and debugs code across multiple languages.',
    status: 'online',
  },
]

/**
 * Build an agent registry priced from a pricing configuration.
 *
 * Fails when an agent has no price, or when a price mapping is duplicated or
 * otherwise ambiguous, so a broken mapping stops the process at startup
 * instead of producing wrong quotes later.
 *
 * @param {Object} [config] - Pricing configuration (defaults to the production one)
 * @returns {{ agents: Object[], discoverAgents: Function, getAgentById: Function, estimateCost: Function }}
 * @throws {import('../pricing.lookup.js').AgentPriceMappingError}
 */
export function createAgentRegistry(config = pricingConfig) {
  const prices = createAgentPriceLookup(
    config,
    AGENT_DEFINITIONS.map((definition) => definition.id)
  )

  const agents = AGENT_DEFINITIONS.map(({ id, name, endpoint, ...rest }) => {
    const { amount, currency } = prices.get(id)
    return { id, name, endpoint, price: amount, currency, ...rest }
  })

  /**
   * Discover agents by capability keyword
   */
  function discoverAgents(query) {
    const q = query.toLowerCase()
    return agents.filter(
      (a) =>
        a.capability.toLowerCase().includes(q) ||
        a.name.toLowerCase().includes(q) ||
        a.id.includes(q)
    )
  }

  /**
   * Get agent by ID
   */
  function getAgentById(id) {
    return agents.find((a) => a.id === id)
  }

  /**
   * Get total cost estimate for a set of agent IDs using exact asset amounts.
   * @param {string[]} agentIds
   * @param {string} [asset='USDC']
   * @returns {AssetAmount}
   */
  function estimateCost(agentIds, asset = DEFAULT_ASSET) {
    let total = AssetAmount.zero(asset)
    for (const id of agentIds || []) {
      const agent = getAgentById(id)
      if (agent?.price) {
        total = total.plus(AssetAmount.from(agent.price, agent.currency || asset))
      }
    }
    return total
  }

  return { agents, discoverAgents, getAgentById, estimateCost }
}

// The production registry. Building it runs the price-mapping check, so any
// entry point that imports the registry (server, demo, evals) fails fast.
const registry = createAgentRegistry()

export const AGENTS = registry.agents
export const { discoverAgents, getAgentById, estimateCost } = registry
