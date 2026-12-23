/**
 * Offline ledger fixture tests for Stellar network fee policy & reporting (issue #161).
 *
 * Covers:
 * - Bounded configurable direct-transfer fee policy (units, defaults, max cap, validation)
 * - Exact stroop -> XLM conversion without rounding small fees to 0.00
 * - createPaymentSender() with varied ledger fee_charged fixtures, fee-stats capping,
 *   explicit max-fee rejection, reconciliation fees, and pending submission outcomes
 * - Orchestrator payment receipts distinguishing quotedServiceCharge, settledTransfer,
 *   and networkFee (charged, pending, unknown)
 * - Horizon getTransactions/getTransactionOperations normalization + TxRender UI formatting
 * - Dashboard showResult() and renderRunDetail() high-precision fee rendering
 *
 * Run: node tests/network-fee-reporting.test.js
 */

import assert from 'node:assert'
import fs from 'node:fs/promises'
import path from 'node:path'
import vm from 'node:vm'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { Account, Keypair } from '@stellar/stellar-sdk'
import {
  DEFAULT_DIRECT_TX_FEE_STROOPS,
  DEFAULT_DIRECT_TX_MAX_FEE_STROOPS,
  HARD_MAX_DIRECT_TX_FEE_STROOPS,
  NETWORK_FEE_STATUSES,
  FeePolicyError,
  resolveDirectFeePolicy,
  selectBoundedTransactionFee,
  stroopsToDisplayXlm,
  stroopsToExactXlm,
  normalizeNetworkFee,
  summarizeNetworkFees,
} from '../src/stellar/network-fee.js'
import { createSubmissionCoordinator } from '../src/stellar/submission-coordinator.js'
import { createPaymentSender } from '../src/stellar/payment-sender.js'
import {
  clearOperationsCache,
  getTransactions,
  getTransactionOperations,
} from '../src/stellar/wallet.js'
import { orchestrate } from '../src/agents/orchestrator.js'
import { InMemoryRunHistoryStore } from '../src/storage/run-history.js'
// Classic script the dashboard loads before rendering.js; defines `RunOutcome`.
import '../public/assets/js/run-outcome.js'

const __dirname = path.dirname(fileURLToPath(import.meta.url))
const repoRoot = path.resolve(__dirname, '..')

const failures = []
let passed = 0

async function test(name, fn) {
  try {
    await fn()
    passed += 1
    console.log(`  ✓ ${name}`)
  } catch (err) {
    failures.push({ name, err })
    console.error(`  ✗ ${name}\n      ${err.message.replace(/\n/g, '\n      ')}`)
  }
}

async function withRenderingModule(fn) {
  const sourcePath = path.join(repoRoot, 'public', 'assets', 'js', 'rendering.js')
  const source = await fs.readFile(sourcePath, 'utf8')
  const exportList = [
    'showResult',
    'renderRunDetail',
    'formatNetworkFeeLabel',
    'formatNetworkFeeSummary',
  ].join(', ')
  const tempPath = path.join(__dirname, `.rendering-fee-test-${process.pid}-${Date.now()}.mjs`)
  await fs.writeFile(tempPath, `${source}\nexport { ${exportList} }\n`, 'utf8')

  const elements = new Map()
  const makeElement = (id) => ({
    id,
    textContent: '',
    innerHTML: '',
    style: {},
    children: [],
    scrollTop: 0,
    scrollHeight: 0,
    classList: { add() {}, remove() {} },
    prepend() {},
    appendChild() {},
    removeChild() {},
  })

  globalThis.document = {
    getElementById(id) {
      if (!elements.has(id)) elements.set(id, makeElement(id))
      return elements.get(id)
    },
    createElement: (tag) => makeElement(tag),
  }
  globalThis.escapeHtml = (value) => String(value ?? '')
  globalThis.stopRunHeartbeat = () => {}
  globalThis.renderLiveChips = () => {}
  globalThis.pushLiveLine = () => {}
  globalThis.activeRun = null

  try {
    const mod = await import(pathToFileURL(tempPath).href)
    await fn(mod, elements)
  } finally {
    await fs.unlink(tempPath).catch(() => {})
    delete globalThis.document
    delete globalThis.escapeHtml
    delete globalThis.stopRunHeartbeat
    delete globalThis.renderLiveChips
    delete globalThis.pushLiveLine
    delete globalThis.activeRun
  }
}

