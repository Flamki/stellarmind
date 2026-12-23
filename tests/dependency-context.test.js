/**
 * Explicit dependency outputs between orchestration steps (Issue #147).
 *
 * Covers the acceptance criteria with a deterministic, offline branching
 * fixture where two research outputs feed one summary:
 *  - a step can reference multiple earlier step IDs
 *  - unknown, forward, and cyclic references are rejected before execution
 *  - context assembly is deterministic, bounded, and signals omitted/truncated
 *    content
 *  - a failed dependency follows an explicit skip or continue policy
 *
 * Imports the SAME modules orchestrator.js uses so a regression in the real
 * execution path fails this suite.
 *
 * Run: node tests/dependency-context.test.js
 */

import assert from 'node:assert'
import { validatePlan, MAX_INPUT_LENGTH } from '../src/agents/plan-validator.js'
import {
  assembleDependencyContext,
  classifyStepOutcome,
  failedDependenciesFor,
  CONTEXT_CHAR_BUDGET,
} from '../src/agents/dependency-context.js'
import { orchestrate } from '../src/agents/orchestrator.js'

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

const branchingPlan = {
  plan: 'Two research inputs feed one summary',
  subtasks: [
    {
      stepId: 'research-pricing',
      agentId: 'research-bot',
      input: 'Research pricing',
      dependsOn: [],
    },
    {
      stepId: 'research-risk',
      agentId: 'research-bot',
      input: 'Research risks',
      dependsOn: [],
    },
    {
      stepId: 'final-summary',
      agentId: 'summary-bot',
      input: 'Summarize both findings',
      dependsOn: ['research-pricing', 'research-risk'],
      onDependencyFailure: 'skip',
    },
  ],
}

function stubContext(serviceMap, plan) {
  return {
    plan,
    serviceMap,
    // Fully offline: no x402 or direct XLM network calls.
    x402Fetch: null,
    sendPayment: async () => ({ success: false, txHash: null }),
    correlationId: 'dependency-fixture',
  }
}

async function runOrchestration(plan, serviceMap, budget = 1) {
  const events = []
  const result = await orchestrate(
    'Branching dependency fixture',
    budget,
    (event) => events.push(event),
    stubContext(serviceMap, plan)
  )
  return { result, events }
}

console.log('validatePlan (explicit references)')

await test('accepts multiple earlier step IDs in deterministic order', () => {
  const validated = validatePlan(branchingPlan)
  assert.strictEqual(validated.valid, true)
  assert.deepStrictEqual(validated.plan.subtasks[2].dependsOn, [
    'research-pricing',
    'research-risk',
  ])
  assert.strictEqual(validated.plan.subtasks[2].onDependencyFailure, 'skip')
  assert.deepStrictEqual(validated.plan.subtasks[0].dependsOn, [])
})

await test('collapses duplicate references and caps dependency count', () => {
  const validated = validatePlan({
    plan: 'dupes',
    subtasks: [
      { stepId: 'a', agentId: 'research-bot', input: 'one' },
      { stepId: 'b', agentId: 'research-bot', input: 'two' },
      { stepId: 'c', agentId: 'summary-bot', input: 'three', dependsOn: ['a', 'a', 'b'] },
    ],
  })
  assert.strictEqual(validated.valid, true)
  assert.deepStrictEqual(validated.plan.subtasks[2].dependsOn, ['a', 'b'])
})

await test('implicit dependencies relay the immediately preceding step', () => {
  const validated = validatePlan({
    plan: 'implicit',
    subtasks: [
      { agentId: 'research-bot', input: 'one' },
      { agentId: 'summary-bot', input: 'two' },
      { agentId: 'analyst-bot', input: 'three' },
    ],
  })
  assert.strictEqual(validated.valid, true)
  assert.deepStrictEqual(
    validated.plan.subtasks.map((s) => s.dependsOn),
    [[], ['step-0'], ['step-1']]
  )
})

