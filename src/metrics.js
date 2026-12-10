/**
 * Operational Metrics Registry & Prometheus Text Exporter (Issue #181).
 *
 * Strictly enforces bounded label cardinality: prompts, run IDs, wallet
 * addresses, and transaction hashes are never used as metric labels.
 */

const PHASE_BUCKETS_MS = [10, 50, 100, 250, 500, 1000, 2500, 5000, 10000, 30000]

const ALLOWED_MODES = new Set(['live', 'demo'])
const ALLOWED_RUN_OUTCOMES = new Set(['completed', 'failed', 'rejected', 'aborted'])
const ALLOWED_PHASES = new Set(['queue_wait', 'planning', 'execution', 'total'])
const ALLOWED_PAYMENT_METHODS = new Set(['x402', 'stellar-xlm-direct', 'offline-demo-stub', 'none'])
const ALLOWED_PAYMENT_OUTCOMES = new Set(['confirmed', 'failed', 'unknown'])
const ALLOWED_PERSIST_OPS = new Set([
  'create',
  'append_event',
  'complete',
  'fail',
  'payment_attempt',
  'persist',
])

function boundLabel(value, allowedSet, fallback = 'other') {
  const normalized = String(value || '')
    .trim()
    .toLowerCase()
  return allowedSet.has(normalized) ? normalized : fallback
}

function labelKey(labels) {
  return Object.entries(labels)
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([k, v]) => `${k}="${String(v).replace(/\\/g, '\\\\').replace(/"/g, '\\"')}"`)
    .join(',')
}

