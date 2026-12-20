/**
 * Centralized Pricing Configuration for StellarMind Premium Endpoints
 *
 * This is the single source of truth for all premium endpoint pricing.
 * Changes here automatically propagate to:
 * - x402 payment middleware configuration
 * - Status endpoint output
 * - Broadcast events
 * - Agent registry prices, cost estimates and fallback planning
 *   (through the agent price lookup in pricing.lookup.js)
 * - Integration tests
 *
 * Price format: "$X.XX" (USD equivalent in USDC)
 */

export const pricingConfig = {
  // Premium agent endpoints with x402 payment requirements
  endpoints: {
    'GET /api/premium/research': {
      price: '$0.01',
      agent: 'research-bot',
      description: 'Research Agent - Web research and information gathering',
      emoji: '🔬',
    },
    'GET /api/premium/summarize': {
      price: '$0.01',
      agent: 'summary-bot',
      description: 'Summary Agent - Text summarization and condensing',
      emoji: '📝',
    },
    'GET /api/premium/analyze': {
      price: '$0.05',
      agent: 'analyst-bot',
      description: 'Analysis Agent - Deep analysis and insights',
      emoji: '📊',
    },
    'GET /api/premium/code': {
      price: '$0.03',
      agent: 'code-bot',
      description: 'Code Agent - Code generation and debugging',
      emoji: '💻',
    },
  },

  // Pricing map for easy lookup by endpoint or agent
  byEndpoint: {},
  byAgent: {},
  byPrice: {},

  /**
   * Get price for a specific endpoint
   * @param {string} endpoint - e.g., 'GET /api/premium/research'
   * @returns {string} Price in format '$X.XX'
   */
  getPrice(endpoint) {
    return this.endpoints[endpoint]?.price
  },

  /**
   * Get all premium endpoints
   * @returns {Array} Array of endpoint paths
   */
  getPremiumEndpoints() {
    return Object.keys(this.endpoints)
  },

  /**
   * Get pricing info for an endpoint
   * @param {string} endpoint - e.g., 'GET /api/premium/research'
   * @returns {Object} Pricing info object
   */
  getEndpointInfo(endpoint) {
    return this.endpoints[endpoint]
  },

  /**
   * Get all pricing info as array (for status endpoint)
   * @returns {Array} Array of pricing info objects
   */
  getAllPricingInfo() {
    return Object.entries(this.endpoints).map(([endpoint, info]) => ({
      endpoint,
      ...info,
    }))
  },

  /**
   * Get pricing map for x402 middleware configuration
   * @param {Object} config - Network config with network and payTo address
   * @returns {Object} x402 middleware pricing configuration
   */
  getX402Config(config) {
    const x402Config = {}
    for (const [endpoint, info] of Object.entries(this.endpoints)) {
      x402Config[endpoint] = {
        accepts: {
          scheme: 'exact',
          price: info.price,
          network: config.network,
          payTo: config.payTo,
        },
      }
    }
    return x402Config
  },
}

/**
 * Rebuild the byEndpoint / byAgent / byPrice lookup maps from `config.endpoints`.
 * @param {Object} config - Pricing configuration object
 */
function buildLookupMaps(config) {
  config.byEndpoint = {}
  config.byAgent = {}
  config.byPrice = {}
  Object.entries(config.endpoints).forEach(([endpoint, info]) => {
    config.byEndpoint[endpoint] = info
    config.byAgent[info.agent] = { endpoint, ...info }
    const priceKey = info.price
    if (!config.byPrice[priceKey]) {
      config.byPrice[priceKey] = []
    }
    config.byPrice[priceKey].push({ endpoint, agent: info.agent })
  })
}

buildLookupMaps(pricingConfig)

/**
 * Build a pricing configuration with the same helpers as `pricingConfig` but a
 * different endpoint table. Used to check that a price change reaches every
 * consumer (registry, estimates, fallback planning, x402 quotes) without
 * editing the production table.
 * @param {Object} endpoints - Endpoint table in the same shape as `pricingConfig.endpoints`
 * @returns {Object} Pricing configuration
 */
export function createPricingConfig(endpoints) {
  const config = { ...pricingConfig, endpoints }
  buildLookupMaps(config)
  return config
}