await test('rejects an unknown dependency before execution', () => {
  const validated = validatePlan({
    plan: 'missing',
    subtasks: [
      { stepId: 'a', agentId: 'research-bot', input: 'one' },
      { stepId: 'b', agentId: 'summary-bot', input: 'two', dependsOn: ['a', 'ghost'] },
    ],
  })
  assert.strictEqual(validated.valid, false)
  assert.strictEqual(validated.reason, 'subtask_1_unknown_dependency:ghost')
})

await test('rejects a forward dependency before execution', () => {
  const validated = validatePlan({
    plan: 'forward',
    subtasks: [
      { stepId: 'a', agentId: 'research-bot', input: 'one', dependsOn: ['b'] },
      { stepId: 'b', agentId: 'research-bot', input: 'two' },
    ],
  })
  assert.strictEqual(validated.valid, false)
  assert.match(validated.reason, /subtask_0_forward_dependency:b|cyclic_dependency/)
})

await test('rejects self and cyclic dependency graphs', () => {
  const selfRef = validatePlan({
    plan: 'self',
    subtasks: [{ stepId: 'a', agentId: 'research-bot', input: 'one', dependsOn: ['a'] }],
  })
  assert.strictEqual(selfRef.valid, false)
  assert.strictEqual(selfRef.reason, 'cyclic_dependency')

  const cycle = validatePlan({
    plan: 'cycle',
    subtasks: [
      { stepId: 'a', agentId: 'research-bot', input: 'one', dependsOn: ['b'] },
      { stepId: 'b', agentId: 'research-bot', input: 'two', dependsOn: ['a'] },
    ],
  })
  assert.strictEqual(cycle.valid, false)
})

await test('rejects duplicate step IDs and invalid failure policies', () => {
  const dupes = validatePlan({
    plan: 'dup',
    subtasks: [
      { stepId: 'a', agentId: 'research-bot', input: 'one' },
      { stepId: 'a', agentId: 'research-bot', input: 'two' },
    ],
  })
  assert.strictEqual(dupes.valid, false)
  assert.strictEqual(dupes.reason, 'subtask_1_duplicate_step_id:a')

  const badPolicy = validatePlan({
    plan: 'policy',
    subtasks: [
      { stepId: 'a', agentId: 'research-bot', input: 'one' },
      {
        stepId: 'b',
        agentId: 'summary-bot',
        input: 'two',
        dependsOn: ['a'],
        onDependencyFailure: 'ignore',
      },
    ],
  })
  assert.strictEqual(badPolicy.valid, false)
  assert.strictEqual(badPolicy.reason, 'subtask_1_invalid_dependency_policy')
})

await test('preserves #145 input bounds and cost stripping', () => {
  const tooLong = validatePlan({
    plan: 'long',
    subtasks: [{ agentId: 'research-bot', input: 'x'.repeat(MAX_INPUT_LENGTH + 1) }],
  })
  assert.strictEqual(tooLong.valid, false)

  const withCost = validatePlan({
    plan: 'cost',
    subtasks: [{ agentId: 'research-bot', input: 'ok', cost: '9999' }],
  })
  assert.strictEqual(withCost.valid, true)
  assert.strictEqual('cost' in withCost.plan.subtasks[0], false)
})

console.log('assembleDependencyContext (deterministic size budget)')

await test('assembles two research outputs in declared order within budget', () => {
  const outputs = new Map([
    ['research-pricing', { agentId: 'research-bot', output: 'PRICING-FINDING' }],
    ['research-risk', { agentId: 'research-bot', output: 'RISK-FINDING' }],
  ])
  const first = assembleDependencyContext({
    dependsOn: ['research-pricing', 'research-risk'],
    outputsByStepId: outputs,
  })
  const second = assembleDependencyContext({
    dependsOn: ['research-pricing', 'research-risk'],
    outputsByStepId: outputs,
  })
  assert.deepStrictEqual(first, second)
  assert.ok(first.text.indexOf('PRICING-FINDING') < first.text.indexOf('RISK-FINDING'))
  assert.ok(first.text.length <= CONTEXT_CHAR_BUDGET)
  assert.strictEqual(first.meta.hasSignals, false)
  assert.deepStrictEqual(first.meta.included, ['research-pricing', 'research-risk'])
})

