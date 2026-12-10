import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { resolvePrepareAction, runPrepareHooks } from '../scripts/prepare-hooks.mjs'

// 1. Production image installs omit devDependencies / .git -> prepare skips cleanly
{
  const prodAction = resolvePrepareAction({
    cwd: '/app',
    env: { npm_config_omit: 'dev' },
    existsSync: () => false,
  })
  assert.equal(prodAction.run, false)
  assert.equal(prodAction.reason, 'dev_dependencies_omitted')

  const noGitAction = resolvePrepareAction({
    cwd: '/app',
    env: {},
    existsSync: (p) => !String(p).endsWith('.git'),
  })
  assert.equal(noGitAction.run, false)
  assert.equal(noGitAction.reason, 'missing_git_dir')

  const res = runPrepareHooks({
    cwd: '/app',
    env: { npm_config_omit: 'dev' },
    existsSync: () => false,
  })
  assert.equal(res.skipped, true)
  assert.equal(res.status, 0)
}

// 2. Contributor installs with .git and husky present invoke husky normally
{
  let invoked = false
  const res = runPrepareHooks({
    cwd: '/repo',
    env: {},
    existsSync: () => true,
    spawnSync: (bin) => {
      invoked = true
      assert.ok(String(bin).includes('husky'))
      return { status: 0 }
    },
  })
  assert.equal(invoked, true)
  assert.equal(res.skipped, false)
  assert.equal(res.status, 0)
}

// 3. Dockerfile uses npm ci --omit=dev with prepare-hooks.mjs copied before install
{
  const dockerfile = fs.readFileSync(path.resolve('Dockerfile'), 'utf8')
  assert.ok(dockerfile.includes('COPY scripts/prepare-hooks.mjs'))
  assert.ok(dockerfile.includes('npm ci --omit=dev'))
  assert.ok(!dockerfile.includes('--ignore-scripts'))
  assert.ok(!dockerfile.includes('COPY .git'))
}

console.log('All husky-docker-prepare tests passed!')
