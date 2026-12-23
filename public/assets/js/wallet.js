/**
 * Wallet Module
 * Handles wallet balance loading, formatting, and dual-asset display
 * (native XLM + configured settlement asset).
 */
;(function (root) {
  const DEFAULT_SETTLEMENT_ASSET = {
    code: 'USDC',
    issuer: 'GBBD47IF6LWK7P7MDEVSCWR7DPUWV3NY3DTQEVFL4NAT4AQH3ZLLFLA5',
  }

  function escapeHtml(value) {
    return String(value)
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;')
      .replace(/'/g, '&#39;')
  }

  /**
   * Format a Stellar balance string with useful precision without rounding
   * small nonzero amounts down to exact zero.
   */
  function formatBalanceValue(rawBalance) {
    if (rawBalance === null || rawBalance === undefined || rawBalance === '') {
      return '—'
    }
    const num = Number(rawBalance)
    if (!Number.isFinite(num)) {
      return '—'
    }
    if (num === 0) {
      return '0.00'
    }
    if (Math.abs(num) >= 0.01) {
      return num.toFixed(2)
    }
    return num.toFixed(7).replace(/\.?0+$/, '')
  }

  function resolveSettlementAsset(settlementAsset) {
    if (settlementAsset && settlementAsset.code) {
      return {
        code: String(settlementAsset.code),
        issuer: settlementAsset.issuer || null,
      }
    }
    return { ...DEFAULT_SETTLEMENT_ASSET }
  }

  function findNativeBalance(balances) {
    if (!Array.isArray(balances)) return null
    return (
      balances.find((b) => b && b.asset === 'XLM' && !b.issuer) ||
      balances.find((b) => b && b.asset === 'XLM') ||
      null
    )
  }

  function findSettlementBalance(balances, settlementAsset) {
    if (!Array.isArray(balances)) return null
    const target = resolveSettlementAsset(settlementAsset)
    return (
      balances.find((b) => {
        if (!b || b.asset !== target.code) return false
        if (target.issuer) {
          return b.issuer === target.issuer
        }
        return true
      }) || null
    )
  }

  /**
   * Get user-friendly error message for balance errors.
   */
  function getBalanceErrorMessage(errorType) {
    const messages = {
      ACCOUNT_NOT_FOUND: '⚠️ Not funded',
      TIMEOUT: '⏱️ Timeout',
      NETWORK_ERROR: '🌐 Network error',
      UPSTREAM_ERROR: '⚠️ Service unavailable',
    }
    return messages[errorType] || '⚠️ Error'
  }

  /**
   * Build a structured view model for a single wallet entry.
   */
  function buildWalletView(walletData, settlementAsset, responseTimestamp) {
    const asset = resolveSettlementAsset(settlementAsset)
    const timestamp = (walletData && walletData.timestamp) || responseTimestamp || null

    if (!walletData || !walletData.available) {
      const errorType = (walletData && walletData.errorType) || 'UPSTREAM_ERROR'
      const errorText = (walletData && walletData.error) || 'Wallet data unavailable'
      const shortError = getBalanceErrorMessage(errorType)
      const tooltipParts = [errorText]
      if (timestamp) tooltipParts.push(`Checked ${timestamp}`)
      return {
        available: false,
        errorType,
        errorText,
        shortError,
        mobileText: '⚠️ Unavailable',
        tooltip: tooltipParts.join(' · '),
        timestamp,
      }
    }

    const balances = Array.isArray(walletData.balances) ? walletData.balances : []
    const nativeEntry = findNativeBalance(balances)
    const settlementEntry = findSettlementBalance(balances, asset)

    const nativeRaw = nativeEntry ? String(nativeEntry.balance) : '0.0000000'
    const nativeFormatted = formatBalanceValue(nativeRaw)
    const nativeNum = Number(nativeRaw)

    const hasTrustline = Boolean(settlementEntry)
    const settlementRaw = settlementEntry ? String(settlementEntry.balance) : null
    const settlementFormatted = hasTrustline ? formatBalanceValue(settlementRaw) : null
    const settlementNum = hasTrustline ? Number(settlementRaw) : 0

    const settlementDesktopText = hasTrustline
      ? `${settlementFormatted} ${asset.code}`
      : `No ${asset.code} trustline`
    const settlementMobileText = hasTrustline
      ? `${settlementFormatted} ${asset.code}`
      : `No ${asset.code}`
    const nativeText = `${nativeFormatted} XLM`

    const tooltipParts = []
    if (hasTrustline) {
      tooltipParts.push(`${settlementRaw} ${asset.code}`)
    } else {
      tooltipParts.push(`No ${asset.code} trustline`)
    }
    tooltipParts.push(`${nativeRaw} XLM`)
    if (asset.issuer) {
      tooltipParts.push(`Issuer ${asset.issuer.slice(0, 6)}...${asset.issuer.slice(-4)}`)
    }
    if (timestamp) {
      tooltipParts.push(`Updated ${timestamp}`)
    }

    return {
      available: true,
      timestamp,
      native: {
        raw: nativeRaw,
        formatted: nativeFormatted,
        isZero: !Number.isFinite(nativeNum) || nativeNum === 0,
        text: nativeText,
      },
      settlement: {
        code: asset.code,
        issuer: asset.issuer,
        hasTrustline,
        raw: settlementRaw,
        formatted: settlementFormatted,
        isZero: hasTrustline && (!Number.isFinite(settlementNum) || settlementNum === 0),
        desktopText: settlementDesktopText,
        mobileText: settlementMobileText,
      },
      mobileText: `${settlementMobileText} · ${nativeText}`,
      tooltip: tooltipParts.join(' · '),
    }
  }

  function renderWalletElement(balEl, mEl, view) {
    if (!view.available) {
      const safeTitle = escapeHtml(view.tooltip)
      if (balEl) {
        balEl.innerHTML = `<span class="wc-bal-error" title="${safeTitle}">${escapeHtml(view.shortError)}</span>`
      }
      if (mEl) {
        mEl.innerHTML = `<span class="wc-bal-error" title="${safeTitle}">${escapeHtml(view.mobileText)}</span>`
      }
      return
    }

    const safeTitle = escapeHtml(view.tooltip)
    const settlementClass = !view.settlement.hasTrustline
      ? 'wc-bal-line wc-bal-missing'
      : view.settlement.isZero
        ? 'wc-bal-line wc-bal-zero'
        : 'wc-bal-line'
    const nativeClass = view.native.isZero
      ? 'wc-bal-line wc-bal-secondary wc-bal-zero'
      : 'wc-bal-line wc-bal-secondary'

    if (balEl) {
      balEl.innerHTML =
        `<span class="${settlementClass}" title="${safeTitle}">${escapeHtml(view.settlement.desktopText)}</span>` +
        `<span class="${nativeClass}" title="${safeTitle}">${escapeHtml(view.native.text)}</span>`
    }
    if (mEl) {
      mEl.textContent = view.mobileText
      mEl.title = view.tooltip
    }
  }

  function formatFreshnessTime(isoTimestamp) {
    if (!isoTimestamp) return ''
    const d = new Date(isoTimestamp)
    if (Number.isNaN(d.getTime())) return ''
    return d.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', second: '2-digit' })
  }

  function updateFreshnessBadge(badgeEl, data, isError) {
    if (!badgeEl) return
    if (isError) {
      badgeEl.className = 'tag'
      badgeEl.textContent = 'Unavailable'
      badgeEl.title = 'Failed to fetch wallet balances'
      return
    }
    const ts = data && data.timestamp
    const timeLabel = formatFreshnessTime(ts)
    const suffix = timeLabel ? ` · ${timeLabel}` : ''
    if (data && data.partialAvailability) {
      badgeEl.className = 'tag'
      badgeEl.textContent = `Partial${suffix}`
      badgeEl.title = ts ? `Last checked ${ts}` : 'Partial wallet availability'
    } else {
      badgeEl.className = 'tag green'
      badgeEl.textContent = `Live${suffix}`
      badgeEl.title = ts ? `Last updated ${ts}` : 'Live wallet balances'
    }
  }

  async function loadWallets(fetchFn) {
    const doFetch = fetchFn || (typeof fetch === 'function' ? fetch.bind(root) : null)
    const freshnessEl =
      typeof document !== 'undefined' ? document.getElementById('wallet-freshness') : null

    if (!doFetch) return

    try {
      const response = await doFetch('/api/wallet/balances')
      if (!response.ok) {
        throw new Error(`HTTP ${response.status}`)
      }
      const data = await response.json()

      if (data.partialAvailability && typeof console !== 'undefined') {
        console.warn('Some wallet data unavailable:', data.message)
      }

      const wallets = data.wallets || {}
      const settlementAsset = resolveSettlementAsset(data.settlementAsset)

      for (const [k, d] of Object.entries(wallets)) {
        const bk = k === 'orchestrator' ? 'orch' : k
        const balEl = document.getElementById(`bal-${bk}`)
        const addrEl = document.getElementById(`addr-${bk}`)
        const mEl = document.getElementById(`mbal-${bk}`)

        const view = buildWalletView(d, settlementAsset, data.timestamp)
        renderWalletElement(balEl, mEl, view)

        if (addrEl && d && d.address) {
          addrEl.textContent = `${d.address.slice(0, 6)}...${d.address.slice(-4)}`
        }
      }

      updateFreshnessBadge(freshnessEl, data, false)
    } catch (err) {
      if (typeof console !== 'undefined') {
        console.error('Failed to load wallets:', err)
      }
      updateFreshnessBadge(freshnessEl, null, true)
      const walletKeys = ['server', 'orch', 'buyer']
      for (const bk of walletKeys) {
        const balEl = document.getElementById(`bal-${bk}`)
        const mEl = document.getElementById(`mbal-${bk}`)
        if (balEl) {
          balEl.innerHTML = '<span class="wc-bal-error" title="Network error">⚠️ Error</span>'
        }
        if (mEl) {
          mEl.innerHTML = '<span class="wc-bal-error" title="Network error">⚠️ Unavailable</span>'
        }
      }
    }
  }

  const api = {
    DEFAULT_SETTLEMENT_ASSET,
    formatBalanceValue,
    resolveSettlementAsset,
    findNativeBalance,
    findSettlementBalance,
    getBalanceErrorMessage,
    buildWalletView,
    renderWalletElement,
    updateFreshnessBadge,
    loadWallets,
  }

  root.WalletDisplay = api
  root.loadWallets = loadWallets
  root.getBalanceErrorMessage = getBalanceErrorMessage

  if (typeof module !== 'undefined' && module.exports) {
    module.exports = api
  }
})(typeof globalThis !== 'undefined' ? globalThis : window)
