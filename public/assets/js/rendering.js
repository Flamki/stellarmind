/**
 * Rendering Module
 * Handles result display and progress rendering
 */

/**
 * Per-asset settled totals for display (issue #130).
 * Amounts of different assets are shown separately and never added together.
 */
function formatAssetTotals(totals) {
  if (!Array.isArray(totals) || totals.length === 0) return 'none'
  return totals.map((total) => `${total.amount} ${total.asset}`).join(' + ')
}

/** What a single step actually settled, in its own asset. */
function formatSettlementLabel(item) {
  if (item?.settlement?.success) return `${item.settlement.amount} ${item.settlement.asset}`
  if (item?.settledAsset && item?.settledAmount) return `${item.settledAmount} ${item.settledAsset}`
  return 'unsettled'
}

function escapeHtmlSafe(value) {
  return String(value ?? '')
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&#39;')
}

function formatXlmAmount(xlm) {
  if (xlm === null || xlm === undefined || xlm === '') return 'unknown'
  const str = String(xlm).trim()
  if (!/^\d+(?:\.\d+)?$/.test(str)) return 'unknown'
  if (!str.includes('.')) return `${str} XLM`
  return `${str.replace(/0+$/, '').replace(/\.$/, '')} XLM`
}

function formatNetworkFeeLabel(fee) {
  if (!fee || typeof fee !== 'object') return null
  if (fee.status === 'charged' && fee.xlm) return formatXlmAmount(fee.xlm)
  if (fee.status === 'pending' || fee.status === 'unknown') return fee.status
  return 'unknown'
}

function isPendingAttempt(attempt) {
  return attempt?.outcome === 'pending' || attempt?.outcome === 'unknown'
}

function resolveStepNetworkFee(item) {
  if (!item || typeof item !== 'object') return null
  if (item.networkFee) return item.networkFee
  if (item.settlement?.networkFee) return item.settlement.networkFee
  if (isPendingAttempt(item.paymentAttempt)) {
    return (
      item.paymentAttempt.networkFee || {
        status: 'pending',
        stroops: null,
        xlm: null,
        asset: 'XLM',
      }
    )
  }
  return null
}

function collectRunNetworkFees(run) {
  const entries = []
  const seen = new Set()
  const pushFee = (key, fee) => {
    if (!fee) return
    if (key && seen.has(key)) return
    if (key) seen.add(key)
    entries.push(fee)
  }

  for (const p of run?.payments || []) {
    const key = p?.paymentAttempt?.id
      ? `attempt:${p.paymentAttempt.id}`
      : p?.txHash
        ? `tx:${p.txHash}`
        : null
    pushFee(key, p?.networkFee || p?.settlement?.networkFee || null)
  }

  for (const x of run?.results || []) {
    if (x?.skipped) continue
    const key = x?.paymentAttempt?.id
      ? `attempt:${x.paymentAttempt.id}`
      : x?.txHash
        ? `tx:${x.txHash}`
        : null
    pushFee(key, resolveStepNetworkFee(x))
  }

  for (const pa of run?.paymentAttempts || []) {
    const key = pa?.id ? `attempt:${pa.id}` : pa?.txHash ? `tx:${pa.txHash}` : null
    const fee =
      pa?.networkFee ||
      (isPendingAttempt(pa) ? { status: 'pending', stroops: null, xlm: null, asset: 'XLM' } : null)
    pushFee(key, fee)
  }

  return entries
}

function setResultTag(text, tone = '') {
  const tag = document.getElementById('result-tag')
  tag.textContent = text
  tag.className = tone ? `tag ${tone}` : 'tag'
}

function ensureResultPanelVisible() {
  const p = document.getElementById('result-panel')
  p.classList.add('visible')
  return p
}

function appendResultLog(line) {
  const out = document.getElementById('result-out')
  const stamp = new Date().toLocaleTimeString()
  const next =
    `${out.textContent === 'No run yet.' ? '' : out.textContent}\n[${stamp}] ${line}`.trim()
  const lines = next.split('\n')
  out.textContent = lines.slice(-160).join('\n')
  out.scrollTop = out.scrollHeight
}

function pushLiveLine(line) {
  const box = document.getElementById('result-live')
  const item = document.createElement('div')
  item.className = 'live-line'
  item.textContent = line
  box.prepend(item)
  while (box.children.length > 6) box.removeChild(box.lastChild)
}

