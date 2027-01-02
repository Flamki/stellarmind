import crypto from 'node:crypto'
import { config } from '../config.js'
import { AGENTS, getAgentById } from './registry.js'
import { validatePlan } from './plan-validator.js'
import { selectFallbackSubtasks } from './fallback-plan.js'
import {
  CONTEXT_CHAR_BUDGET,
  assembleDependencyContext,
  classifyStepOutcome,
  failedDependenciesFor,
} from './dependency-context.js'
import {
  runResearch,
  runSummary,
  runAnalysis,
  runCode,
  createAnthropicMessage,
} from './services.js'
import { getBalance, sendPayment } from '../stellar/wallet.js'
import { createWalletReadiness } from '../stellar/wallet-readiness.js'
import { logger } from '../logger.js'

import { x402Client, x402HTTPClient, wrapFetchWithPayment } from '@x402/fetch'
import { ExactStellarScheme, createEd25519Signer } from '@x402/stellar'
import { parseSettlementHeader, extractTxHash } from './settlement-header.js'
import {
  canAttemptFallback,
  confirmPaymentAttempt,
  createPaymentAttempt,
  failPaymentAttempt,
  markPaymentAttemptUnknown,
  reconcilePaymentAttempt,
  summarizePaymentAttempts,
  upsertPaymentAttempt,
} from './payment-attempts.js'
import {
  AssetAmount,
  agentCost,
  exceedsBudget,
  buildSkipResult,
  buildBudgetLimitEvent,
  formatAmount,
  paymentBucket,
  paymentProtocolSummary,
  isBudgetExhausted,
  countUsed,
  countSkipped,
} from './budget.js'
import {
  usageFromMessage,
  unavailableUsage,
  recordUsageEntry,
  summarizeUsageByPhase,
} from './usage.js'
import {
  buildQuote,
  buildSettlement,
  formatSettledTotals,
  summarizeSettledTotals,
  SETTLEMENT_CONVERSION_POLICY,
  XLM_FALLBACK_POLICY,
} from './settlement.js'
import { normalizeContent } from './response-normalization.js'
import {
  NETWORK_FEE_STATUSES,
  buildPaymentReceipt,
  normalizeNetworkFee,
  summarizeNetworkFees,
} from '../stellar/network-fee.js'
import {
  DEFAULT_FAILED_OUTPUT_POLICY,
  countSteps,
  derivePaymentStatus,
  deriveRunOutcome,
  nextStepContext,
  stepError,
} from './outcomes.js'

// const anthropic = ... (imported from services.js)

const SERVICE_MAP = {
  'research-bot': runResearch,
  'summary-bot': runSummary,
  'analyst-bot': runAnalysis,
  'code-bot': runCode,
}

const PREMIUM_ENDPOINT_MAP = {
  'research-bot': (input) => `/api/premium/research?topic=${encodeURIComponent(input)}`,
  'summary-bot': (input) => `/api/premium/summarize?text=${encodeURIComponent(input)}`,
  'analyst-bot': (input) => `/api/premium/analyze?topic=${encodeURIComponent(input)}`,
  'code-bot': (input) => `/api/premium/code?prompt=${encodeURIComponent(input)}`,
}

const EXPLORER_BASE_URL = `${config.networkProfile.explorerBaseUrl}/tx/`

let x402Fetch = null
let x402InitError = null

if (config.orchestratorSecret) {
  try {
    const signer = createEd25519Signer(config.orchestratorSecret, config.network)
    const rpcConfig = config.stellarRpcUrl ? { url: config.stellarRpcUrl } : undefined
    const stellarClientScheme = new ExactStellarScheme(signer, rpcConfig)

    const client = x402Client.fromConfig({
      schemes: [{ network: config.network, client: stellarClientScheme }],
    })

    const httpClient = new x402HTTPClient(client)
    x402Fetch = wrapFetchWithPayment(fetch, httpClient)

    logger.info('x402_client_configured')
  } catch (err) {
    x402InitError = err?.message || 'unknown x402 client init error'
    logger.warn('x402_client_init_failed', { error: x402InitError })
  }
} else {
  x402InitError = 'ORCHESTRATOR_STELLAR_SECRET is not configured'
  logger.warn('x402_client_disabled', { reason: x402InitError })
}

// Settlement readiness is checked against the network profile's asset (code and issuer), cached
// for a bounded time, and refreshed on demand. See src/stellar/wallet-readiness.js.
const walletReadiness = createWalletReadiness({
  getBalance,
  address: config.orchestratorAddress,
  asset: config.networkProfile.usdc,
  network: config.network,
  faucetUrl: config.networkProfile.funding.faucetUrl,
  ttlMs: config.walletReadiness.ttlMs,
  requestTimeoutMs: config.walletReadiness.requestTimeoutMs,
  logger,
})

/** Readiness of the orchestrator wallet; `{ refresh: true }` forces a (throttled) re-check. */
export function getX402WalletReadiness(options) {
  return walletReadiness.check(options)
}

/** Readiness only matters while an x402 client exists; otherwise it is reported as unknown. */
function currentWalletReadiness() {
  return x402Fetch ? walletReadiness.check() : Promise.resolve(null)
}

/**
 * Readiness fields as run and plan responses expose them. `x402WalletReady` is true, false, or
 * null (unknown); `x402WalletHint` carries the actionable reason unless the wallet is ready.
 */
function walletReadinessFields(readiness) {
  return {
    x402WalletReady: readiness ? readiness.ready : null,
    x402WalletHint: readiness && readiness.ready !== true ? readiness.reason : null,
    x402WalletReadiness: readiness,
  }
}

// Warm the cache at startup; `check` never rejects.
void currentWalletReadiness()

function summarizeError(err) {
  return (err?.message || 'unknown error').substring(0, 180)
}

function buildExplorerUrl(txHash) {
  return txHash ? `${EXPLORER_BASE_URL}${txHash}` : null
}

function planValidationError(validation) {
  const err = new Error(`plan_validation_failed:${validation.reason}`)
  err.code = 'PLAN_VALIDATION_FAILED'
  err.status = 400
  err.reason = validation.reason
  return err
}

/** Wrap a step's declared dependency outputs into the agent's input. */
function buildStepInput(agentId, stepInput, contextText) {
  if (!contextText) return stepInput
  if (agentId === 'summary-bot') {
    return `Summarize the following findings related to "${stepInput}":\n\n${contextText}`
  }
  if (agentId === 'analyst-bot') {
    return `Analyze this topic: "${stepInput}"\n\nContext:\n${contextText}`
  }
  if (agentId === 'code-bot') {
    return `Action: "${stepInput}"\n\nContext:\n${contextText}`
  }
  return `${stepInput}\n\nContext:\n${contextText}`
}

async function parseResponseBody(response) {
  const contentType = response.headers.get('content-type') || ''
  if (contentType.includes('application/json')) return response.json()

  const text = await response.text()
  try {
    return JSON.parse(text)
  } catch {
    return { result: text }
  }
}