async function run() {
  console.log('Stellar Network Fee Policy & Separate Reporting Tests (#161)')

  await test('fee policy defines documented units, defaults, and rejects invalid or unbounded configs', () => {
    const defaults = resolveDirectFeePolicy()
    assert.strictEqual(defaults.unit, 'stroops')
    assert.strictEqual(defaults.asset, 'XLM')
    assert.strictEqual(defaults.stroopsPerXlm, '10000000')
    assert.strictEqual(defaults.baseFeeStroops, DEFAULT_DIRECT_TX_FEE_STROOPS)
    assert.strictEqual(defaults.maxFeeStroops, DEFAULT_DIRECT_TX_MAX_FEE_STROOPS)
    assert.strictEqual(defaults.baseFeeXlm, '0.00001')
    assert.strictEqual(defaults.maxFeeXlm, '0.001')

    const custom = resolveDirectFeePolicy({ baseFeeStroops: '250', maxFeeStroops: '2000' })
    assert.strictEqual(custom.baseFeeStroops, 250)
    assert.strictEqual(custom.maxFeeStroops, 2000)
    assert.strictEqual(custom.baseFeeXlm, '0.000025')

    assert.throws(
      () => resolveDirectFeePolicy({ baseFeeStroops: '50' }),
      (err) => err instanceof FeePolicyError
    )
    assert.throws(
      () => resolveDirectFeePolicy({ baseFeeStroops: '5000', maxFeeStroops: '1000' }),
      (err) => err instanceof FeePolicyError
    )
    assert.throws(
      () => resolveDirectFeePolicy({ maxFeeStroops: String(HARD_MAX_DIRECT_TX_FEE_STROOPS + 1) }),
      (err) => err instanceof FeePolicyError
    )
    assert.throws(
      () => resolveDirectFeePolicy({ baseFeeStroops: '100.5' }),
      (err) => err instanceof FeePolicyError
    )
  })

  await test('exact stroops-to-XLM conversion preserves small nonzero fees without rounding to 0.00', () => {
    assert.strictEqual(stroopsToDisplayXlm('1'), '0.0000001')
    assert.strictEqual(stroopsToExactXlm('1'), '0.0000001')
    assert.strictEqual(stroopsToDisplayXlm('100'), '0.00001')
    assert.strictEqual(stroopsToExactXlm('100'), '0.0000100')
    assert.strictEqual(stroopsToDisplayXlm('2500'), '0.00025')
    assert.strictEqual(stroopsToDisplayXlm('10000'), '0.001')
    assert.strictEqual(stroopsToDisplayXlm('12345678'), '1.2345678')
    assert.strictEqual(stroopsToDisplayXlm('0'), '0.00')
  })

  await test('selectBoundedTransactionFee caps dynamic spikes and rejects explicit requests above max', () => {
    const policy = resolveDirectFeePolicy({ baseFeeStroops: 100, maxFeeStroops: 1000 })

    const dynamicNormal = selectBoundedTransactionFee({
      feePolicy: policy,
      suggestedBaseFeeStroops: 400,
    })
    assert.strictEqual(dynamicNormal.feeStroops, '400')
    assert.strictEqual(dynamicNormal.capped, false)

    const dynamicSpike = selectBoundedTransactionFee({
      feePolicy: policy,
      suggestedBaseFeeStroops: 50000,
    })
    assert.strictEqual(dynamicSpike.feeStroops, '1000')
    assert.strictEqual(dynamicSpike.capped, true)

    assert.throws(
      () => selectBoundedTransactionFee({ feePolicy: policy, requestedFeeStroops: 2500 }),
      (err) => err instanceof FeePolicyError && err.code === 'FEE_EXCEEDS_MAX'
    )
  })

  await test('createPaymentSender applies bounded fees, records ledger fee_charged, and marks pending/unknown explicitly', async () => {
    const payer = Keypair.random()
    const recipient = Keypair.random().publicKey()
    const policy = resolveDirectFeePolicy({ baseFeeStroops: 100, maxFeeStroops: 1500 })

    let sequence = 500n
    const submittedFees = []
    let mode = 'normal'

    const sender = createPaymentSender({
      loadAccount: async (pk) => new Account(pk, String(sequence)),
      submitTransaction: async (tx) => {
        submittedFees.push(tx.fee)
        if (mode === 'normal') {
          sequence += 1n
          return { hash: tx.hash().toString('hex'), ledger: 2001, fee_charged: '350' }
        }
        if (mode === 'no_fee_in_response') {
          sequence += 1n
          return { hash: tx.hash().toString('hex'), ledger: 2002 }
        }
        if (mode === 'uncertain_pending') {
          throw new Error('ETIMEDOUT')
        }
        throw new Error('unexpected mode')
      },
      lookupTransaction: async () => ({ found: false }),
      coordinator: createSubmissionCoordinator(),
      passphrase: 'Test SDF Network ; September 2015',
      feePolicy: policy,
      fetchBaseFee: async () => 5000, // spikes above maxFeeStroops=1500 -> capped to 1500
      resolveChecks: 1,
      sleep: async () => {},
      logger: { warn() {} },
    })

    // 1. Dynamic spike capped at 1500 stroops; ledger actually charged 350 stroops
    const chargedRes = await sender.sendPayment(payer.secret(), recipient, '0.01', 'pay:test')
    assert.strictEqual(chargedRes.success, true)
    assert.strictEqual(submittedFees[0], '1500')
    assert.strictEqual(chargedRes.feeCapped, true)
    assert.strictEqual(chargedRes.feeCharged, '350')
    assert.strictEqual(chargedRes.networkFee.status, NETWORK_FEE_STATUSES.CHARGED)
    assert.strictEqual(chargedRes.networkFee.stroops, '350')
    assert.strictEqual(chargedRes.networkFee.amount, '0.000035')
    assert.strictEqual(chargedRes.networkFee.maxFeeStroops, '1500')

    // 2. Explicit fee request exceeding policy max is rejected before submission
    const rejectedCap = await sender.sendPayment(payer.secret(), recipient, '0.01', 'pay:cap', {
      feeStroops: 9999,
    })
    assert.strictEqual(rejectedCap.success, false)
    assert.strictEqual(rejectedCap.errorType, 'FEE_EXCEEDS_MAX')
    assert.strictEqual(submittedFees.length, 1, 'no transaction submitted when fee exceeds max')

    // 3. Confirmed transaction without fee_charged marks fee as explicit unknown (never 0)
    mode = 'no_fee_in_response'
    const unknownFeeRes = await sender.sendPayment(payer.secret(), recipient, '0.01', 'pay:nofee')
    assert.strictEqual(unknownFeeRes.success, true)
    assert.strictEqual(unknownFeeRes.networkFee.status, NETWORK_FEE_STATUSES.UNKNOWN)
    assert.strictEqual(unknownFeeRes.networkFee.stroops, null)
    assert.strictEqual(unknownFeeRes.networkFee.display, 'Unknown')

    // 4. Uncertain submission marks fee as explicit pending
    mode = 'uncertain_pending'
    const pendingRes = await sender.sendPayment(payer.secret(), recipient, '0.01', 'pay:pending')
    assert.strictEqual(pendingRes.success, false)
    assert.strictEqual(pendingRes.outcome, 'unknown')
    assert.strictEqual(pendingRes.networkFee.status, NETWORK_FEE_STATUSES.PENDING)
    assert.strictEqual(pendingRes.networkFee.display, 'Pending')
  })

  await test('orchestrator receipts separate quotedServiceCharge, settledTransfer, and networkFee across mixed runs', async () => {
    const plan = {
      plan: 'Mixed x402 + XLM direct run',
      subtasks: [
        { stepId: 'step-0', agentId: 'research-bot', input: 'Step 0 via x402' },
        { stepId: 'step-1', agentId: 'summary-bot', input: 'Step 1 via direct XLM' },
      ],
    }

    let fetchCount = 0
    const x402Fetch = async () => {
      fetchCount += 1
      if (fetchCount === 1) {
        // x402 succeeds without reporting facilitator fee -> explicit unknown
        const header = Buffer.from(
          JSON.stringify({ success: true, transaction: 'a'.repeat(64) })
        ).toString('base64')
        return {
          ok: true,
          status: 200,
          headers: new Headers({
            'content-type': 'application/json',
            'payment-response': header,
          }),
          json: async () => ({ result: 'Research output' }),
        }
      }
      // Second step gets 400 rejection -> triggers XLM direct fallback
      return {
        ok: false,
        status: 400,
        headers: new Headers({ 'content-type': 'application/json' }),
        json: async () => ({ error: 'x402 rejected' }),
      }
    }

    const result = await orchestrate('Separate fees test', 0.2, () => {}, {
      plan,
      x402Fetch,
      sendPayment: async () => ({
        success: true,
        outcome: 'confirmed',
        txHash: 'b'.repeat(64),
        feeCharged: '250',
        networkFee: normalizeNetworkFee({
          feeCharged: '250',
          maxFee: '1000',
          payer: 'orchestrator',
          source: 'horizon_submit',
        }),
        explorerUrl: `https://stellar.expert/explorer/testnet/tx/${'b'.repeat(64)}`,
      }),
      serviceMap: {
        'summary-bot': async () => ({ text: 'Summary output', provenance: { source: 'live' } }),
      },
    })

    // Step 0: x402 (quoted 0.01 USDC, settled 0.01 USDC, network fee unknown/facilitator)
    const step0 = result.results[0]
    assert.strictEqual(step0.quotedServiceCharge.amount, '0.01')
    assert.strictEqual(step0.quotedServiceCharge.asset, 'USDC')
    assert.strictEqual(step0.settledTransfer.amount, '0.01')
    assert.strictEqual(step0.settledTransfer.asset, 'USDC')
    assert.strictEqual(step0.networkFee.status, NETWORK_FEE_STATUSES.UNKNOWN)
    assert.strictEqual(step0.networkFee.payer, 'facilitator')

    // Step 1: direct XLM fallback (quoted 0.01 USDC, settled 0.01 XLM, network fee 0.000025 XLM)
    const step1 = result.results[1]
    assert.strictEqual(step1.quotedServiceCharge.amount, '0.01')
    assert.strictEqual(step1.quotedServiceCharge.asset, 'USDC')
    assert.strictEqual(step1.settledTransfer.amount, '0.01')
    assert.strictEqual(step1.settledTransfer.asset, 'XLM')
    assert.strictEqual(step1.networkFee.status, NETWORK_FEE_STATUSES.CHARGED)
    assert.strictEqual(step1.networkFee.stroops, '250')
    assert.strictEqual(step1.networkFee.amount, '0.000025')

    // Aggregated networkFeeSummary stays separate from quotedTotal (0.0200) and settledTotals (0.01 USDC + 0.01 XLM)
    assert.strictEqual(result.quotedTotal, '0.0200')
    assert.strictEqual(result.settledSummary, '0.01 USDC + 0.01 XLM')
    assert.strictEqual(result.networkFeeSummary.totalStroops, '250')
    assert.strictEqual(result.networkFeeSummary.totalAmount, '0.000025')
    assert.strictEqual(result.networkFeeSummary.chargedCount, 1)
    assert.strictEqual(result.networkFeeSummary.unknownCount, 1)
    assert.strictEqual(result.networkFeeSummary.hasUnresolvedFees, true)
    assert.strictEqual(result.networkFeeSummary.summary, '0.000025 XLM (+ 1 unknown)')

    // Persist to run history and render in dashboard
    const store = new InMemoryRunHistoryStore(10)
    const runRecord = await store.createRun({ task: result.task, budget: 0.2, source: 'test' })
    await store.completeRun(runRecord.id, result)
    const persisted = await store.getRun(runRecord.id)
    assert.strictEqual(persisted.txProofs[1].networkFee.stroops, '250')
    assert.strictEqual(persisted.summary.networkFeeSummary.totalAmount, '0.000025')

    await withRenderingModule(async (rendering, elements) => {
      rendering.showResult(result)
      const chipsHtml = elements.get('result-chips').innerHTML
      assert.ok(chipsHtml.includes('Network Fees:'))
      assert.ok(chipsHtml.includes('0.000025 XLM (+ 1 unknown)'))
      const outText = elements.get('result-out').textContent
      assert.ok(outText.includes('network fee 0.000025 XLM'))
      assert.ok(outText.includes('network fee fee unknown'))

      rendering.renderRunDetail(persisted)
      const paymentsHtml = elements.get('detail-payments').innerHTML
      assert.ok(paymentsHtml.includes('Service: 0.01 USDC'))
      assert.ok(paymentsHtml.includes('Settled: 0.01 XLM'))
      assert.ok(paymentsHtml.includes('Network fee: 0.000025 XLM'))
    })
  })

  await test('Horizon transaction fixtures normalize varied fees and TxRender preserves small XLM precision', async () => {
    clearOperationsCache()
    const fixtures = [
      {
        hash: '1'.repeat(64),
        fee_charged: '100',
        max_fee: '100',
        operation_count: 1,
        successful: true,
      },
      {
        hash: '2'.repeat(64),
        fee_charged: '1',
        max_fee: '100',
        operation_count: 1,
        successful: true,
      },
      {
        hash: '3'.repeat(64),
        fee_charged: '2500',
        max_fee: '5000',
        operation_count: 1,
        successful: true,
      },
      {
        hash: '4'.repeat(64),
        fee_charged: null,
        max_fee: '100',
        operation_count: 1,
        successful: true,
      },
    ]
    const fakeHorizon = {
      serverURL: 'https://horizon.fee-fixture',
      transactions() {
        return {
          forAccount: () => ({
            order: () => ({
              limit: () => ({
                call: async () => ({
                  records: fixtures.map((f, idx) => ({
                    ...f,
                    paging_token: `pt-${idx}`,
                    ledger: 100 + idx,
                    created_at: '2026-04-01T00:00:00Z',
                    memo_type: 'none',
                  })),
                }),
              }),
            }),
          }),
          transaction: (hash) => ({
            call: async () => {
              const found = fixtures.find((f) => f.hash === hash)
              return { ...found, ledger_attr: 101, created_at: '2026-04-01T00:00:00Z' }
            },
          }),
        }
      },
      operations() {
        return {
          forTransaction: () => ({
            order: () => ({
              limit: () => ({
                call: async () => ({
                  records: [
                    {
                      id: 'op-1',
                      paging_token: 'op-1',
                      type: 'payment',
                      asset_type: 'native',
                      amount: '0.0100000',
                      from: 'GFROM',
                      to: 'GTO',
                    },
                  ],
                }),
              }),
            }),
          }),
        }
      },
    }

    const list = await getTransactions('GFROM', 10, null, 'desc', fakeHorizon)
    assert.strictEqual(list.success, true)
    assert.strictEqual(list.transactions[0].networkFee.amount, '0.00001')
    assert.strictEqual(list.transactions[1].networkFee.amount, '0.0000001')
    assert.strictEqual(list.transactions[2].networkFee.amount, '0.00025')
    assert.strictEqual(list.transactions[3].networkFee.status, NETWORK_FEE_STATUSES.UNKNOWN)

    const detail = await getTransactionOperations(fixtures[2].hash, {}, fakeHorizon)
    assert.strictEqual(detail.transaction.networkFee.amount, '0.00025')
    assert.strictEqual(detail.transaction.networkFee.stroops, '2500')

    // Render with TxRender and verify small XLM fees never round to 0.00
    const sandbox = {}
    sandbox.globalThis = sandbox
    vm.runInNewContext(
      await fs.readFile(path.join(repoRoot, 'public', 'assets', 'js', 'tx-render.js'), 'utf8'),
      sandbox
    )
    const { TxRender } = sandbox

    const row100 = TxRender.renderTxRow(list.transactions[0])
    assert.ok(row100.includes('0.00001 XLM'))
    assert.ok(!row100.includes('>0.00 XLM<'))

    const row1 = TxRender.renderTxRow(list.transactions[1])
    assert.ok(row1.includes('0.0000001 XLM'))

    const rowUnknown = TxRender.renderTxRow(list.transactions[3])
    assert.ok(rowUnknown.includes('data-fee-status="unknown"'))
    assert.ok(rowUnknown.includes('>Unknown<'))

    const rowPending = TxRender.renderTxRow({
      ...list.transactions[0],
      networkFee: { status: 'pending', reason: 'submission_uncertain' },
    })
    assert.ok(rowPending.includes('data-fee-status="pending"'))
    assert.ok(rowPending.includes('>Pending<'))
  })

  await test('summarizeNetworkFees aggregates multiple fees and flags pending/unknown cleanly', () => {
    const summary = summarizeNetworkFees([
      normalizeNetworkFee({ feeCharged: '100', source: 'horizon_submit' }),
      normalizeNetworkFee({ feeCharged: '250', source: 'horizon_submit' }),
      normalizeNetworkFee({ status: NETWORK_FEE_STATUSES.PENDING, reason: 'submission_uncertain' }),
    ])
    assert.strictEqual(summary.totalStroops, '350')
    assert.strictEqual(summary.totalAmount, '0.000035')
    assert.strictEqual(summary.chargedCount, 2)
    assert.strictEqual(summary.pendingCount, 1)
    assert.strictEqual(summary.summary, '0.000035 XLM (+ 1 pending)')
  })

  console.log(`\n${passed} passed, ${failures.length} failed`)
  if (failures.length > 0) process.exit(1)
}

run().catch((err) => {
  console.error(err)
  process.exit(1)
})
