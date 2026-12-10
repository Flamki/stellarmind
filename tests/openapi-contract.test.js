import assert from 'node:assert'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { parse as parseYaml } from 'yaml'
import { createApp } from '../src/app.js'
import { pricingConfig } from '../src/pricing.config.js'

const __dirname = path.dirname(fileURLToPath(import.meta.url))
const repoRoot = path.resolve(__dirname, '..')

function resolveRef(spec, ref) {
  if (!ref.startsWith('#/')) {
    throw new Error(`Unsupported external $ref: ${ref}`)
  }
  const parts = ref.slice(2).split('/')
  let cur = spec
  for (const part of parts) {
    if (cur == null || typeof cur !== 'object' || !(part in cur)) {
      throw new Error(`Unresolved $ref: ${ref}`)
    }
    cur = cur[part]
  }
  return cur
}

function assertMatchesSchema(value, schema, spec, label = 'value') {
  if (!schema || typeof schema !== 'object') return

  if (schema.$ref) {
    return assertMatchesSchema(value, resolveRef(spec, schema.$ref), spec, label)
  }

  if (schema.enum) {
    assert(
      schema.enum.includes(value),
      `${label}: expected one of [${schema.enum.join(', ')}], got ${JSON.stringify(value)}`
    )
  }

  if (schema.type === 'object') {
    assert(
      value !== null && typeof value === 'object' && !Array.isArray(value),
      `${label}: expected object, got ${Array.isArray(value) ? 'array' : typeof value}`
    )
    for (const reqKey of schema.required ?? []) {
      assert(
        Object.prototype.hasOwnProperty.call(value, reqKey) && value[reqKey] !== undefined,
        `${label}: missing required field "${reqKey}"`
      )
    }
    if (schema.properties) {
      for (const [key, propSchema] of Object.entries(schema.properties)) {
        if (value[key] !== undefined) {
          assertMatchesSchema(value[key], propSchema, spec, `${label}.${key}`)
        }
      }
    }
  } else if (schema.type === 'array') {
    assert(Array.isArray(value), `${label}: expected array, got ${typeof value}`)
    if (schema.items) {
      value.forEach((item, idx) =>
        assertMatchesSchema(item, schema.items, spec, `${label}[${idx}]`)
      )
    }
  } else if (schema.type === 'string') {
    assert.strictEqual(typeof value, 'string', `${label}: expected string, got ${typeof value}`)
  } else if (schema.type === 'number' || schema.type === 'integer') {
    assert.strictEqual(typeof value, 'number', `${label}: expected number, got ${typeof value}`)
    if (schema.type === 'integer') {
      assert(Number.isInteger(value), `${label}: expected integer, got ${value}`)
    }
  } else if (schema.type === 'boolean') {
    assert.strictEqual(typeof value, 'boolean', `${label}: expected boolean, got ${typeof value}`)
  }
}

function validateOpenApiSpec(spec) {
  assert(spec && typeof spec === 'object', 'OpenAPI spec must be an object')
  assert.match(String(spec.openapi), /^3\.0\.\d+$/, 'openapi version must be 3.0.x')
  assert(spec.info?.title && spec.info?.version, 'OpenAPI info.title and info.version are required')
  assert(spec.paths && Object.keys(spec.paths).length > 0, 'OpenAPI paths must be non-empty')

  const visitRefs = (node) => {
    if (!node || typeof node !== 'object') return
    if (Array.isArray(node)) {
      node.forEach(visitRefs)
      return
    }
    if (typeof node.$ref === 'string') {
      resolveRef(spec, node.$ref)
    }
    for (const val of Object.values(node)) {
      visitRefs(val)
    }
  }
  visitRefs(spec)
}

function createStubApp() {
  const runs = []
  const stubRunHistoryStore = {
    createRun: async (data) => {
      const run = {
        id: `run-${runs.length + 1}`,
        ...data,
        status: 'running',
        createdAt: new Date().toISOString(),
      }
      runs.push(run)
      return run
    },
    getRun: async (id) => runs.find((r) => r.id === id) || null,
    listRecent: async (limit = 20) => runs.slice(-limit),
    appendEvent: async () => {},
    completeRun: async () => {},
    failRun: async () => {},
    getIdempotencyRecord: async () => null,
    claimIdempotencyKey: async () => ({ acquired: true }),
    releaseIdempotencyKey: async () => {},
    recordPaymentAttempt: async () => {},
    getPaymentAttempts: async () => [],
  }

  return createApp({
    config: {
      anthropicApiKey: '',
      serverAddress: '',
      facilitatorUrl: 'https://www.x402.org/facilitator',
      network: 'testnet',
      runHistoryStorage: 'memory',
      runHistoryFile: null,
      runHistoryMaxRuns: 100,
      orchestrationQueue: { maxConcurrent: 2, queueCapacity: 10, queueTimeoutMs: 5000 },
    },
    pricingConfig,
    runHistoryStore: stubRunHistoryStore,
    agentServices: {
      runResearch: async (topic) => `Research summary for ${topic}`,
      runSummary: async (text) => `Summary: ${text}`,
      runAnalysis: async (topic) => `Analysis for ${topic}`,
      runCode: async (prompt) => `Code for ${prompt}`,
    },
  })
}

async function withServer(app, fn) {
  const server = await new Promise((resolve) => {
    const s = app.listen(0, () => resolve(s))
  })
  const { port } = server.address()
  try {
    await fn(`http://127.0.0.1:${port}`)
  } finally {
    await new Promise((resolve, reject) => server.close((err) => (err ? reject(err) : resolve())))
  }
}