export function createMetricsRegistry() {
  const runsAccepted = new Map() // key -> { labels, value }
  const runsTerminal = new Map() // key -> { labels, value }
  const paymentOutcomes = new Map() // key -> { labels, value }
  const persistenceErrors = new Map() // key -> { labels, value }
  const phaseDurations = new Map() // key -> { labels, buckets: number[], sum: number, count: number }

  function incCounter(map, labels, delta = 1) {
    const key = labelKey(labels)
    const entry = map.get(key)
    if (entry) {
      entry.value += delta
    } else {
      map.set(key, { labels, value: delta })
    }
  }

  function observeHistogram(map, labels, valueMs) {
    if (typeof valueMs !== 'number' || !Number.isFinite(valueMs) || valueMs < 0) return
    const key = labelKey(labels)
    let entry = map.get(key)
    if (!entry) {
      entry = {
        labels,
        buckets: new Array(PHASE_BUCKETS_MS.length).fill(0),
        sum: 0,
        count: 0,
      }
      map.set(key, entry)
    }
    entry.sum += valueMs
    entry.count += 1
    for (let i = 0; i < PHASE_BUCKETS_MS.length; i++) {
      if (valueMs <= PHASE_BUCKETS_MS[i]) {
        entry.buckets[i] += 1
      }
    }
  }

  return {
    recordRunAccepted(mode = 'demo') {
      incCounter(runsAccepted, { mode: boundLabel(mode, ALLOWED_MODES, 'demo') })
    },

    recordRunTerminal(mode = 'demo', outcome = 'completed') {
      incCounter(runsTerminal, {
        mode: boundLabel(mode, ALLOWED_MODES, 'demo'),
        outcome: boundLabel(outcome, ALLOWED_RUN_OUTCOMES, 'failed'),
      })
    },

    recordPhaseDuration(phase, mode = 'demo', durationMs) {
      observeHistogram(
        phaseDurations,
        {
          phase: boundLabel(phase, ALLOWED_PHASES, 'total'),
          mode: boundLabel(mode, ALLOWED_MODES, 'demo'),
        },
        durationMs
      )
    },

    recordPaymentOutcome(method, outcome, mode = 'demo') {
      incCounter(paymentOutcomes, {
        method: boundLabel(method, ALLOWED_PAYMENT_METHODS, 'none'),
        outcome: boundLabel(outcome, ALLOWED_PAYMENT_OUTCOMES, 'unknown'),
        mode: boundLabel(mode, ALLOWED_MODES, 'demo'),
      })
    },

    recordPersistenceError(operation = 'persist') {
      incCounter(persistenceErrors, {
        operation: boundLabel(operation, ALLOWED_PERSIST_OPS, 'persist'),
      })
    },

    getSnapshot(
      queueState = { activeCount: 0, queuedCount: 0, maxConcurrent: 0, queueCapacity: 0 }
    ) {
      return {
        runsAccepted: Array.from(runsAccepted.values()),
        runsTerminal: Array.from(runsTerminal.values()),
        paymentOutcomes: Array.from(paymentOutcomes.values()),
        persistenceErrors: Array.from(persistenceErrors.values()),
        phaseDurations: Array.from(phaseDurations.values()).map((h) => ({
          labels: h.labels,
          sum: h.sum,
          count: h.count,
          buckets: PHASE_BUCKETS_MS.map((le, idx) => ({ le, count: h.buckets[idx] })),
        })),
        queue: {
          active: queueState.activeCount ?? 0,
          queued: queueState.queuedCount ?? 0,
          maxConcurrent: queueState.maxConcurrent ?? 0,
          queueCapacity: queueState.queueCapacity ?? 0,
        },
      }
    },

    renderPrometheus(queueState = { activeCount: 0, queuedCount: 0 }) {
      const lines = []

      lines.push('# HELP stellarmind_runs_accepted_total Total orchestration runs accepted')
      lines.push('# TYPE stellarmind_runs_accepted_total counter')
      for (const { labels, value } of runsAccepted.values()) {
        lines.push(`stellarmind_runs_accepted_total{${labelKey(labels)}} ${value}`)
      }

      lines.push(
        '# HELP stellarmind_runs_terminal_total Total orchestration runs reaching a terminal outcome'
      )
      lines.push('# TYPE stellarmind_runs_terminal_total counter')
      for (const { labels, value } of runsTerminal.values()) {
        lines.push(`stellarmind_runs_terminal_total{${labelKey(labels)}} ${value}`)
      }

      lines.push('# HELP stellarmind_queue_active Currently active orchestration runs')
      lines.push('# TYPE stellarmind_queue_active gauge')
      lines.push(`stellarmind_queue_active ${queueState.activeCount ?? 0}`)

      lines.push(
        '# HELP stellarmind_queue_depth Currently queued orchestration runs waiting for admission'
      )
      lines.push('# TYPE stellarmind_queue_depth gauge')
      lines.push(`stellarmind_queue_depth ${queueState.queuedCount ?? 0}`)

      lines.push(
        '# HELP stellarmind_run_phase_duration_ms Latency histogram per run phase in milliseconds'
      )
      lines.push('# TYPE stellarmind_run_phase_duration_ms histogram')
      for (const entry of phaseDurations.values()) {
        const base = labelKey(entry.labels)
        for (let i = 0; i < PHASE_BUCKETS_MS.length; i++) {
          lines.push(
            `stellarmind_run_phase_duration_ms_bucket{${base},le="${PHASE_BUCKETS_MS[i]}"} ${entry.buckets[i]}`
          )
        }
        lines.push(`stellarmind_run_phase_duration_ms_bucket{${base},le="+Inf"} ${entry.count}`)
        lines.push(`stellarmind_run_phase_duration_ms_sum{${base}} ${entry.sum}`)
        lines.push(`stellarmind_run_phase_duration_ms_count{${base}} ${entry.count}`)
      }

      lines.push(
        '# HELP stellarmind_payment_outcomes_total Payment outcomes by method, outcome, and mode'
      )
      lines.push('# TYPE stellarmind_payment_outcomes_total counter')
      for (const { labels, value } of paymentOutcomes.values()) {
        lines.push(`stellarmind_payment_outcomes_total{${labelKey(labels)}} ${value}`)
      }

      lines.push(
        '# HELP stellarmind_persistence_errors_total Run history persistence errors by operation'
      )
      lines.push('# TYPE stellarmind_persistence_errors_total counter')
      for (const { labels, value } of persistenceErrors.values()) {
        lines.push(`stellarmind_persistence_errors_total{${labelKey(labels)}} ${value}`)
      }

      return `${lines.join('\n')}\n`
    },
  }
}
