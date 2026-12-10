/**
 * Bounded Stellar network fee policy and lossless stroop-to-XLM normalization (#161).
 *
 * Units: Stellar transaction fees are denominated in stroops (1 XLM = 10,000,000 stroops).
 * Network fees are always tracked separately from agent service quotes and settled transfers.
 */

export const STROOPS_PER_XLM = 10_000_000n
export const DEFAULT_DIRECT_FEE_STROOPS = 100
export const MIN_DIRECT_FEE_STROOPS = 100
export const MAX_DIRECT_FEE_STROOPS = 100_000 // 0.01 XLM cap for direct transfers

export const DIRECT_FEE_POLICY = Object.freeze({
  unit: 'stroops',
  defaultStroops: DEFAULT_DIRECT_FEE_STROOPS,
  minStroops: MIN_DIRECT_FEE_STROOPS,
  maxStroops: MAX_DIRECT_FEE_STROOPS,
  defaultXlm: stroopsToXlm(DEFAULT_DIRECT_FEE_STROOPS),
  maxXlm: stroopsToXlm(MAX_DIRECT_FEE_STROOPS),
})

/**
 * Convert an integer stroop amount to a 7-decimal XLM string without floating-point rounding.
 * @param {number|string|bigint} stroops
 * @returns {string}
 */
export function stroopsToXlm(stroops) {
  const value = BigInt(stroops)
  if (value < 0n) {
    throw new RangeError(`Fee stroops must be non-negative, got ${stroops}`)
  }
  const whole = value / STROOPS_PER_XLM
  const frac = (value % STROOPS_PER_XLM).toString().padStart(7, '0')
  return `${whole}.${frac}`
}

/**
 * Resolve a bounded direct-transfer fee in stroops within [MIN_DIRECT_FEE_STROOPS, MAX_DIRECT_FEE_STROOPS].
 * @param {number|string|undefined|null} requestedStroops
 * @returns {{ stroops: number, xlm: string, clamped: boolean, unit: 'stroops', maxStroops: number }}
 */
export function resolveDirectFeeStroops(requestedStroops) {
  if (requestedStroops === undefined || requestedStroops === null || requestedStroops === '') {
    return {
      stroops: DEFAULT_DIRECT_FEE_STROOPS,
      xlm: stroopsToXlm(DEFAULT_DIRECT_FEE_STROOPS),
      clamped: false,
      unit: 'stroops',
      maxStroops: MAX_DIRECT_FEE_STROOPS,
    }
  }

  const parsed = Number(requestedStroops)
  if (!Number.isFinite(parsed) || !Number.isInteger(parsed) || parsed <= 0) {
    return {
      stroops: DEFAULT_DIRECT_FEE_STROOPS,
      xlm: stroopsToXlm(DEFAULT_DIRECT_FEE_STROOPS),
      clamped: true,
      unit: 'stroops',
      maxStroops: MAX_DIRECT_FEE_STROOPS,
    }
  }

  if (parsed < MIN_DIRECT_FEE_STROOPS) {
    return {
      stroops: MIN_DIRECT_FEE_STROOPS,
      xlm: stroopsToXlm(MIN_DIRECT_FEE_STROOPS),
      clamped: true,
      unit: 'stroops',
      maxStroops: MAX_DIRECT_FEE_STROOPS,
    }
  }

  if (parsed > MAX_DIRECT_FEE_STROOPS) {
    return {
      stroops: MAX_DIRECT_FEE_STROOPS,
      xlm: stroopsToXlm(MAX_DIRECT_FEE_STROOPS),
      clamped: true,
      unit: 'stroops',
      maxStroops: MAX_DIRECT_FEE_STROOPS,
    }
  }

  return {
    stroops: parsed,
    xlm: stroopsToXlm(parsed),
    clamped: false,
    unit: 'stroops',
    maxStroops: MAX_DIRECT_FEE_STROOPS,
  }
}

/**
 * Normalize a charged or pending network fee into a structured record.
 * Unknown or pending fees are explicitly marked so UI and receipts never guess or round to zero.
 *
 * @param {number|string|bigint|object|null|undefined} feeInput - stroops value or existing fee record
 * @param {'unknown'|'pending'} [fallbackStatus='unknown']
 * @returns {{ status: 'charged'|'pending'|'unknown', stroops: string|null, xlm: string|null, asset: 'XLM' }}
 */
export function normalizeNetworkFee(feeInput, fallbackStatus = 'unknown') {
  const fallback = fallbackStatus === 'pending' ? 'pending' : 'unknown'

  if (feeInput && typeof feeInput === 'object' && 'status' in feeInput) {
    if (
      feeInput.status === 'charged' &&
      feeInput.stroops !== null &&
      feeInput.stroops !== undefined
    ) {
      const s = String(feeInput.stroops).trim()
      if (/^\d+$/.test(s)) {
        return { status: 'charged', stroops: s, xlm: stroopsToXlm(s), asset: 'XLM' }
      }
      return { status: fallback, stroops: null, xlm: null, asset: 'XLM' }
    }
    return {
      status:
        feeInput.status === 'pending'
          ? 'pending'
          : feeInput.status === 'unknown'
            ? 'unknown'
            : fallback,
      stroops: null,
      xlm: null,
      asset: 'XLM',
    }
  }

  if (feeInput === null || feeInput === undefined || feeInput === '') {
    return {
      status: fallback,
      stroops: null,
      xlm: null,
      asset: 'XLM',
    }
  }

  const raw = String(feeInput).trim()
  if (!/^\d+$/.test(raw)) {
    return {
      status: fallback,
      stroops: null,
      xlm: null,
      asset: 'XLM',
    }
  }

  return {
    status: 'charged',
    stroops: raw,
    xlm: stroopsToXlm(raw),
    asset: 'XLM',
  }
}

/**
 * Format an XLM fee string preserving small non-zero precision (never rounding 0.0000100 to 0.00).
 * @param {string|number|null|undefined} xlmValue
 * @returns {string}
 */
export function formatXlmFee(xlmValue) {
  if (xlmValue === null || xlmValue === undefined || xlmValue === '') return 'unknown'
  const str = String(xlmValue).trim()
  if (!/^\d+(?:\.\d+)?$/.test(str)) return 'unknown'
  if (!str.includes('.')) return `${str} XLM`
  const trimmed = str.replace(/0+$/, '').replace(/\.$/, '')
  return `${trimmed} XLM`
}
