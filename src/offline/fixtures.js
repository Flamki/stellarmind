/**
 * Offline demo fixtures (issue #155).
 *
 * Deterministic plans, agent responses, balances and synthetic receipts for the
 * opt-in offline demo mode. Nothing in this module reads the network, wallet
 * secrets, or an Anthropic API key. Every value is derived from its input, so
 * two runs of the same task and budget produce the same outputs and receipts.
 */
import crypto from 'node:crypto'
import { getAgentById } from '../agents/registry.js'
import { resolveNetworkProfile } from '../stellar/network.js'

export const OFFLINE_MODE = 'offline'
export const OFFLINE_PROVENANCE_SOURCE = 'demo'
export const OFFLINE_RECEIPT_LABEL = 'SYNTHETIC OFFLINE RECEIPT — not an on-chain transaction'

const networkProfile = resolveNetworkProfile({})

/** Fixed step order. Every step is planned; the budget guardrail skips steps that do not fit. */
const PLAN_STEPS = [
  { agentId: 'research-bot', input: (task) => task },
  { agentId: 'summary-bot', input: (task) => `Summarize findings about: ${task}` },
  { agentId: 'analyst-bot', input: (task) => `Analyze: ${task}` },
  { agentId: 'code-bot', input: (task) => `Write an example related to: ${task}` },
]

/**
 * Deterministic offline plan for a task. The same task always yields the same
 * plan, and every step is included so a small budget visibly skips steps.
 */
export function createOfflinePlan(task) {
  const subtasks = PLAN_STEPS.map((step, index) => {
    const agent = getAgentById(step.agentId)
    return {
      agentId: step.agentId,
      input: step.input(task),
      cost: agent.price,
      stepId: `step-${index}`,
    }
  })
  return {
    plan: `Offline deterministic workflow: ${subtasks.map((s) => s.agentId).join(' -> ')}`,
    subtasks,
  }
}

function offlineProvenance(agent) {
  return {
    source: OFFLINE_PROVENANCE_SOURCE,
    reason: 'offline_mode',
    message: 'Offline demo mode: deterministic fixture response; no model call was made',
    provider: null,
    model: null,
    intendedModel: agent?.model || null,
    promptRevision: null,
    promptDigest: null,
    illustrative: true,
    offline: true,
  }
}

const OFFLINE_OUTPUTS = {
  research: (input) => `[OFFLINE DEMO] Research fixture for "${input}":
- Deterministic sample finding one about agent payments.
- Deterministic sample finding two about budget controls.
- No external requests were made.`,
  summary: (input) => `[OFFLINE DEMO] Summary fixture for "${input}":
Agents pay per call and stay within a fixed budget.`,
  analysis: (input) => `[OFFLINE DEMO] Analysis fixture for "${input}":
Key findings: deterministic sample. Risks: none in offline mode. Opportunities: repeatable demos.`,
  code: (input) => `[OFFLINE DEMO] Code fixture for "${input}":
export const answer = 42 // deterministic offline example`,
}

/** True when the task asks for the simulated partial-failure fixture. */
export function isPartialFailureTask(task) {
  return /\b(partial|fail)\b/i.test(String(task || ''))
}

/** Deterministic offline agent service map, compatible with the orchestrator. */
export function createOfflineServiceMap() {
  const make = (key, agentId) => async (input) => {
    const agent = getAgentById(agentId)
    if (agentId === 'analyst-bot' && isPartialFailureTask(input)) {
      const err = new Error('Simulated offline agent failure (partial fixture)')
      err.code = 'OFFLINE_SIMULATED_FAILURE'
      throw err
    }
    return {
      text: OFFLINE_OUTPUTS[key](input),
      provenance: offlineProvenance(agent),
    }
  }
  return {
    'research-bot': make('research', 'research-bot'),
    'summary-bot': make('summary', 'summary-bot'),
    'analyst-bot': make('analysis', 'analyst-bot'),
    'code-bot': make('code', 'code-bot'),
  }
}

/** Deterministic synthetic receipt id for one agent step. */
export function syntheticReceiptId(agentId, amount) {
  const digest = crypto
    .createHash('sha256')
    .update(`offline-demo:${agentId}:${amount}`)
    .digest('hex')
    .slice(0, 16)
  return `SYNTHETIC-${digest}`
}

/**
 * Build a clearly marked synthetic payment receipt. It never carries an
 * explorer URL, so it cannot be mistaken for a real transaction link.
 */
export function createSyntheticReceipt({ agentId, amount, asset = 'USDC' }) {
  const receiptId = syntheticReceiptId(agentId, amount)
  return {
    synthetic: true,
    receiptId,
    txHash: receiptId,
    explorerUrl: null,
    receiptLabel: OFFLINE_RECEIPT_LABEL,
    asset,
    amount: String(amount),
    network: networkProfile.network,
  }
}

/** Deterministic synthetic wallet balances for offline mode. */
export function createOfflineBalances(address) {
  return {
    success: true,
    balances: [
      { asset: 'XLM', balance: '10000.0000000', issuer: null },
      { asset: 'USDC', balance: '1000.0000000', issuer: networkProfile.usdc.issuer },
    ],
    address: address || 'offline-demo',
    synthetic: true,
    offline: true,
  }
}

/**
 * Opt-in offline mode flag. Must be set explicitly (`DEMO_MODE=offline` or
 * `OFFLINE_DEMO=true`); an unset or different value leaves live mode unchanged.
 */
export function isOfflineModeRequested(env = process.env) {
  return (
    String(env.DEMO_MODE || '').toLowerCase() === OFFLINE_MODE ||
    ['1', 'true', 'yes'].includes(String(env.OFFLINE_DEMO || '').toLowerCase())
  )
}

/** Fixture workflows covered by the offline demo and its tests. */
export const OFFLINE_FIXTURES = [
  {
    id: 'successful',
    task: 'Offline demo: research AI payment trends and summarize the findings',
    budget: 0.1,
    expectedOutcome: 'completed',
  },
  {
    id: 'partial',
    task: 'Offline demo: partial failure — analyze market risks',
    budget: 0.1,
    expectedOutcome: 'partial',
  },
  {
    id: 'budget-limited',
    task: 'Offline demo: budget-limited run',
    budget: 0.02,
    expectedOutcome: 'partial',
  },
]
