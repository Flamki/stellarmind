import { Keypair, Horizon } from '@stellar/stellar-sdk'
import { config } from '../config.js'
import { explorerTxUrl, getFriendbotUrl } from './network.js'
import { createSubmissionCoordinator } from './submission-coordinator.js'
import { createPaymentSender } from './payment-sender.js'
import { normalizeNetworkFee } from './network-fee.js'
import { LIST_OPERATIONS_LIMIT, summarizeOperations, withDirection } from './transaction-summary.js'

// One validated profile drives every network fact in this module: Horizon
// origin, transaction passphrase, explorer links, and the friend-only funding
// helper. Nothing here hard-codes testnet any more.
const profile = config.networkProfile
const HORIZON_URL = profile.horizonUrl
const server = new Horizon.Server(HORIZON_URL)

// ── Bounded concurrency and caching for per-transaction operation lookups ─────
//
// Decorating a page of transactions with their operations used to mean one
// Horizon request per transaction, all launched at once by `Promise.all`: a page
// of 100 transactions fired 100 concurrent requests, and a refresh re-fetched
// operations that cannot change for a transaction already in a closed ledger.

/**
 * Run `mapper` over `items` with at most `limit` promises in flight.
 * Results keep the order of `items`.
 */
export async function mapWithConcurrency(items, limit, mapper) {
  const results = new Array(items.length)
  let nextIndex = 0
  const width = Math.max(1, Math.min(limit, items.length))

  const workers = Array.from({ length: width }, async () => {
    for (;;) {
      const index = nextIndex++
      if (index >= items.length) return
      results[index] = await mapper(items[index], index)
    }
  })

  await Promise.all(workers)
  return results
}

/** Successful lookups only: a failed fetch must not be cached as "no operations". */
const operationsCache = new Map()

export function clearOperationsCache() {
  operationsCache.clear()
}

export function operationsCacheEntryCount() {
  return operationsCache.size
}

/**
 * Cache key for one lookup: the network profile and the transaction hash.
 *
 * A transaction hash identifies a transaction only within one network, and the
 * app can be pointed at another Horizon endpoint or network profile
 * (`NETWORK`), so a result fetched on one profile must never answer a lookup on
 * another. The endpoint is part of the key for the same reason.
 */
export function operationsCacheKey(hash, horizonServer = server, profileId = config.network) {
  const endpoint =
    horizonServer?.serverURL || horizonServer?.serverUrl || horizonServer?.url || HORIZON_URL
  return `${profileId}|${endpoint}|${hash}`
}

function cacheLookup(key) {
  if (!operationsCache.has(key)) return undefined
  const value = operationsCache.get(key)
  // Re-insert so the least recently used entry is the one evicted below.
  operationsCache.delete(key)
  operationsCache.set(key, value)
  return value
}

function cacheStore(key, operations) {
  if (config.horizonOpsCacheSize <= 0) return
  operationsCache.set(key, operations)
  while (operationsCache.size > config.horizonOpsCacheSize) {
    operationsCache.delete(operationsCache.keys().next().value)
  }
}

/** Normalise one Horizon operation record to the shape the API returns. */
function mapOperation(op) {
  const assetCode =
    op.asset_type === 'native'
      ? 'XLM'
      : op.asset_code || op.selling_asset_code || op.buying_asset_code || null

  const amount =
    op.amount ||
    op.starting_balance ||
    op.send_amount ||
    op.dest_amount ||
    op.buy_amount ||
    op.source_amount ||
    null

  return {
    id: op.id,
    paging_token: op.paging_token || op.id,
    type: op.type,
    amount,
    asset_code: assetCode,
    from: op.from || op.source_account || null,
    to: op.to || op.account || op.destination || null,
  }
}

/**
 * Operations for a single transaction, cached after the first successful lookup.
 *
 * The cache is keyed by the network profile and the transaction hash (see
 * `operationsCacheKey`), so a lookup against another Horizon endpoint or
 * network cannot be answered from this profile's cache.
 *
 * Returns `{ operations, error }`: an empty list because the transaction has no
 * operations is a different outcome from a lookup that failed, and the caller
 * has to be able to show that difference.
 */
export async function fetchTransactionOperations(hash, horizonServer = server) {
  const key = operationsCacheKey(hash, horizonServer)
  const cached = cacheLookup(key)
  if (cached) return { operations: cached, error: null }

  try {
    const opsResp = await horizonServer
      .operations()
      .forTransaction(hash)
      .order('asc')
      .limit(LIST_OPERATIONS_LIMIT)
      .call()

    const operations = opsResp.records.map(mapOperation)

    cacheStore(key, operations)
    return { operations, error: null }
  } catch (err) {
    return { operations: [], error: err.message }
  }
}

