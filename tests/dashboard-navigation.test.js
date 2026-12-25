/**
 * Browser tests for dashboard deep links and history navigation (#172).
 *
 * Opt-in because it needs a browser: npx playwright install chromium
 * Run: npm run test:browser
 */

import assert from 'node:assert'
import { chromium } from 'playwright'
import { createApp } from '../src/app.js'
import { InMemoryRunHistoryStore } from '../src/storage/run-history.js'

const PAGES = {
  orchestrator: 'Task Orchestrator',
  agents: 'Agent Registry',
  status: 'API Status',
  transactions: 'Transactions',
  history: 'Run History',
}

const store = new InMemoryRunHistoryStore()
const first = await store.createRun({ task: 'First task', budget: 0.1 })
const second = await store.createRun({ task: 'Second task', budget: 0.2 })

const { app, close } = createApp({
  config: {
    anthropicApiKey: '',
    serverAddress: '',
    facilitatorUrl: 'https://www.x402.org/facilitator',
    network: 'testnet',
    runHistoryStorage: 'memory',
    runHistoryFile: null,
    runHistoryMaxRuns: 200,
    orchestrationQueue: { maxConcurrent: 2, queueCapacity: 10, queueTimeoutMs: 30000 },
  },
  runHistoryStore: store,
})
const server = await new Promise((resolve) => {
  const s = app.listen(0, '127.0.0.1', () => resolve(s))
})
const origin = `http://127.0.0.1:${server.address().port}`
const browser = await chromium.launch()

let page
let pageErrors

async function open(hash) {
  await page?.close()
  page = await browser.newPage()
  page.setDefaultTimeout(5000)
  pageErrors = []
  page.on('pageerror', (err) => pageErrors.push(err.message))
  // Keep the test offline: no web fonts, no wallet lookups.
  await page.route(
    (url) => url.origin !== origin || url.pathname.startsWith('/api/wallet/'),
    (route) => route.abort()
  )
  await page.goto(`${origin}/${hash}`)
}

const hash = () => page.evaluate(() => window.location.hash)
const focused = () =>
  page.evaluate(() => document.activeElement.dataset.runId || document.activeElement.id)

async function expectPage(id, message) {
  await page.waitForSelector(`#page-${id}.active`)
  await page.waitForSelector('#history-detail-modal', { state: 'hidden' })
  const state = await page.evaluate(() => ({
    pages: [...document.querySelectorAll('.page.active')].map((el) => el.id),
    items: [...document.querySelectorAll('.sb-item.active')].map((el) => el.dataset.page),
    current: [...document.querySelectorAll('[aria-current="page"]')].map((el) => el.dataset.page),
    heading: document.getElementById('topbar-title').textContent,
    title: document.title,
  }))
  assert.deepStrictEqual(
    state,
    {
      pages: [`page-${id}`],
      items: [id],
      current: [id],
      heading: PAGES[id],
      title: `${PAGES[id]} — StellarMind`,
    },
    message
  )
}

async function expectRun(run) {
  await page.waitForFunction(
    (task) =>
      document.getElementById('detail-task').textContent === task &&
      document.getElementById('history-detail-content').style.display === 'block',
    run.task
  )
  assert.strictEqual(await page.isVisible('#history-detail-modal'), true)
  assert.strictEqual(await page.title(), `Run ${run.id} — StellarMind`)
  assert.strictEqual(await focused(), 'history-detail-close')
}

