# Changelog

All notable changes to StellarMind will be documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/), and this project
adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [Unreleased]

### Added

- Structured step and run outcomes (#134): every step reports `executionStatus` (`success`,
  `failed`, `skipped`) and a separate `paymentStatus`, and runs report `outcome` (`completed`,
  `partial`, `failed`) with `stepCounts` in the API, SSE events, and run history. The dashboard
  labels partial and failed runs as such.
- Dashboard deep links (#172): the URL hash names the page (`/#transactions`) or the open run
  (`/#history/<runId>`), so copied links, refresh and browser back/forward restore it. Unknown
  routes open the orchestrator. The Run History page now loads its runs and details, which the
  served page never did. `npm run test:browser` covers this in Chromium.
- Complete transaction operations with explicit paging (#159): transactions in
  `GET /api/wallet/transactions` now report `operationsComplete`, the true `operationCount`, a
  `summary` (`kind`, `types`, `assets`, `direction`, `successful`) and per-operation `paging_token`
  and `direction`. New `GET /api/wallet/transactions/:hash/operations` pages every operation of a
  transaction (`limit` up to 100, `order`, `cursor`, `pagination.hasMore`/`nextCursor`) without
  duplicates. The table summarises multi-operation transactions as such, marks failed ones, and
  opens a paged detail view; memo text is now HTML-escaped and the live table reads the
  `{ success, transactions }` response shape.
- Versioned offline evaluation set for agent output quality (`evals/`, `docs/evaluation.md`): 12
  curated, non-sensitive cases with concrete success properties, deliberately incomplete fixtures
  that must fail, deterministic reports naming the model and prompt revision, and a committed
  baseline. `npm run eval` checks it, `npm run eval:accept` accepts an intentional change, and
  optional `npm run eval:live` is opt-in and token-capped. Needs no key, wallet or network.
- Per-account coordination of direct XLM payments: submissions from one payer are queued inside the
  process so each loads a fresh sequence number, different payers proceed independently, waiting is
  bounded (`SUBMISSION_MAX_QUEUE_DEPTH`, `SUBMISSION_MAX_WAIT_MS`, `SUBMISSION_MAX_ATTEMPTS`), and
  failed payments release the queue with a structured `outcome`. An uncertain submission is looked
  up by hash before any retry or later submission. Single-process only; see `docs/architecture.md`.
- `GET /api/wallet/readiness` (`?refresh=true` to re-check): whether the orchestrator wallet can
  settle in the configured asset, with `ready` (`true`/`false`/`null`), `state`, an actionable
  `reason`, `checkedAt`, `expiresAt`, `fresh` and `ageMs`. Run and plan responses carry the same
  data as `x402WalletReadiness`. Configure with `WALLET_READINESS_TTL_MS` and
  `WALLET_READINESS_TIMEOUT_MS`.
- Cursor pagination for `GET /api/runs` (`cursor` query parameter, `nextCursor` / `hasMore` in the
  response). Cursors are position-based, so runs created between page requests never produce
  duplicates, and they stay valid across restarts.
- `status`, `createdFrom` and `createdTo` filters for `GET /api/runs`, which compose with
  pagination. Cursors are bound to the filters they were issued for.
- Structured validation errors (`details[].code`) for invalid cursors, filters and dates.
- `interrupted` added to the documented `status` values in the OpenAPI spec.

### Fixed

- Model requests are now abortable: each attempt has its own deadline and receives an `AbortSignal`,
  a timed-out attempt is aborted before the next one starts, and deadline timers and retry delays
  are always cleared or cancelled. The SDK's own retries are disabled, so real upstream attempts per
  request are `1 + ANTHROPIC_MAX_RETRIES`. New optional `ANTHROPIC_OVERALL_TIMEOUT_MS` bounds all
  attempts and retry delays; request cancellation propagates to the in-flight attempt.
- The startup readiness check treated `getBalance()`'s `{ success, balances }` result as an array,
  so it always failed with "Unable to verify x402 wallet readiness".

### Changed

- A failed agent step now has `output: null` and a structured `error` (`{ code, message }`) instead
  of an `Error: ...` string; an unknown agent's `error` uses the same shape. Failed output is no
  longer passed to later steps, empty output counts as a failure, and a failed local execution no
  longer starts a direct XLM payment. Charges that already settled are kept (#134).
- Agent results record the model that actually responded (`provenance.model`), the provider, and a
  prompt revision/digest (`promptRevision`, `promptDigest`). After a model fallback `model` is the
  fallback model. Demo and remote x402 results no longer claim a live model: `model` is `null`
  (`intendedModel` / `declaredModel` keep the label). No credentials or prompt text are stored.
- Idempotency keys now have a defined retention window. A key stays bound to its run for
  `IDEMPOTENCY_TTL_MS` (default 24 hours) or until the run leaves the bounded run history; after
  that it can be reused. Expired mappings are dropped on lookup, load and save, and the saved
  mapping list no longer keeps the oldest entries and drops the newest. Behavior is documented in
  `docs/architecture.md` and `docs/openapi.yaml`.
- Wallet readiness is no longer a one-time check at startup. It is cached for a bounded time and
  refreshed on demand, so funding or a new trustline is picked up without a restart.
- Readiness matches the network profile's asset by code **and** issuer. A `USDC` balance from any
  other issuer no longer counts.
- A failed balance lookup now reports `x402WalletReady: null` (unknown) with a retry hint instead of
  being treated as an empty wallet. Concurrent checks share one lookup.
- `GET /api/runs` now returns lightweight run summaries instead of full run records, in a
  deterministic newest-first order (`createdAt` descending, `id` descending as tie-breaker). Events,
  output, plans and payment proofs are available from `GET /api/runs/:id`, which each summary links
  to via `runUrl`.
- `GET /api/runs` rejects invalid `limit` values (non-integers and values below 1) with a structured
  `400` instead of silently falling back to the default. Values above 100 are clamped.

## [1.0.0] — 2026-08-09

### Added

- Initial release
- Agent orchestration platform
- Multi-provider LLM support
- REST API with OpenAPI specification
- Web dashboard with real-time SSE updates
- Docker support for reproducible deployment
- Circuit breaker for upstream provider stability
- Audit history persistence for orchestration events
- Comprehensive documentation and contributor guides

Generated for Stellar Wave bounty #33
