/**
 * Deterministic Offline Demo Runtime & Synthetic Payment Receipts (Issue #155).
 *
 * Opt-in via OFFLINE_DEMO=true (or `--offline` CLI flag). Provides deterministic
 * planning, canned agent execution, wallet balances, and explicitly marked
 * synthetic payment receipts with zero network, API key, or Horizon access.
 */
import crypto from 'node:crypto'

export const OFFLINE_DEMO_PAID_VIA = 'offline-demo-stub'

export function isOfflineDemoEnabled(configOrEnv = process.env, argv = process.argv) {
  if (configOrEnv && typeof configOrEnv.offlineDemo === 'boolean') {
    return configOrEnv.offlineDemo
  }
  const env = configOrEnv || process.env
  return (
    env.OFFLINE_DEMO === 'true' ||
    env.STELLARMIND_OFFLINE_DEMO === 'true' ||
    (Array.isArray(argv) && argv.includes('--offline'))
  )
}

export function createSyntheticTxHash({ runId = 'offline-run', stepId = 'step-0', agentId }) {
  const digest = crypto
    .createHash('sha256')
    .update(`stellarmind-offline-stub:${runId}:${stepId}:${agentId}`)
    .digest('hex')
  return `offline_stub_${digest.slice(0, 24)}`
}

export function createSyntheticReceipt({
  runId = 'offline-run',
  stepId = 'step-0',
  agent,
  quote,
  networkProfile,
}) {
  const txHash = createSyntheticTxHash({ runId, stepId, agentId: agent.id })
  const amount = quote?.amount || agent.price
  const asset = quote?.asset || agent.currency || 'USDC'
  const network = quote?.network || networkProfile?.network || 'stellar:testnet'
  const issuer = quote?.issuer ?? networkProfile?.usdc?.issuer ?? null

  return {
    txHash,
    explorerUrl: null,
    synthetic: true,
    offlineDemo: true,
    receiptLabel: 'SYNTHETIC_OFFLINE_STUB',
    paidVia: OFFLINE_DEMO_PAID_VIA,
    paymentMethod: OFFLINE_DEMO_PAID_VIA,
    paymentSuccess: true,
    settlement: {
      method: OFFLINE_DEMO_PAID_VIA,
      asset,
      issuer,
      network,
      amount,
      txHash,
      explorerUrl: null,
      synthetic: true,
    },
    quote,
    quotedAmount: amount,
    quotedAsset: asset,
    quotedIssuer: issuer,
    quotedNetwork: network,
    settledAmount: amount,
    settledAsset: asset,
    settledIssuer: issuer,
    settledNetwork: network,
  }
}

export function getOfflineWalletBalances(networkProfile) {
  const usdcIssuer =
    networkProfile?.usdc?.issuer || 'GBBD47IF6LWK7P7MDEVSCWR7DPUWV3NY3DTQEVFL4NAT4AQH3ZLLFLA5'
  const assetCode = networkProfile?.usdc?.code || 'USDC'

  return {
    offlineDemo: true,
    synthetic: true,
    settlementAsset: { code: assetCode, issuer: usdcIssuer },
    wallets: {
      server: {
        address: 'GOFFLINESERVERSTUB00000000000000000000000000000000000SERVER',
        available: true,
        synthetic: true,
        balances: [
          { asset: 'XLM', balance: '1000.0000000', issuer: null },
          { asset: assetCode, balance: '50.0000000', issuer: usdcIssuer },
        ],
      },
      orchestrator: {
        address: 'GOFFLINEORCHSTUB00000000000000000000000000000000000000ORCH',
        available: true,
        synthetic: true,
        balances: [
          { asset: 'XLM', balance: '250.0000000', issuer: null },
          { asset: assetCode, balance: '100.0000000', issuer: usdcIssuer },
        ],
      },
      buyer: {
        address: 'GOFFLINEBUYERSTUB000000000000000000000000000000000000BUYER',
        available: true,
        synthetic: true,
        balances: [
          { asset: 'XLM', balance: '100.0000000', issuer: null },
          { asset: assetCode, balance: '25.0000000', issuer: usdcIssuer },
        ],
      },
    },
    timestamp: new Date(0).toISOString(),
  }
}

export function getOfflineWalletReadiness(networkProfile) {
  const usdcIssuer =
    networkProfile?.usdc?.issuer || 'GBBD47IF6LWK7P7MDEVSCWR7DPUWV3NY3DTQEVFL4NAT4AQH3ZLLFLA5'
  const assetCode = networkProfile?.usdc?.code || 'USDC'
  return {
    ready: true,
    status: 'offline-demo-ready',
    offlineDemo: true,
    synthetic: true,
    asset: assetCode,
    issuer: usdcIssuer,
    network: networkProfile?.network || 'stellar:testnet',
    balance: '100.0000000',
    checkedAt: new Date(0).toISOString(),
  }
}

export function buildOfflineStepResult(agent, activeInput, fixtureOverride = null) {
  if (fixtureOverride && typeof fixtureOverride === 'object') {
    return {
      result:
        fixtureOverride.result ??
        `[Offline Stub: ${agent.id}] Deterministic output for: ${activeInput.slice(0, 80)}`,
      responseMeta: fixtureOverride.responseMeta || {
        truncated: false,
        empty: false,
        stopReason: 'offline_stub',
      },
      provenance: {
        mode: 'offline-demo',
        synthetic: true,
        deterministic: true,
        model: agent.model,
        ...(fixtureOverride.provenance || {}),
      },
      partial: Boolean(fixtureOverride.partial),
      error: fixtureOverride.error || null,
    }
  }

  return {
    result: `[Offline Stub: ${agent.name}] Completed "${activeInput.slice(0, 80)}" deterministically without external network calls.`,
    responseMeta: {
      truncated: false,
      empty: false,
      stopReason: 'offline_stub',
    },
    provenance: {
      mode: 'offline-demo',
      synthetic: true,
      deterministic: true,
      model: agent.model,
    },
    partial: false,
    error: null,
  }
}
