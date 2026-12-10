/**
 * Safe Correlation Propagation Helpers (Issue #182).
 *
 * Builds an allowlisted correlation header/event envelope containing only
 * safe identifiers (`correlationId`, `runId`, `stepId`, `attempt`) so internal
 * HTTP requests, logs, and persisted audit events join cleanly without ever
 * leaking task prompts, secrets, or credentials.
 */

export const SAFE_ID_RE = /^[a-zA-Z0-9._:-]{1,128}$/

export function sanitizeCorrelationValue(value) {
  if (value === undefined || value === null) return null
  const str = String(value).trim()
  if (!str || str.length > 128) return null
  return SAFE_ID_RE.test(str) ? str : null
}

export function normalizeAttemptNumber(attempt) {
  const n = Number.parseInt(attempt, 10)
  return Number.isFinite(n) && n > 0 ? n : 1
}

export function buildCorrelationEnvelope({
  correlationId = null,
  runId = null,
  stepId = null,
  attempt = 1,
} = {}) {
  return {
    correlationId: sanitizeCorrelationValue(correlationId),
    runId: sanitizeCorrelationValue(runId),
    stepId: sanitizeCorrelationValue(stepId),
    attempt: normalizeAttemptNumber(attempt),
  }
}

export function buildCorrelationHeaders(context = {}) {
  const env = buildCorrelationEnvelope(context)
  const headers = {}
  if (env.correlationId) headers['x-correlation-id'] = env.correlationId
  if (env.runId) headers['x-run-id'] = env.runId
  if (env.stepId) headers['x-step-id'] = env.stepId
  headers['x-attempt-number'] = String(env.attempt)
  return headers
}

export function extractCorrelationFromRequest(req) {
  const readHeader = (name) =>
    typeof req?.header === 'function' ? req.header(name) : req?.headers?.[name]

  const correlationId = sanitizeCorrelationValue(
    readHeader('x-correlation-id') || readHeader('x-request-id')
  )
  const runId = sanitizeCorrelationValue(readHeader('x-run-id'))
  const stepId = sanitizeCorrelationValue(readHeader('x-step-id'))
  const rawAttempt = readHeader('x-attempt-number')
  const attempt = rawAttempt !== undefined ? normalizeAttemptNumber(rawAttempt) : null

  return { correlationId, runId, stepId, attempt }
}