/**
 * Get balance for a Stellar public key
 *
 * Returns an object with:
 * - success: boolean indicating if the operation succeeded
 * - balances: array of balance objects (only present when success is true)
 * - error: error details (only present when success is false)
 * - errorType: categorized error type for client handling
 */
export async function getBalance(publicKey) {
  try {
    const account = await server.loadAccount(publicKey)
    const balances = account.balances.map((b) => ({
      asset: b.asset_type === 'native' ? 'XLM' : `${b.asset_code}`,
      balance: b.balance,
      issuer: b.asset_issuer || null,
    }))

    return {
      success: true,
      balances,
    }
  } catch (err) {
    console.error(`Failed to load balance for ${publicKey}:`, err.message)

    // Categorize the error type
    let errorType = 'UPSTREAM_ERROR'
    if (err.response?.status === 404) {
      errorType = 'ACCOUNT_NOT_FOUND'
    } else if (err.message?.includes('timeout') || err.code === 'ETIMEDOUT') {
      errorType = 'TIMEOUT'
    } else if (err.message?.includes('ENOTFOUND') || err.message?.includes('ECONNREFUSED')) {
      errorType = 'NETWORK_ERROR'
    }

    return {
      success: false,
      error: err.message,
      errorType,
      timestamp: new Date().toISOString(),
    }
  }
}

/**
 * Get keypair from a secret key string
 */
export function getKeypair(secretKey) {
  return Keypair.fromSecret(secretKey)
}

/**
 * Send XLM payment between two wallets (for demo agent-to-agent payments).
 *
 * Coordinated per payer account (see submission-coordinator.js), so concurrent
 * calls for one payer queue up and each loads a fresh sequence number. Resolves
 * `{ success, outcome, txHash, ... }`; it does not throw.
 */
export const submissionCoordinator = createSubmissionCoordinator({
  maxQueueDepth: config.submission.maxQueueDepth,
  maxWaitMs: config.submission.maxWaitMs,
})

const paymentSender = createPaymentSender({
  loadAccount: (publicKey) => server.loadAccount(publicKey),
  submitTransaction: (tx) => server.submitTransaction(tx),
  lookupTransaction: async (hash) => {
    try {
      const record = await server.transactions().transaction(hash).call()
      return {
        found: true,
        ledger: record.ledger_attr ?? record.ledger,
        feeCharged: record.fee_charged ?? null,
      }
    } catch (err) {
      if (err?.response?.status === 404) return { found: false }
      throw err
    }
  },
  coordinator: submissionCoordinator,
  passphrase: profile.passphrase,
  feePolicy: config.directTransferFee,
  explorerUrl: (hash) => explorerTxUrl(profile, hash),
  maxAttempts: config.submission.maxAttempts,
  logger: console,
})

export function sendPayment(senderSecret, recipientPublic, amount, memo = '', options = {}) {
  return paymentSender.sendPayment(senderSecret, recipientPublic, amount, memo, options)
}

/**
 * Fund a wallet via Friendbot. Testnet only: `getFriendbotUrl` refuses to
 * return a helper for any profile that does not define one.
 */
export async function fundWithFriendbot(publicKey) {
  try {
    const response = await fetch(`${getFriendbotUrl(profile)}?addr=${publicKey}`)
    const data = await response.json()
    return { success: true, data }
  } catch (err) {
    return { success: false, error: err.message }
  }
}

/**
 * Get recent transactions for a wallet
 *
 * Returns an object with:
 * - success: boolean indicating if the operation succeeded
 * - transactions: array of transaction objects (only present when success is true)
 * - error: error details (only present when success is false)
 * - errorType: categorized error type for client handling
 */