async function callAgentViaX402(agent, input, broadcastFn, context = {}) {
  const baseUrl = config.internalBaseUrl
  const endpointFn = PREMIUM_ENDPOINT_MAP[agent.id]
  // The quote is the marketplace price for this call. It is reported
  // separately from the settlement, which may be in another asset (#130).
  const quote = buildQuote(agent, config.networkProfile)
  // Both payment paths can be stubbed through the orchestration context so the
  // x402-only, XLM-only, mixed, and unpaid scenarios are exercised without
  // network access (#130).
  const activeX402Fetch = context.x402Fetch !== undefined ? context.x402Fetch : x402Fetch

  // One persisted attempt per (run, step) — see payment-attempts.js. The id
  // is derived from the run and step, so a reconciliation after a restart
  // addresses the same logical charge instead of opening a new one.
  let paymentAttempt = createPaymentAttempt({
    runId: context.runId || context.correlationId || 'local',
    stepId: agent.id,
    agentId: agent.id,
    amount: quote.amount,
    currency: quote.asset,
  })
  // No settlement exists until a payment path actually confirms one.
  let settlement = null
  // The direct-payment path is a *fallback settlement* for the same logical
  // charge, so it is only permitted once that charge is known to have
  // failed terminally. With no x402 attempt there is nothing to reconcile.
  let fallbackPermitted = !(activeX402Fetch && endpointFn)
  let x402FailureReason = null

  if (activeX402Fetch && endpointFn) {
    try {
      const url = `${baseUrl}${endpointFn(input)}`
      logger.info('x402_request_start', {
        correlationId: context.correlationId,
        agentId: agent.id,
        paymentMethod: 'x402',
        endpoint: url,
      })

      const response = await activeX402Fetch(url)
      const data = await parseResponseBody(response)

      if (response.ok) {
        const settle = parseSettlementHeader(response)
        const txHash = extractTxHash(settle)
        const settlementFailed =
          settle?.success === false || Boolean(settle?.error || settle?.errorReason)
        let networkFee
        if (settlementFailed) {
          const reason = settle?.errorReason || settle?.error || 'x402 settlement failed'
          // The settlement header is definitive evidence that nothing was
          // charged, which is exactly what makes this a terminal failure.
          paymentAttempt = failPaymentAttempt(paymentAttempt, 'x402_settlement_reported_failure')
          x402FailureReason = reason
          networkFee = normalizeNetworkFee({
            status: NETWORK_FEE_STATUSES.NOT_APPLICABLE,
            payer: 'facilitator',
            source: 'x402_facilitator',
            reason: 'x402_settlement_failed',
          })
          logger.warn('x402_settlement_reported_failure', {
            correlationId: context.correlationId,
            agentId: agent.id,
            paymentMethod: 'x402',
            reason,
          })
        } else {
          const verification = txHash ? 'verified' : 'unverified'
          const reportedX402Fee =
            settle?.feeCharged ?? settle?.fee_charged ?? settle?.networkFeeStroops ?? null
          networkFee =
            reportedX402Fee !== null && reportedX402Fee !== undefined
              ? normalizeNetworkFee({
                  feeCharged: reportedX402Fee,
                  payer: 'facilitator',
                  source: 'x402_settlement_header',
                })
              : normalizeNetworkFee({
                  status: NETWORK_FEE_STATUSES.UNKNOWN,
                  payer: 'facilitator',
                  source: 'x402_facilitator',
                  reason: 'facilitator_fee_not_reported',
                })
          // x402 settles the quoted USDC price in USDC.
          settlement = buildSettlement(quote, {
            method: 'x402',
            asset: quote.asset,
            issuer: quote.issuer,
            network: quote.network,
            amount: quote.amount,
            txHash,
            explorerUrl: buildExplorerUrl(txHash),
          })
          paymentAttempt = confirmPaymentAttempt(paymentAttempt, {
            txHash,
            explorerUrl: buildExplorerUrl(txHash),
            proof: txHash ? { source: 'x402-settlement-header', txHash } : null,
            settlement,
          })
          broadcastFn?.({
            type: 'x402_payment',
            agent: agent.name,
            agentId: agent.id,
            flow: '402 -> sign -> settle -> 200',
            protocol: 'x402',
            amount: settlement.amount,
            currency: settlement.asset,
            asset: settlement.asset,
            issuer: settlement.issuer,
            network: settlement.network,
            quotedAmount: quote.amount,
            quotedAsset: quote.asset,
            networkFee,
            verification,
            txHash: txHash || null,
            explorerUrl: buildExplorerUrl(txHash),
            timestamp: new Date().toISOString(),
          })
        }

        const receipt = buildPaymentReceipt({
          quote,
          settlement: !settlementFailed ? settlement : null,
          networkFee,
        })

        // A 2xx that carries an error and no result is a failed execution. Any
        // settlement above already happened, so it is still reported (#134).
        const remoteError =
          data?.error && !data.result
            ? stepError(
                data.code || 'REMOTE_AGENT_ERROR',
                typeof data.error === 'string' ? data.error : data.error.message || data.message
              )
            : null

        return {
          result: remoteError ? null : data.result || JSON.stringify(data),
          executionStatus: remoteError ? 'failed' : 'success',
          error: remoteError,
          paymentStatus: derivePaymentStatus({
            paymentSuccess: !settlementFailed,
            paymentAttempt,
          }),
          paymentMethod: 'x402',
          paymentSuccess: !settlementFailed,
          paidVia: !settlementFailed ? 'x402' : 'none',
          txHash: !settlementFailed ? txHash || null : null,
          explorerUrl: !settlementFailed ? buildExplorerUrl(txHash) : null,
          warning:
            !settlementFailed && !txHash
              ? 'x402 settlement completed without transaction hash header'
              : undefined,
          // The premium endpoint served this call remotely - we never touched
          // the Anthropic client ourselves, so provider token usage is
          // genuinely unknown here, not zero.
          usage: unavailableUsage(agent.model || null, 'x402_remote_call'),
          // Likewise, there's no raw Anthropic content-block response to
          // normalize for a remote x402 call.
          responseMeta: null,
          // Remote x402 calls could be either live or demo on the server side,
          // but from the orchestrator's perspective we don't have visibility
          // into that - it's a remote service.
          provenance: {
            source: 'x402_remote',
            endpoint: url,
            // We never see the remote model, so the registry label is only a
            // declaration, not a record of what generated the output (#153).
            provider: null,
            model: null,
            declaredModel: agent.model,
            promptRevision: null,
            promptDigest: null,
            illustrative: false,
            note: 'Result served by remote x402-protected endpoint',
          },
          // The settled attempt travels with the result so run history can
          // persist it and the run summary can report it (#131).
          paymentAttempt,
          paymentReconciliationRequired: false,
          quote,
          settlement,
          quotedServiceCharge: receipt.quotedServiceCharge,
          settledTransfer: receipt.settledTransfer,
          networkFee,
          feeCharged: networkFee.stroops,
          receipt,
          quotedAmount: quote.amount,
          quotedAsset: quote.asset,
          quotedIssuer: quote.issuer,
          quotedNetwork: quote.network,
          quotedAmountExact: quote.amountExact,
          settledAmount: settlement ? settlement.amount : null,
          settledAsset: settlement ? settlement.asset : null,
          settledIssuer: settlement ? settlement.issuer : null,
          settledNetwork: settlement ? settlement.network : null,
          settledAmountExact: settlement ? settlement.amountExact : null,
        }
      }

      const responseExcerpt =
        typeof data === 'string' ? data.substring(0, 120) : JSON.stringify(data).substring(0, 120)
      const reason = `x402 endpoint returned ${response.status}: ${responseExcerpt}`
      // A 4xx is a rejection, so nothing was settled. A 5xx does not
      // establish whether the request reached settlement, so it stays
      // unknown rather than authorising a second charge.
      paymentAttempt =
        response.status >= 500
          ? markPaymentAttemptUnknown(paymentAttempt, 'http_5xx')
          : failPaymentAttempt(paymentAttempt, 'http_4xx_rejected')
      x402FailureReason = reason
      logger.warn('x402_request_failed_status', {
        correlationId: context.correlationId,
        agentId: agent.id,
        paymentMethod: 'x402',
        reason,
      })
    } catch (err) {
      const reason = summarizeError(err)
      // No response came back. That says nothing about whether the request
      // settled — this is precisely the case that must not pay again.
      paymentAttempt = markPaymentAttemptUnknown(paymentAttempt, 'transport_error')
      x402FailureReason = reason
      logger.warn('x402_flow_failed', {
        correlationId: context.correlationId,
        agentId: agent.id,
        paymentMethod: 'x402',
        reason,
      })
    }

    // Reconcile before deciding anything: an unresolved outcome is not a
    // licence to settle again. The probe only answers whether the earlier
    // settlement completed; without one the attempt stays visibly pending
    // until a later reconciliation pass resolves it.
    if (paymentAttempt.outcome === 'unknown' && typeof context.paymentProbe === 'function') {
      paymentAttempt = await reconcilePaymentAttempt(paymentAttempt, {
        probe: context.paymentProbe,
      })
      logger.info('x402_settlement_reconciled', {
        correlationId: context.correlationId,
        agentId: agent.id,
        attemptId: paymentAttempt.id,
        paymentOutcome: paymentAttempt.outcome,
        failureReason: paymentAttempt.failureReason,
      })
    }

    fallbackPermitted = canAttemptFallback(paymentAttempt)

    if (fallbackPermitted) {
      broadcastFn?.({
        type: 'x402_retry',
        agent: agent.name,
        agentId: agent.id,
        attemptId: paymentAttempt.id,
        paymentOutcome: paymentAttempt.outcome,
        failureReason: paymentAttempt.failureReason,
        reason: x402FailureReason,
        fallback: true,
        timestamp: new Date().toISOString(),
      })
      logger.warn('x402_flow_failed_falling_back', {
        correlationId: context.correlationId,
        agentId: agent.id,
        paymentMethod: 'x402',
        attemptId: paymentAttempt.id,
        failureReason: paymentAttempt.failureReason,
        reason: x402FailureReason,
      })
    } else {
      // The earlier attempt may already have settled. Surface it as an
      // unresolved payment instead of starting a second settlement that
      // would charge one logical call twice.
      broadcastFn?.({
        type: 'x402_settlement_unresolved',
        agent: agent.name,
        agentId: agent.id,
        attemptId: paymentAttempt.id,
        paymentOutcome: paymentAttempt.outcome,
        failureReason: paymentAttempt.failureReason,
        reason: x402FailureReason,
        fallback: false,
        paymentAttempt,
        timestamp: new Date().toISOString(),
      })
      logger.warn('x402_settlement_awaiting_reconciliation', {
        correlationId: context.correlationId,
        agentId: agent.id,
        paymentMethod: 'x402',
        attemptId: paymentAttempt.id,
        failureReason: paymentAttempt.failureReason,
        reason: x402FailureReason,
      })
    }
  }

  const serviceFn = context.serviceMap?.[agent.id] || SERVICE_MAP[agent.id]
  if (context.agentDelayMs) {
    await new Promise((resolve) => setTimeout(resolve, context.agentDelayMs))
  }
  let serviceResult
  let executionError = null
  let capturedUsage = null
  let capturedResponseMeta = null
  let capturedProvenance = null
  try {
    serviceResult = await serviceFn(input, {
      signal: context.signal,
      onRetryAttempt: (retry) => {
        broadcastFn?.({
          type: 'anthropic_retry',
          agent: agent.name,
          agentId: agent.id,
          attempt: retry.attempt,
          maxRetries: retry.maxRetries,
          delayMs: retry.delayMs,
          status: retry.status,
          error: retry.error,
          timestamp: new Date().toISOString(),
        })
      },
      // Services may report more than one attempt (e.g. a failed primary
      // model call followed by a successful fallback-model call). Keep the
      // most recent report - the one that actually produced `result`.
      onUsage: (usage) => {
        capturedUsage = usage
      },
      // Same for normalized content metadata (truncation, empty/unsupported
      // content) - only a call that actually produced `result` reports one.
      onResponseMeta: (meta) => {
        capturedResponseMeta = meta
      },
    })
    // Service functions now return { text, provenance }
    capturedProvenance = serviceResult?.provenance || null
  } catch (err) {
    executionError = stepError(err?.code, err?.message)
    capturedProvenance = {
      source: 'error',
      reason: 'service_call_failed',
      message: executionError.message,
      illustrative: false,
    }
  }

  // Services return `{ text, provenance }`; a plain value is accepted as-is.
  const output = typeof serviceResult?.text === 'string' ? serviceResult.text : serviceResult
  if (!executionError && (!output || (typeof output === 'string' && !output.trim()))) {
    executionError = stepError('EMPTY_OUTPUT', 'Agent returned no output')
  }
  // A failure is never turned into an output string (#134).
  const result = executionError ? null : output

  let paymentResult = { success: false, txHash: null }
  let directPaymentOutcome = null
  const directPayment =
    typeof context.sendPayment === 'function'
      ? context.sendPayment
      : config.orchestratorSecret && config.serverAddress
        ? sendPayment
        : null
  // Direct payment is the fallback settlement, so it only runs when the
  // x402 attempt is a documented terminal failure (or when there was no
  // x402 attempt at all) — never while its outcome is unknown. A failed
  // execution starts no new payment; a charge that already happened is kept.
  if (!executionError && fallbackPermitted && directPayment) {
    try {
      // Pass the exact quoted decimal string. Re-formatting it with
      // parseFloat(...).toFixed(2) would silently round a precise amount.
      paymentResult = await directPayment(
        config.orchestratorSecret,
        config.serverAddress,
        quote.amount,
        `pay:${agent.id}`
      )
      directPaymentOutcome =
        paymentResult.outcome || (paymentResult.success ? 'confirmed' : 'failed')
    } catch (err) {
      directPaymentOutcome = 'failed'
      logger.error('xlm_fallback_payment_failed', {
        correlationId: context.correlationId,
        agentId: agent.id,
        paymentMethod: 'stellar-xlm-direct',
        error: err.message,
      })
    }
  }

  const txHash = paymentResult.txHash || null
  // A successful fallback settles the *same* logical charge, so it resolves
  // the original attempt (with its proof) instead of leaving a paid call
  // looking failed in run history. It settles in native XLM, so the recorded
  // settlement names XLM — not the registry's USDC quote (#130).
  if (paymentResult.success) {
    settlement = buildSettlement(quote, {
      method: 'stellar-xlm-direct',
      asset: XLM_FALLBACK_POLICY.asset,
      issuer: XLM_FALLBACK_POLICY.issuer,
      network: quote.network,
      amount: quote.amount,
      txHash,
      explorerUrl: paymentResult.explorerUrl || buildExplorerUrl(txHash),
      policy: XLM_FALLBACK_POLICY.id,
    })
    paymentAttempt = confirmPaymentAttempt(paymentAttempt, {
      txHash,
      explorerUrl: paymentResult.explorerUrl || buildExplorerUrl(txHash),
      proof: x402FailureReason
        ? { source: 'stellar-xlm-fallback', settledAfter: paymentAttempt.failureReason }
        : null,
      settlement,
    })
  }

  const paymentReconciliationRequired = paymentAttempt.outcome === 'unknown'
  // Reconciliation can also establish that the x402 charge *did* settle. That
  // is a paid call — the response was simply lost — so it is reported as one
  // instead of being counted as unpaid.
  const reconciledX402Settlement = !paymentResult.success && paymentAttempt.outcome === 'confirmed'
  const settled = paymentResult.success || reconciledX402Settlement
  const settledTxHash = paymentResult.success
    ? txHash
    : reconciledX402Settlement
      ? paymentAttempt.txHash
      : null
  // A reconciliation can establish that an earlier x402 charge did settle
  // even though its response was lost. Rebuild that settlement so the run
  // still reports the USDC asset and amount it was charged in.
  if (reconciledX402Settlement && !settlement) {
    settlement = buildSettlement(quote, {
      method: 'x402',
      asset: quote.asset,
      issuer: quote.issuer,
      network: quote.network,
      amount: quote.amount,
      txHash: paymentAttempt.txHash,
      explorerUrl: paymentAttempt.explorerUrl || buildExplorerUrl(paymentAttempt.txHash),
    })
    // Reconciliation confirmed the attempt before this settlement record
    // existed. Attach it to the same attempt so the persisted record names the
    // asset and amount that settled, without creating a second charge.
    paymentAttempt = confirmPaymentAttempt(paymentAttempt, {
      txHash: paymentAttempt.txHash,
      explorerUrl: paymentAttempt.explorerUrl,
      settlement,
    })
  }
  let networkFee
  if (paymentResult.networkFee && typeof paymentResult.networkFee === 'object') {
    networkFee = paymentResult.networkFee
  } else if (paymentResult.success) {
    const reportedFee = paymentResult.feeCharged ?? paymentResult.fee_charged ?? null
    networkFee =
      reportedFee !== null && reportedFee !== undefined
        ? normalizeNetworkFee({
            feeCharged: reportedFee,
            payer: 'orchestrator',
            source: 'direct_payment',
          })
        : normalizeNetworkFee({
            status: NETWORK_FEE_STATUSES.UNKNOWN,
            payer: 'orchestrator',
            source: 'direct_payment',
            reason: 'ledger_fee_not_reported',
          })
  } else if (paymentReconciliationRequired || paymentResult.outcome === 'unknown') {
    networkFee = normalizeNetworkFee({
      status: NETWORK_FEE_STATUSES.PENDING,
      payer: paymentReconciliationRequired ? 'facilitator' : 'orchestrator',
      source: 'payment_pending',
      reason: paymentReconciliationRequired
        ? 'payment_reconciliation_pending'
        : 'submission_uncertain',
    })
  } else if (reconciledX402Settlement) {
    networkFee = normalizeNetworkFee({
      status: NETWORK_FEE_STATUSES.UNKNOWN,
      payer: 'facilitator',
      source: 'x402_reconciled',
      reason: 'facilitator_fee_not_reported',
    })
  } else {
    networkFee = normalizeNetworkFee({
      status: NETWORK_FEE_STATUSES.NOT_APPLICABLE,
      payer: null,
      source: 'unpaid',
      reason: 'no_onchain_transfer',
    })
  }

  const receipt = buildPaymentReceipt({
    quote,
    settlement: settled ? settlement : null,
    networkFee,
  })

  return {
    result,
    executionStatus: executionError ? 'failed' : 'success',
    error: executionError,
    paymentStatus: derivePaymentStatus({
      paymentSuccess: settled,
      paymentReconciliationRequired,
      paymentAttempt,
      directPaymentOutcome,
    }),
    paymentMethod: settled ? (paymentResult.success ? 'stellar-xlm' : 'x402') : 'none',
    paymentSuccess: settled,
    paidVia: settled ? (paymentResult.success ? 'stellar-xlm-direct' : 'x402') : 'none',
    txHash: settledTxHash,
    explorerUrl: paymentResult.explorerUrl || buildExplorerUrl(settledTxHash),
    usage: capturedUsage || unavailableUsage(agent.model || null, 'no_usage_captured'),
    responseMeta: capturedResponseMeta,
    provenance: capturedProvenance,
    paymentAttempt,
    paymentReconciliationRequired,
    // Quote, settled transfer, and Stellar network fee kept explicitly separate (#130, #161).
    quote,
    settlement: settled ? settlement : null,
    quotedServiceCharge: receipt.quotedServiceCharge,
    settledTransfer: receipt.settledTransfer,
    networkFee,
    feeCharged: networkFee.stroops,
    receipt,
    quotedAmount: quote.amount,
    quotedAsset: quote.asset,
    quotedIssuer: quote.issuer,
    quotedNetwork: quote.network,
    quotedAmountExact: quote.amountExact,
    settledAmount: settled && settlement ? settlement.amount : null,
    settledAsset: settled && settlement ? settlement.asset : null,
    settledIssuer: settled && settlement ? settlement.issuer : null,
    settledNetwork: settled && settlement ? settlement.network : null,
    settledAmountExact: settled && settlement ? settlement.amountExact : null,
    warning: paymentReconciliationRequired
      ? 'x402 settlement outcome is unresolved; no fallback settlement was attempted'
      : undefined,
  }
}

