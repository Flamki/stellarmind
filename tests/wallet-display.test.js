/**
 * Tests for dual-asset wallet balance display (#170).
 *
 * Covers fixtures for:
 * - both assets (XLM + configured settlement asset) visible on desktop and mobile
 * - small nonzero amounts never displayed as exact zero
 * - zero settlement balance vs missing trustline vs unavailable data
 * - configured asset identity (code + issuer) rejecting wrong-issuer balances
 * - full-value tooltips and data freshness updates
 *
 * Run: node tests/wallet-display.test.js
 */

import assert from 'node:assert'
import fs from 'node:fs'
import path from 'node:path'
import vm from 'node:vm'
import { fileURLToPath } from 'node:url'

const __dirname = path.dirname(fileURLToPath(import.meta.url))
const ROOT = path.resolve(__dirname, '..')

const walletScript = fs.readFileSync(path.join(ROOT, 'public', 'assets', 'js', 'wallet.js'), 'utf8')
const sandbox = {
  console,
  Date,
  Number,
  String,
  Boolean,
  Array,
  Object,
  Math,
  Error,
  get document() {
    return globalThis.document
  },
}
sandbox.globalThis = sandbox
sandbox.window = sandbox
vm.runInNewContext(walletScript, sandbox)
const WalletDisplay = sandbox.WalletDisplay

const CONFIGURED_USDC = {
  code: 'USDC',
  issuer: 'GBBD47IF6LWK7P7MDEVSCWR7DPUWV3NY3DTQEVFL4NAT4AQH3ZLLFLA5',
}
const WRONG_ISSUER = 'GA5ZSEJYB37JRC5AVCIA5MOP4RHTM335X2KGX3IHOJAPP5RE34K4KZVN'
const TIMESTAMP = '2026-12-23T12:00:00.000Z'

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

function makeFakeElement() {
  return {
    _innerHTML: '',
    textContent: '',
    title: '',
    className: '',
    set innerHTML(val) {
      this._innerHTML = String(val)
      this.textContent = this._innerHTML
        .replace(/<[^>]+>/g, ' ')
        .replace(/\s+/g, ' ')
        .trim()
    },
    get innerHTML() {
      return this._innerHTML
    },
  }
}

console.log('Wallet Balance Formatting & Precision')

await test('formats standard and zero balances cleanly', () => {
  assert.strictEqual(WalletDisplay.formatBalanceValue('100.0000000'), '100.00')
  assert.strictEqual(WalletDisplay.formatBalanceValue('25.5000000'), '25.50')
  assert.strictEqual(WalletDisplay.formatBalanceValue('0.0000000'), '0.00')
  assert.strictEqual(WalletDisplay.formatBalanceValue('0'), '0.00')
})

await test('small nonzero amounts are never rounded to exact zero', () => {
  for (const small of ['0.0049000', '0.0001000', '0.0000100', '0.0000001']) {
    const formatted = WalletDisplay.formatBalanceValue(small)
    assert.notStrictEqual(formatted, '0')
    assert.notStrictEqual(formatted, '0.00')
    assert.notStrictEqual(formatted, '0.0')
    assert.ok(Number(formatted) > 0, `${small} formatted as ${formatted} must remain > 0`)
  }
  assert.strictEqual(WalletDisplay.formatBalanceValue('0.0000001'), '0.0000001')
  assert.strictEqual(WalletDisplay.formatBalanceValue('0.0000100'), '0.00001')
})

console.log('Dual-Asset View Model & Configured Identity')

