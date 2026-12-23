/**
 * Offline demo dashboard entry point (issue #155).
 *
 * Run: npm run demo:offline
 * Optional: PORT=3100 npm run demo:offline
 *
 * Starts the complete dashboard with deterministic fixtures and synthetic
 * payment receipts. No external requests are made.
 */
import { fileURLToPath } from 'node:url'
import path from 'node:path'

const isMainModule =
  process.argv[1] && fileURLToPath(import.meta.url) === path.resolve(process.argv[1])

if (isMainModule) {
  // Set the opt-in flag before any module loads config.js, so no live x402 or
  // wallet client is created even if a local .env has credentials.
  process.env.DEMO_MODE = 'offline'
  process.env.OFFLINE_DEMO = '1'
  const { createOfflineApp } = await import('./index.js')
  const { OFFLINE_RECEIPT_LABEL } = await import('./fixtures.js')

  const { app, close } = createOfflineApp()
  const port = Number.parseInt(process.env.PORT, 10) || 3100
  const server = app.listen(port, '0.0.0.0', () => {
    console.log(`
╔══════════════════════════════════════════════════╗
║       🧠 StellarMind — OFFLINE DEMO MODE          ║
║       Deterministic fixtures, no external APIs    ║
╠══════════════════════════════════════════════════╣
║  Dashboard:  http://localhost:${String(port).padEnd(5)}            ║
║  Status:     http://localhost:${String(port).padEnd(5)}/api/status  ║
╠══════════════════════════════════════════════════╣
║  Offline mode: ON (no external requests)          ║
║  Payments:     Synthetic receipts only            ║
║  Network:      none (no live transaction submits) ║
║  Claude AI:    deterministic fixtures             ║
╚══════════════════════════════════════════════════╝
  ${OFFLINE_RECEIPT_LABEL}
  `)
  })

  const shutdown = () => {
    server.close()
    close()
    process.exit(0)
  }
  process.once('SIGTERM', shutdown)
  process.once('SIGINT', shutdown)
}

export {}
