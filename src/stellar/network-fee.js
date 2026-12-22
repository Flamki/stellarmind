/**
 * Stellar Network Fee Policy, Unit Conversion & Receipt Separation (issue #161).
 *
 * Keeps Stellar ledger transaction fees strictly separate from marketplace
 * service quotes and settled transfers:
 *
 * - Units: Stellar fees are denominated in integer stroops (1 XLM = 10,000,000
 *   stroops). All conversions use exact BigInt arithmetic so small fees such as
 *   100 stroops (0.00001 XLM) or 1 stroop (0.0000001 XLM) never lose precision
 *   or round to 0.00.
 * - Policy bounds: direct transfers use a configurable base fee with a safe
 *   default (100 stroops = 0.00001 XLM) and an enforced maximum cap (default
 *   10,000 stroops = 0.001 XLM, hard ceiling 1,000,000 stroops = 0.1 XLM).
 * - Explicit status: every receipt and transaction record labels its network
 *   fee as `charged`, `pending`, `unknown`, or `not_applicable` so missing or
 *   in-flight fees are never silently displayed as zero.
 */

export const STROOPS_PER_XLM = 10_000_000n
export const STELLAR_MIN_BASE_FEE_STROOPS = 100
export const DEFAULT_DIRECT_TX_FEE_STROOPS = 100
export const DEFAULT_DIRECT_TX_MAX_FEE_STROOPS = 10_000
export const HARD_MAX_DIRECT_TX_FEE_STROOPS = 1_000_000

export const NETWORK_FEE_STATUSES = Object.freeze({
  CHARGED: 'charged',
  PENDING: 'pending',
  UNKNOWN: 'unknown',
  NOT_APPLICABLE: 'not_applicable',
})

export class FeePolicyError extends Error {
  constructor(message, code = 'INVALID_FEE_POLICY') {
    super(message)
    this.name = 'FeePolicyError'
    this.code = code
  }
}

/**
 * Parse a non-negative integer stroop value (number, bigint, or decimal integer
 * string). Returns null when invalid or absent.
 */
export function parseStroops(value) {
  if (value === null || value === undefined || value === '') return null
  if (typeof value === 'bigint') {
    return value >= 0n ? value : null
  }
  if (typeof value === 'number') {
    if (!Number.isSafeInteger(value) || value < 0) return null
    return BigInt(value)
  }
  if (typeof value === 'string') {
    const trimmed = value.trim()
    if (!/^\d+$/.test(trimmed)) return null
    return BigInt(trimmed)
  }
  return null
}

/**
 * Convert integer stroops into an exact 7-decimal XLM string (e.g. 100 -> "0.0000100").
 */
export function stroopsToExactXlm(value) {
  const stroops = parseStroops(value)
  if (stroops === null) return null
  const whole = stroops / STROOPS_PER_XLM
  const frac = (stroops % STROOPS_PER_XLM).toString().padStart(7, '0')
  return `${whole.toString()}.${frac}`
}

/**
 * Format integer stroops into a human-readable XLM decimal string that preserves
 * small nonzero values without ever rounding them to "0.00":
 * - 0 -> "0.00"
 * - 1 -> "0.0000001"
 * - 100 -> "0.00001"
 * - 2500 -> "0.00025"
 * - 10000000 -> "1.00"
 */
export function stroopsToDisplayXlm(value) {
  const stroops = parseStroops(value)
  if (stroops === null) return null
  if (stroops === 0n) return '0.00'
  const whole = stroops / STROOPS_PER_XLM
  const frac7 = (stroops % STROOPS_PER_XLM).toString().padStart(7, '0')
  const trimmed = frac7.replace(/0+$/, '')
  if (trimmed.length === 0) return `${whole.toString()}.00`
  if (trimmed.length === 1) return `${whole.toString()}.${trimmed}0`
  return `${whole.toString()}.${trimmed}`
}

function parsePolicyInt(raw, fallback, name) {
  if (raw === undefined || raw === null || String(raw).trim() === '') return fallback
  const text = String(raw).trim()
  if (!/^\d+$/.test(text)) {
    throw new FeePolicyError(
      `${name} must be a positive integer in stroops (received "${raw}")`,
      'INVALID_FEE_POLICY'
    )
  }
  const num = Number.parseInt(text, 10)
  if (!Number.isSafeInteger(num)) {
    throw new FeePolicyError(`${name} is out of safe integer range`, 'INVALID_FEE_POLICY')
  }
  return num
}