await test('displays both native XLM and configured USDC when both are funded', () => {
  const view = WalletDisplay.buildWalletView(
    {
      address: 'GAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA',
      available: true,
      balances: [
        { asset: 'XLM', balance: '100.0000000', issuer: null },
        { asset: 'USDC', balance: '12.3456789', issuer: CONFIGURED_USDC.issuer },
      ],
    },
    CONFIGURED_USDC,
    TIMESTAMP
  )

  assert.strictEqual(view.available, true)
  assert.strictEqual(view.settlement.hasTrustline, true)
  assert.strictEqual(view.settlement.desktopText, '12.35 USDC')
  assert.strictEqual(view.native.text, '100.00 XLM')
  assert.strictEqual(view.mobileText, '12.35 USDC · 100.00 XLM')
  assert.ok(view.tooltip.includes('12.3456789 USDC'))
  assert.ok(view.tooltip.includes('100.0000000 XLM'))
  assert.ok(view.tooltip.includes(TIMESTAMP))
})

await test('preserves small nonzero amounts on both desktop and mobile views', () => {
  const view = WalletDisplay.buildWalletView(
    {
      address: 'GAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA',
      available: true,
      balances: [
        { asset: 'XLM', balance: '0.0000500', issuer: null },
        { asset: 'USDC', balance: '0.0000100', issuer: CONFIGURED_USDC.issuer },
      ],
    },
    CONFIGURED_USDC,
    TIMESTAMP
  )

  assert.strictEqual(view.settlement.desktopText, '0.00001 USDC')
  assert.strictEqual(view.native.text, '0.00005 XLM')
  assert.strictEqual(view.mobileText, '0.00001 USDC · 0.00005 XLM')

  const balEl = makeFakeElement()
  const mEl = makeFakeElement()
  WalletDisplay.renderWalletElement(balEl, mEl, view)
  assert.ok(balEl.textContent.includes('0.00001 USDC'))
  assert.ok(balEl.textContent.includes('0.00005 XLM'))
  assert.strictEqual(mEl.textContent, '0.00001 USDC · 0.00005 XLM')
})

await test('distinguishes zero USDC balance from missing trustline', () => {
  const zeroUsdcView = WalletDisplay.buildWalletView(
    {
      available: true,
      balances: [
        { asset: 'XLM', balance: '50.0000000', issuer: null },
        { asset: 'USDC', balance: '0.0000000', issuer: CONFIGURED_USDC.issuer },
      ],
    },
    CONFIGURED_USDC,
    TIMESTAMP
  )

  const noTrustlineView = WalletDisplay.buildWalletView(
    {
      available: true,
      balances: [{ asset: 'XLM', balance: '50.0000000', issuer: null }],
    },
    CONFIGURED_USDC,
    TIMESTAMP
  )

  assert.strictEqual(zeroUsdcView.settlement.hasTrustline, true)
  assert.strictEqual(zeroUsdcView.settlement.isZero, true)
  assert.strictEqual(zeroUsdcView.settlement.desktopText, '0.00 USDC')
  assert.strictEqual(zeroUsdcView.mobileText, '0.00 USDC · 50.00 XLM')

  assert.strictEqual(noTrustlineView.settlement.hasTrustline, false)
  assert.strictEqual(noTrustlineView.settlement.desktopText, 'No USDC trustline')
  assert.strictEqual(noTrustlineView.mobileText, 'No USDC · 50.00 XLM')
  assert.notStrictEqual(zeroUsdcView.settlement.desktopText, noTrustlineView.settlement.desktopText)
  assert.notStrictEqual(zeroUsdcView.mobileText, noTrustlineView.mobileText)
})

await test('ignores same-code asset from a different issuer', () => {
  const view = WalletDisplay.buildWalletView(
    {
      available: true,
      balances: [
        { asset: 'XLM', balance: '100.0000000', issuer: null },
        { asset: 'USDC', balance: '999.0000000', issuer: WRONG_ISSUER },
      ],
    },
    CONFIGURED_USDC,
    TIMESTAMP
  )

  assert.strictEqual(view.settlement.hasTrustline, false)
  assert.strictEqual(view.settlement.desktopText, 'No USDC trustline')
  assert.strictEqual(view.mobileText, 'No USDC · 100.00 XLM')
})