await test('enforces budget and signals omitted and truncated content', () => {
  const big = 'A'.repeat(4000)
  const outputs = new Map([
    ['research-pricing', { agentId: 'research-bot', output: big }],
    ['research-risk', { agentId: 'research-bot', output: big }],
  ])
  const { text, meta } = assembleDependencyContext({
    dependsOn: ['research-pricing', 'research-risk'],
    outputsByStepId: outputs,
    budget: 220,
  })
  assert.ok(text.length <= 220)
  assert.strictEqual(meta.hasSignals, true)
  assert.ok(meta.truncated.length > 0)
  assert.ok(text.includes('truncated:'))
})

await test('signals a missing dependency explicitly', () => {
  const outputs = {
    'research-pricing': { agentId: 'research-bot', output: 'FOUND' },
  }
  const { text, meta } = assembleDependencyContext({
    dependsOn: ['research-pricing', 'ghost'],
    outputsByStepId: outputs,
  })
  assert.ok(text.includes('FOUND'))
  assert.ok(text.includes('omitted: ghost (missing_output)'))
  assert.strictEqual(meta.hasSignals, true)
  assert.deepStrictEqual(meta.omitted, [{ stepId: 'ghost', reason: 'missing_output' }])
})

await test('excludes failed dependency error text and signals the failure', () => {
  const outputs = {
    'research-pricing': {
      agentId: 'research-bot',
      output: 'Error: upstream exploded',
      provenance: { source: 'error' },
    },
  }
  const { text, meta } = assembleDependencyContext({
    dependsOn: ['research-pricing'],
    outputsByStepId: outputs,
  })
  assert.strictEqual(text.includes('upstream exploded'), false)
  assert.ok(text.includes('failed dependencies: research-pricing (failed; output excluded)'))
  assert.strictEqual(meta.hasSignals, true)
  assert.strictEqual(meta.failed[0].stepId, 'research-pricing')
})

await test('classifies outcomes and finds failed dependencies', () => {
  assert.strictEqual(classifyStepOutcome(null), 'missing')
  assert.strictEqual(classifyStepOutcome({ skipped: true }), 'skipped')
  assert.strictEqual(classifyStepOutcome({ status: 'failed', output: 'oops' }), 'failed')
  assert.strictEqual(classifyStepOutcome({ output: 'Error: boom' }), 'failed')
  assert.strictEqual(classifyStepOutcome({ output: 'fine' }), 'completed')

  const failed = failedDependenciesFor(['a', 'b'], {
    a: { output: 'ok' },
    b: { skipped: true },
  })
  assert.deepStrictEqual(failed, [{ stepId: 'b', status: 'skipped' }])
})

console.log('orchestrate (offline branching and failure propagation)')

await test('two research outputs feed one summary step', async () => {
  const calls = []
  const { result, events } = await runOrchestration(branchingPlan, {
    'research-bot': async (input) => {
      calls.push(input)
      return input.includes('pricing') ? 'PRICING-REPORT' : 'RISK-REPORT'
    },
    'summary-bot': async (input) => {
      calls.push(input)
      return `SUMMARY:${input.includes('PRICING-REPORT') && input.includes('RISK-REPORT')}`
    },
  })

  assert.strictEqual(calls.length, 3)
  assert.strictEqual(result.results.length, 3)
  assert.deepStrictEqual(
    result.results.map((r) => r.stepId),
    ['research-pricing', 'research-risk', 'final-summary']
  )
  assert.ok(calls[2].includes('PRICING-REPORT'))
  assert.ok(calls[2].includes('RISK-REPORT'))
  assert.ok(calls[2].indexOf('PRICING-REPORT') < calls[2].indexOf('RISK-REPORT'))
  assert.strictEqual(result.results[2].status, 'completed')

  const callEvent = events.find((e) => e.type === 'agent_call' && e.stepId === 'final-summary')
  assert.deepStrictEqual(callEvent.dependsOn, ['research-pricing', 'research-risk'])
  assert.deepStrictEqual(callEvent.dependencyContext.included, [
    'research-pricing',
    'research-risk',
  ])
})

