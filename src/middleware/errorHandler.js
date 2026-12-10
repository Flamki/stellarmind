import { randomUUID } from 'node:crypto'
import { logger } from '../logger.js'
import { extractCorrelationFromRequest } from '../agents/correlation.js'

/**
 * Attach a requestId and safe correlation metadata to every incoming request
 * so they flow through to response headers, server logs, and error responses.
 */
export function requestId(req, _res, next) {
  const extracted = extractCorrelationFromRequest(req)
  req.requestId = extracted.correlationId || randomUUID()
  req.correlation = {
    correlationId: req.requestId,
    runId: extracted.runId,
    stepId: extracted.stepId,
    attempt: extracted.attempt,
  }
  next()
}

export function requestLogger(req, res, next) {
  const startedAt = Date.now()
  const corr = req.correlation || { correlationId: req.requestId }
  res.setHeader('x-correlation-id', req.requestId)
  if (corr.runId) res.setHeader('x-run-id', corr.runId)
  if (corr.stepId) res.setHeader('x-step-id', corr.stepId)
  if (corr.attempt !== null && corr.attempt !== undefined) {
    res.setHeader('x-attempt-number', String(corr.attempt))
  }

  logger.info('request_start', {
    correlationId: req.requestId,
    ...(corr.runId ? { runId: corr.runId } : {}),
    ...(corr.stepId ? { stepId: corr.stepId } : {}),
    ...(corr.attempt !== null && corr.attempt !== undefined ? { attempt: corr.attempt } : {}),
    method: req.method,
    path: req.path,
    url: req.originalUrl,
  })

  res.on('finish', () => {
    logger.info('request_complete', {
      correlationId: req.requestId,
      ...(corr.runId ? { runId: corr.runId } : {}),
      ...(corr.stepId ? { stepId: corr.stepId } : {}),
      ...(corr.attempt !== null && corr.attempt !== undefined ? { attempt: corr.attempt } : {}),
      method: req.method,
      path: req.path,
      status: res.statusCode,
      durationMs: Date.now() - startedAt,
    })
  })

  next()
}

/**
 * Centralized Express error-handling middleware.
 *
 * Normalizes all unhandled errors into a consistent JSON envelope:
 *   { code, message, requestId }
 *
 * Stack traces are only included in non-production environments and
 * are never sent to the client in production.
 */
export function errorHandler(err, req, res, _next) {
  const isProd = process.env.NODE_ENV === 'production'

  // Determine HTTP status — honour err.status / err.statusCode if set
  const status = err.status || err.statusCode || 500

  // Derive a machine-readable code from the error name or a default
  const code = err.code || err.name || (status === 404 ? 'NOT_FOUND' : 'INTERNAL_ERROR')

  if (err.retryAfter) {
    res.setHeader('Retry-After', String(err.retryAfter))
  }

  // Always log the full error server-side for diagnostics
  logger.error('request_error', {
    correlationId: req.requestId,
    method: req.method,
    url: req.originalUrl,
    status,
    code,
    message: err.message,
    err,
  })

  // In production, mask only 5xx server errors to avoid leaking internals.
  // 4xx client errors and exposed errors keep their message so API consumers get actionable feedback.
  const message =
    isProd && status >= 500 && !err.expose
      ? 'An unexpected error occurred'
      : err.message || 'An unexpected error occurred'

  const body = {
    code,
    message,
    requestId: req.requestId,
  }

  if (err.retryAfter !== undefined) {
    body.retryAfter = err.retryAfter
  }

  if (err.state !== undefined) {
    body.state = err.state
  }

  if (Array.isArray(err.details) && err.details.length > 0) {
    body.details = err.details
  }

  // Expose stack only in development
  if (!isProd && err.stack) {
    body.stack = err.stack
  }

  res.status(status).json(body)
}