/**
 * Normalize and validate a raw planning message response into a usable
 * plan, or throw with a specific `code` explaining why it was rejected.
 *
 * This is the "planning rejects an incomplete JSON result before execution"
 * guardrail (issue #150): a truncated response, a response with no text
 * content, invalid JSON, or JSON missing a `subtasks` array must never reach
 * subtask execution - each is rejected explicitly here rather than being
 * silently accepted (e.g. `{}` parses successfully but has no subtasks).
 */
export function parsePlanResponse(planResponse) {
  const meta = normalizeContent(planResponse)

  if (meta.truncated) {
    const err = new Error(
      `Planning response was truncated at the token limit (stop_reason: ${meta.stopReason})`
    )
    err.code = 'PLAN_TRUNCATED'
    throw err
  }

  if (meta.empty) {
    const err = new Error(
      `Planning response contained no text content (blocks: ${meta.blockTypes.join(', ') || 'none'})`
    )
    err.code = 'PLAN_EMPTY'
    throw err
  }

  const cleanJson = meta.text
    .replace(/```json\n?/g, '')
    .replace(/```\n?/g, '')
    .trim()

  let parsed
  try {
    parsed = JSON.parse(cleanJson)
  } catch (parseErr) {
    const err = new Error(`Planning response was not valid JSON: ${parseErr.message}`)
    err.code = 'PLAN_INVALID_JSON'
    throw err
  }

  if (!parsed || typeof parsed !== 'object' || !Array.isArray(parsed.subtasks)) {
    const err = new Error('Planning response is missing a valid "subtasks" array')
    err.code = 'PLAN_MISSING_SUBTASKS'
    throw err
  }

  return parsed
}