function getRunProgressInfo(r = activeRun) {
  if (!r) return { planned: 0, completed: 0, percent: 0 }
  const planned = Math.max(Number(r.planned || 0), Number(r.completed || 0), 0)
  const completed = Math.min(Number(r.completed || 0), planned || Number(r.completed || 0))
  if (!planned) return { planned, completed, percent: r.running ? 5 : 100 }
  const raw = (completed / planned) * 100
  const visible = r.running && completed === 0 ? 8 : raw
  const bounded = r.running ? Math.min(visible, 98) : 100
  return { planned, completed, percent: Math.max(0, Math.min(100, bounded)) }
}

function renderLiveChips(r = activeRun) {
  if (!r) return
  const elapsedMs = Date.now() - r.startedAt
  const elapsedSec = (elapsedMs / 1000).toFixed(1)
  const { planned, completed, percent } = getRunProgressInfo(r)
  const progress = planned > 0 ? `${completed}/${planned}` : `${completed}`
  const status = r.running ? 'Running' : 'Complete'

  document.getElementById('result-chips').innerHTML = `
    <div class="chip">Status: <span class="v">${status}</span></div>
    <div class="chip">Progress: <span class="v">${progress}</span></div>
    <div class="chip">Spent: <span class="v">${r.spent.toFixed(2)} / ${r.budget.toFixed(2)} USDC</span></div>
    <div class="chip">Time: <span class="v">${elapsedSec}s</span></div>
  `

  document.getElementById('progress-fill').style.width = `${percent.toFixed(1)}%`
  document.getElementById('progress-percent').textContent = `${Math.round(percent)}%`
  document.getElementById('progress-label').textContent = r.running
    ? `Running · ${progress} agents complete`
    : `Completed · ${progress} agents complete`
}

