/**
 * Graceful Shutdown Coordinator (Issue #180).
 *
 * Sequences server teardown:
 * 1. Flip readiness to not-ready (`/readyz` -> 503) and refuse new orchestration work.
 * 2. Stop accepting new HTTP connections while allowing accepted runs to finish
 *    up to `drainTimeoutMs`.
 * 3. Record any still-running runs after deadline as interrupted (preserving
 *    pending/unknown payment attempts for restart reconciliation).
 * 4. Flush pending run-history writes and close SSE streams without hanging.
 */

export function createShutdownCoordinator({
  server = null,
  beginDrain = () => {},
  getActiveExecutions = () => new Map(),
  runHistoryStore = null,
  closeApp = () => {},
  drainTimeoutMs = 10000,
  onComplete = null,
} = {}) {
  let draining = false
  let activeShutdownPromise = null

  async function shutdown(signal = 'SIGTERM') {
    if (activeShutdownPromise) {
      return activeShutdownPromise
    }

    draining = true
    const startedAt = Date.now()

    activeShutdownPromise = (async () => {
      // 1. Stop readiness and refuse new submissions immediately
      beginDrain()

      // 2. Stop accepting new TCP connections (keep existing requests open to finish)
      const serverClosePromise =
        server && typeof server.close === 'function'
          ? new Promise((resolve) => {
              server.close(() => resolve())
            })
          : Promise.resolve()

      // 3. Drain active orchestration runs up to configured deadline
      const activeMap = getActiveExecutions()
      const activeEntries = Array.from(activeMap.entries())
      let timedOut = false

      if (activeEntries.length > 0) {
        let timer = null
        const allActive = Promise.allSettled(activeEntries.map(([, p]) => p))
        const timeoutPromise = new Promise((resolve) => {
          timer = setTimeout(
            () => {
              timedOut = true
              resolve('timeout')
            },
            Math.max(10, drainTimeoutMs)
          )
        })

        await Promise.race([allActive, timeoutPromise])
        if (timer) clearTimeout(timer)
      }

      // 4. Mark any runs that exceeded the deadline as interrupted
      const remainingRunIds = Array.from(getActiveExecutions().keys())
      if (remainingRunIds.length > 0 && runHistoryStore) {
        if (typeof runHistoryStore.recoverInterruptedRuns === 'function') {
          await runHistoryStore.recoverInterruptedRuns().catch(() => [])
        }
      }

      // 5. Flush queued persistence writes before tearing down streams
      if (runHistoryStore && typeof runHistoryStore.flush === 'function') {
        await runHistoryStore.flush().catch(() => {})
      }

      // 6. Close open SSE connections and finish closing HTTP server
      closeApp()
      if (server && typeof server.closeAllConnections === 'function') {
        server.closeAllConnections()
      }
      await serverClosePromise

      const summary = {
        signal,
        drainedCleanly: !timedOut && remainingRunIds.length === 0,
        timedOut,
        remainingRunIds,
        durationMs: Date.now() - startedAt,
      }
      onComplete?.(summary)
      return summary
    })()

    return activeShutdownPromise
  }

  return {
    shutdown,
    isDraining: () => draining,
  }
}

export function installSignalHandlers(coordinator, exitFn = (code) => process.exit(code)) {
  let handling = false
  const onSignal = (signal) => {
    if (handling) return
    handling = true
    coordinator
      .shutdown(signal)
      .then(() => exitFn(0))
      .catch(() => exitFn(1))
  }

  process.on('SIGTERM', () => onSignal('SIGTERM'))
  process.on('SIGINT', () => onSignal('SIGINT'))
  return onSignal
}