export const PLANNING_MODEL = 'claude-haiku-4-5-20251001'

export async function orchestrate(task, budget, broadcastFn, context = {}) {
  if (context.signal?.aborted) {
    const abortErr = new Error('Orchestration aborted before start')
    abortErr.code = 'REQUEST_ABORTED'
    throw abortErr
  }

  const startTime = Date.now()
  const results = []
  const payments = []
  const usageEntries = []
  // Every payment attempt this run produced, upserted by id so one logical
  // charge keeps one record (#131).
  let paymentAttempts = []
  const exactBudget = AssetAmount.from(budget, 'USDC')
  let totalSpent = AssetAmount.zero('USDC')
  let x402PaymentCount = 0
  let xlmFallbackCount = 0
  let unpaidCount = 0
  let accumulatedContext = ''
  // Failed output stays out of later prompts unless the caller opts in (#134).
  const failedOutputPolicy = context.failedOutputPolicy || DEFAULT_FAILED_OUTPUT_POLICY
  // Structured outcomes keyed by stepId. Dependent steps read explicit
  // `dependsOn` references from this map instead of a single overwritten
  // `accumulatedContext` string (#147).
  const outputsByStepId = new Map()

  const readiness = await currentWalletReadiness()

  broadcastFn?.({
    type: 'orchestrator_start',
    task,
    budget,
    x402Configured: !!x402Fetch,
    x402InitError,
    ...walletReadinessFields(readiness),
    paymentFlow: x402Fetch ? 'x402-http402' : 'stellar-xlm-fallback',
    timestamp: new Date().toISOString(),
  })

  const agentList = AGENTS.map(
    (a) => `- ${a.id}: ${a.capability} (cost: ${a.price} ${a.currency})`
  ).join('\n')

  let plan
  let planningUsageEntry = null
  if (context.initialDelayMs) {
    await new Promise((resolve) => setTimeout(resolve, context.initialDelayMs))
  }
  if (context.plan) {
    // Caller-supplied plans go through dependency validation (unknown,
    // forward, cyclic, duplicates) before any step executes. Unknown agents
    // are allowed through here so they become failed `AGENT_NOT_FOUND` steps
    // at execution time, preserving the internal/legacy caller contract.
    const validation = validatePlan(context.plan, { allowUnknownAgents: true })
    if (!validation.valid) throw planValidationError(validation)
    plan = validation.plan
    planningUsageEntry = recordUsageEntry('planning', null, null)
  } else {
    try {
      const planResponse = await createAnthropicMessage(
        {
          model: PLANNING_MODEL,
          max_tokens: 400,
          messages: [
            {
              role: 'user',
              content: `You are a task orchestrator for an AI agent marketplace. Break this task into 2-3 subtasks and choose which agents to use.

Available agents:
${agentList}

Task: "${task}"
Budget: ${budget} USDC

IMPORTANT: Only select agents whose total cost fits within the budget of ${budget} USDC.

Respond ONLY with valid JSON (no markdown, no code fences):
{
  "plan": "brief description of your approach",
  "subtasks": [
    {"stepId": "step-0", "agentId": "agent-id-here", "input": "what to send to the agent", "dependsOn": [], "onDependencyFailure": "skip"}
  ]
}

Each step gets a unique "stepId" (e.g. "step-0", "step-1"). "dependsOn" lists ONLY earlier step IDs whose outputs that step needs (e.g. ["step-0", "step-1"]); omit it to use the immediately preceding step. Use "onDependencyFailure": "skip" (default) or "continue" to declare what happens when a dependency fails. Never reference future or unknown step IDs.`,
            },
          ],
        },
        {
          signal: context.signal,
          onRetryAttempt: (retry) => {
            broadcastFn?.({
              type: 'anthropic_retry',
              phase: 'planning',
              attempt: retry.attempt,
              maxRetries: retry.maxRetries,
              delayMs: retry.delayMs,
              status: retry.status,
              error: retry.error,
              timestamp: new Date().toISOString(),
            })
          },
        }
      )

      // Capture usage from the successful call before parsing - a rejected
      // plan (truncated, empty, invalid JSON, or missing subtasks) still
      // consumed real provider tokens.
      planningUsageEntry = recordUsageEntry(
        'planning',
        null,
        usageFromMessage(planResponse, PLANNING_MODEL)
      )

      plan = parsePlanResponse(planResponse)

      const validated = validatePlan(plan)
      if (!validated.valid) {
        throw planValidationError(validated)
      }
      plan = validated.plan
    } catch (err) {
      // A parsed plan with invalid dependency references is rejected outright
      // before any step runs; only provider/parse failures use the fallback.
      if (err.code === 'PLAN_VALIDATION_FAILED') throw err
      logger.warn('orchestrator_planning_fallback', {
        correlationId: context.correlationId,
        code: err.code || null,
        error: err.message?.substring(0, 120),
      })
      // Only record "unavailable" if we didn't already capture real usage
      // above (e.g. the API call itself failed/timed out, vs. the call
      // succeeding but returning unparseable JSON).
      if (!planningUsageEntry) {
        planningUsageEntry = recordUsageEntry(
          'planning',
          null,
          unavailableUsage(PLANNING_MODEL, 'planning_call_failed')
        )
      }
      const subtasks = selectFallbackSubtasks(task, exactBudget)

      const fallback = {
        plan: `Multi-agent workflow: ${subtasks.map((s) => s.agentId).join(' -> ')} (${subtasks.length} agents, ${budget} USDC budget)`,
        subtasks,
      }
      const validatedFallback = validatePlan(fallback)
      plan = validatedFallback.valid
        ? validatedFallback.plan
        : { plan: fallback.plan, subtasks: [] }
    }
  }

  usageEntries.push(planningUsageEntry)

  broadcastFn?.({
    type: 'orchestrator_plan',
    plan: plan.plan,
    subtaskCount: plan.subtasks?.length || 0,
    steps: (plan.subtasks || []).map((s) => ({
      stepId: s.stepId,
      agentId: s.agentId,
      dependsOn: s.dependsOn,
      onDependencyFailure: s.onDependencyFailure,
    })),
    timestamp: new Date().toISOString(),
  })

  for (const subtask of plan.subtasks || []) {
    if (context.signal?.aborted) {
      const abortErr = new Error('Orchestration aborted')
      abortErr.code = 'REQUEST_ABORTED'
      throw abortErr
    }

    const dependsOn = subtask.dependsOn || []
    const onDependencyFailure = subtask.onDependencyFailure || 'skip'
    const implicitDependencies = subtask.implicitDependencies === true
    // Implicit sequential steps keep the #134 relay: the last successful
    // output is reused and a failed step never skips the next one. Explicit
    // `dependsOn` references use the #147 dependency contract below.
    const failedDeps = implicitDependencies ? [] : failedDependenciesFor(dependsOn, outputsByStepId)
    const dependencyContext = implicitDependencies
      ? {
          text: accumulatedContext,
          meta: {
            budget: CONTEXT_CHAR_BUDGET,
            used: accumulatedContext.length,
            dependsOn,
            included: [],
            omitted: [],
            truncated: [],
            failed: [],
            hasSignals: false,
          },
        }
      : assembleDependencyContext({ dependsOn, outputsByStepId })

    const agent = getAgentById(subtask.agentId)
    if (!agent) {
      const missing = {
        agentId: subtask.agentId,
        stepId: subtask.stepId,
        status: 'failed',
        executionStatus: 'failed',
        paymentStatus: 'not_attempted',
        output: null,
        error: stepError('AGENT_NOT_FOUND', 'Agent not found'),
        dependsOn,
        onDependencyFailure,
        dependencyContext: dependencyContext.meta,
      }
      results.push(missing)
      outputsByStepId.set(subtask.stepId, missing)
      continue
    }

    if (dependencyContext.meta.hasSignals) {
      broadcastFn?.({
        type: 'dependency_context_notice',
        stepId: subtask.stepId,
        agentId: agent.id,
        ...dependencyContext.meta,
        timestamp: new Date().toISOString(),
      })
    }

    // Explicit failure policy before any agent or payment call (#147).
    // 'skip' (default) records a structured skipped outcome and never charges;
    // 'continue' runs the step with a notice that excludes failed output.
    if (failedDeps.length > 0 && onDependencyFailure === 'skip') {
      const failedSummary = failedDeps.map((d) => `${d.stepId}: ${d.status}`).join(', ')
      const reason = `Dependency failure: ${failedSummary}; policy: skip`
      broadcastFn?.({
        type: 'dependency_skip',
        stepId: subtask.stepId,
        agentId: agent.id,
        agent: agent.name,
        dependsOn,
        failedDependencies: failedDeps,
        reason,
        timestamp: new Date().toISOString(),
      })
      const skipped = {
        agentId: agent.id,
        stepId: subtask.stepId,
        status: 'skipped',
        executionStatus: 'skipped',
        paymentStatus: 'not_attempted',
        skipped: true,
        output: null,
        reason,
        dependsOn,
        onDependencyFailure,
        dependencyContext: dependencyContext.meta,
        failedDependencies: failedDeps,
      }
      results.push(skipped)
      outputsByStepId.set(subtask.stepId, skipped)
      continue
    }

    const cost = agentCost(agent)

    if (exceedsBudget(totalSpent, cost, exactBudget)) {
      broadcastFn?.({
        ...buildBudgetLimitEvent(agent, exactBudget, totalSpent),
        agentId: agent.id,
        executionStatus: 'skipped',
        paymentStatus: 'not_attempted',
        timestamp: new Date().toISOString(),
      })
      const skipped = {
        ...buildSkipResult(agent, exactBudget, totalSpent),
        stepId: subtask.stepId,
        agentName: agent.name,
        status: 'skipped',
        dependsOn,
        onDependencyFailure,
        dependencyContext: dependencyContext.meta,
      }
      results.push(skipped)
      outputsByStepId.set(subtask.stepId, skipped)
      continue
    }

    const activeInput = buildStepInput(agent.id, subtask.input, dependencyContext.text)

    broadcastFn?.({
      type: 'agent_call',
      agent: agent.name,
      agentId: agent.id,
      stepId: subtask.stepId,
      dependsOn,
      onDependencyFailure,
      dependencyContext: dependencyContext.meta,
      input: activeInput.substring(0, 100) + (activeInput.length > 100 ? '...' : ''),
      // `cost` is the quote the run reserved for this step, in the registry's
      // currency. The settled asset/amount are reported on agent_response and
      // payment events once the payment path confirms them (#130).
      cost: agent.price,
      currency: agent.currency,
      quoted: true,
      paymentFlow: x402Fetch ? 'x402-http402' : 'stellar-xlm-fallback',
      timestamp: new Date().toISOString(),
    })

    const agentResponse = await callAgentViaX402(agent, activeInput, broadcastFn, context)

    if (agentResponse?.paymentAttempt) {
      paymentAttempts = upsertPaymentAttempt(paymentAttempts, agentResponse.paymentAttempt)
    }

    if (agentResponse?.paymentReconciliationRequired) {
      broadcastFn?.({
        type: 'payment_reconciliation_required',
        agent: agent.name,
        agentId: agent.id,
        attemptId: agentResponse.paymentAttempt.id,
        paymentOutcome: agentResponse.paymentAttempt.outcome,
        failureReason: agentResponse.paymentAttempt.failureReason,
        amount: agent.price,
        currency: agent.currency,
        paymentAttempt: agentResponse.paymentAttempt,
        timestamp: new Date().toISOString(),
      })
    }

    totalSpent = totalSpent.plus(cost)

    const bucket = paymentBucket(agentResponse.paidVia)
    if (bucket === 'x402') x402PaymentCount += 1
    else if (bucket === 'stellar-xlm') xlmFallbackCount += 1
    else unpaidCount += 1

    // Provider token usage is tracked independently of the settled
    // marketplace charge (agent.price / cost, accumulated into totalSpent
    // above) - it never alters or substitutes for that settled amount.
    const stepUsageEntry = recordUsageEntry('agent', agent.id, agentResponse.usage)
    usageEntries.push(stepUsageEntry)

    // Surface truncation/empty-content explicitly rather than letting a
    // cut-off or blank agent output pass silently as a normal result.
    if (agentResponse.responseMeta?.truncated || agentResponse.responseMeta?.empty) {
      broadcastFn?.({
        type: 'agent_response_incomplete',
        agent: agent.name,
        agentId: agent.id,
        truncated: !!agentResponse.responseMeta.truncated,
        empty: !!agentResponse.responseMeta.empty,
        stopReason: agentResponse.responseMeta.stopReason,
        timestamp: new Date().toISOString(),
      })
    }

    const stepOutcome = classifyStepOutcome({
      executionStatus: agentResponse.executionStatus,
      output: agentResponse.result,
      provenance: agentResponse.provenance,
    })

    const agentResult = {
      agentId: agent.id,
      stepId: subtask.stepId,
      status: stepOutcome,
      dependsOn,
      onDependencyFailure,
      dependencyContext: dependencyContext.meta,
      agentName: agent.name,
      model: agent.model,
      input: subtask.input,
      output: agentResponse.result,
      // Execution and payment are reported independently (#134): a failed step
      // keeps any charge that settled, and a successful one may be unpaid.
      executionStatus: agentResponse.executionStatus,
      paymentStatus: agentResponse.paymentStatus,
      error: agentResponse.error || null,
      // `cost`/`currency` remain the quoted price for compatibility. The
      // settled values below report what was actually transferred (#130).
      cost: agent.price,
      currency: agent.currency,
      quote: agentResponse.quote || null,
      quotedAmount: agentResponse.quotedAmount ?? agent.price,
      quotedAsset: agentResponse.quotedAsset ?? agent.currency,
      quotedIssuer: agentResponse.quotedIssuer ?? null,
      quotedNetwork: agentResponse.quotedNetwork ?? null,
      quotedAmountExact: agentResponse.quotedAmountExact || null,
      settlement: agentResponse.settlement || null,
      settledAmount: agentResponse.settledAmount ?? null,
      settledAsset: agentResponse.settledAsset ?? null,
      settledIssuer: agentResponse.settledIssuer ?? null,
      settledNetwork: agentResponse.settledNetwork ?? null,
      settledAmountExact: agentResponse.settledAmountExact || null,
      quotedServiceCharge: agentResponse.quotedServiceCharge || null,
      settledTransfer: agentResponse.settledTransfer || null,
      networkFee: agentResponse.networkFee || null,
      feeCharged: agentResponse.feeCharged ?? null,
      receipt: agentResponse.receipt || null,
      paidVia: agentResponse.paidVia,
      paymentSuccess: agentResponse.paymentSuccess,
      txHash: agentResponse.txHash || null,
      explorerUrl: agentResponse.explorerUrl || null,
      usage: stepUsageEntry,
      // Content-block normalization metadata (issue #150) - null for x402
      // remote calls, where no raw Anthropic response exists to normalize.
      responseMeta: agentResponse.responseMeta || null,
      // Output provenance (issue #151) - identifies demo/fallback/live responses
      provenance: agentResponse.provenance || null,
      // The persisted attempt for this step (#131) — an `unknown` outcome
      // stays visible here as a pending charge, never as a settled one.
      paymentAttempt: agentResponse.paymentAttempt || null,
      paymentReconciliationRequired: !!agentResponse.paymentReconciliationRequired,
    }

    results.push(agentResult)
    outputsByStepId.set(subtask.stepId, agentResult)
    accumulatedContext = nextStepContext(accumulatedContext, agentResult, failedOutputPolicy)
    payments.push(agentResponse)

    broadcastFn?.({
      type: 'agent_response',
      agent: agent.name,
      agentId: agent.id,
      stepId: subtask.stepId,
      status: stepOutcome,
      dependsOn,
      onDependencyFailure,
      dependencyContext: dependencyContext.meta,
      resultPreview:
        typeof agentResponse.result === 'string' ? agentResponse.result.substring(0, 150) : '',
      executionStatus: agentResponse.executionStatus,
      paymentStatus: agentResponse.paymentStatus,
      error: agentResponse.error || null,
      cost: agent.price,
      currency: agent.currency,
      quotedAmount: agentResponse.quotedAmount ?? agent.price,
      quotedAsset: agentResponse.quotedAsset ?? agent.currency,
      // What actually settled for this step, in its own asset (#130).
      settledAmount: agentResponse.settledAmount ?? null,
      settledAsset: agentResponse.settledAsset ?? null,
      settledIssuer: agentResponse.settledIssuer ?? null,
      settledNetwork: agentResponse.settledNetwork ?? null,
      paidVia: agentResponse.paidVia,
      txHash: agentResponse.txHash || null,
      explorerUrl: agentResponse.explorerUrl || null,
      // Output provenance - distinguishes live, demo, and remote responses
      provenance: agentResponse.provenance || null,
      // The step's payment attempt, persisted by the route as soon as it
      // is observed so it survives a crash before completeRun (#131).
      paymentAttempt: agentResponse.paymentAttempt || null,
      timestamp: new Date().toISOString(),
    })

    if (agentResponse.paymentSuccess) {
      logger.info('payment_settled', {
        correlationId: context.correlationId,
        agentId: agent.id,
        paymentMethod: agentResponse.paidVia,
        txHash: agentResponse.txHash || null,
      })
      broadcastFn?.({
        type: 'payment',
        from: 'Orchestrator',
        to: agent.name,
        // The settled amount and asset, never the quote standing in for them.
        amount: agentResponse.settledAmount,
        currency: agentResponse.settledAsset,
        asset: agentResponse.settledAsset,
        issuer: agentResponse.settledIssuer,
        network: agentResponse.settledNetwork,
        quotedAmount: agentResponse.quotedAmount,
        quotedAsset: agentResponse.quotedAsset,
        networkFee: agentResponse.networkFee || null,
        method: agentResponse.paidVia,
        settlementPolicy: agentResponse.settlement?.policy || null,
        txHash: agentResponse.txHash,
        explorerUrl: agentResponse.explorerUrl,
        timestamp: new Date().toISOString(),
      })
    }
  }

  const elapsed = Date.now() - startTime
  const budgetExhausted = isBudgetExhausted(totalSpent, exactBudget)
  const paymentProtocol = paymentProtocolSummary(x402PaymentCount, xlmFallbackCount)
  const successfulPayments = payments.filter((p) => p.paymentSuccess)
  const successfulTxs = successfulPayments.filter((p) => p.txHash)
  // Settled totals are per asset. Nothing here adds an XLM settlement to a
  // USDC total: there is no conversion policy in this repository (#130).
  const settledTotals = summarizeSettledTotals(payments.map((payment) => payment.settlement))
  const settledSummary = formatSettledTotals(settledTotals)
  // Stellar network fees are aggregated in native XLM stroops and kept strictly
  // separate from marketplace quotes and settled service transfers (#161).
  const networkFeeSummary = summarizeNetworkFees(payments.map((payment) => payment.networkFee))
  const quotedTotal = formatAmount(totalSpent)
  const paymentAttemptSummary = summarizePaymentAttempts(paymentAttempts)
  const pendingPaymentCount = paymentAttempts.filter(
    (attempt) => attempt.outcome === 'unknown' || attempt.outcome === 'pending'
  ).length
  // Provider token usage, aggregated separately from the settled marketplace
  // totals above (totalSpent / paymentProtocol / etc. are untouched by this).
  const usageSummary = summarizeUsageByPhase(usageEntries)
  const outcome = deriveRunOutcome(results)
  const stepCounts = countSteps(results)

  broadcastFn?.({
    type: 'orchestrator_complete',
    outcome,
    stepCounts,
    // `totalSpent` is the quoted/reserved amount the budget guardrail tracked.
    // Settled totals are reported separately, per asset (#130).
    totalSpent: quotedTotal,
    totalSpentExact: totalSpent.toJSON(),
    quotedTotal,
    quotedTotalExact: totalSpent.toJSON(),
    settledTotals,
    settledSummary,
    networkFeeSummary,
    settlementConversionPolicy: SETTLEMENT_CONVERSION_POLICY,
    agentsUsed: countUsed(results),
    agentsSkipped: countSkipped(results),
    elapsed: `${elapsed}ms`,
    budgetExhausted,
    paymentProtocol,
    x402PaymentCount,
    xlmFallbackCount,
    unpaidCount,
    ...walletReadinessFields(readiness),
    usageSummary,
    paymentAttemptSummary,
    pendingPaymentCount,
    timestamp: new Date().toISOString(),
  })

  return {
    task,
    // completed | partial | failed, derived from the steps' executionStatus.
    outcome,
    stepCounts,
    plan: plan.plan,
    budget: typeof budget === 'number' ? budget : exactBudget.toNumber(),
    budgetExact: exactBudget.toJSON(),
    // Quoted/reserved cost: the sum of the prices the budget guardrail admitted
    // for this run. This is what `totalSpent` has always meant; it is not a
    // settled total, and `quotedTotal` says so explicitly (#130).
    totalSpent: quotedTotal,
    totalSpentExact: totalSpent.toJSON(),
    quotedTotal,
    quotedTotalExact: totalSpent.toJSON(),
    // What actually settled, grouped by asset (and issuer/network). XLM and
    // USDC are never added together.
    settledTotals,
    settledSummary,
    networkFeeSummary,
    directTransferFeePolicy: config.directTransferFee,
    settledPaymentCount: successfulPayments.length,
    settlementConversionPolicy: SETTLEMENT_CONVERSION_POLICY,
    budgetExhausted,
    agentsUsed: countUsed(results),
    agentsSkipped: countSkipped(results),
    paymentProtocol,
    x402PaymentCount,
    xlmFallbackCount,
    unpaidCount,
    x402Configured: !!x402Fetch,
    ...walletReadinessFields(readiness),
    results,
    payments: successfulPayments,
    txCount: successfulTxs.length,
    elapsed: `${elapsed}ms`,
    // Provider token usage - kept as its own namespace, never merged into
    // or masquerading as the settled marketplace charges above.
    usage: {
      entries: usageEntries,
      summary: usageSummary,
    },
    // Payment attempts, so run history can persist them and a later
    // reconciliation pass can resolve the unknown ones (#131).
    paymentAttempts,
    paymentAttemptSummary,
    pendingPaymentCount,
  }
}