function normalizeFinalAnswer(text) {
  if (!text) return 'No final answer returned.'
  let out = String(text).trim()
  out = out.replace(/^```[a-zA-Z]*\n?/g, '').replace(/```$/g, '')
  out = out.replace(/^#{1,6}\s*/gm, '')
  out = out.replace(/\n{3,}/g, '\n\n')
  return out.trim()
}

function showResult(r) {
  const p = document.getElementById('result-panel')
  const out = document.getElementById('result-out')
  const ch = document.getElementById('result-chips')

  p.classList.add('visible')
  p.classList.remove('running')
  setResultTag('Complete', 'green')
  stopRunHeartbeat()

  document.getElementById('result-status-line').textContent =
    'Execution complete. Final answer and per-agent outputs are shown below.'

  const successful = (r.results || []).filter((x) => !x.skipped)
  const preferred =
    successful.find((x) => x.agentId === 'summary-bot') ||
    successful.find((x) => x.agentId === 'analyst-bot') ||
    successful[0]
  const finalAnswer = normalizeFinalAnswer(preferred?.output || 'No final answer returned.')

  // Check if any results used demo/fallback responses
  const hasDemoResults = (r.results || []).some(
    (x) => x.provenance && (x.provenance.source === 'demo' || x.provenance.illustrative)
  )

  let details = ''
  for (const x of r.results || []) {
    if (x.skipped) {
      details += `\n[SKIPPED] ${x.agentId}: ${x.reason}\n`
    } else {
      const provenanceLabel = formatProvenanceLabel(x.provenance)
      details += `\n--- ${x.agentName} ${provenanceLabel} (${x.cost} ${x.currency}) ---\n${x.output}\n`
    }
    const stepFee = formatNetworkFeeLabel(resolveStepNetworkFee(x))
    const stepFeeText = stepFee ? `; network fee ${stepFee}` : ''
    details += x.skipped
      ? `\n[SKIPPED] ${x.agentId}: ${x.reason}\n`
      : `\n--- ${x.agentName} (quoted ${x.cost} ${x.currency}; settled ${formatSettlementLabel(x)}${stepFeeText}) ---\n${x.output}\n`
  }

  const demoNotice = hasDemoResults
    ? '\n⚠️  NOTE: Some responses are illustrative examples (demo mode). Live Claude results require valid API credentials.\n'
    : ''

  out.textContent = `FINAL ANSWER\n${finalAnswer}${demoNotice}\n\nAGENT DETAILS${details}`

  const txL = (r.payments || [])
    .map(
      (p) =>
        `<a href="${p.explorerUrl}" target="_blank" class="fi-link">${p.txHash?.slice(0, 8)} &nearr;</a>`
    )
    .join(' ')

  const networkFees = collectRunNetworkFees(r)
  const networkFeeLabel =
    networkFees.length === 0
      ? null
      : networkFees.map((f) => formatNetworkFeeLabel(f) || 'unknown').join(', ')

  ch.innerHTML = `
    <div class="chip">Agents: <span class="v">${r.agentsUsed || 0}</span></div>
    <div class="chip">Quoted: <span class="v">${r.quotedTotal || r.totalSpent || '0'} USDC</span></div>
    <div class="chip">Settled: <span class="v">${formatAssetTotals(r.settledTotals)}</span></div>
    ${networkFeeLabel ? `<div class="chip">Network fee: <span class="v">${escapeHtmlSafe(networkFeeLabel)}</span></div>` : ''}
    <div class="chip">TXs: <span class="v">${r.txCount || 0}</span></div>
    <div class="chip">Protocol: <span class="v">${r.paymentProtocol || 'stellar'}</span></div>
    <div class="chip">Time: <span class="v">${r.elapsed || '-'}</span></div>
    ${r.budgetExhausted ? '<div class="chip" style="color:var(--amber)">Budget Used</div>' : ''}
    ${hasDemoResults ? '<div class="chip" style="color:var(--purple)">Demo Mode</div>' : ''}
    ${txL ? `<div class="chip" style="flex-wrap:wrap;gap:4px;">Verify: ${txL}</div>` : ''}
  `

  if (activeRun) {
    activeRun.running = false
    activeRun.completed = Number(r.agentsUsed || activeRun.completed || 0)
    activeRun.planned = Math.max(
      activeRun.planned || 0,
      Number(r.agentsUsed || 0) + Number(r.agentsSkipped || 0)
    )
    activeRun.spent = Number.parseFloat(r.quotedTotal || r.totalSpent || activeRun.spent || 0)
  }

  renderLiveChips(activeRun)
  pushLiveLine('Final answer generated')
}

/**
 * Show preview panel with plan details
 */
function showPreview(plan) {
  const previewPanel = document.getElementById('preview-panel')
  if (!previewPanel) return

  // Calculate totals
  const totalQuoted = (plan.steps || []).reduce((sum, step) => {
    return sum + (parseFloat(step.quotedCost) || 0)
  }, 0)

  const asset = plan.steps?.[0]?.quotedAsset || 'USDC'
  const stepCount = plan.steps?.length || 0

  // Build steps HTML
  const stepsHtml = (plan.steps || [])
    .map((step, index) => {
      const stepNum = index + 1
      const agentName = step.agentName || step.agentId || 'Unknown Agent'
      const cost = parseFloat(step.quotedCost || 0).toFixed(3)
      const deps =
        step.dependencies?.length > 0
          ? `<span class="preview-deps">Depends on: ${step.dependencies.join(', ')}</span>`
          : ''

      return `
      <div class="preview-step">
        <div class="preview-step-header">
          <span class="preview-step-num">${stepNum}</span>
          <span class="preview-step-name">${agentName}</span>
          <span class="preview-step-cost">${cost} ${asset}</span>
        </div>
        ${deps}
      </div>
    `
    })
    .join('')

  // Update preview content
  document.getElementById('preview-steps').innerHTML =
    stepsHtml || '<p style="color: var(--text-muted);">No steps planned.</p>'
  document.getElementById('preview-total-cost').textContent = `${totalQuoted.toFixed(3)} ${asset}`
  document.getElementById('preview-step-count').textContent = stepCount
  document.getElementById('preview-budget').textContent =
    `${lastPreviewParams.budget.toFixed(2)} ${asset}`

  // Show/hide budget warning
  const budgetWarning = document.getElementById('preview-budget-warning')
  if (totalQuoted > lastPreviewParams.budget) {
    budgetWarning.style.display = 'block'
    document.getElementById('preview-confirm-btn').disabled = true
  } else {
    budgetWarning.style.display = 'none'
    document.getElementById('preview-confirm-btn').disabled = false
  }

  // Show the preview panel
  previewPanel.style.display = 'block'

  // Hide the submit task card
  const taskCard = document.querySelector('.page.active .card')
  if (taskCard) taskCard.style.opacity = '0.5'

  setResultTag('Preview Ready', 'purple')
}

/**
 * Hide preview panel and return to task input
 */
function hidePreview() {
  const previewPanel = document.getElementById('preview-panel')
  if (previewPanel) {
    previewPanel.style.display = 'none'
  }

  // Restore the submit task card
  const taskCard = document.querySelector('.page.active .card')
  if (taskCard) taskCard.style.opacity = '1'

  setResultTag('Idle', '')
}

/**
 * Format provenance label for display
 */
function formatProvenanceLabel(provenance) {
  if (!provenance) return ''

  if (provenance.source === 'demo') {
    return '🎭 [DEMO]'
  } else if (provenance.source === 'live') {
    if (provenance.modelFallback) {
      return `✓ [${provenance.modelFallback.used}]`
    }
    return '✓'
  } else if (provenance.source === 'x402_remote') {
    return '🌐'
  } else if (provenance.source === 'error') {
    return '⚠️'
  }
  return ''
}

async function openRunDetail(runId) {
  const modal = document.getElementById('history-detail-modal')
  const loading = document.getElementById('history-detail-loading')
  const content = document.getElementById('history-detail-content')
  const errorEl = document.getElementById('history-detail-error')

  modal.style.display = 'flex'
  loading.style.display = 'block'
  content.style.display = 'none'
  errorEl.style.display = 'none'

  try {
    const res = await fetch(`/api/runs/${runId}`)
    if (!res.ok) {
      const d = await res.json().catch(() => ({}))
      throw new Error(d.error || `Failed to load run ${runId}`)
    }
    const run = await res.json()
    loading.style.display = 'none'
    content.style.display = 'block'
    renderRunDetail(run)
  } catch (err) {
    loading.style.display = 'none'
    errorEl.style.display = 'block'
    errorEl.innerHTML = `<p style="color: var(--red);">Error: ${escapeHtml(err.message)}</p>`
  }
}

function closeRunDetail() {
  const modal = document.getElementById('history-detail-modal')
  modal.style.display = 'none'
}

function renderRunDetail(run) {
  const status = run.status || 'unknown'
  const statusClass = `status-${status}`
  const created = run.createdAt ? new Date(run.createdAt).toLocaleString() : '—'
  const completed = run.completedAt ? new Date(run.completedAt).toLocaleString() : '—'
  const updated = run.updatedAt ? new Date(run.updatedAt).toLocaleString() : '—'
  const interrupted = run.interruptedAt ? new Date(run.interruptedAt).toLocaleString() : null
  // Quoted/reserved cost and the settled totals are different figures. The
  // dashboard labels them separately instead of presenting the quote as spend.
  const spent =
    run.quotedTotal !== undefined && run.quotedTotal !== null
      ? run.quotedTotal
      : run.totalSpent !== undefined && run.totalSpent !== null
        ? run.totalSpent
        : (run.summary?.quotedTotal ?? run.summary?.totalSpent ?? '0')
  const settled =
    run.summary?.settledSummary ||
    formatAssetTotals(run.settledTotals ?? run.summary?.settledTotals)
  const budget =
    run.budget !== undefined && run.budget !== null ? run.budget : (run.summary?.budget ?? '—')
  const task = run.task || '—'

  document.getElementById('detail-run-id').innerHTML = `<code>${escapeHtml(run.id)}</code>`
  document.getElementById('detail-status').textContent = status
  document.getElementById('detail-status').className = `history-status ${statusClass}`
  document.getElementById('detail-task').textContent = task
  document.getElementById('detail-created').textContent = created
  document.getElementById('detail-completed').textContent = completed
  document.getElementById('detail-updated').textContent = updated
  document.getElementById('detail-spent').textContent = spent
  document.getElementById('detail-budget').textContent = budget
  const settledEl = document.getElementById('detail-settled')
  if (settledEl) settledEl.textContent = settled

  const interruptedSection = document.getElementById('detail-interrupted-section')
  if (interrupted) {
    interruptedSection.style.display = 'block'
    document.getElementById('detail-interrupted').textContent = interrupted
    document.getElementById('detail-interrupted-reason').textContent = run.interruptedReason || '—'
  } else {
    interruptedSection.style.display = 'none'
  }

  // Render error if failed
  const errorSection = document.getElementById('detail-error-section')
  if (run.status === 'failed' && run.error) {
    errorSection.style.display = 'block'
    document.getElementById('detail-error-message').textContent =
      run.error.message || 'Unknown error'
  } else {
    errorSection.style.display = 'none'
  }

  // Render payment info
  const paymentSection = document.getElementById('detail-payment-section')
  const payments = []
  if (run.txProofs && Array.isArray(run.txProofs) && run.txProofs.length > 0) {
    payments.push(...run.txProofs)
  }
  if (run.paymentAttempts && Array.isArray(run.paymentAttempts)) {
    for (const pa of run.paymentAttempts) {
      // Attempts are confirmed/unknown/failed, not `settled`.
      if (pa?.outcome === 'confirmed' && pa.txHash) {
        payments.push({
          method: pa.method,
          txHash: pa.txHash,
          explorerUrl: pa.explorerUrl,
          amount: pa.settledAmount ?? pa.amount,
          asset: pa.settledAsset ?? pa.currency,
          networkFee: pa.networkFee || null,
        })
      } else if (isPendingAttempt(pa)) {
        payments.push({
          method: pa.method,
          txHash: pa.txHash || null,
          explorerUrl: pa.explorerUrl || null,
          amount: null,
          asset: null,
          pending: true,
          networkFee: pa.networkFee || {
            status: 'pending',
            stroops: null,
            xlm: null,
            asset: 'XLM',
          },
        })
      }
    }
  }
  if (payments.length > 0) {
    paymentSection.style.display = 'block'
    document.getElementById('detail-payments').innerHTML = payments
      .map((p) => {
        const hash = p.txHash || null
        const url =
          p.explorerUrl || (hash ? `https://stellar.expert/explorer/testnet/tx/${hash}` : null)
        const settled =
          p.amount !== undefined && p.amount !== null
            ? `${p.amount} ${p.asset || ''}`.trim()
            : p.pending
              ? 'pending confirmation'
              : 'amount not recorded'
        const feeText = formatNetworkFeeLabel(p.networkFee)
        const feeHtml = feeText ? `<span>network fee: ${escapeHtmlSafe(feeText)}</span>` : ''
        const linkHtml = hash
          ? `<a href="${escapeHtmlSafe(url)}" target="_blank" rel="noopener">${escapeHtmlSafe(hash.slice(0, 12))}...${escapeHtmlSafe(hash.slice(-8))}</a>`
          : '<span>pending tx</span>'
        return `<div class="payment-item">
          <span>${escapeHtmlSafe(settled)}</span>
          <span>${escapeHtmlSafe(p.method || 'unknown')}</span>
          ${feeHtml}
          ${linkHtml}
        </div>`
      })
      .join('')
  } else {
    paymentSection.style.display = 'none'
  }

  // Render outputs/steps
  const outputSection = document.getElementById('detail-output-section')
  const outputs = run.output || run.results || run.result?.output || []
  if (Array.isArray(outputs) && outputs.length > 0) {
    outputSection.style.display = 'block'
    document.getElementById('detail-outputs').innerHTML = outputs
      .map((o, i) => {
        const agent = o.agent || o.agentId || `step-${i + 1}`
        const content = o.content || o.result || o.response || o.text || JSON.stringify(o, null, 2)
        return `<div class="output-item">
          <div class="output-header">${i + 1}. ${escapeHtml(agent)}</div>
          <pre class="output-content">${escapeHtml(content)}</pre>
        </div>`
      })
      .join('')
  } else if (run.outputAvailable) {
    // Output available but empty - still show
    outputSection.style.display = 'block'
    document.getElementById('detail-outputs').innerHTML =
      '<div style="padding: 12px; color: var(--text-muted);">Output available but empty</div>'
  } else {
    outputSection.style.display = 'block'
    document.getElementById('detail-outputs').innerHTML =
      '<div style="padding: 12px; color: var(--text-muted);">No output stored for this run</div>'
  }

  // Render plan if exists
  const planSection = document.getElementById('detail-plan-section')
  if (run.plan) {
    planSection.style.display = 'block'
    document.getElementById('detail-plan').textContent = run.plan
  } else {
    planSection.style.display = 'none'
  }
}