/**
 * Resolve and validate the bounded fee policy for direct Stellar transfers.
 *
 * @param {object} [env]
 * @param {string|number} [env.baseFeeStroops] - configured fee per operation in stroops (default 100)
 * @param {string|number} [env.maxFeeStroops] - maximum allowed fee per operation in stroops (default 10,000)
 */
export function resolveDirectFeePolicy(env = {}) {
  const maxFeeStroops = parsePolicyInt(
    env.maxFeeStroops,
    DEFAULT_DIRECT_TX_MAX_FEE_STROOPS,
    'STELLAR_DIRECT_MAX_FEE_STROOPS'
  )
  const baseFeeStroops = parsePolicyInt(
    env.baseFeeStroops,
    DEFAULT_DIRECT_TX_FEE_STROOPS,
    'STELLAR_DIRECT_BASE_FEE_STROOPS'
  )

  if (maxFeeStroops < STELLAR_MIN_BASE_FEE_STROOPS) {
    throw new FeePolicyError(
      `STELLAR_DIRECT_MAX_FEE_STROOPS (${maxFeeStroops}) cannot be below Stellar minimum base fee (${STELLAR_MIN_BASE_FEE_STROOPS} stroops)`
    )
  }
  if (maxFeeStroops > HARD_MAX_DIRECT_TX_FEE_STROOPS) {
    throw new FeePolicyError(
      `STELLAR_DIRECT_MAX_FEE_STROOPS (${maxFeeStroops}) exceeds hard safety ceiling (${HARD_MAX_DIRECT_TX_FEE_STROOPS} stroops)`
    )
  }
  if (baseFeeStroops < STELLAR_MIN_BASE_FEE_STROOPS) {
    throw new FeePolicyError(
      `STELLAR_DIRECT_BASE_FEE_STROOPS (${baseFeeStroops}) cannot be below Stellar minimum base fee (${STELLAR_MIN_BASE_FEE_STROOPS} stroops)`
    )
  }
  if (baseFeeStroops > maxFeeStroops) {
    throw new FeePolicyError(
      `STELLAR_DIRECT_BASE_FEE_STROOPS (${baseFeeStroops}) cannot exceed STELLAR_DIRECT_MAX_FEE_STROOPS (${maxFeeStroops})`
    )
  }

  return Object.freeze({
    unit: 'stroops',
    asset: 'XLM',
    stroopsPerXlm: STROOPS_PER_XLM.toString(),
    minFeeStroops: STELLAR_MIN_BASE_FEE_STROOPS,
    defaultFeeStroops: DEFAULT_DIRECT_TX_FEE_STROOPS,
    baseFeeStroops,
    maxFeeStroops,
    hardMaxFeeStroops: HARD_MAX_DIRECT_TX_FEE_STROOPS,
    baseFeeXlm: stroopsToDisplayXlm(baseFeeStroops),
    baseFeeExactXlm: stroopsToExactXlm(baseFeeStroops),
    maxFeeXlm: stroopsToDisplayXlm(maxFeeStroops),
    maxFeeExactXlm: stroopsToExactXlm(maxFeeStroops),
  })
}

/**
 * Select a bounded transaction fee in stroops under `feePolicy`.
 *
 * - An explicit `requestedFeeStroops` exceeding `maxTotalStroops` is rejected
 *   with `FEE_EXCEEDS_MAX` when `rejectOnExceed` is true.
 * - A dynamic network suggestion (`suggestedBaseFeeStroops`) is clamped into
 *   `[minTotalStroops, maxTotalStroops]` and flagged with `capped: true`.
 */
