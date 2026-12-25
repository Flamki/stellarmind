import dotenv from 'dotenv'
import { fileURLToPath } from 'node:url'
import path from 'node:path'
import { resolveNetworkProfile } from './stellar/network.js'
import { resolveDirectFeePolicy } from './stellar/network-fee.js'

dotenv.config({
  path: fileURLToPath(new URL('../.env', import.meta.url)),
  quiet: true,
})

const port = process.env.PORT || 3001
const internalBaseUrl = (process.env.INTERNAL_BASE_URL || `http://localhost:${port}`).replace(
  /\/+$/,
  ''
)
const toNumberOr = (value, fallback) => {
  const n = Number.parseInt(value, 10)
  return Number.isFinite(n) ? n : fallback
}
const repoRoot = fileURLToPath(new URL('..', import.meta.url))

// Resolve one validated network profile before anything else reads config. An
// unknown, unsupported, or internally inconsistent network fails here, at
// startup, with an actionable error instead of letting wallet and payment
// clients describe different networks at runtime.
const networkProfile = resolveNetworkProfile({
  network: process.env.NETWORK,
  horizonUrl: process.env.STELLAR_HORIZON_URL,
  rpcUrl: process.env.STELLAR_RPC_URL,
  explorerUrl: process.env.STELLAR_EXPLORER_URL,
})

const directTransferFee = resolveDirectFeePolicy({
  baseFeeStroops: process.env.STELLAR_DIRECT_BASE_FEE_STROOPS,
  maxFeeStroops: process.env.STELLAR_DIRECT_MAX_FEE_STROOPS,
})

