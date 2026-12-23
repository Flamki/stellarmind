/**
 * Tests for the shared agent price lookup (issue #148).
 *
 * Covers:
 *  - The lookup, registry, cost estimate, fallback plan and x402 paywall quote
 *    all read prices from the pricing configuration.
 *  - Changing one price in a fixture configuration changes all of them.
 *  - Fallback selection uses exact amounts: a budget equal to a plan's cost
 *    selects it, one base unit less does not.
 *  - A missing, duplicated or otherwise ambiguous agent-to-price mapping fails
 *    when the registry is built, which stops server startup.
 *  - No price literals remain in the registry or the fallback selection code.
 *
 * Run: node tests/agent-price-lookup.test.js
 */

// The orchestrator fallback is exercised by letting the planning call fail
// locally, so make sure no provider credentials are picked up from the shell.
process.env.ANTHROPIC_API_KEY = ''
delete process.env.ANTHROPIC_AUTH_TOKEN

import assert from 'node:assert'
import fs from 'node:fs'
import { spawnSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import express from 'express'
import { pricingConfig, createPricingConfig } from '../src/pricing.config.js'
import {
  AGENT_PRICE_CURRENCY,
  AgentPriceMappingError,
  createAgentPriceLookup,
  validateAgentPriceMappings,
} from '../src/pricing.lookup.js'
import { AssetAmount } from '../src/agents/amount.js'
import { registerPremiumRoutes } from '../src/routes/premium-routes.js'

const { AGENTS, createAgentRegistry, estimateCost } = await import('../src/agents/registry.js')
const { selectFallbackSubtasks } = await import('../src/agents/fallback-plan.js')
const { buildFallbackPlan } = await import('../src/agents/plan-validator.js')
const { previewOrchestration, activePlansStore } = await import('../src/agents/orchestrator.js')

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

const AGENT_IDS = ['research-bot', 'summary-bot', 'analyst-bot', 'code-bot']
const ANALYZE = 'GET /api/premium/analyze'
const ONE_BASE_UNIT = AssetAmount.fromBaseUnits(1n, 'USDC')

/** Production endpoint table with selected entries replaced or removed. */
function endpointsWith(overrides = {}, { omit = [] } = {}) {
  const endpoints = {}
  for (const [endpoint, info] of Object.entries(pricingConfig.endpoints)) {
    if (!omit.includes(endpoint)) endpoints[endpoint] = { ...info }
  }
  for (const [endpoint, info] of Object.entries(overrides)) {
    endpoints[endpoint] = { ...endpoints[endpoint], ...info }
  }
  return endpoints
}

function agentIdsOf(subtasks) {
  return subtasks.map((s) => s.agentId)
}

function assertMappingError(fn, pattern) {
  assert.throws(fn, (err) => {
    assert.ok(err instanceof AgentPriceMappingError, `expected AgentPriceMappingError, got ${err}`)
    assert.strictEqual(err.code, 'AGENT_PRICE_MAPPING_INVALID')
    assert.match(err.message, pattern)
    return true
  })
}

/** Call a premium route registered with the given pricing configuration. */
async function premiumCost(config, path) {
  const app = express()
  registerPremiumRoutes(app, {
    pricingConfig: config,
    runResearch: async () => 'research',
    runSummary: async () => 'summary',
    runAnalysis: async () => 'analysis',
    runCode: async () => 'code',
    MODEL_LABELS: { research: 'r', summary: 's', analysis: 'a', code: 'c' },
  })
  const server = await new Promise((resolve) => {
    const s = app.listen(0, () => resolve(s))
  })
  try {
    const res = await fetch(`http://127.0.0.1:${server.address().port}${path}`)
    assert.strictEqual(res.status, 200)
    return (await res.json()).cost
  } finally {
    await new Promise((resolve) => server.close(resolve))
  }
}

console.log('agent price lookup')

await test('maps every registered agent to its configured price', () => {
  const lookup = createAgentPriceLookup(pricingConfig, AGENT_IDS)
  assert.deepStrictEqual([...lookup.keys()].sort(), [...AGENT_IDS].sort())
  for (const [endpoint, info] of Object.entries(pricingConfig.endpoints)) {
    const entry = lookup.get(info.agent)
    assert.strictEqual(entry.endpoint, endpoint)
    assert.strictEqual(entry.price, info.price)
    assert.strictEqual(`$${entry.amount}`, info.price)
    assert.strictEqual(entry.currency, AGENT_PRICE_CURRENCY)
  }
})

await test('production registry prices equal the pricing configuration', () => {
  assert.deepStrictEqual(
    AGENTS.map((a) => a.id),
    AGENT_IDS
  )
  for (const agent of AGENTS) {
    assert.strictEqual(`$${agent.price}`, pricingConfig.byAgent[agent.id].price)
    assert.strictEqual(agent.currency, 'USDC')
  }
  const total = Object.values(pricingConfig.endpoints).reduce(
    (sum, info) => sum.plus(AssetAmount.from(info.price, 'USDC')),
    AssetAmount.zero('USDC')
  )
  assert.ok(estimateCost(AGENT_IDS).equals(total))
})

console.log('one price change in a fixture configuration')

// Raise the analysis price from the production value to $0.07.
const fixture = createPricingConfig(endpointsWith({ [ANALYZE]: { price: '$0.07' } }))
const fixtureRegistry = createAgentRegistry(fixture)

await test('fixture differs from production in exactly one price', () => {
  assert.notStrictEqual(pricingConfig.getPrice(ANALYZE), '$0.07')
  assert.strictEqual(fixture.getPrice(ANALYZE), '$0.07')
  for (const endpoint of pricingConfig.getPremiumEndpoints()) {
    if (endpoint === ANALYZE) continue
    assert.strictEqual(fixture.getPrice(endpoint), pricingConfig.getPrice(endpoint))
  }
  // Building a fixture must not disturb the production configuration.
  assert.strictEqual(pricingConfig.byAgent['analyst-bot'].price, pricingConfig.getPrice(ANALYZE))
})

await test('registry reflects the changed price and leaves the others alone', () => {
  assert.strictEqual(fixtureRegistry.getAgentById('analyst-bot').price, '0.07')
  for (const agent of fixtureRegistry.agents) {
    if (agent.id === 'analyst-bot') continue
    assert.strictEqual(agent.price, AGENTS.find((a) => a.id === agent.id).price)
  }
  assert.strictEqual(fixtureRegistry.discoverAgents('analysis')[0].price, '0.07')
})

await test('estimate reflects the changed price', () => {
  const estimate = fixtureRegistry.estimateCost(['research-bot', 'analyst-bot'])
  const expected = AssetAmount.from(fixture.getPrice('GET /api/premium/research'), 'USDC').plus(
    AssetAmount.from('0.07', 'USDC')
  )
  assert.ok(estimate.equals(expected), `estimate was ${estimate.toDecimalString(2)}`)
})

await test('fallback steps reflect the changed price', () => {
  // research + summary + analysis at fixture prices.
  const planCost = fixtureRegistry.estimateCost(['research-bot', 'summary-bot', 'analyst-bot'])
  const subtasks = selectFallbackSubtasks('task', planCost, fixtureRegistry.getAgentById)
  assert.deepStrictEqual(agentIdsOf(subtasks), ['research-bot', 'summary-bot', 'analyst-bot'])
  assert.strictEqual(subtasks[2].cost, '0.07')

  // The production registry is untouched by the fixture.
  const production = selectFallbackSubtasks('task', planCost)
  const productionAnalyst = AGENTS.find((a) => a.id === 'analyst-bot')
  assert.strictEqual(
    production.find((s) => s.agentId === 'analyst-bot').cost,
    productionAnalyst.price
  )
  assert.notStrictEqual(productionAnalyst.price, '0.07')
})

await test('paywall quote reflects the changed price and agrees with the registry', async () => {
  const x402 = fixture.getX402Config({ network: 'stellar:testnet', payTo: 'GTEST' })
  assert.strictEqual(x402[ANALYZE].accepts.price, '$0.07')

  for (const agent of fixtureRegistry.agents) {
    const { endpoint } = fixture.byAgent[agent.id]
    assert.strictEqual(x402[endpoint].accepts.price, `$${agent.price}`)
  }

  const cost = await premiumCost(fixture, '/api/premium/analyze?topic=test')
  const analyst = fixtureRegistry.getAgentById('analyst-bot')
  assert.strictEqual(cost, `${analyst.price} ${analyst.currency}`)
})

console.log('fallback selection at an exact-budget boundary')

await test('a budget equal to the plan cost selects the plan; one base unit less does not', () => {
  const planCost = estimateCost(['research-bot', 'summary-bot', 'analyst-bot'])

  const exact = selectFallbackSubtasks('task', planCost)
  assert.deepStrictEqual(agentIdsOf(exact), ['research-bot', 'summary-bot', 'analyst-bot'])

  const short = selectFallbackSubtasks('task', planCost.minus(ONE_BASE_UNIT))
  assert.ok(!agentIdsOf(short).includes('analyst-bot'), 'analyst-bot must not fit')
  assert.ok(!estimateCost(agentIdsOf(short)).isGreaterThan(planCost.minus(ONE_BASE_UNIT)))
})

await test('the boundary moves with a configured price', () => {
  const planCost = fixtureRegistry.estimateCost(['research-bot', 'summary-bot', 'analyst-bot'])
  const select = (budget) =>
    agentIdsOf(selectFallbackSubtasks('task', budget, fixtureRegistry.getAgentById))

  assert.ok(select(planCost).includes('analyst-bot'))
  assert.ok(!select(planCost.minus(ONE_BASE_UNIT)).includes('analyst-bot'))
  // The old production boundary no longer admits the more expensive agent.
  const oldBoundary = estimateCost(['research-bot', 'summary-bot', 'analyst-bot'])
  assert.ok(!select(oldBoundary).includes('analyst-bot'))
})

await test('a single agent is selected at exactly its price and not below it', () => {
  const price = AssetAmount.from(AGENTS[0].price, 'USDC')
  assert.deepStrictEqual(agentIdsOf(selectFallbackSubtasks('task', price)), ['research-bot'])
  assert.deepStrictEqual(selectFallbackSubtasks('task', price.minus(ONE_BASE_UNIT)), [])
})

await test('a budget equal to all four prices selects all four with no drift', () => {
  const all = estimateCost(AGENT_IDS)
  assert.deepStrictEqual(agentIdsOf(selectFallbackSubtasks('task', all)), AGENT_IDS)
  // Number and string budgets go through the same exact arithmetic.
  assert.deepStrictEqual(
    agentIdsOf(selectFallbackSubtasks('task', Number(all.toDecimalString(2)))),
    AGENT_IDS
  )
  assert.strictEqual(buildFallbackPlan('task', Number(all.toDecimalString(2))).subtasks.length, 4)
})

await test('selected steps carry the registry price as their cost', () => {
  for (const step of selectFallbackSubtasks('task', estimateCost(AGENT_IDS))) {
    assert.strictEqual(step.cost, AGENTS.find((a) => a.id === step.agentId).price)
  }
})

await test('orchestrator preview fallback quotes registry prices at the boundary', async () => {
  const planCost = estimateCost(['research-bot', 'summary-bot', 'analyst-bot'])
  const preview = await previewOrchestration('task', planCost.toDecimalString(2), () => {}, {})
  try {
    assert.deepStrictEqual(
      preview.steps.map((s) => s.agentId),
      ['research-bot', 'summary-bot', 'analyst-bot']
    )
    for (const step of preview.steps) {
      const agent = AGENTS.find((a) => a.id === step.agentId)
      assert.ok(AssetAmount.from(step.quoteExact).equals(AssetAmount.from(agent.price, 'USDC')))
    }
    assert.ok(AssetAmount.from(preview.totalQuoteExact).equals(planCost))
  } finally {
    activePlansStore.delete(preview.planId)
  }

  const shortBudget = planCost.minus(ONE_BASE_UNIT)
  const short = await previewOrchestration('task', shortBudget.toDecimalString(7), () => {}, {})
  try {
    assert.ok(!short.steps.some((s) => s.agentId === 'analyst-bot'), 'analyst-bot must not fit')
    assert.ok(!AssetAmount.from(short.totalQuoteExact).isGreaterThan(shortBudget))
  } finally {
    activePlansStore.delete(short.planId)
  }
})

console.log('startup check for agent-to-price mappings')

await test('the production mapping is valid', () => {
  assert.deepStrictEqual(validateAgentPriceMappings(pricingConfig, AGENT_IDS), {
    valid: true,
    errors: [],
  })
})

await test('an agent with no price fails registry construction', () => {
  const config = createPricingConfig(endpointsWith({}, { omit: ['GET /api/premium/code'] }))
  assertMappingError(
    () => createAgentRegistry(config),
    /Agent 'code-bot' has no price in the pricing configuration/
  )
})

await test('an agent priced by two endpoints fails registry construction', () => {
  const config = createPricingConfig(
    endpointsWith({
      'GET /api/premium/research2': {
        price: '$0.02',
        agent: 'research-bot',
        description: 'Second research price',
      },
    })
  )
  assertMappingError(
    () => createAgentRegistry(config),
    /Agent 'research-bot' is priced by more than one endpoint: 'GET \/api\/premium\/research' \(\$0\.01\), 'GET \/api\/premium\/research2' \(\$0\.02\)/
  )
})

await test('a price for an unregistered agent fails registry construction', () => {
  const config = createPricingConfig(
    endpointsWith({
      'GET /api/premium/translate': {
        price: '$0.02',
        agent: 'translate-bot',
        description: 'Not in the registry',
      },
    })
  )
  assertMappingError(
    () => createAgentRegistry(config),
    /Pricing entry 'GET \/api\/premium\/translate' is for agent 'translate-bot', which is not registered/
  )
})

await test('a malformed price fails registry construction', () => {
  for (const price of ['0.05', '$', '$-0.05', 'free', 0.05, undefined]) {
    const config = createPricingConfig(endpointsWith({ [ANALYZE]: { price } }))
    assertMappingError(
      () => createAgentRegistry(config),
      /Agent 'analyst-bot' has an invalid price .* at 'GET \/api\/premium\/analyze'/
    )
  }
})

await test('an agent registered twice is reported', () => {
  const result = validateAgentPriceMappings(pricingConfig, [...AGENT_IDS, 'code-bot'])
  assert.strictEqual(result.valid, false)
  assert.deepStrictEqual(result.errors, ["Agent 'code-bot' is registered more than once"])
})

await test('every problem is reported in one error', () => {
  const config = createPricingConfig(
    endpointsWith(
      { 'GET /api/premium/research2': { price: '$0.02', agent: 'research-bot' } },
      { omit: ['GET /api/premium/code'] }
    )
  )
  try {
    createAgentRegistry(config)
    assert.fail('expected createAgentRegistry to throw')
  } catch (err) {
    assert.ok(err instanceof AgentPriceMappingError)
    assert.strictEqual(err.errors.length, 2)
    assert.match(err.message, /src\/pricing\.config\.js/)
  }
})

await test('server startup exits non-zero and names the broken mapping', () => {
  // Break the production mapping in a child process, then load the server
  // entry point the way `npm start` does.
  const script = `
    const { pricingConfig } = await import('./src/pricing.config.js')
    delete pricingConfig.endpoints['GET /api/premium/code']
    await import('./src/server.js')
  `
  const child = spawnSync(process.execPath, ['--input-type=module', '-e', script], {
    cwd: fileURLToPath(new URL('..', import.meta.url)),
    encoding: 'utf8',
    timeout: 30000,
  })
  assert.strictEqual(child.status, 1, `expected exit code 1, got ${child.status}`)
  assert.match(child.stderr, /AgentPriceMappingError: Agent price mapping is invalid/)
  assert.match(child.stderr, /Agent 'code-bot' has no price in the pricing configuration/)
})

console.log('no price literals in registry or fallback selection')

await test('registry and fallback selection sources contain no decimal price literals', () => {
  for (const file of [
    '../src/agents/registry.js',
    '../src/agents/fallback-plan.js',
    '../src/agents/plan-validator.js',
  ]) {
    const source = fs.readFileSync(new URL(file, import.meta.url), 'utf8')
    assert.doesNotMatch(source, /\d+\.\d+/, `${file} contains a decimal literal`)
  }
})

console.log(`\n${passed} passed, ${failures.length} failed`)
process.exit(failures.length > 0 ? 1 : 0)
