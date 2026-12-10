import assert from 'node:assert'
import fs from 'node:fs/promises'
import path from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import vm from 'node:vm'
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
import { config } from '../src/config.js'
import { createPaymentSender } from '../src/stellar/payment-sender.js'
import { createSubmissionCoordinator } from '../src/stellar/submission-coordinator.js'
import {
  clearOperationsCache,
  getTransactionOperations,
  getTransactions,
} from '../src/stellar/wallet.js'
import { buildQuote, buildSettlement, noSettlement } from '../src/agents/settlement.js'
import {
  confirmPaymentAttempt,
  createPaymentAttempt,
  markPaymentAttemptUnknown,
} from '../src/agents/payment-attempts.js'
import { InMemoryRunHistoryStore } from '../src/storage/run-history.js'

const __dirname = path.dirname(fileURLToPath(import.meta.url))
const repoRoot = path.resolve(__dirname, '..')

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

  // Object-input validation in normalizeNetworkFee (#161 review)
  assert.deepStrictEqual(normalizeNetworkFee({ status: 'charged', stroops: '' }), {
    status: 'unknown',
    stroops: null,
    xlm: null,
    asset: 'XLM',
  })
  assert.deepStrictEqual(normalizeNetworkFee({ status: 'charged', stroops: '-5' }), {
    status: 'unknown',
    stroops: null,
    xlm: null,
    asset: 'XLM',
  })
  assert.deepStrictEqual(normalizeNetworkFee({ status: 'charged', stroops: 'abc' }, 'pending'), {
    status: 'pending',
    stroops: null,
    xlm: null,
    asset: 'XLM',
  })
  assert.deepStrictEqual(normalizeNetworkFee({ status: 'charged', stroops: ' 250 ' }), {
    status: 'charged',
    stroops: '250',
    xlm: '0.0000250',
    asset: 'XLM',
  })
  console.log('  ✓ normalizeNetworkFee validates charged stroops objects safely')

  // Reconciled payment sender preserves fee_charged from lookupTransaction
  let submitCalls = 0
  const reconciledSender = createPaymentSender({
    loadAccount: async () => ({
      accountId: () => senderKeypair.publicKey(),
      sequenceNumber: () => '2',
      incrementSequenceNumber: () => {},
    }),
    submitTransaction: async () => {
      submitCalls += 1
      throw new Error('504 gateway timeout')
    },
    lookupTransaction: async () => ({ found: true, ledger: 99, fee_charged: '350' }),
    coordinator: createSubmissionCoordinator(),
    passphrase: 'Test SDF Network ; September 2015',
    feeStroops: config.paymentFeeStroops,
    resolveDelayMs: 1,
  })
  assert.strictEqual(config.paymentFeeStroops, DEFAULT_DIRECT_FEE_STROOPS)
  const reconciled = await reconciledSender.sendPayment(
    senderKeypair.secret(),
    recipientKeypair.publicKey(),
    '0.01'
  )
  assert.strictEqual(submitCalls, 1)
  assert.strictEqual(reconciled.reconciled, true)
  assert.strictEqual(reconciled.feeCharged, '350')
  assert.deepStrictEqual(reconciled.networkFee, {
    status: 'charged',
    stroops: '350',
    xlm: '0.0000350',
    asset: 'XLM',
  })
  console.log('  ✓ Reconciled direct payments preserve fee_charged and networkFee metadata')

  // getTransactions and getTransactionOperations include normalized networkFee
  clearOperationsCache()
  const fakeHash = 'f'.repeat(64)
  const fakeServer = {
    transactions: () => ({
      forAccount: () => ({
        order: () => ({
          limit: () => ({
            call: async () => ({
              records: [
                {
                  hash: fakeHash,
                  paging_token: '1',
                  ledger: 50,
                  created_at: '2026-01-01T00:00:00Z',
                  fee_charged: '250',
                  operation_count: 1,
                  successful: true,
                },
              ],
            }),
          }),
        }),
      }),
      transaction: () => ({
        call: async () => ({
          hash: fakeHash,
          ledger_attr: 50,
          created_at: '2026-01-01T00:00:00Z',
          fee_charged: '250',
          operation_count: 1,
          successful: true,
        }),
      }),
    }),
    operations: () => {
      const opQuery = {
        limit: () => opQuery,
        order: () => opQuery,
        cursor: () => opQuery,
        call: async () => ({
          records: [
            {
              id: 'op-1',
              paging_token: 'op-1',
              type: 'payment',
              amount: '1.0000000',
              from: 'GA',
              to: 'GB',
            },
          ],
        }),
      }
      return {
        forTransaction: () => opQuery,
      }
    },
  }
  const txList = await getTransactions('GA', 10, null, 'desc', fakeServer)
  assert.strictEqual(txList.success, true)
  assert.strictEqual(txList.transactions[0].feeCharged, '250')
  assert.deepStrictEqual(txList.transactions[0].networkFee, {
    status: 'charged',
    stroops: '250',
    xlm: '0.0000250',
    asset: 'XLM',
  })
  const txOps = await getTransactionOperations(fakeHash, {}, fakeServer)
  assert.strictEqual(txOps.success, true)
  assert.deepStrictEqual(txOps.transaction.networkFee, {
    status: 'charged',
    stroops: '250',
    xlm: '0.0000250',
    asset: 'XLM',
  })
  console.log('  ✓ Wallet transaction queries expose normalized networkFee alongside feeCharged')

  // Payment attempts & run history persist networkFee
  const baseAttempt = createPaymentAttempt({
    runId: 'run-fee-1',
    stepId: 'research-bot',
    agentId: 'research-bot',
    amount: '0.01',
    currency: 'USDC',
  })
  const unknownAttempt = markPaymentAttemptUnknown(baseAttempt, 'transport_error')
  assert.strictEqual(unknownAttempt.networkFee.status, 'pending')

  const confirmedAttempt = confirmPaymentAttempt(baseAttempt, {
    txHash: fakeHash,
    settlement,
  })
  assert.deepStrictEqual(confirmedAttempt.networkFee, settlement.networkFee)

  const history = new InMemoryRunHistoryStore()
  const run = await history.createRun({ task: 'fee test', budget: 1 })
  await history.completeRun(run.id, {
    totalSpent: '0.01',
    budget: 1,
    payments: [
      {
        paymentSuccess: true,
        paidVia: 'stellar-xlm-direct',
        txHash: fakeHash,
        settlement,
        networkFee: settlement.networkFee,
      },
    ],
    results: [],
    paymentAttempts: [confirmedAttempt],
  })
  const savedRun = await history.getRun(run.id)
  assert.deepStrictEqual(savedRun.txProofs[0].networkFee, settlement.networkFee)
  assert.deepStrictEqual(savedRun.paymentAttempts[0].networkFee, settlement.networkFee)
  console.log('  ✓ Payment attempts and run history txProofs persist networkFee')

  // TxRender displays network fee details and escapes markup
  const txSandbox = {}
  vm.runInNewContext(
    await fs.readFile(path.join(repoRoot, 'public/assets/js/tx-render.js'), 'utf8'),
    txSandbox
  )
  const rowHtml = txSandbox.TxRender.renderTxRow(txList.transactions[0])
  assert.match(rowHtml, /fee: 0\.000025 XLM/)
  const xssRowHtml = txSandbox.TxRender.renderTxRow({
    hash: fakeHash,
    operation_count: 0,
    operations: [],
    successful: true,
    networkFee: { status: '<img src=x>' },
  })
  assert.doesNotMatch(xssRowHtml, /<img/)
  assert.match(xssRowHtml, /fee: unknown/)
  assert.strictEqual(txSandbox.TxRender.formatNetworkFee({ feeCharged: '100' }), '0.00001 XLM')
  assert.strictEqual(
    txSandbox.TxRender.formatNetworkFee({ networkFee: { status: 'pending' } }),
    'pending'
  )
  console.log('  ✓ TxRender formats network fee details and escapes untrusted labels')

  // rendering.js surfaces pending fees, escapes labels, and shows per-step fee attribution
  const renderSrc = await fs.readFile(path.join(repoRoot, 'public/assets/js/rendering.js'), 'utf8')
  const renderExported = `${renderSrc}\nexport { showResult, renderRunDetail };\n`
  const tempRenderPath = path.join(repoRoot, `tests/.rendering-fee-test-${Date.now()}.mjs`)
  await fs.writeFile(tempRenderPath, renderExported, 'utf8')
  const elements = new Map()
  const makeEl = (id) => ({
    id,
    innerHTML: '',
    textContent: '',
    style: {},
    children: [],
    className: '',
    classList: { add() {}, remove() {} },
    prepend() {},
    appendChild() {},
    removeChild() {},
  })
  globalThis.document = {
    getElementById(id) {
      if (!elements.has(id)) elements.set(id, makeEl(id))
      return elements.get(id)
    },
    createElement: (tag) => makeEl(tag),
  }
  globalThis.escapeHtml = (v) => String(v ?? '')
  globalThis.stopRunHeartbeat = () => {}
  globalThis.renderLiveChips = () => {}
  globalThis.pushLiveLine = () => {}
  globalThis.activeRun = null
  try {
    const rendering = await import(pathToFileURL(tempRenderPath).href)
    rendering.showResult({
      agentsUsed: 2,
      quotedTotal: '0.02',
      settledTotals: [{ asset: 'XLM', amount: '0.01' }],
      txCount: 1,
      results: [
        {
          agentId: 'research-bot',
          agentName: 'Research',
          cost: '0.01',
          currency: 'USDC',
          settlement,
          networkFee: settlement.networkFee,
          output: 'ok',
        },
        {
          agentId: 'analyst-bot',
          agentName: 'Analyst',
          cost: '0.01',
          currency: 'USDC',
          settlement: null,
          networkFee: { status: 'pending', stroops: null, xlm: null, asset: 'XLM' },
          paymentAttempt: unknownAttempt,
          output: 'ok',
        },
      ],
      payments: [
        { paymentSuccess: true, settlement, txHash: 'abc123', explorerUrl: 'https://e/1' },
      ],
      paymentAttempts: [unknownAttempt],
    })
    const chipsHtml = elements.get('result-chips').innerHTML
    assert.match(chipsHtml, /Network fee:.*0\.000025 XLM, pending/)
    const outText = elements.get('result-out').textContent
    assert.match(outText, /network fee 0\.000025 XLM/)
    assert.match(outText, /network fee pending/)

    rendering.showResult({
      results: [
        {
          agentId: 'x',
          agentName: 'X',
          cost: '0.01',
          currency: 'USDC',
          networkFee: { status: '<svg onload=alert(1)>' },
          output: 'ok',
        },
      ],
      payments: [],
    })
    assert.doesNotMatch(elements.get('result-chips').innerHTML, /<svg/)

    rendering.renderRunDetail(savedRun)
    assert.match(elements.get('detail-payments').innerHTML, /network fee: 0\.000025 XLM/)
  } finally {
    await fs.unlink(tempRenderPath).catch(() => {})
    delete globalThis.document
    delete globalThis.escapeHtml
    delete globalThis.stopRunHeartbeat
    delete globalThis.renderLiveChips
    delete globalThis.pushLiveLine
    delete globalThis.activeRun
  }
  console.log(
    '  ✓ Dashboard rendering shows charged & pending fees, escapes HTML, and renders details'
  )

  // public/index.html inline showResult includes Network fee chip & per-step attribution
  const indexHtml = await fs.readFile(path.join(repoRoot, 'public/index.html'), 'utf8')
  assert.match(indexHtml, /collectRunNetworkFees\(r\)/)
  assert.match(indexHtml, /TxRender\.escapeHtml\(networkFeeLabel\)/)
  assert.match(indexHtml, /; network fee \$\{stepFee\}/)
  console.log('  ✓ public/index.html inline showResult wires Network fee chip and step attribution')

  console.log('\n✅ Network fee reporting tests passed')
}

runTests().catch((err) => {
  console.error('❌ Network fee reporting test failed:', err)
  process.exit(1)
})