export const activePlansStore = new Map()

export async function previewOrchestration(task, budget, broadcastFn, context = {}) {
  if (context.signal?.aborted) {
    const abortErr = new Error('Orchestration preview aborted before start')
    abortErr.code = 'REQUEST_ABORTED'
    throw abortErr
  }

  const exactBudget = AssetAmount.from(budget, 'USDC')
  let totalQuote = AssetAmount.zero('USDC')

  const readiness = await currentWalletReadiness()

  broadcastFn?.({
    type: 'orchestrator_preview_start',
    task,
    budget,
    x402Configured: !!x402Fetch,
    timestamp: new Date().toISOString(),
  })

  const agentList = AGENTS.map(
    (a) => `- ${a.id}: ${a.capability} (cost: ${a.price} ${a.currency})`
  ).join('\n')

  let plan
  let planningUsageEntry = null

  if (context.initialDelayMs) {
    await new Promise((resolve) => setTimeout(resolve, context.initialDelayMs))
  }

  if (context.plan) {
    // Caller-supplied plans go through the exact same validation (including
    // unknown/forward/cyclic dependency checks) before any step executes.
    const validation = validatePlan(context.plan)
    if (!validation.valid) throw planValidationError(validation)
    plan = validation.plan
    planningUsageEntry = recordUsageEntry('planning', null, null)
  } else {
    try {
      const planResponse = await createAnthropicMessage(
        {
          model: PLANNING_MODEL,
          max_tokens: 400,
          messages: [
            {
              role: 'user',
              content: `You are a task orchestrator for an AI agent marketplace. Break this task into 2-3 subtasks and choose which agents to use.

Available agents:
${agentList}

Task: "${task}"
Budget: ${budget} USDC

IMPORTANT: Only select agents whose total cost fits within the budget of ${budget} USDC.

Respond ONLY with valid JSON (no markdown, no code fences):
{
  "plan": "brief description of your approach",
  "subtasks": [
    {"stepId": "step-0", "agentId": "agent-id-here", "input": "what to send to the agent", "dependsOn": [], "onDependencyFailure": "skip"}
  ]
}

Each step gets a unique "stepId" (e.g. "step-0", "step-1"). "dependsOn" lists ONLY earlier step IDs whose outputs that step needs (e.g. ["step-0", "step-1"]); omit it to use the immediately preceding step. Use "onDependencyFailure": "skip" (default) or "continue" to declare what happens when a dependency fails. Never reference future or unknown step IDs.`,
            },
          ],
        },
        {
          signal: context.signal,
          onRetryAttempt: (retry) => {
            broadcastFn?.({
              type: 'anthropic_retry',
              phase: 'planning',
              attempt: retry.attempt,
              maxRetries: retry.maxRetries,
              delayMs: retry.delayMs,
              status: retry.status,
              error: retry.error,
              timestamp: new Date().toISOString(),
            })
          },
        }
      )

      planningUsageEntry = recordUsageEntry(
        'planning',
        null,
        usageFromMessage(planResponse, PLANNING_MODEL)
      )

      plan = parsePlanResponse(planResponse)

      const validated = validatePlan(plan)
      if (!validated.valid) {
        throw planValidationError(validated)
      }
      plan = validated.plan
    } catch (err) {
      if (err.code === 'PLAN_VALIDATION_FAILED') throw err
      logger.warn('orchestrator_preview_planning_fallback', {
        correlationId: context.correlationId,
        code: err.code || null,
        error: err.message?.substring(0, 120),
      })
      if (!planningUsageEntry) {
        planningUsageEntry = recordUsageEntry(
          'planning',
          null,
          unavailableUsage(PLANNING_MODEL, 'planning_call_failed')
        )
      }
      const subtasks = selectFallbackSubtasks(task, exactBudget)

      const fallback = {
        plan: `Multi-agent workflow: ${subtasks.map((s) => s.agentId).join(' → ')} (${subtasks.length} agents, ${budget} USDC budget)`,
        subtasks,
      }
      const validatedFallback = validatePlan(fallback)
      plan = validatedFallback.valid
        ? validatedFallback.plan
        : { plan: fallback.plan, subtasks: [] }
    }
  }

  const steps = []
  const pricesAtPreview = {}

  for (const subtask of plan.subtasks || []) {
    const agent = getAgentById(subtask.agentId)
    if (!agent) {
      const err = new Error(`Agent not found: ${subtask.agentId}`)
      err.code = 'AGENT_NOT_FOUND'
      throw err
    }
    const cost = agentCost(agent)
    totalQuote = totalQuote.plus(cost)
    pricesAtPreview[agent.id] = agent.price

    steps.push({
      stepId: subtask.stepId,
      agentId: agent.id,
      agentName: agent.name,
      model: agent.model,
      input: subtask.input,
      dependsOn: subtask.dependsOn || [],
      dependencies: subtask.dependsOn || [],
      onDependencyFailure: subtask.onDependencyFailure || 'skip',
      quote: formatAmount(cost),
      quoteExact: cost.toJSON(),
      quotedCost: formatAmount(cost),
      quotedAsset: agent.currency || 'USDC',
      currency: agent.currency || 'USDC',
    })
  }

  const planId = `plan_${Date.now()}_${crypto.randomBytes(4).toString('hex')}`
  const expiresAt = new Date(Date.now() + 15 * 60 * 1000).toISOString()

  const planRecord = {
    planId,
    task,
    budget: typeof budget === 'number' ? budget : exactBudget.toNumber(),
    budgetExact: exactBudget.toJSON(),
    plan: plan.plan,
    subtasks: plan.subtasks,
    steps,
    totalQuote: formatAmount(totalQuote),
    totalQuoteExact: totalQuote.toJSON(),
    pricesAtPreview,
    createdAt: new Date().toISOString(),
    expiresAt,
  }

  activePlansStore.set(planId, planRecord)

  broadcastFn?.({
    type: 'orchestrator_preview_complete',
    planId,
    totalQuote: planRecord.totalQuote,
    stepCount: steps.length,
    expiresAt,
    timestamp: new Date().toISOString(),
  })

  return {
    planId,
    task,
    budget: planRecord.budget,
    budgetExact: planRecord.budgetExact,
    plan: plan.plan,
    steps,
    totalQuote: planRecord.totalQuote,
    totalQuoteExact: planRecord.totalQuoteExact,
    expiresAt,
    usage: {
      entries: [planningUsageEntry],
      summary: summarizeUsageByPhase([planningUsageEntry]),
    },
    x402Configured: !!x402Fetch,
    ...walletReadinessFields(readiness),
  }
}