const tests = {
  'direct load and refresh open every page': async () => {
    for (const id of Object.keys(PAGES)) {
      await open(`#${id}`)
      await expectPage(id, `direct load of #${id}`)
      await page.reload()
      await expectPage(id, `refresh of #${id}`)
      assert.strictEqual(await hash(), `#${id}`)
      assert.deepStrictEqual(pageErrors, [])
    }
    await open('')
    await expectPage('orchestrator', 'no hash')
  },

  'sidebar links update the URL and focus; back and forward restore pages': async () => {
    const ids = ['agents', 'status', 'transactions', 'history', 'orchestrator']
    await open('')
    for (const id of ids) {
      await page.click(`.sb-item[data-page="${id}"]`)
      await expectPage(id, `click on ${id}`)
      assert.strictEqual(await hash(), `#${id}`)
      assert.strictEqual(await focused(), 'topbar-title')
    }
    for (const id of ids.slice(0, -1).reverse()) {
      await page.goBack()
      await expectPage(id, `back to ${id}`)
      assert.strictEqual(await focused(), 'topbar-title')
    }
    for (const id of ids.slice(1)) {
      await page.goForward()
      await expectPage(id, `forward to ${id}`)
    }
    assert.deepStrictEqual(pageErrors, [])
  },

  'clicking the current page reloads its data': async () => {
    await open('#agents')
    await page.waitForSelector('#agent-cards .ac')
    const reload = page.waitForRequest('**/api/agents')
    await page.click('.sb-item[data-page="agents"]')
    await reload
    await expectPage('agents', 'click on the current page')
  },

  'run details open from a link, survive refresh and follow history': async () => {
    await open(`#history/${first.id}`)
    await expectRun(first)
    await page.reload()
    await expectRun(first)

    await page.click('#history-detail-close')
    await expectPage('history', 'closed run')
    assert.strictEqual(await hash(), '#history')
    assert.strictEqual(await focused(), first.id)

    await page.click(`[data-run-id="${second.id}"].history-item`)
    await expectRun(second)
    assert.strictEqual(await hash(), `#history/${second.id}`)

    await page.goBack()
    await expectPage('history', 'back from the second run')
    await page.goBack()
    await expectRun(first)
    await page.evaluate(() => window.history.go(2))
    await expectRun(second)
    assert.deepStrictEqual(pageErrors, [])
  },

  'a slow response does not replace the run opened after it': async () => {
    await open('#history')
    await page.waitForSelector('.history-item')
    let release
    const held = new Promise((resolve) => (release = resolve))
    await page.route(`**/api/runs/${first.id}`, async (route) => {
      await held
      await route.continue()
    })
    await page.evaluate((id) => (window.location.hash = `history/${id}`), first.id)
    await page.waitForSelector('#history-detail-loading', { state: 'visible' })
    await page.evaluate((id) => (window.location.hash = `history/${id}`), second.id)
    await expectRun(second)
    const late = page.waitForResponse(`**/api/runs/${first.id}`)
    release()
    await (await late).finished()
    await page.waitForTimeout(100)
    await expectRun(second)
  },

  'unknown routes fall back to the orchestrator': async () => {
    const unknown = ['nope', 'toString', 'history/', 'history/../status', 'agents/x', '%E0%A4%A']
    for (const route of unknown) {
      await open(`#${route}`)
      await expectPage('orchestrator', `unknown route #${route}`)
      assert.strictEqual(await hash(), '#orchestrator')
      assert.deepStrictEqual(pageErrors, [])
    }
    await open('#agents')
    await page.evaluate(() => (window.location.hash = 'nope'))
    await expectPage('orchestrator', 'unknown route after load')
    await page.goBack()
    await expectPage('agents', 'back from an unknown route')
  },

  'a link to a missing run shows an error on the history page': async () => {
    await open('#history/run_missing')
    await page.waitForSelector('#history-detail-error', { state: 'visible' })
    await page.click('#history-detail-close')
    await expectPage('history', 'closed missing run')
    assert.strictEqual(await focused(), 'topbar-title')
    assert.deepStrictEqual(pageErrors, [])
  },
}

let failed = 0
for (const [name, run] of Object.entries(tests)) {
  try {
    await run()
    console.log(`✅ ${name}`)
  } catch (err) {
    failed++
    console.error(`❌ ${name}\n${err.stack}`)
  }
}

await browser.close()
close()
server.closeAllConnections()
server.close()
process.exit(failed ? 1 : 0)
