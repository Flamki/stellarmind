#!/usr/bin/env node
import path from 'node:path'
import { pathToFileURL } from 'node:url'
import { config } from '../src/config.js'
import {
  createHistoryBackup,
  restoreHistoryBackup,
  verifyHistoryBackup,
} from '../src/storage/run-history-backup.js'

export function parseBackupCliArgs(argv) {
  const [command, ...rest] = argv
  const opts = {
    command,
    source: config.runHistoryFile,
    target: config.runHistoryFile,
    backup: '',
    overwrite: false,
    help: argv.includes('--help') || argv.includes('-h'),
  }
  for (let i = 0; i < rest.length; i++) {
    const arg = rest[i]
    if (arg === '--overwrite') opts.overwrite = true
    else if (arg === '--source') opts.source = path.resolve(rest[++i])
    else if (arg === '--target') opts.target = path.resolve(rest[++i])
    else if (arg === '--backup') opts.backup = path.resolve(rest[++i])
    else throw new Error(`Unknown option: ${arg}`)
  }
  return opts
}

async function main() {
  const opts = parseBackupCliArgs(process.argv.slice(2))
  if (opts.help || !['backup', 'verify', 'restore'].includes(opts.command)) {
    console.log(
      'Usage: node scripts/run-history-backup.mjs <backup|verify|restore> --backup FILE [--source FILE] [--target FILE] [--overwrite]'
    )
    process.exit(opts.help ? 0 : 1)
  }

  if (opts.command === 'backup') {
    const result = await createHistoryBackup({ sourceFile: opts.source, backupFile: opts.backup })
    console.log(JSON.stringify({ ok: true, action: 'backup', ...result }))
  } else if (opts.command === 'verify') {
    const result = await verifyHistoryBackup(opts.backup)
    console.log(
      JSON.stringify({
        ok: true,
        action: 'verify',
        schemaVersion: result.schemaVersion,
        runCount: result.runCount,
        paymentProofCount: result.paymentProofCount,
        sha256: result.sha256,
      })
    )
  } else {
    const result = await restoreHistoryBackup({
      backupFile: opts.backup,
      targetFile: opts.target,
      overwrite: opts.overwrite,
    })
    console.log(JSON.stringify({ ok: true, action: 'restore', ...result }))
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch((err) => {
    console.error(err instanceof Error ? err.message : String(err))
    process.exit(1)
  })
}