export function selectBoundedTransactionFee({
  feePolicy = resolveDirectFeePolicy(),
  requestedFeeStroops = null,
  suggestedBaseFeeStroops = null,
  operationCount = 1,
  rejectOnExceed = true,
} = {}) {
  const ops = Math.max(1, Number.isInteger(operationCount) ? operationCount : 1)
  const minTotal = feePolicy.minFeeStroops * ops
  const maxTotal = feePolicy.maxFeeStroops * ops

  if (requestedFeeStroops !== null && requestedFeeStroops !== undefined) {
    const parsed = parseStroops(requestedFeeStroops)
    if (parsed === null || parsed < BigInt(minTotal)) {
      throw new FeePolicyError(
        `Requested transaction fee (${requestedFeeStroops}) must be an integer >= ${minTotal} stroops`,
        'INVALID_FEE_REQUEST'
      )
    }
    const num = Number(parsed)
    if (num > maxTotal) {
      if (rejectOnExceed) {
        const err = new FeePolicyError(
          `Requested transaction fee (${num} stroops / ${stroopsToDisplayXlm(num)} XLM) exceeds policy maximum (${maxTotal} stroops / ${stroopsToDisplayXlm(maxTotal)} XLM)`,
          'FEE_EXCEEDS_MAX'
        )
        err.requestedFeeStroops = num
        err.maxFeeStroops = maxTotal
        throw err
      }
      return {
        feeStroops: String(maxTotal),
        feeXlm: stroopsToDisplayXlm(maxTotal),
        maxFeeStroops: String(maxTotal),
        capped: true,
        source: 'policy_cap',
      }
    }
    return {
      feeStroops: String(num),
      feeXlm: stroopsToDisplayXlm(num),
      maxFeeStroops: String(maxTotal),
      capped: false,
      source: 'explicit_request',
    }
  }

  if (suggestedBaseFeeStroops !== null && suggestedBaseFeeStroops !== undefined) {
    const parsed = parseStroops(suggestedBaseFeeStroops)
    if (parsed !== null) {
      const candidate = Number(parsed) * ops
      const bounded = Math.max(minTotal, Math.min(maxTotal, candidate))
      return {
        feeStroops: String(bounded),
        feeXlm: stroopsToDisplayXlm(bounded),
        maxFeeStroops: String(maxTotal),
        capped: candidate > maxTotal,
        source: candidate > maxTotal ? 'fee_stats_capped' : 'fee_stats',
      }
    }
  }

  const defaultTotal = Math.min(maxTotal, Math.max(minTotal, feePolicy.baseFeeStroops * ops))
  return {
    feeStroops: String(defaultTotal),
    feeXlm: stroopsToDisplayXlm(defaultTotal),
    maxFeeStroops: String(maxTotal),
    capped: false,
    source: 'policy_default',
  }
}

/**
 * Normalize a transaction or payment network fee into an explicit structure
 * that never conflates unknown/pending fees with 0 XLM.
 */
export function normalizeNetworkFee({
  feeCharged = null,
  maxFee = null,
  status = null,
  payer = null,
  source = 'unavailable',
  reason = null,
} = {}) {
  const maxStroops = parseStroops(maxFee)
  const maxFeeStroops = maxStroops !== null ? maxStroops.toString() : null
  const maxFeeAmount = maxStroops !== null ? stroopsToDisplayXlm(maxStroops) : null

  const chargedStroops = parseStroops(feeCharged)
  if (chargedStroops !== null && (!status || status === NETWORK_FEE_STATUSES.CHARGED)) {
    const amount = stroopsToDisplayXlm(chargedStroops)
    const amountExact = stroopsToExactXlm(chargedStroops)
    return {
      status: NETWORK_FEE_STATUSES.CHARGED,
      asset: 'XLM',
      unit: 'stroops',
      stroops: chargedStroops.toString(),
      amount,
      amountExact,
      display: `${amount} XLM`,
      maxFeeStroops,
      maxFeeAmount,
      payer,
      source,
      reason: null,
    }
  }

  const normalizedStatus =
    status === NETWORK_FEE_STATUSES.PENDING
      ? NETWORK_FEE_STATUSES.PENDING
      : status === NETWORK_FEE_STATUSES.NOT_APPLICABLE
        ? NETWORK_FEE_STATUSES.NOT_APPLICABLE
        : NETWORK_FEE_STATUSES.UNKNOWN

  const display =
    normalizedStatus === NETWORK_FEE_STATUSES.PENDING
      ? 'Pending'
      : normalizedStatus === NETWORK_FEE_STATUSES.NOT_APPLICABLE
        ? 'N/A'
        : 'Unknown'

  return {
    status: normalizedStatus,
    asset: 'XLM',
    unit: 'stroops',
    stroops: null,
    amount: null,
    amountExact: null,
    display,
    maxFeeStroops,
    maxFeeAmount,
    payer,
    source,
    reason:
      reason ||
      (normalizedStatus === NETWORK_FEE_STATUSES.PENDING ? 'fee_pending' : 'fee_unavailable'),
  }
}

