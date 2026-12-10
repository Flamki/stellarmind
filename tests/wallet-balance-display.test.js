import assert from 'node:assert/strict'
import fs from 'node:fs'
import vm from 'node:vm'

const script = fs.readFileSync(
  new URL('../public/assets/js/wallet-format.js', import.meta.url),
  'utf8'
)
const sandbox = { globalThis: {} }
sandbox.globalThis = sandbox
vm.runInNewContext(script, sandbox)
const WalletFormat = sandbox.WalletFormat

const CONFIGURED_USDC = {
  code: 'USDC',
  issuer: 'GBBD47IF6LWK7P7MDEVSCWR7DPUWV3NY3DTQEVFL4NAT4AQH3ZLLFLA5',
}

// 1. Both native XLM and configured USDC displayed together cleanly
{
  const summary = WalletFormat.formatWalletSummary(
    {
      available: true,
      balances: [
        { asset: 'XLM', balance: '12.5000000', issuer: null },
        { asset: 'USDC', balance: '1.2500000', issuer: CONFIGURED_USDC.issuer },
      ],
    },
    CONFIGURED_USDC,
    '2026-12-10T12:00:00Z',
    Date.parse('2026-12-10T12:00:30Z')
  )
  assert.equal(summary.available, true)
  assert.equal(summary.desktopText, '1.25 USDC / 12.50 XLM')
  assert.equal(summary.mobileText, '1.25 USDC · 12.50 XLM')
  assert.ok(summary.title.includes('Settlement: 1.2500000 USDC'))
  assert.ok(summary.title.includes('Native: 12.5000000 XLM'))
  assert.ok(summary.title.includes('updated 30s ago'))
}

// 2. Small nonzero balances never collapse to exact zero
{
  const summary = WalletFormat.formatWalletSummary(
    {
      available: true,
      balances: [
        { asset: 'XLM', balance: '0.0045000', issuer: null },
        { asset: 'USDC', balance: '0.0001500', issuer: CONFIGURED_USDC.issuer },
      ],
    },
    CONFIGURED_USDC
  )
  assert.equal(summary.desktopText, '0.00015 USDC / 0.0045 XLM')
  assert.equal(summary.selected.settlement.isSmallNonZero, true)
  assert.equal(summary.selected.native.isSmallNonZero, true)
}

// 3. Distinguishes zero USDC (with trustline) from missing trustline and wrong-issuer USDC
{
  const zeroUsdc = WalletFormat.formatWalletSummary(
    {
      available: true,
      balances: [
        { asset: 'XLM', balance: '5.0000000', issuer: null },
        { asset: 'USDC', balance: '0.0000000', issuer: CONFIGURED_USDC.issuer },
      ],
    },
    CONFIGURED_USDC
  )
  assert.equal(zeroUsdc.selected.settlement.state, 'zero')
  assert.equal(zeroUsdc.desktopText, '0.00 USDC / 5.00 XLM')

  const missingTrustlineWrongIssuer = WalletFormat.formatWalletSummary(
    {
      available: true,
      balances: [
        { asset: 'XLM', balance: '5.0000000', issuer: null },
        {
          asset: 'USDC',
          balance: '999.0000000',
          issuer: 'GWRONGISSUER0000000000000000000000000000000000000000000',
        },
      ],
    },
    CONFIGURED_USDC
  )
  assert.equal(missingTrustlineWrongIssuer.selected.settlement.state, 'missing_trustline')
  assert.equal(missingTrustlineWrongIssuer.desktopText, 'No USDC trustline / 5.00 XLM')
}

// 4. Upstream unavailability is distinct from zero/missing trustline
{
  const unavailable = WalletFormat.formatWalletSummary(
    {
      available: false,
      error: 'Horizon timeout',
      errorType: 'TIMEOUT',
      timestamp: '2026-12-10T11:59:00Z',
    },
    CONFIGURED_USDC,
    null,
    Date.parse('2026-12-10T12:00:00Z')
  )
  assert.equal(unavailable.available, false)
  assert.equal(unavailable.desktopText, 'Unavailable')
  assert.equal(unavailable.mobileText, 'Unavailable')
  assert.ok(unavailable.title.includes('Horizon timeout'))
  assert.ok(unavailable.title.includes('updated 1m ago'))
}

console.log('All wallet-balance-display tests passed!')