export async function getTransactions(
  publicKey,
  limit = 10,
  cursor = null,
  order = 'desc',
  horizonServer = server
) {
  try {
    let query = horizonServer.transactions().forAccount(publicKey).order(order).limit(limit)

    if (cursor) {
      query = query.cursor(cursor)
    }

    const txs = await query.call()

    const decorated = await mapWithConcurrency(
      txs.records,
      config.horizonOpsMaxConcurrency,
      async (tx) => {
        const { operations: fetched, error } = await fetchTransactionOperations(
          tx.hash,
          horizonServer
        )

        if (error) {
          console.warn(`Failed to fetch operations for tx ${tx.hash}:`, error)
        }

        const operations = withDirection(fetched, publicKey)
        const summary = summarizeOperations({
          operations,
          operationCount: tx.operation_count,
          successful: tx.successful,
          error,
        })

        return {
          hash: tx.hash,
          paging_token: tx.paging_token,
          ledger: tx.ledger,
          createdAt: tx.created_at,
          created_at: tx.created_at,
          memo: tx.memo || null,
          memo_type: tx.memo_type || null,
          feeCharged: tx.fee_charged,
          networkFee: normalizeNetworkFee({
            feeCharged: tx.fee_charged,
            maxFee: tx.max_fee,
            source: 'horizon_tx',
          }),
          operationCount: tx.operation_count,
          operation_count: tx.operation_count,
          successful: tx.successful,
          operations,
          // `operations` holds at most LIST_OPERATIONS_LIMIT entries. When it is
          // not complete, GET /api/wallet/transactions/:hash/operations pages the rest.
          operationsComplete: summary.operationsComplete,
          summary,
          // Distinguishes "this transaction has no operations" from "the lookup
          // failed" — both used to arrive as an empty array.
          ...(error ? { operationsError: error } : {}),
          explorerUrl: explorerTxUrl(profile, tx.hash),
        }
      }
    )

    return {
      success: true,
      transactions: decorated,
    }
  } catch (err) {
    console.error('Failed to fetch transactions:', err.message)

    // Categorize the error type
    let errorType = 'UPSTREAM_ERROR'
    if (err.response?.status === 404) {
      errorType = 'ACCOUNT_NOT_FOUND'
    } else if (err.message?.includes('timeout') || err.code === 'ETIMEDOUT') {
      errorType = 'TIMEOUT'
    } else if (err.message?.includes('ENOTFOUND') || err.message?.includes('ECONNREFUSED')) {
      errorType = 'NETWORK_ERROR'
    }

    return {
      success: false,
      error: err.message,
      errorType,
      timestamp: new Date().toISOString(),
    }
  }
}

/** Largest page the operations route serves; one extra record is read to detect a next page. */
export const MAX_OPERATIONS_PAGE_SIZE = 100
export const DEFAULT_OPERATIONS_PAGE_SIZE = 20

/**
 * One page of a transaction's operations, with explicit continuation metadata.
 *
 * Horizon cursors are exclusive, so feeding `pagination.nextCursor` back in
 * never repeats a record. One record beyond `limit` is requested to learn
 * whether another page exists, so the last page is never an empty extra one.
 *
 * Returns `{ success: true, transaction, operations, pagination }` or
 * `{ success: false, error, errorType, timestamp }`.
 */
export async function getTransactionOperations(
  hash,
  { limit = DEFAULT_OPERATIONS_PAGE_SIZE, cursor = null, order = 'asc', account = null } = {},
  horizonServer = server
) {
  try {
    const pageSize = Math.max(1, Math.min(MAX_OPERATIONS_PAGE_SIZE, limit))

    let query = horizonServer
      .operations()
      .forTransaction(hash)
      .order(order)
      .limit(pageSize + 1)
    if (cursor) query = query.cursor(cursor)

    const [page, tx] = await Promise.all([
      query.call(),
      horizonServer.transactions().transaction(hash).call(),
    ])

    const hasMore = page.records.length > pageSize
    const operations = withDirection(page.records.slice(0, pageSize).map(mapOperation), account)

    return {
      success: true,
      transaction: {
        hash: tx.hash || hash,
        ledger: tx.ledger_attr ?? tx.ledger,
        createdAt: tx.created_at,
        memo: tx.memo || null,
        memo_type: tx.memo_type || null,
        feeCharged: tx.fee_charged,
        networkFee: normalizeNetworkFee({
          feeCharged: tx.fee_charged,
          maxFee: tx.max_fee,
          source: 'horizon_tx',
        }),
        operationCount: tx.operation_count,
        successful: tx.successful,
        explorerUrl: explorerTxUrl(profile, hash),
      },
      operations,
      pagination: {
        limit: pageSize,
        order,
        cursor: cursor || null,
        hasMore,
        nextCursor: hasMore ? operations[operations.length - 1].paging_token : null,
      },
    }
  } catch (err) {
    console.error(`Failed to fetch operations for tx ${hash}:`, err.message)

    let errorType = 'UPSTREAM_ERROR'
    if (err.response?.status === 404 || err.name === 'NotFoundError') {
      errorType = 'TRANSACTION_NOT_FOUND'
    } else if (err.message?.includes('timeout') || err.code === 'ETIMEDOUT') {
      errorType = 'TIMEOUT'
    } else if (err.message?.includes('ENOTFOUND') || err.message?.includes('ECONNREFUSED')) {
      errorType = 'NETWORK_ERROR'
    }

    return { success: false, error: err.message, errorType, timestamp: new Date().toISOString() }
  }
}
