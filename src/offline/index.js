/**
 * Offline demo composition (issue #155).
 *
 * Builds the complete application with deterministic planning, agent
 * responses, wallet balances and synthetic payment receipts. This composition
 * does not configure x402 payment middleware, wallet secrets, Anthropic keys,
 * or any external request path.
 */
import { config as liveConfig } from '../config.js'
import { pricingConfig } from '../pricing.config.js'
import { createApp } from '../app.js'
import { InMemoryRunHistoryStore } from '../storage/run-history.js'
import { orchestrate, previewOrchestration, executePlan } from '../agents/orchestrator.js'
import {
  OFFLINE_MODE,
  OFFLINE_RECEIPT_LABEL,
  createOfflineBalances,
  createOfflinePlan,
  createOfflineServiceMap,
} from './fixtures.js'

/** Offline config: live credentials, wallet addresses and network clients are cleared. */
export function createOfflineConfig(baseConfig = liveConfig) {
  return {
    ...baseConfig,
    offline: true,
    mode: OFFLINE_MODE,
    demoMode: OFFLINE_MODE,
    anthropicApiKey: '',
    // Clearly synthetic addresses so the dashboard wallet view has fixtures.
    serverAddress: 'OFFLINE-SERVER-WALLET',
    serverSecret: '',
    orchestratorAddress: 'OFFLINE-ORCHESTRATOR-WALLET',
    orchestratorSecret: '',
    buyerAddress: 'OFFLINE-BUYER-WALLET',
    buyerSecret: '',
    adminToken: '',
    runHistoryStorage: 'memory',
    runHistoryFile: null,
  }
}

/** Deterministic premium endpoint responses for offline mode. */
export function createOfflinePremiumServices() {
  const services = createOfflineServiceMap()
  const reply = async (agentId, input) => {
    const result = await services[agentId](input)
    return result.text
  }
  return {
    runResearch: (topic) => reply('research-bot', topic),
    runSummary: (text) => reply('summary-bot', text),
    runAnalysis: (topic) => reply('analyst-bot', topic),
    runCode: (prompt) => reply('code-bot', prompt),
  }
}

/** Wrap the orchestrator entry points so every offline run uses the fixtures. */
export function createOfflineOrchestration() {
  const markOffline = (broadcastFn) =>
    typeof broadcastFn === 'function'
      ? (event) => broadcastFn({ ...event, mode: OFFLINE_MODE, offline: true })
      : undefined
  return {
    orchestrate: (task, budget, broadcastFn, context = {}) =>
      orchestrate(task, budget, broadcastFn, {
        ...context,
        offline: true,
        plan: createOfflinePlan(task),
        serviceMap: createOfflineServiceMap(),
      }),
    previewOrchestration: async (task, budget, broadcastFn, context = {}) => {
      const preview = await previewOrchestration(task, budget, markOffline(broadcastFn), {
        ...context,
        offline: true,
        plan: createOfflinePlan(task),
      })
      return { ...preview, offline: true, mode: OFFLINE_MODE }
    },
    executePlan: (planId, broadcastFn, context = {}) =>
      executePlan(planId, broadcastFn, {
        ...context,
        offline: true,
        serviceMap: createOfflineServiceMap(),
      }),
  }
}

/** Wallet dependencies backed by deterministic fixtures (no Horizon access). */
export function createOfflineWallet() {
  return {
    getBalance: async (address) => createOfflineBalances(address),
    getTransactions: async () => ({
      success: true,
      transactions: [],
      synthetic: true,
      offline: true,
    }),
    getTransactionOperations: async (hash) => ({
      success: false,
      error: `Synthetic receipt ${hash} is not an on-chain transaction`,
      errorType: 'TRANSACTION_NOT_FOUND',
      timestamp: new Date().toISOString(),
    }),
    readiness: {
      ready: true,
      asset: 'USDC',
      required: '1000.0000000',
      balance: '1000.0000000',
      reason: null,
      synthetic: true,
      offline: true,
      timestamp: new Date().toISOString(),
    },
  }
}

/**
 * Build the offline dashboard app with an in-memory store and fixture
 * dependencies. No sockets are opened and no external requests are made.
 */
export function createOfflineApp({ baseConfig = liveConfig, runHistoryStore } = {}) {
  const offlineConfig = createOfflineConfig(baseConfig)
  const store = runHistoryStore || new InMemoryRunHistoryStore(offlineConfig.runHistoryMaxRuns)
  const wallet = createOfflineWallet()
  const orchestration = createOfflineOrchestration()

  const { app, close, admissionQueue } = createApp({
    config: offlineConfig,
    pricingConfig,
    runHistoryStore: store,
    paymentMiddleware: null,
    premiumServices: createOfflinePremiumServices(),
    wallet,
    orchestration,
  })

  return { app, close, admissionQueue, runHistoryStore: store, config: offlineConfig }
}

export { OFFLINE_MODE, OFFLINE_RECEIPT_LABEL }
