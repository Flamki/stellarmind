import assert from 'node:assert'
import { Keypair } from '@stellar/stellar-sdk'
import {
  DEFAULT_DIRECT_FEE_STROOPS,
  DIRECT_FEE_POLICY,
  MAX_DIRECT_FEE_STROOPS,
  MIN_DIRECT_FEE_STROOPS,
  formatXlmFee,
  normalizeNetworkFee,
  resolveDirectFeeStroops,
  stroopsToXlm,
} from '../src/stellar/fee-policy.js'
import { createPaymentSender } from '../src/stellar/payment-sender.js'
import { createSubmissionCoordinator } from '../src/stellar/submission-coordinator.js'
import { buildQuote, buildSettlement, noSettlement } from '../src/agents/settlement.js'

async function runTests() {
  console.log('Testing Stellar network fee policy and separate fee reporting...')

  assert.strictEqual(DIRECT_FEE_POLICY.unit, 'stroops')
  assert.strictEqual(DIRECT_FEE_POLICY.defaultStroops, DEFAULT_DIRECT_FEE_STROOPS)
  assert.strictEqual(DIRECT_FEE_POLICY.maxStroops, MAX_DIRECT_FEE_STROOPS)
  assert.strictEqual(stroopsToXlm(100), '0.0000100')
  assert.strictEqual(formatXlmFee(stroopsToXlm(100)), '0.00001 XLM')
  assert.strictEqual(formatXlmFee('0.0000001'), '0.0000001 XLM')
  console.log('  ✓ Fee policy units and small XLM fee formatting preserve precision')

  const defaultPolicy = resolveDirectFeeStroops()
  assert.strictEqual(defaultPolicy.stroops, DEFAULT_DIRECT_FEE_STROOPS)
  assert.strictEqual(defaultPolicy.clamped, false)

  const clampedMax = resolveDirectFeeStroops(999_999)
  assert.strictEqual(clampedMax.stroops, MAX_DIRECT_FEE_STROOPS)
  assert.strictEqual(clampedMax.clamped, true)

  const clampedMin = resolveDirectFeeStroops(10)
  assert.strictEqual(clampedMin.stroops, MIN_DIRECT_FEE_STROOPS)
  assert.strictEqual(clampedMin.clamped, true)
  console.log('  ✓ resolveDirectFeeStroops enforces min and max bounds')

  assert.deepStrictEqual(normalizeNetworkFee(100), {
    status: 'charged',
    stroops: '100',
    xlm: '0.0000100',
    asset: 'XLM',
  })
  assert.deepStrictEqual(normalizeNetworkFee(null), {
    status: 'unknown',
    stroops: null,
    xlm: null,
    asset: 'XLM',
  })
  assert.deepStrictEqual(normalizeNetworkFee(undefined, 'pending'), {
    status: 'pending',
    stroops: null,
    xlm: null,
    asset: 'XLM',
  })
  console.log('  ✓ normalizeNetworkFee marks charged, unknown, and pending fees explicitly')

  const quote = buildQuote({ price: '0.01', currency: 'USDC' }, { network: 'testnet' })
  const settlement = buildSettlement(quote, {
    method: 'stellar-xlm-direct',
    asset: 'XLM',
    issuer: null,
    amount: '0.01',
    txHash: 'abc123',
    feeCharged: '250',
  })
  assert.strictEqual(settlement.quotedAmount, '0.01')
  assert.strictEqual(settlement.amount, '0.01')
  assert.strictEqual(settlement.networkFee.status, 'charged')
  assert.strictEqual(settlement.networkFee.stroops, '250')
  assert.strictEqual(settlement.networkFee.xlm, '0.0000250')
  assert.strictEqual(noSettlement('pending').networkFee.status, 'pending')
  console.log('  ✓ Receipts distinguish quoted charge, settled transfer, and network fee')

  const senderKeypair = Keypair.random()
  const recipientKeypair = Keypair.random()
  let builtFee = null
  const sender = createPaymentSender({
    loadAccount: async () => ({
      accountId: () => senderKeypair.publicKey(),
      sequenceNumber: () => '1',
      incrementSequenceNumber: () => {},
    }),
    submitTransaction: async (tx) => {
      builtFee = tx.fee
      return { hash: 'tx-fee-hash', ledger: 42, fee_charged: '1500' }
    },
    lookupTransaction: async () => ({ found: false }),
    coordinator: createSubmissionCoordinator(),
    passphrase: 'Test SDF Network ; September 2015',
    feeStroops: 1500,
  })

  const outcome = await sender.sendPayment(
    senderKeypair.secret(),
    recipientKeypair.publicKey(),
    '0.01'
  )
  assert.strictEqual(outcome.success, true)
  assert.strictEqual(builtFee, '1500')
  assert.strictEqual(outcome.feeCharged, '1500')
  assert.strictEqual(outcome.networkFee.xlm, '0.0001500')
  console.log('  ✓ createPaymentSender applies bounded fee policy and normalizes fee_charged')

  console.log('\n✅ Network fee reporting tests passed')
}

runTests().catch((err) => {
  console.error('❌ Network fee reporting test failed:', err)
  process.exit(1)
})