const APP_RESPONSE_CONTRACTS = {
  health: {
    type: 'object',
    required: ['status'],
    properties: {
      status: { type: 'string', enum: ['ok'] },
    },
  },
  status: {
    type: 'object',
    required: [
      'name',
      'version',
      'status',
      'network',
      'agents',
      'x402',
      'wallets',
      'claudeEnabled',
    ],
    properties: {
      name: { type: 'string' },
      version: { type: 'string' },
      status: { type: 'string' },
      network: { type: 'string' },
      agents: { type: 'integer' },
      claudeEnabled: { type: 'boolean' },
      x402: {
        type: 'object',
        required: ['enabled', 'pricing'],
        properties: {
          enabled: { type: 'boolean' },
          pricing: { type: 'array' },
        },
      },
      wallets: { type: 'object' },
    },
  },
  agentsList: {
    type: 'array',
    items: {
      type: 'object',
      required: ['id', 'name', 'endpoint', 'price', 'currency', 'status'],
      properties: {
        id: { type: 'string' },
        name: { type: 'string' },
        endpoint: { type: 'string' },
        price: { type: 'string' },
        currency: { type: 'string' },
        status: { type: 'string' },
      },
    },
  },
  errorResponse: {
    type: 'object',
    required: ['code', 'message', 'requestId'],
    properties: {
      code: { type: 'string' },
      message: { type: 'string' },
      requestId: { type: 'string' },
    },
  },
}

async function runTests() {
  console.log('Testing OpenAPI specification and composed app response contracts...')

  const specPath = path.join(repoRoot, 'docs', 'openapi.yaml')
  const spec = parseYaml(fs.readFileSync(specPath, 'utf8'))
  validateOpenApiSpec(spec)
  console.log('  ✓ docs/openapi.yaml passes OpenAPI 3.0.x structure and $ref validation')

  const { app, close } = createStubApp()
  try {
    await withServer(app, async (baseUrl) => {
      const healthRes = await fetch(`${baseUrl}/healthz`)
      assert.strictEqual(healthRes.status, 200)
      assertMatchesSchema(
        await healthRes.json(),
        APP_RESPONSE_CONTRACTS.health,
        spec,
        'GET /healthz'
      )
      console.log('  ✓ GET /healthz matches status contract')

      const statusRes = await fetch(`${baseUrl}/api/status`)
      assert.strictEqual(statusRes.status, 200)
      assertMatchesSchema(
        await statusRes.json(),
        APP_RESPONSE_CONTRACTS.status,
        spec,
        'GET /api/status'
      )
      console.log('  ✓ GET /api/status matches status contract')

      const agentsRes = await fetch(`${baseUrl}/api/agents`)
      assert.strictEqual(agentsRes.status, 200)
      const agentsBody = await agentsRes.json()
      assertMatchesSchema(agentsBody, APP_RESPONSE_CONTRACTS.agentsList, spec, 'GET /api/agents')
      assert(agentsBody.length > 0, 'GET /api/agents must return at least one agent')
      console.log('  ✓ GET /api/agents matches agents list contract')

      const missingAgentRes = await fetch(`${baseUrl}/api/agents/does-not-exist`)
      assert.strictEqual(missingAgentRes.status, 404)
      assertMatchesSchema(
        await missingAgentRes.json(),
        APP_RESPONSE_CONTRACTS.errorResponse,
        spec,
        'GET /api/agents/:id (404)'
      )
      console.log('  ✓ GET /api/agents/:id 404 matches error contract')

      const freeResearchRes = await fetch(`${baseUrl}/api/research?topic=stellar`)
      assert.strictEqual(freeResearchRes.status, 200)
      assertMatchesSchema(
        await freeResearchRes.json(),
        {
          type: 'object',
          required: ['agent', 'topic', 'result'],
          properties: {
            agent: { type: 'string' },
            topic: { type: 'string' },
          },
        },
        spec,
        'GET /api/research (200)'
      )
      console.log('  ✓ GET /api/research 200 response matches contract')

      const premiumInvalidRes = await fetch(
        `${baseUrl}/api/premium/research?topic=${'a'.repeat(501)}`
      )
      assert.strictEqual(premiumInvalidRes.status, 400)
      assertMatchesSchema(
        await premiumInvalidRes.json(),
        APP_RESPONSE_CONTRACTS.errorResponse,
        spec,
        'GET /api/premium/research (400)'
      )
      console.log('  ✓ GET /api/premium/research 400 validation error matches contract')

      const invalidOrchestration = await fetch(`${baseUrl}/api/orchestrate`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({}),
      })
      assert.strictEqual(invalidOrchestration.status, 400)
      assertMatchesSchema(
        await invalidOrchestration.json(),
        APP_RESPONSE_CONTRACTS.errorResponse,
        spec,
        'POST /api/orchestrate (400)'
      )
      console.log('  ✓ POST /api/orchestrate 400 validation error matches contract')
    })
  } finally {
    if (typeof close === 'function') await close()
  }

  assert.throws(
    () =>
      assertMatchesSchema(
        { status: 'ok', pricing: {} },
        APP_RESPONSE_CONTRACTS.status,
        spec,
        'drifted status payload'
      ),
    /missing required field "name"/
  )
  console.log('  ✓ Contract validator catches missing required fields on drifted payloads')

  console.log('\n✅ OpenAPI contract tests passed')
}

runTests().catch((err) => {
  console.error('❌ OpenAPI contract test failed:', err)
  process.exit(1)
})