await test('distinguishes upstream unavailability from zero balance and missing trustline', () => {
  const view = WalletDisplay.buildWalletView(
    {
      available: false,
      error: 'Request timeout after 30s',
      errorType: 'TIMEOUT',
      timestamp: TIMESTAMP,
    },
    CONFIGURED_USDC,
    TIMESTAMP
  )

  assert.strictEqual(view.available, false)
  assert.strictEqual(view.shortError, '⏱️ Timeout')
  assert.strictEqual(view.mobileText, '⚠️ Unavailable')

  const balEl = makeFakeElement()
  const mEl = makeFakeElement()
  WalletDisplay.renderWalletElement(balEl, mEl, view)
  assert.ok(balEl.innerHTML.includes('wc-bal-error'))
  assert.ok(balEl.textContent.includes('Timeout'))
  assert.ok(mEl.textContent.includes('Unavailable'))
})

console.log('Freshness & DOM Wiring')

await test('loadWallets updates balances and freshness badge from API payload', async () => {
  const elements = {
    'bal-server': makeFakeElement(),
    'addr-server': makeFakeElement(),
    'mbal-server': makeFakeElement(),
    'bal-orch': makeFakeElement(),
    'addr-orch': makeFakeElement(),
    'mbal-orch': makeFakeElement(),
    'bal-buyer': makeFakeElement(),
    'addr-buyer': makeFakeElement(),
    'mbal-buyer': makeFakeElement(),
    'wallet-freshness': makeFakeElement(),
  }

  const prevDoc = globalThis.document
  globalThis.document = {
    getElementById: (id) => elements[id] || null,
  }

  try {
    const fakeFetch = async () => ({
      ok: true,
      json: async () => ({
        settlementAsset: CONFIGURED_USDC,
        timestamp: TIMESTAMP,
        partialAvailability: true,
        wallets: {
          server: {
            address: 'GSERVERADDRESS000000000000000000000000000000000000000000',
            available: true,
            balances: [
              { asset: 'XLM', balance: '100.0000000', issuer: null },
              { asset: 'USDC', balance: '0.0005000', issuer: CONFIGURED_USDC.issuer },
            ],
          },
          orchestrator: {
            address: 'GORCHESTRATOR0000000000000000000000000000000000000000000',
            available: true,
            balances: [{ asset: 'XLM', balance: '25.0000000', issuer: null }],
          },
          buyer: {
            address: 'GBUYERADDRESS0000000000000000000000000000000000000000000',
            available: false,
            error: 'Horizon 503',
            errorType: 'UPSTREAM_ERROR',
          },
        },
      }),
    })

    await WalletDisplay.loadWallets(fakeFetch)

    assert.ok(elements['bal-server'].textContent.includes('0.0005 USDC'))
    assert.ok(elements['bal-server'].textContent.includes('100.00 XLM'))
    assert.strictEqual(elements['mbal-server'].textContent, '0.0005 USDC · 100.00 XLM')

    assert.ok(elements['bal-orch'].textContent.includes('No USDC trustline'))
    assert.ok(elements['bal-orch'].textContent.includes('25.00 XLM'))
    assert.strictEqual(elements['mbal-orch'].textContent, 'No USDC · 25.00 XLM')

    assert.ok(elements['bal-buyer'].textContent.includes('Service unavailable'))
    assert.ok(elements['mbal-buyer'].textContent.includes('Unavailable'))

    assert.ok(elements['wallet-freshness'].textContent.startsWith('Partial'))
    assert.ok(elements['wallet-freshness'].title.includes(TIMESTAMP))
  } finally {
    globalThis.document = prevDoc
  }
})

await test('public/index.html loads /assets/js/wallet.js and defines wallet-freshness', () => {
  const html = fs.readFileSync(path.join(ROOT, 'public', 'index.html'), 'utf8')
  assert.ok(html.includes('<script src="/assets/js/wallet.js"></script>'))
  assert.ok(html.includes('id="wallet-freshness"'))
  assert.ok(!html.includes('async function loadWallets()'))
})

console.log(`\n${passed} passed, ${failures.length} failed`)
if (failures.length > 0) {
  process.exit(1)
}