export async function executePlan(planId, broadcastFn, context = {}) {
  const planRecord = activePlansStore.get(planId)
  if (!planRecord) {
    const err = new Error(`Plan '${planId}' not found or already executed`)
    err.status = 404
    err.code = 'PLAN_NOT_FOUND'
    throw err
  }

  if (Date.now() > new Date(planRecord.expiresAt).getTime()) {
    activePlansStore.delete(planId)
    const err = new Error(
      `Plan quote has expired at ${planRecord.expiresAt}. Please request a new preview.`
    )
    err.status = 400
    err.code = 'QUOTE_EXPIRED'
    throw err
  }

  for (const subtask of planRecord.subtasks) {
    const agent = getAgentById(subtask.agentId)
    if (!agent) {
      activePlansStore.delete(planId)
      const err = new Error(`Agent '${subtask.agentId}' no longer exists`)
      err.status = 400
      err.code = 'AGENT_NOT_FOUND'
      throw err
    }
    const currentPrice = agent.price
    const previewPrice = planRecord.pricesAtPreview[subtask.agentId]
    if (currentPrice !== previewPrice) {
      activePlansStore.delete(planId)
      const err = new Error(
        `Agent '${subtask.agentId}' pricing has changed from ${previewPrice} to ${currentPrice}. Please request a new preview.`
      )
      err.status = 400
      err.code = 'QUOTE_CHANGED'
      throw err
    }
  }

  activePlansStore.delete(planId)

  return orchestrate(planRecord.task, planRecord.budget, broadcastFn, {
    ...context,
    plan: {
      plan: planRecord.plan,
      subtasks: planRecord.subtasks,
    },
  })
}
