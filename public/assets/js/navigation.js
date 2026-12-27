/**
 * Navigation Module
 * Keeps the visible page and the open run in sync with the URL hash:
 * `#<page>` or `#history/<runId>`.
 */

const pageTitles = {
  orchestrator: 'Task Orchestrator',
  agents: 'Agent Registry',
  status: 'API Status',
  transactions: 'Transactions',
  history: 'Run History',
}
const defaultPage = 'orchestrator'
let currentPage = null

// Returns null for anything that is not a known page or a well-formed run link.
function parseRoute(hash) {
  const route = hash.replace(/^#/, '')
  if (!route) return { page: defaultPage, runId: null }
  if (Object.hasOwn(pageTitles, route)) return { page: route, runId: null }
  const run = /^history\/(run_\w+)$/.exec(route)
  return run ? { page: 'history', runId: run[1] } : null
}

// Navigates to a route. Showing the current route again reloads its data.
function showPage(route) {
  if (location.hash === `#${route}`) applyRoute({ reload: true })
  else location.hash = route
}

function applyRoute({ reload = false, moveFocus = true } = {}) {
  let route = parseRoute(location.hash)
  if (!route) {
    history.replaceState(null, '', `#${defaultPage}`)
    route = { page: defaultPage, runId: null }
  }
  const { page, runId } = route
  const closedRunId = document.getElementById('history-detail-modal').dataset.runId

  document.querySelectorAll('.page').forEach((p) => {
    p.classList.toggle('active', p.id === `page-${page}`)
  })
  document.querySelectorAll('.sb-item').forEach((item) => {
    const active = item.dataset.page === page
    item.classList.toggle('active', active)
    if (active) item.setAttribute('aria-current', 'page')
    else item.removeAttribute('aria-current')
  })

  const heading = document.getElementById('topbar-title')
  heading.textContent = pageTitles[page]
  document.title = `${runId ? `Run ${runId}` : pageTitles[page]} — StellarMind`

  // Opening or closing a run keeps the list that is already on screen.
  if (page !== currentPage || reload) {
    if (page === 'agents') loadAgentPage()
    if (page === 'status') loadStatusPage()
    if (page === 'transactions') loadTxPage()
    if (page === 'history') loadHistoryPage()
  }
  currentPage = page

  if (runId) {
    openRunDetail(runId)
    document.getElementById('history-detail-close').focus()
    return
  }
  hideRunDetail()
  if (!moveFocus) return
  const row =
    page === 'history' && closedRunId
      ? document.querySelector(`.history-item[data-run-id="${closedRunId}"]`)
      : null
  ;(row || heading).focus()
}

function startRouting() {
  window.addEventListener('hashchange', () => applyRoute())
  // A click on the current page's link changes no hash, so reload it here.
  document.querySelectorAll('.sb-item').forEach((link) => {
    link.addEventListener('click', () => {
      if (link.hash === location.hash) applyRoute({ reload: true })
    })
  })
  applyRoute({ moveFocus: false })
}

// Wait for the page's own scripts, which define the data loaders.
window.addEventListener('DOMContentLoaded', startRouting)