export const config = {
  port,
  internalBaseUrl,
  network: networkProfile.network,
  networkProfile,
  horizonUrl: networkProfile.horizonUrl,
  facilitatorUrl: process.env.FACILITATOR_URL || 'https://www.x402.org/facilitator',
  stellarRpcUrl: networkProfile.rpcUrl,
  adminToken: process.env.ADMIN_TOKEN || '',

  // Server wallet (receives payments)
  serverAddress: process.env.SERVER_STELLAR_ADDRESS || '',
  serverSecret: process.env.SERVER_STELLAR_SECRET || '',

  // Orchestrator wallet (pays for sub-agent calls)
  orchestratorAddress: process.env.ORCHESTRATOR_STELLAR_ADDRESS || '',
  orchestratorSecret: process.env.ORCHESTRATOR_STELLAR_SECRET || '',

  // Buyer wallet (demo user wallet)
  buyerAddress: process.env.BUYER_STELLAR_ADDRESS || '',
  buyerSecret: process.env.BUYER_STELLAR_SECRET || '',

  // Anthropic
  anthropicApiKey: process.env.ANTHROPIC_API_KEY || '',
  anthropicRequestTimeoutMs: Math.max(
    1000,
    toNumberOr(process.env.ANTHROPIC_REQUEST_TIMEOUT_MS, 20000)
  ),
  anthropicMaxRetries: Math.max(0, toNumberOr(process.env.ANTHROPIC_MAX_RETRIES, 2)),
  // Overall deadline across all attempts and retry delays (0 = no overall limit)
  anthropicOverallTimeoutMs: Math.max(0, toNumberOr(process.env.ANTHROPIC_OVERALL_TIMEOUT_MS, 0)),
  anthropicRetryBaseDelayMs: Math.max(
    100,
    toNumberOr(process.env.ANTHROPIC_RETRY_BASE_DELAY_MS, 500)
  ),
  logFormat: (process.env.LOG_FORMAT || 'json').toLowerCase() === 'pretty' ? 'pretty' : 'json',
  // Rate limiting (defaults are intentionally permissive for demos)
  rateLimit: {
    // Default window in seconds and max requests per window
    defaultWindowSec: Math.max(1, toNumberOr(process.env.RATE_LIMIT_DEFAULT_WINDOW_SEC, 60)),
    defaultMax: Math.max(1, toNumberOr(process.env.RATE_LIMIT_DEFAULT_MAX, 60)),

    // Stricter limits for /api/orchestrate
    orchestrateWindowSec: Math.max(
      1,
      toNumberOr(process.env.RATE_LIMIT_ORCHESTRATE_WINDOW_SEC, 60)
    ),
    orchestrateMax: Math.max(1, toNumberOr(process.env.RATE_LIMIT_ORCHESTRATE_MAX, 10)),

    // Stricter limits for /api/config/apikey
    apikeyWindowSec: Math.max(1, toNumberOr(process.env.RATE_LIMIT_APIKEY_WINDOW_SEC, 60)),
    apikeyMax: Math.max(1, toNumberOr(process.env.RATE_LIMIT_APIKEY_MAX, 5)),
  },
  // Orchestration Admission Queue (bounds concurrent active runs and pending queue)
  orchestrationQueue: {
    maxConcurrent: Math.max(1, toNumberOr(process.env.ORCHESTRATION_MAX_CONCURRENT, 2)),
    queueCapacity: Math.max(0, toNumberOr(process.env.ORCHESTRATION_QUEUE_CAPACITY, 10)),
    queueTimeoutMs: Math.max(100, toNumberOr(process.env.ORCHESTRATION_QUEUE_TIMEOUT_MS, 30000)),
  },
  // Run history persistence
  runHistoryStorage: process.env.RUN_HISTORY_STORAGE || 'file',
  runHistoryFile: process.env.RUN_HISTORY_FILE
    ? path.resolve(process.env.RUN_HISTORY_FILE)
    : path.join(repoRoot, 'data', 'run-history.json'),
  // Retained terminal runs only (issue #138). Active runs are never evicted by
  // this limit; they are bounded by admission instead.
  runHistoryMaxRuns: Math.max(10, toNumberOr(process.env.RUN_HISTORY_MAX_RUNS, 200)),
  // Active-run admission: a new run is rejected with 503
  // ACTIVE_RUN_CAPACITY_EXCEEDED rather than evicting work still in flight.
  runHistoryMaxActiveRuns: Math.max(1, toNumberOr(process.env.RUN_HISTORY_MAX_ACTIVE_RUNS, 50)),
  // Bounds on one terminal run's event history (count and serialized UTF-8
  // bytes). Truncation is marked on the run; summary and txProofs stay intact.
  runHistoryMaxTerminalEvents: Math.max(
    1,
    toNumberOr(process.env.RUN_HISTORY_MAX_TERMINAL_EVENTS, 500)
  ),
  runHistoryMaxTerminalEventBytes: Math.max(
    1024,
    toNumberOr(process.env.RUN_HISTORY_MAX_TERMINAL_EVENT_BYTES, 512 * 1024)
  ),
  // Retention window for Idempotency-Key -> run mappings (default 24h).
  idempotencyTtlMs: Math.max(1000, toNumberOr(process.env.IDEMPOTENCY_TTL_MS, 24 * 60 * 60 * 1000)),

  // Per-transaction operation lookups in getTransactions
  horizonOpsMaxConcurrency: Math.max(1, toNumberOr(process.env.HORIZON_OPS_MAX_CONCURRENCY, 4)),
  horizonOpsCacheSize: Math.max(0, toNumberOr(process.env.HORIZON_OPS_CACHE_SIZE, 500)),

  // Direct-payment submissions from one payer account are serialised in this process.
  // Waiting is bounded: queue depth per account, time spent waiting for a turn, and
  // total submit attempts per payment (first try included).
  submission: {
    maxQueueDepth: Math.max(1, toNumberOr(process.env.SUBMISSION_MAX_QUEUE_DEPTH, 20)),
    maxWaitMs: Math.max(0, toNumberOr(process.env.SUBMISSION_MAX_WAIT_MS, 60000)),
    maxAttempts: Math.max(1, toNumberOr(process.env.SUBMISSION_MAX_ATTEMPTS, 2)),
  },

  // Bounded fee policy for direct Stellar transfers (units: stroops; 1 XLM = 10,000,000 stroops).
  directTransferFee,

  // Orchestrator wallet readiness (settlement asset funded?): how long an answer stays fresh
  // and the upper bound on one balance lookup.
  walletReadiness: {
    ttlMs: Math.max(1000, toNumberOr(process.env.WALLET_READINESS_TTL_MS, 30000)),
    requestTimeoutMs: Math.max(500, toNumberOr(process.env.WALLET_READINESS_TIMEOUT_MS, 5000)),
  },
}
