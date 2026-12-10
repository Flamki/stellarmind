/**
 * Wallet Module
 * Handles wallet balance loading and display using WalletFormat (#170).
 */

async function loadWallets() {
  try {
    const response = await fetch('/api/wallet/balances')
    const data = await response.json()

    // Handle partial availability
    if (data.partialAvailability) {
      console.warn('Some wallet data unavailable:', data.message)
    }

    const wallets = data.wallets || {}
    const settlementAsset = data.settlementAsset || { code: 'USDC', issuer: null }
    const formatter = typeof globalThis !== 'undefined' ? globalThis.WalletFormat : null

    for (const [k, d] of Object.entries(wallets)) {
      const bk = k === 'orchestrator' ? 'orch' : k
      const balEl = document.getElementById(`bal-${bk}`)
      const addrEl = document.getElementById(`addr-${bk}`)
      const mEl = document.getElementById(`mbal-${bk}`)

      if (!d.available) {
        const errorMsg = getBalanceErrorMessage(d.errorType)
        const summary = formatter
          ? formatter.formatWalletSummary(d, settlementAsset, data.timestamp)
          : { title: d.error || errorMsg }
        if (balEl) {
          balEl.innerHTML = `<span style="color:var(--red)" title="${summary.title}">${errorMsg}</span>`
        }
        if (mEl) {
          mEl.innerHTML = `<span style="color:var(--red)" title="${summary.title}">${errorMsg}</span>`
        }
        if (addrEl && d.address) {
          addrEl.textContent = `${d.address.slice(0, 6)}...${d.address.slice(-4)}`
        }
        continue
      }

      if (formatter) {
        const summary = formatter.formatWalletSummary(d, settlementAsset, data.timestamp)
        if (balEl) {
          balEl.textContent = summary.desktopText
          balEl.title = summary.title
        }
        if (mEl) {
          mEl.textContent = summary.mobileText
          mEl.title = summary.title
        }
      } else if (balEl && d.balances) {
        const u = d.balances.find(
          (b) =>
            b.asset === settlementAsset.code &&
            (!settlementAsset.issuer || b.issuer === settlementAsset.issuer)
        )
        const x = d.balances.find((b) => b.asset === 'XLM')
        const uText = u
          ? `${u.balance} ${settlementAsset.code}`
          : `No ${settlementAsset.code} trustline`
        const xText = x ? `${x.balance} XLM` : '0.00 XLM'
        const combined = `${uText} / ${xText}`
        balEl.textContent = combined
        if (mEl) mEl.textContent = combined
      }

      if (addrEl && d.address) {
        addrEl.textContent = `${d.address.slice(0, 6)}...${d.address.slice(-4)}`
      }
    }
  } catch (err) {
    console.error('Failed to load wallets:', err)
    const walletKeys = ['server', 'orch', 'buyer']
    for (const bk of walletKeys) {
      const balEl = document.getElementById(`bal-${bk}`)
      const mEl = document.getElementById(`mbal-${bk}`)
      if (balEl) {
        balEl.innerHTML = '<span style="color:var(--red)" title="Network error">⚠️ Error</span>'
      }
      if (mEl) {
        mEl.innerHTML = '<span style="color:var(--red)" title="Network error">⚠️ Error</span>'
      }
    }
  }
}

/**
 * Get user-friendly error message for balance errors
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
