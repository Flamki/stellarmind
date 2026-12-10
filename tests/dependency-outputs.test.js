import assert from 'node:assert/strict'
import { validatePlan } from '../src/agents/plan-validator.js'
import {
  DEFAULT_CONTEXT_BUDGET,
  assembleDependencyContext,
  evaluateDependencies,
} from '../src/agents/dependency-context.js'

// 1. Branching fixture: two research outputs feed one summary step
{
  const rawPlan = {
    plan: 'Two research steps feeding a single summary step',
    subtasks: [
      { stepId: 'r1', agentId: 'research-bot', input: 'Research Stellar DEX liquidity' },
      { stepId: 'r2', agentId: 'research-bot', input: 'Research Soroban fee model' },
      {
        stepId: 'sum',
        agentId: 'summary-bot',
        input: 'Synthesize both findings',
        dependsOn: ['r1', 'r2'],
        onDependencyFailure: 'skip',
      },
    ],
  }

  const validation = validatePlan(rawPlan)
  assert.equal(validation.valid, true)
  assert.deepEqual(validation.plan.subtasks[2].dependsOn, ['r1', 'r2'])
  assert.equal(validation.plan.subtasks[2].onDependencyFailure, 'skip')

  const outputs = new Map([
    ['r1', 'DEX liquidity finding'],
    ['r2', 'Soroban fee finding'],
  ])
  const outcomes = new Map([
    ['r1', 'completed'],
    ['r2', 'completed'],
  ])

  const depEval = evaluateDependencies(validation.plan.subtasks[2], outcomes)
  assert.equal(depEval.action, 'run')

  const assembled = assembleDependencyContext(validation.plan.subtasks[2], outputs, {
    stepOutcomesById: outcomes,
  })
  assert.equal(assembled.truncated, false)
  assert.deepEqual(assembled.includedSteps, ['r1', 'r2'])
  assert.deepEqual(assembled.omittedSteps, [])
  assert.ok(assembled.context.includes('[r1]:\nDEX liquidity finding'))
  assert.ok(assembled.context.includes('[r2]:\nSoroban fee finding'))
  assert.equal(assembled.budget, DEFAULT_CONTEXT_BUDGET)
}

// 2. Reject unknown, forward, and cyclic/self references before execution
{
  const unknown = validatePlan({
    plan: 'Unknown dependency',
    subtasks: [
      { stepId: 's1', agentId: 'summary-bot', input: 'Summarize', dependsOn: ['missing'] },
    ],
  })
  assert.equal(unknown.valid, false)
  assert.equal(unknown.reason, 'subtask_0_unknown_dependency')

  const forward = validatePlan({
    plan: 'Forward dependency',
    subtasks: [
      { stepId: 's1', agentId: 'summary-bot', input: 'Summarize', dependsOn: ['s2'] },
      { stepId: 's2', agentId: 'research-bot', input: 'Research' },
    ],
  })
  assert.equal(forward.valid, false)
  assert.equal(forward.reason, 'subtask_0_forward_dependency')

  const selfCycle = validatePlan({
    plan: 'Self dependency',
    subtasks: [{ stepId: 's1', agentId: 'research-bot', input: 'Loop', dependsOn: ['s1'] }],
  })
  assert.equal(selfCycle.valid, false)
  assert.equal(selfCycle.reason, 'subtask_0_cyclic_dependency')
}

// 3. Deterministic assembly and truncation/omission signaling on oversized context
{
  const outputs = new Map([
    ['r1', 'A'.repeat(2000)],
    ['r2', 'B'.repeat(2000)],
  ])
  const subtask = { stepId: 'sum', dependsOn: ['r1', 'r2'] }
  const first = assembleDependencyContext(subtask, outputs, { budget: 400 })
  const second = assembleDependencyContext(subtask, outputs, { budget: 400 })
  assert.equal(first.context, second.context)
  assert.equal(first.truncated, true)
  assert.ok(first.totalChars <= 400)
  assert.ok(first.context.includes('[truncated]'))

  // Tight budget that omits later dependencies completely
  const tight = assembleDependencyContext(
    { stepId: 'sum', dependsOn: ['r1', 'r2', 'r3'] },
    new Map([
      ['r1', 'X'.repeat(100)],
      ['r2', 'Y'.repeat(100)],
      ['r3', 'Z'.repeat(100)],
    ]),
    { budget: 20 }
  )
  assert.equal(tight.truncated, true)
  assert.ok(tight.omittedSteps.length > 0)
}

// 4. Failure propagation: skip vs continue policies
{
  const outcomes = new Map([
    ['r1', 'completed'],
    ['r2', 'failed'],
  ])
  const outputs = new Map([['r1', 'Partial research']])

  const skipEval = evaluateDependencies(
    { dependsOn: ['r1', 'r2'], onDependencyFailure: 'skip' },
    outcomes
  )
  assert.equal(skipEval.action, 'skip')
  assert.deepEqual(skipEval.failedDependencies, ['r2'])

  const contEval = evaluateDependencies(
    { dependsOn: ['r1', 'r2'], onDependencyFailure: 'continue' },
    outcomes
  )
  assert.equal(contEval.action, 'run')
  assert.deepEqual(contEval.failedDependencies, ['r2'])

  const contContext = assembleDependencyContext(
    { dependsOn: ['r1', 'r2'], onDependencyFailure: 'continue' },
    outputs,
    { stepOutcomesById: outcomes }
  )
  assert.ok(contContext.context.includes('[r1]:\nPartial research'))
  assert.ok(contContext.context.includes('[r2 (failed)]:\n(dependency failed; no output)'))
}

console.log('All dependency-outputs tests passed!')
