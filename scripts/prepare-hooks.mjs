/**
 * Lifecycle helper for npm `prepare` (#177).
 *
 * Installs Git hooks via Husky only in contributor checkouts (where `.git` and
 * the dev-only `husky` package are present). Production image builds using
 * `npm ci --omit=dev` do not copy `.git` or install devDependencies, so Husky
 * setup is skipped cleanly without disabling lifecycle scripts for runtime
 * dependencies.
 */
import fs from 'node:fs'
import path from 'node:path'
import { spawnSync } from 'node:child_process'
import { pathToFileURL } from 'node:url'

export function resolvePrepareAction({
  cwd = process.cwd(),
  env = process.env,
  existsSync = fs.existsSync,
} = {}) {
  if (env.HUSKY === '0') {
    return { run: false, reason: 'husky_disabled_by_env' }
  }
  const omit = String(env.npm_config_omit || '')
  if (omit.split(',').includes('dev') || env.npm_config_only === 'production') {
    return { run: false, reason: 'dev_dependencies_omitted' }
  }
  const gitDir = path.join(cwd, '.git')
  if (!existsSync(gitDir)) {
    return { run: false, reason: 'missing_git_dir' }
  }
  const binName = process.platform === 'win32' ? 'husky.cmd' : 'husky'
  const huskyBin = path.join(cwd, 'node_modules', '.bin', binName)
  const fallbackBin = path.join(cwd, 'node_modules', 'husky', 'bin.js')
  if (!existsSync(huskyBin) && !existsSync(fallbackBin)) {
    return { run: false, reason: 'husky_not_installed' }
  }
  return {
    run: true,
    bin: existsSync(huskyBin) ? huskyBin : process.execPath,
    args: existsSync(huskyBin) ? [] : [fallbackBin],
  }
}

export function runPrepareHooks(options = {}) {
  const action = resolvePrepareAction(options)
  if (!action.run) {
    return { skipped: true, reason: action.reason, status: 0 }
  }

  const spawnImpl = options.spawnSync || spawnSync
  const result = spawnImpl(action.bin, action.args, {
    cwd: options.cwd || process.cwd(),
    stdio: 'inherit',
    shell: process.platform === 'win32',
  })

  if (result.error) {
    throw result.error
  }
  if (typeof result.status === 'number' && result.status !== 0) {
    throw new Error(`husky failed with exit code ${result.status}`)
  }
  return { skipped: false, status: 0 }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    runPrepareHooks()
  } catch (err) {
    console.error(err instanceof Error ? err.message : String(err))
    process.exit(1)
  }
}