await test('unknown, forward, and cyclic references reject before any step executes', async () => {
  const invalidPlans = [
    {
      plan: 'missing',
      subtasks: [
        { stepId: 'a', agentId: 'research-bot', input: 'one' },
        { stepId: 'b', agentId: 'summary-bot', input: 'two', dependsOn: ['ghost'] },
      ],
    },
    {
      plan: 'forward',
      subtasks: [
        { stepId: 'a', agentId: 'research-bot', input: 'one', dependsOn: ['b'] },
        { stepId: 'b', agentId: 'summary-bot', input: 'two' },
      ],
    },
    {
      plan: 'cycle',
      subtasks: [
        { stepId: 'a', agentId: 'research-bot', input: 'one', dependsOn: ['b'] },
        { stepId: 'b', agentId: 'summary-bot', input: 'two', dependsOn: ['a'] },
      ],
    },
  ]

  for (const invalid of invalidPlans) {
    let calls = 0
    let caught = null
    try {
      await runOrchestration(invalid, {
        'research-bot': async () => {
          calls += 1
          return 'ok'
        },
        'summary-bot': async () => {
          calls += 1
          return 'ok'
        },
      })
    } catch (err) {
      caught = err
    }
    assert.ok(caught, `expected rejection for ${invalid.plan}`)
    assert.strictEqual(caught.code, 'PLAN_VALIDATION_FAILED')
    assert.strictEqual(calls, 0, `no agent calls for ${invalid.plan}`)
  }
})

await test('failed dependency skips the dependent step by default', async () => {
  const calls = []
  const { result, events } = await runOrchestration(branchingPlan, {
    'research-bot': async (input) => {
      calls.push(input)
      if (input.includes('pricing')) throw new Error('pricing unavailable')
      return 'RISK-REPORT'
    },
    'summary-bot': async (input) => {
      calls.push(input)
      return 'should-not-run'
    },
  })

  assert.strictEqual(calls.length, 2)
  const summary = result.results.find((r) => r.stepId === 'final-summary')
  assert.strictEqual(summary.skipped, true)
  assert.strictEqual(summary.status, 'skipped')
  assert.match(summary.reason, /research-pricing: failed; policy: skip/)
  assert.ok(events.some((e) => e.type === 'dependency_skip' && e.stepId === 'final-summary'))
})

await test('onDependencyFailure: continue runs with explicit failure notice', async () => {
  const continuePlan = {
    ...branchingPlan,
    subtasks: branchingPlan.subtasks.map((s) =>
      s.stepId === 'final-summary' ? { ...s, onDependencyFailure: 'continue' } : s
    ),
  }
  const calls = []
  const { result } = await runOrchestration(continuePlan, {
    'research-bot': async (input) => {
      calls.push(input)
      if (input.includes('pricing')) throw new Error('pricing unavailable')
      return 'RISK-REPORT'
    },
    'summary-bot': async (input) => {
      calls.push(input)
      return 'SUMMARY-WITH-CONTINUE'
    },
  })

  assert.strictEqual(calls.length, 3)
  const summary = result.results.find((r) => r.stepId === 'final-summary')
  assert.strictEqual(summary.status, 'completed')
  assert.strictEqual(summary.dependencyContext.failed[0].stepId, 'research-pricing')
  assert.strictEqual(summary.dependencyContext.hasSignals, true)
  assert.ok(calls[2].includes('RISK-REPORT'))
  assert.ok(calls[2].includes('failed dependencies: research-pricing'))
  assert.strictEqual(calls[2].includes('pricing unavailable'), false)
})

console.log(`\n${passed} passed, ${failures.length} failed`)
if (failures.length > 0) process.exit(1)
