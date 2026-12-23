# StellarMind Architecture

This document gives a standalone, at-a-glance view of how StellarMind is put together: the runtime
components, and the three flows that matter most — **request**, **payment**, and **orchestration**.

It complements the high-level summary in the [README](../README.md) and the design rationale in
[CONTRIBUTING.md](../CONTRIBUTING.md), and reflects the current implementation under
[`src/`](../src).

## At a Glance

StellarMind is a single Express service that exposes a marketplace of Claude-powered AI agents.
Premium agent endpoints are protected by the [`x402`](https://www.x402.org) payment protocol, an
orchestrator decomposes tasks and hires agents under a spending budget, and every paid step settles
as a real, verifiable transaction on the Stellar testnet.

```text
                         ┌──────────────────────────────────────┐
                         │  Web Dashboard (public/index.html)     │
                         │  fetch() + EventSource (SSE)           │
                         └───────────────┬────────────────────────┘
                                         │ HTTP / SSE
                                         ▼
┌───────────────────────────────────────────────────────────────────────────┐
│  Express server (src/server.js)                                             │
│  cors → json → static → requestId → routes → errorHandler                   │
│                                                                             │
│  health:    GET /healthz, GET /readyz                                       │
│  events:    GET /api/events                 (SSE broadcast hub)             │
│  paywall:   @x402/express  ── guards ──▶     GET /api/premium/*  (paid)      │
│  free:      GET /api/research|summarize|analyze|code   (internal/demo)      │
│  control:   POST /api/orchestrate   (rate-limited) ─▶ Orchestrator          │
│  meta:      GET /api/agents, /api/wallet/*, /api/status, /api/config/apikey  │
└───────┬───────────────────────────┬───────────────────────────┬────────────┘
        │                           │                           │
        ▼                           ▼                           ▼
┌───────────────┐        ┌─────────────────────┐        ┌──────────────────────┐
│ Agent registry│        │ Agent services       │        │ Orchestrator          │
│ registry.js   │        │ services.js          │        │ orchestrator.js       │
│ 4 priced bots │        │ Claude SDK + retries │        │ plan → budget → pay   │
└───────────────┘        │ + demo fallbacks     │        └──────────┬───────────┘
                         └─────────────────────┘                   │
        ┌───────────────────────────────────────────────┐         │
        │ Pricing config (single source of truth)         │         │
        │ pricing.config.js → validated at startup        │         │
        │ → drives x402 middleware + /api/status          │         │
        └───────────────────────────────────────────────┘         │
                                                                    ▼
                  ┌──────────────────────┐        ┌────────────────────────────┐
                  │ Stellar wallet        │        │ x402 client + facilitator   │
                  │ stellar/wallet.js     │◀──────▶│ @x402/fetch, @x402/stellar  │
                  │ Horizon testnet:      │        │ HTTPFacilitatorClient        │
                  │ balances, pay, txns   │        │ settlement-header.js parse  │
                  └──────────────────────┘        └────────────────────────────┘
                                  │                            │
                                  ▼                            ▼
                       Stellar Testnet (Horizon)      stellar.expert explorer links
```

### Components

| Component         | File                                                                    | Responsibility                                                   |
| ----------------- | ----------------------------------------------------------------------- | ---------------------------------------------------------------- |
| HTTP server       | [`src/server.js`](../src/server.js)                                     | Routes, SSE hub, health checks, mounts the x402 paywall          |
| Config            | [`src/config.js`](../src/config.js)                                     | Env-driven config (network, wallets, Anthropic, rate limits)     |
| Pricing config    | [`src/pricing.config.js`](../src/pricing.config.js)                     | Single source of truth for premium prices; generates x402 config |
| Pricing validator | [`src/pricing.validator.js`](../src/pricing.validator.js)               | Fails startup fast on invalid pricing                            |
| Price lookup      | [`src/pricing.lookup.js`](../src/pricing.lookup.js)                     | Agent ID → configured price; fails startup on a bad mapping      |
| Agent registry    | [`src/agents/registry.js`](../src/agents/registry.js)                   | Catalog of the 4 priced agents + discovery helpers               |
| Fallback plan     | [`src/agents/fallback-plan.js`](../src/agents/fallback-plan.js)         | Budget-aware fallback step selection at registry prices          |
| Agent services    | [`src/agents/services.js`](../src/agents/services.js)                   | Claude calls with timeout/retry, model fallback, demo fallbacks  |
| Orchestrator      | [`src/agents/orchestrator.js`](../src/agents/orchestrator.js)           | Task planning, budget enforcement, paid agent calls              |
| Settlement header | [`src/agents/settlement-header.js`](../src/agents/settlement-header.js) | Decodes the x402 settlement header → transaction hash            |
| Stellar wallet    | [`src/stellar/wallet.js`](../src/stellar/wallet.js)                     | Horizon testnet balances, payments, transaction history          |
| Middleware        | [`src/middleware/`](../src/middleware)                                  | `requestId`, centralized `errorHandler`, rate limiters           |
| Dashboard         | [`public/index.html`](../public/index.html)                             | Browser UI; calls the API and subscribes to the SSE stream       |

## Request Flow

The lifecycle of any HTTP request through the server. Every request gets a `requestId`, and all
errors are normalized by a single error handler into a `{ code, message, requestId }` envelope.

```text
Browser / Client                       Express app (src/server.js)
     │                                       │
     │  HTTP request                         ▼
     ├──────────────────────────▶  cors → express.json → express.static(public/)
     │                                       │
     │                                       ▼
     │                              requestId  (tag req with a UUID)
     │                                       │
     │                                       ▼
     │                         ┌─ matching route ───────────────────────────┐
     │                         │  /healthz, /readyz        liveness/readiness │
     │                         │  /api/events              open SSE stream    │
     │                         │  /api/premium/*           x402 paywall first │
     │                         │  /api/orchestrate         rate-limit → run   │
     │                         │  /api/agents|wallet|status meta/reads        │
     │                         └────────────────────┬───────────────────────┘
     │                                              │ ok            │ throws
     │                                              ▼               ▼
     │   200 JSON  ◀───────────────────────  res.json(...)    errorHandler
     │   error JSON ◀──────────────────────────────────────  { code, message, requestId }
```

Notes:

- The x402 paywall middleware only guards `/api/premium/*`; all other routes are free. If
  `SERVER_STELLAR_ADDRESS` is unset, the paywall is disabled and premium endpoints respond without
  payment (useful for local demos).
- `/api/orchestrate` and `/api/config/apikey` sit behind in-memory fixed-window rate limiters
  ([`rateLimiter.js`](../src/middleware/rateLimiter.js)).
- `GET /api/events` is the SSE hub: the orchestrator and premium routes `broadcast()` live events
  (`agent_call`, `agent_response`, `payment`, …) to every connected dashboard.

## Payment Flow

How a paid premium call is settled with x402. This is the `402 → sign → settle → 200` path; if x402
is unavailable, the orchestrator falls back to a direct XLM transfer that is still a real on-chain
transaction.

```text
Caller (orchestrator x402Fetch — @x402/fetch + ExactStellarScheme + Ed25519 signer)
   │
   │ 1. GET /api/premium/research?topic=...        (no payment yet)
   ▼
@x402/express paywall (pricing from pricing.config.js)
   │
   │ 2. 402 Payment Required  +  "accepts": { scheme: exact, price, payTo, network }
   ▼
@x402/fetch
   │ 3. signs the USDC "exact" payment, retries the request with an X-PAYMENT header
   ▼
@x402/express paywall
   │ 4. forwards X-PAYMENT to the facilitator (FACILITATOR_URL via HTTPFacilitatorClient)
   ▼
Facilitator
   │ 5. verifies + settles the USDC payment on Stellar testnet
   ▼
Premium route handler (src/routes/premium-routes.js)
   │ 6. runs the Claude agent, returns 200 + PAYMENT-RESPONSE header (settlement / tx hash)
   ▼
settlement-header.js
   │ 7. parse PAYMENT-RESPONSE → extract tx hash → build stellar.expert explorer link
   ▼
Result: { result, paidVia: "x402", txHash, explorerUrl }

   ┌─ Fallback path (x402 not configured, or a *terminal* settlement failure) ──────┐
   │  orchestrator → stellar/wallet.js sendPayment()  (direct XLM, Horizon testnet) │
   │  → real on-chain tx → paidVia: "stellar-xlm-direct"                             │
   │  a lost response / 5xx stays `unknown` → reconciled, never re-settled (#131)   │
   └─────────────────────────────────────────────────────────────────────────────┘
```

Notes:

- Prices live only in [`pricing.config.js`](../src/pricing.config.js). It is validated at startup
  and generates both the x402 middleware config and the `/api/status` output, so pricing never
  drifts between layers.
- The agent registry holds no prices of its own. [`pricing.lookup.js`](../src/pricing.lookup.js)
  maps each agent ID to its configured price, and the registry (`/api/agents`, `estimateCost`), the
  budget guardrail and the fallback plan all read that value. Changing one price in
  `pricing.config.js` therefore changes the paywall quote, the catalog price, cost estimates and
  which fallback steps fit a budget. Building the registry fails, and so does startup, when an agent
  has no price, is priced by more than one endpoint entry, or a priced agent is not registered.
- The fallback plan ([`fallback-plan.js`](../src/agents/fallback-plan.js)) adds agents in a fixed
  order while they fit, comparing exact asset amounts: a step whose price equals the remaining
  budget is selected, one base unit less and it is not.
- The orchestrator's x402 client requires `ORCHESTRATOR_STELLAR_SECRET` plus a funded USDC trustline
  for the configured asset (code and issuer from the network profile). Readiness is cached for a
  bounded time, refreshed on demand, and surfaced via `x402WalletReady` / `x402WalletHint` /
  `x402WalletReadiness` and `GET /api/wallet/readiness`. A failed lookup reports `null` (unknown),
  never a confirmed empty wallet.
- A 200 without a decodable settlement header is treated as an _unverified_ success (flagged via a
  `warning`), not a failure.

### Payment attempt reconciliation

Every paid call is one _logical charge_, tracked as a persisted attempt
([`src/agents/payment-attempts.js`](../src/agents/payment-attempts.js)) whose id is derived from the
run and the step (`pay:<runId>:<stepId>`).

```text
pending ──▶ confirmed
   │
   └─▶ unknown ──▶ confirmed   (settlement had completed; response was lost)
              └─▶ failed      (reconciliation proved nothing was charged)
```

A lost response or a 5xx does **not** establish that no settlement happened, so those failures stay
`unknown` instead of authorising a retry. Direct XLM payment is the _fallback settlement for the
same logical charge_, so it is only permitted for the documented terminal failures in
`TERMINAL_FAILURE_REASONS` (`http_4xx_rejected`, `x402_settlement_reported_failure`,
`reconciled_not_settled`).

- `unknown` attempts stay pending in run history (`GET /api/runs/:id` → `pendingPaymentAttempts`,
  `GET /api/runs/pending-payments`) and are reported separately from the settled totals in
  `summary`.
- `POST /api/runs/:id/reconcile-payments` runs a read-only probe over the pending attempts. The
  probe is injected as `deps.paymentProbe` (`(attempt) => ({ settled, txHash?, proof? })`) and never
  starts a payment itself; a resolved settlement updates the original attempt and its proof rather
  than adding a second record. If no probe is configured the endpoint responds
  `503 PAYMENT_PROBE_UNAVAILABLE` and the attempts stay pending.
- The same probe can be passed to `orchestrate()` as `context.paymentProbe`, so an unresolved x402
  attempt is reconciled _before_ the fallback decision is made.

### Direct-payment submission coordination (#133)

Direct XLM payments (`sendPayment` in `src/stellar/wallet.js`) all come from one configured payer.
Two payments loading that account at once would both build on the same sequence number and one would
be rejected with `tx_bad_seq`. `src/stellar/submission-coordinator.js` therefore queues submissions
**per source account**: each payment loads a fresh sequence only after the previous one for that
account has finished, while different accounts never wait for each other.

- **Bounded waiting.** At most `SUBMISSION_MAX_QUEUE_DEPTH` payments per account (running plus
  waiting) and at most `SUBMISSION_MAX_WAIT_MS` waiting for a turn. Over either limit the payment
  fails with `QUEUE_FULL` or `QUEUE_WAIT_TIMEOUT`; it is never silently dropped.
- **Failures release the queue.** A rejected or failed payment frees the account for the next one
  and returns a structured result: `outcome` (`confirmed`, `rejected`, `unknown`, `failed`),
  `errorType`, `resultCodes` for Horizon rejections, `attempts`, `queueWaitMs` and `txHash`.
- **Uncertain submissions are resolved first.** If a submit gives no definitive answer (timeout,
  lost response), the transaction hash is looked up. Found means confirmed (`reconciled: true`);
  past its max time and not found means it can never apply; otherwise the outcome is `unknown` and
  the next payment for that account is refused (`PRIOR_SUBMISSION_UNRESOLVED`) until it is resolved.
  A retry only follows a stale sequence (`tx_bad_seq`) or a submission known not to have applied,
  and total submit attempts are bounded by `SUBMISSION_MAX_ATTEMPTS`.

**Deployment boundary: single process.** The queues are in memory, so they coordinate callers inside
one Node process only. Two processes or replicas sharing one payer account are not coordinated and
can still collide on sequence numbers; run one instance per payer account (or add an external lock
before scaling out). The x402 path signs and submits through the facilitator and is not changed by
this.

### Settlement reporting: quoted vs settled (#130)

A step has two different amounts and they are never conflated:

- **Quote / reserved cost** — the registry price for the step (`agent.price`, quoted in USDC). This
  is what the budget guardrail admits, and it is reported as `quotedTotal` (`totalSpent` remains an
  alias for it) on the run response.
- **Settlement** — the asset and amount that actually moved, in `settledTotals`, `results[*]`,
  `payments[*]`, payment attempts, `txProofs`, and the `payment` / `agent_response` events.

| Path             | Settled asset                          | Settled amount                                       |
| ---------------- | -------------------------------------- | ---------------------------------------------------- |
| x402             | USDC (issuer from the network profile) | the quoted USDC price                                |
| Direct fallback  | native XLM (no issuer)                 | the quote's numeric value, per `XLM_FALLBACK_POLICY` |
| Unpaid / pending | none (`settledAmount: null`)           | none                                                 |

`settledTotals` is grouped per `(asset, issuer, network)` and uses exact `AssetAmount` base units.
There is **no** USDC/XLM conversion in this repository, so a mixed run reports an XLM total and a
USDC total separately (`settledSummary`, e.g. `0.01 USDC + 0.05 XLM`) and
`settlementConversionPolicy.applied` is `false`. An XLM settlement is never added to a USDC total.

Run history stores the same asset information: `summary.quotedTotal`, `summary.settledTotals`, and
`txProofs[*].asset` / `.amount` match the API and event payloads, so the dashboard renders what was
actually settled.

## Orchestration Flow

How `POST /api/orchestrate { task, budget }` turns one task into a budget-bounded, multi-agent
workflow. The default budget is `0.15` USDC.

```text
POST /api/orchestrate { task, budget }          (orchestrateLimiter → rate limit)
   │
   ▼
orchestrate(task, budget, broadcast)  — src/agents/orchestrator.js
   │
   │ 1. PLAN
   │      Claude Haiku decomposes the task into 2–3 subtasks
   │      → [{ stepId, agentId, input, dependsOn, onDependencyFailure }, ...]
   │      └─ on parse/API failure: deterministic, budget-aware fallback plan
   │
   │ 2. EXECUTE  (for each subtask, in order)
   │      ┌──────────────────────────────────────────────────────────────┐
   │      │ budget guard:  if totalSpent + cost > budget → skip            │
   │      │                (emit budget_limit; record skipped + reason)    │
   │      │ context relay: assemble declared `dependsOn` outputs as        │
   │      │                bounded context (or the last successful output  │
   │      │                when no dependencies were declared)             │
   │      │ pay + run:     callAgentViaX402(agent, input)                  │
   │      │                  ├─ x402 paid call  → /api/premium/* (Payment Flow) │
   │      │                  └─ fallback        → direct XLM payment       │
   │      │ broadcast:     agent_call → agent_response → payment (SSE)      │
   │      └──────────────────────────────────────────────────────────────┘
   │
   │ 3. SUMMARIZE
   │      outcome (completed | partial | failed), stepCounts,
   │      totalSpent, agentsUsed / agentsSkipped, budgetExhausted,
   │      paymentProtocol (x402 | stellar-xlm | mixed | none), txCount,
   │      per-agent results with txHash + explorerUrl
   ▼
JSON response  +  orchestrator_complete (SSE)
```

### Step and run outcomes (#134)

Every entry in `results[]` answers two independent questions. Definitions live in
[`outcomes.js`](../src/agents/outcomes.js).

| `executionStatus` | Meaning                                                                                                     |
| ----------------- | ----------------------------------------------------------------------------------------------------------- |
| `success`         | The agent produced output.                                                                                  |
| `failed`          | The agent threw, returned no output, or does not exist. `output` is `null`; `error` is `{ code, message }`. |
| `skipped`         | The step was deliberately not run (budget guardrail); `reason` says why.                                    |

| `paymentStatus` | Meaning                                                              |
| --------------- | -------------------------------------------------------------------- |
| `settled`       | A charge was confirmed, even if execution then failed.               |
| `pending`       | A charge may have happened; reconciliation is required (#131).       |
| `failed`        | A payment was attempted and did not settle.                          |
| `unpaid`        | The step ran but no payment was attempted.                           |
| `not_attempted` | The step never reached the payment stage (skipped or unknown agent). |

When execution fails, a charge that already happened keeps its settlement, proof and place in
`payments`, but no new direct payment is started. The step's quote stays reserved in `totalSpent`,
so a failure never frees budget for extra steps.

The run `outcome` is derived from execution statuses only: `completed` when every step succeeded,
`partial` when some did, and `failed` when none did (including runs where every step was skipped).
`stepCounts` holds `{ total, success, failed, skipped }`. `agentsUsed` still counts every step that
was not skipped, failed ones included.

`outcome` is separate from the run-history `status`, which is the lifecycle: `status: "completed"`
means orchestration finished, `status: "failed"` means it was aborted by an error. The `status`
filter of `GET /api/runs` uses the lifecycle. Runs saved before this field existed get an outcome
derived from their stored steps, or `null` if none were stored.

Failed output is not passed to later steps; they keep the last successful output. A caller of
`orchestrate()` can opt in with `failedOutputPolicy: 'include'` in the context, which adds a note
labelled `[FAILED STEP ...]`. The HTTP API always uses the default, `exclude`.

### Explicit dependency context (#147)

Each plan step carries a stable `stepId` (generated as `step-<index>` when omitted).

- `dependsOn` lists earlier step IDs whose outputs feed this step's context, in declared order.
  Unknown, forward, self, and cyclic references are rejected before execution with
  `PLAN_VALIDATION_FAILED` (HTTP 400). Omitting `dependsOn` keeps the previous sequential
  last-successful-output relay described above.
- Context assembly is deterministic (`src/agents/dependency-context.js`): each dependency output is
  rendered as a named section in declared order, deduplicated.
- **Size budget.** `CONTEXT_CHAR_BUDGET = 3000` characters per step. `CONTEXT_NOTICE_RESERVE = 240`
  characters (capped at 40% for smaller budgets) is reserved for an explicit notice. The remainder
  is shared evenly across the dependencies in declared order; unused share rolls forward to later
  sections.
- **Omitted / truncated signals.** Missing or over-budget outputs are listed as `omitted`, over-long
  outputs as `truncated`, and failures as `failed`. The assembled text ends with a
  `[dependency budget N chars: ...]` notice, and `agent_call`, `agent_response`, and `results[]`
  carry the structured `dependencyContext` metadata (`budget`, `used`, `dependsOn`, `included`,
  `omitted`, `truncated`, `failed`, `hasSignals`). When any signal is present, a
  `dependency_context_notice` SSE event is emitted.
- **Failure policy.** For explicitly declared dependencies, `onDependencyFailure` is `'skip'`
  (default) or `'continue'`, applied before any agent or payment call. `skip` records a skipped
  step (`dependency_skip` event) without charging. `continue` runs the step with an explicit
  placeholder for the failed dependency in the notice. Failed or skipped outputs are never
  included as context, so error text cannot leak into later steps. Execution stays sequential in
  this increment.

### Agent Catalog

The orchestrator hires from a fixed catalog defined in [`registry.js`](../src/agents/registry.js);
prices are set in [`pricing.config.js`](../src/pricing.config.js) and read by the registry through
[`pricing.lookup.js`](../src/pricing.lookup.js). The table shows the current configured values.

| Agent       | ID             | Price (USDC) | Model                          |
| ----------- | -------------- | ------------ | ------------------------------ |
| 🔬 Research | `research-bot` | 0.01         | Claude Haiku                   |
| 📝 Summary  | `summary-bot`  | 0.01         | Claude Haiku                   |
| 📊 Analysis | `analyst-bot`  | 0.05         | Claude Sonnet (Haiku fallback) |
| 💻 Code     | `code-bot`     | 0.03         | Claude Haiku                   |

### Output provenance: model and prompt (#153)

Each agent result carries a `provenance` object, persisted with the run (`GET /api/runs/:id` →
`results[].provenance`) and sent on the `agent_response` event. It records what actually produced
the output, never a registry label, and never credentials or prompt text.

| Field                     | Live (`source: "live"`)                                | Demo (`source: "demo"`)         |
| ------------------------- | ------------------------------------------------------ | ------------------------------- |
| `provider`                | `anthropic`                                            | `null`                          |
| `model`                   | Model the API reported in its response                 | `null` (no model was used)      |
| `requestedModel`          | Model id sent in the request                           | -                               |
| `intendedModel`           | -                                                      | Model that would have been used |
| `promptId`                | Agent template (`research`, `summary`, ...)            | -                               |
| `promptRevision`          | `sha256:` digest of the template; changes with wording | `null`                          |
| `promptDigest`            | `sha256:` digest of the exact rendered prompt          | `null`                          |
| `maxTokens`, `responseId` | Request limit and provider message id                  | -                               |
| `modelFallback`           | `{ primary, used, reason }` when the fallback answered | -                               |

`model` is always the model that responded, so after a fallback it is the fallback model. `model` +
`promptId` + `promptRevision` + `maxTokens` identify the evaluation configuration to match. Results
served by a remote x402 endpoint set `model` to `null` and keep the registry label as
`declaredModel`, because the remote model cannot be verified.

The offline evaluation set ([evaluation.md](evaluation.md)) reports the same `promptRevision`, so a
prompt change shows up as a different revision in the evaluation report.

### Idempotent submissions (#132)

`POST /api/orchestrate` (and `/api/orchestrate/execute`) accept an `Idempotency-Key` header (or
`X-Idempotency-Key`, or an `idempotencyKey` body field), at most 256 characters. The key is bound to
a fingerprint of the normalized request (task trimmed, budget), and the key-to-run mapping is stored
with the run history.

| Situation                                                | Result                                                                           |
| -------------------------------------------------------- | -------------------------------------------------------------------------------- |
| Same key, same task and budget (sequential or in flight) | Original run returned, `X-Idempotent-Replay: true`; no new agent or payment work |
| Same key, different task or budget                       | `409` `IDEMPOTENCY_KEY_CONFLICT`, with the original run id                       |
| Many matching requests at once                           | One run; the rest attach to it                                                   |
| After a restart                                          | Mappings are reloaded from the run-history file                                  |

**Retention.** A mapping lasts `IDEMPOTENCY_TTL_MS` (default 24 hours) from the run's creation, or
until the run is evicted from the bounded history (`RUN_HISTORY_MAX_RUNS`), whichever comes first.
After that the key is free again and may be reused, with the same or different parameters. Expired
mappings are dropped on lookup, on load and on every save. With `RUN_HISTORY_STORAGE=memory`
mappings last only until restart. A run interrupted by a restart is marked failed, and replaying its
key returns that failure until the mapping expires; use a new key to retry the work.

### Run history retention and active-run admission (#138)

Run history holds two different kinds of records, and they are bounded differently.

An **active run** (`status: running`) is execution state, not history. Retention never evicts one to
make room for a newer record: a run whose work is still in flight stays readable and completable.
The number of concurrently active runs is bounded at admission instead, by
`RUN_HISTORY_MAX_ACTIVE_RUNS` (default 50). Once that many are active, a new submission is rejected
with `503` `ACTIVE_RUN_CAPACITY_EXCEEDED` and a `Retry-After: 5` header, with `details` carrying
`limit` and `activeRuns`; nothing is dropped to accommodate it.

A **terminal run** (completed, failed or interrupted) is history. `RUN_HISTORY_MAX_RUNS`
(default 200) keeps the newest terminal runs and drops the oldest. The limit counts terminal runs
only, so a burst of long-running work can never push completed records out and can never be pushed
out itself.

A terminal run's **event list** is also bounded, by `RUN_HISTORY_MAX_TERMINAL_EVENTS` (default 500)
and `RUN_HISTORY_MAX_TERMINAL_EVENT_BYTES` (default 524288, 512 KiB of serialized UTF-8). Retention
walks newest to oldest and keeps the contiguous newest window that fits both bounds, so the retained
events are always the most recent ones rather than an arbitrary sample. When anything is dropped the
run is marked `eventsTruncated: true` (surfaced on `GET /api/runs/:id` and in run list summaries),
so a short `eventCount` is never mistaken for the run's full event history. Summary, `results`,
`output` and `txProofs` are never trimmed; only the event log is. Retention is applied when a run
goes terminal, before responding, and again on load and on every save, so a file written by an older
build is trimmed on the first read and persisted in the trimmed shape. The active-run counts
reported by `GET /api/status` include these three limits.

## Key Configuration

Driven by environment variables (see [`.env.example`](../.env.example) and
[`src/config.js`](../src/config.js)):

| Variable                                   | Purpose                                                                 |
| ------------------------------------------ | ----------------------------------------------------------------------- |
| `ANTHROPIC_API_KEY`                        | Enables live Claude calls; without it, demo fallbacks are used          |
| `ANTHROPIC_REQUEST_TIMEOUT_MS`             | Per-attempt deadline; a timed-out attempt is aborted before any retry   |
| `ANTHROPIC_MAX_RETRIES`                    | Only retry budget (SDK retries are off): attempts = `1 + this value`    |
| `ANTHROPIC_OVERALL_TIMEOUT_MS`             | Optional deadline across all attempts and retry delays (`0` = none)     |
| `SERVER_STELLAR_ADDRESS` / `_SECRET`       | Receives payments; presence enables the x402 paywall                    |
| `ORCHESTRATOR_STELLAR_ADDRESS` / `_SECRET` | Pays for agent calls (x402 + XLM fallback)                              |
| `NETWORK`                                  | Stellar network profile (default and only supported: `stellar:testnet`) |
| `FACILITATOR_URL`                          | x402 facilitator that verifies and settles payments                     |
| `STELLAR_RPC_URL` / `STELLAR_HORIZON_URL`  | Optional; must match the selected profile or startup fails              |
| `INTERNAL_BASE_URL`                        | Origin the orchestrator uses to reach `/api/premium/*`                  |

### Network Profile

[`src/stellar/network.js`](../src/stellar/network.js) is the single source of truth for the network
identifier, transaction passphrase, Horizon/RPC origins, explorer origin, and asset identity (USDC
issuer). [`src/config.js`](../src/config.js) resolves and validates that profile at startup and
exposes it as `config.networkProfile`; every wallet, payment, and explorer link then reads from it
instead of hard-coding testnet. `stellar:testnet` is supported. Unknown networks, and recognised but
disabled networks such as `stellar:pubnet`, fail at startup with a `NetworkConfigError`. Endpoint
overrides that point at a different network are rejected as mismatches. Friendbot is available only
on the testnet profile.

## Related

- [README](../README.md) — overview, quick start, and operational health checks
- [CONTRIBUTING.md](../CONTRIBUTING.md) — design decisions and how to add a new agent
- [ASSET_AMOUNTS.md](ASSET_AMOUNTS.md) — exact asset amounts, integer base units, and budget
  accounting contract
