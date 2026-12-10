/**
 * Wallet Balance Formatting & Selection (Issue #170)
 *
 * Classic browser/test helper attaching `WalletFormat` to `globalThis`:
 * - Displays both native fee asset (XLM) and configured settlement asset together.
 * - Preserves precision for small nonzero balances so they never look like exact zero.
 * - Distinguishes missing trustline, zero balance, and unavailable data.
 */
;(function (root) {
  function formatBalanceAmount(rawValue) {
    const rawStr = rawValue == null ? '' : String(rawValue).trim()
    const num = Number.parseFloat(rawStr)
    if (!Number.isFinite(num) || rawStr === '') {
      return {
        display: 'Unavailable',
        exact: '',
        isZero: false,
        isSmallNonZero: false,
      }
    }

    if (num === 0) {
      return {
        display: '0.00',
        exact: rawStr || '0',
        isZero: true,
        isSmallNonZero: false,
      }
    }

    const abs = Math.abs(num)
    if (abs > 0 && abs < 0.01) {
      // Preserve useful significant decimals up to 7 digits (Stellar stroop scale)
      let fixed = num.toFixed(7).replace(/0+$/, '').replace(/\.$/, '')
      if (Number.parseFloat(fixed) === 0) {
        fixed = '<0.0000001'
      }
      return {
        display: fixed,
        exact: rawStr,
        isZero: false,
        isSmallNonZero: true,
      }
    }

    // For >= 0.01 keep at least 2 decimals and preserve extra precision up to 4 decimals when present
    const rounded4 = num.toFixed(4)
    const trimmed = rounded4.replace(/(\.\d{2})0+$/, '$1').replace(/(\.\d{3})0$/, '$1')
    return {
      display: trimmed,
      exact: rawStr,
      isZero: false,
      isSmallNonZero: false,
    }
  }

  function formatFreshness(timestamp, nowMs) {
    if (!timestamp) return ''
    const tsMs = Date.parse(timestamp)
    if (!Number.isFinite(tsMs)) return ''
    const refNow = typeof nowMs === 'number' ? nowMs : Date.now()
    const ageSec = Math.max(0, Math.round((refNow - tsMs) / 1000))
    if (ageSec < 60) return `updated ${ageSec}s ago`
    const ageMin = Math.round(ageSec / 60)
    return `updated ${ageMin}m ago`
  }

  function selectWalletBalances(walletData, settlementAsset) {
    const code = settlementAsset?.code || 'USDC'
    const issuer = settlementAsset?.issuer || null

    if (!walletData || !walletData.available) {
      return {
        available: false,
        native: { state: 'unavailable', asset: 'XLM', display: 'Unavailable', exact: '' },
        settlement: { state: 'unavailable', asset: code, display: 'Unavailable', exact: '' },
      }
    }

    const list = Array.isArray(walletData.balances) ? walletData.balances : []
    const nativeEntry = list.find((b) => b && (b.asset === 'XLM' || b.asset_type === 'native'))
    const settlementEntry = list.find((b) => {
      if (!b || b.asset !== code) return false
      if (!issuer) return true
      return b.issuer === issuer
    })

    let native
    if (!nativeEntry) {
      native = { state: 'missing', asset: 'XLM', display: '0.00 XLM', exact: '0' }
    } else {
      const fmt = formatBalanceAmount(nativeEntry.balance)
      native = {
        state: fmt.isZero ? 'zero' : 'positive',
        asset: 'XLM',
        display: `${fmt.display} XLM`,
        exact: `${fmt.exact} XLM`,
        isSmallNonZero: fmt.isSmallNonZero,
      }
    }

    let settlement
    if (!settlementEntry) {
      settlement = {
        state: 'missing_trustline',
        asset: code,
        display: `No ${code} trustline`,
        exact: `No ${code} trustline configured`,
      }
    } else {
      const fmt = formatBalanceAmount(settlementEntry.balance)
      settlement = {
        state: fmt.isZero ? 'zero' : 'positive',
        asset: code,
        display: `${fmt.display} ${code}`,
        exact: `${fmt.exact} ${code}`,
        isSmallNonZero: fmt.isSmallNonZero,
      }
    }

    return {
      available: true,
      native,
      settlement,
    }
  }

  function formatWalletSummary(walletData, settlementAsset, timestamp, nowMs) {
    const selected = selectWalletBalances(walletData, settlementAsset)
    if (!selected.available) {
      const reason = walletData?.error || 'Wallet data unavailable'
      const errTs = walletData?.timestamp || timestamp
      const fresh = formatFreshness(errTs, nowMs)
      return {
        available: false,
        desktopText: 'Unavailable',
        mobileText: 'Unavailable',
        title: fresh ? `${reason} (${fresh})` : reason,
        selected,
      }
    }

    const fresh = formatFreshness(timestamp, nowMs)
    const desktopText = `${selected.settlement.display} / ${selected.native.display}`
    const mobileText = `${selected.settlement.display} · ${selected.native.display}`
    const titleParts = [
      `Settlement: ${selected.settlement.exact}`,
      `Native: ${selected.native.exact}`,
    ]
    if (fresh) titleParts.push(`Data ${fresh}`)

    return {
      available: true,
      desktopText,
      mobileText,
      title: titleParts.join(' | '),
      selected,
    }
  }

  root.WalletFormat = {
    formatBalanceAmount,
    formatFreshness,
    selectWalletBalances,
    formatWalletSummary,
  }
})(globalThis)