/**
 * Build a normalized payment receipt separating:
 * 1. `quotedServiceCharge` (the marketplace price quoted for the agent)
 * 2. `settledTransfer` (the actual value transferred to pay for the service)
 * 3. `networkFee` (the Stellar ledger fee paid in native XLM, or pending/unknown)
 */
export function buildPaymentReceipt({ quote = null, settlement = null, networkFee = null } = {}) {
  const normalizedFee =
    networkFee && typeof networkFee === 'object' && typeof networkFee.status === 'string'
      ? networkFee
      : normalizeNetworkFee({ status: NETWORK_FEE_STATUSES.UNKNOWN, reason: 'fee_not_recorded' })

  return {
    quotedServiceCharge: quote
      ? {
          amount: quote.amount ?? null,
          amountExact: quote.amountExact ?? null,
          asset: quote.asset ?? 'USDC',
          issuer: quote.issuer ?? null,
          network: quote.network ?? null,
        }
      : null,
    settledTransfer:
      settlement && settlement.success === true
        ? {
            settled: true,
            method: settlement.method || null,
            amount: settlement.amount ?? null,
            amountExact: settlement.amountExact ?? null,
            asset: settlement.asset ?? null,
            issuer: settlement.issuer ?? null,
            network: settlement.network ?? null,
            txHash: settlement.txHash ?? null,
            explorerUrl: settlement.explorerUrl ?? null,
            policy: settlement.policy ?? null,
          }
        : {
            settled: false,
            method: settlement?.method || 'none',
            amount: null,
            amountExact: null,
            asset: null,
            issuer: null,
            network: null,
            txHash: null,
            explorerUrl: null,
            policy: null,
          },
    networkFee: normalizedFee,
  }
}

/**
 * Aggregate normalized network fees across a run using exact BigInt stroops.
 * Network fees are always reported separately from service charges and
 * explicitly track pending/unknown fee counts.
 */
export function summarizeNetworkFees(fees = []) {
  let totalStroops = 0n
  let chargedCount = 0
  let pendingCount = 0
  let unknownCount = 0
  let notApplicableCount = 0

  for (const fee of fees || []) {
    if (!fee || typeof fee !== 'object') continue
    if (fee.status === NETWORK_FEE_STATUSES.CHARGED) {
      const parsed = parseStroops(fee.stroops)
      if (parsed !== null) {
        totalStroops += parsed
        chargedCount += 1
        continue
      }
    }
    if (fee.status === NETWORK_FEE_STATUSES.PENDING) pendingCount += 1
    else if (fee.status === NETWORK_FEE_STATUSES.NOT_APPLICABLE) notApplicableCount += 1
    else unknownCount += 1
  }

  const hasChargedFees = chargedCount > 0
  const hasUnresolvedFees = pendingCount > 0 || unknownCount > 0
  const totalAmount = hasChargedFees ? stroopsToDisplayXlm(totalStroops) : null
  const totalAmountExact = hasChargedFees ? stroopsToExactXlm(totalStroops) : null

  let summaryText
  if (hasChargedFees && !hasUnresolvedFees) {
    summaryText = `${totalAmount} XLM`
  } else if (hasChargedFees && hasUnresolvedFees) {
    const unresolvedParts = []
    if (pendingCount > 0) unresolvedParts.push(`${pendingCount} pending`)
    if (unknownCount > 0) unresolvedParts.push(`${unknownCount} unknown`)
    summaryText = `${totalAmount} XLM (+ ${unresolvedParts.join(', ')})`
  } else if (pendingCount > 0 && unknownCount === 0) {
    summaryText = `Pending (${pendingCount})`
  } else if (unknownCount > 0) {
    summaryText =
      pendingCount > 0
        ? `Pending (${pendingCount}), Unknown (${unknownCount})`
        : `Unknown (${unknownCount})`
  } else {
    summaryText = 'none'
  }

  return {
    asset: 'XLM',
    unit: 'stroops',
    totalStroops: hasChargedFees ? totalStroops.toString() : null,
    totalAmount,
    totalAmountExact,
    chargedCount,
    pendingCount,
    unknownCount,
    notApplicableCount,
    hasUnresolvedFees,
    summary: summaryText,
  }
}
