import assert from 'node:assert/strict'
import { test } from 'node:test'
import { chooseUpdate, updateInstalledPlugins } from '../updater.js'

function bundle(name, extra = {}) {
  return {
    name,
    version: '1.0.0',
    installed: true,
    availability: 'profile',
    official: false,
    update: 'registry',
    enabled: true,
    rows: [],
    overrides: [],
    ...extra,
  }
}

function version(versionNumber, extra = {}) {
  return {
    version: versionNumber,
    tags: [],
    prerelease: versionNumber.includes('-'),
    bundle: true,
    ...extra,
  }
}

function success(name, to) {
  return {
    from: '1.0.0',
    to,
    step: 'install',
    result: { changed: true, application: 'applied', stage: 'install', target: name },
  }
}

function fakeManager(config) {
  const installed = new Map(config.bundles.map(item => [item.name, item.version]))
  const calls = []
  return {
    calls,
    installed,
    async listBundles(options) {
      const wanted = options?.names === undefined ? null : new Set(options.names)
      return config.bundles
        .filter(item => wanted === null || wanted.has(item.name))
        .map(item => ({ ...item, version: installed.get(item.name) ?? item.version }))
    },
    async listVersions(name, options, signal) {
      calls.push(['listVersions', name, Boolean(signal)])
      const answer = config.versions[name]
      if (typeof answer === 'function') return await answer(name, signal)
      return answer ?? { status: 'listed', installed: installed.get(name), versions: [] }
    },
    async updateBundle(name, to) {
      calls.push(['updateBundle', name, to])
      const answer = typeof config.update === 'function' ? await config.update(name, to) : success(name, to)
      if (answer?.step === 'install' && answer.result.application !== 'failed' && answer.result.application !== 'cancelled') {
        if (config.mutateInstalled !== false) installed.set(name, to)
      }
      return answer
    },
  }
}

test('prefers the latest tag, then the newest compatible stable release', () => {
  assert.equal(chooseUpdate([
    version('2.3.0-beta.1', { tags: ['next'] }),
    version('2.2.0'),
    version('2.1.0', { tags: ['latest'] }),
    version('2.0.0', { deprecated: 'broken' }),
    version('1.9.0', { incompatible: { name: 'x', version: '1.9.0', runtimeVersion: '0.4.0-rc.2', requirements: {} } }),
    version('1.8.0'),
  ]).version, '2.1.0')

  assert.equal(chooseUpdate([
    version('2.0.0-beta.1', { tags: ['next'] }),
    version('1.9.0'),
    version('1.8.0'),
  ]).version, '1.9.0')

  assert.equal(chooseUpdate([
    version('2.0.0-beta.1', { tags: ['latest'] }),
    version('1.9.0'),
  ]).version, '2.0.0-beta.1')

  assert.equal(chooseUpdate([version('2.0.0-beta.1'), version('1.9.0', { bundle: false })]), undefined)
})

test('upgrades eligible registry bundles and skips official, local, Git, self, and ineligible copies', async () => {
  const manager = fakeManager({
    bundles: [
      bundle('alpha', { version: '1.0.0' }),
      bundle('beta', { version: '2.0.0' }),
      bundle('gamma', { version: '3.0.0' }),
      bundle('git-only', { version: '4.0.0', update: 'git' }),
      bundle('official-one', { version: '5.0.0', official: true }),
      bundle('not-installed', { version: '6.0.0', installed: false }),
      bundle('dsh-auto-plugin-updater', { version: '7.0.0' }),
      bundle('local-one', { version: '8.0.0', update: undefined }),
    ],
    versions: {
      alpha: { status: 'listed', installed: '1.0.0', versions: [version('1.2.0-beta.1'), version('1.1.0', { tags: ['latest'] }), version('1.0.5')] },
      beta: { status: 'listed', installed: '2.0.0', versions: [] },
      gamma: { status: 'listed', installed: '3.0.0', versions: [version('3.1.0-beta.1'), version('3.0.1', { deprecated: 'bad' })] },
    },
  })
  const logs = []
  const summary = await updateInstalledPlugins(manager, { log: (level, message) => logs.push([level, message]) })

  assert.equal(summary.checked, 7)
  assert.deepEqual(summary.updated, [{ name: 'alpha', from: '1.0.0', to: '1.1.0', restartRequired: false }])
  assert.deepEqual(summary.upToDate, ['beta'])
  assert.deepEqual(summary.skipped, [
    { name: 'gamma', reason: 'no-eligible-version' },
    { name: 'git-only', reason: 'git' },
    { name: 'official-one', reason: 'official' },
    { name: 'dsh-auto-plugin-updater', reason: 'self' },
    { name: 'local-one', reason: 'not-registry' },
  ])
  assert.deepEqual(summary.failed, [])
  assert.deepEqual(manager.calls.filter(call => call[0] === 'updateBundle'), [['updateBundle', 'alpha', '1.1.0']])
  assert.equal(manager.installed.get('alpha'), '1.1.0')
  assert.ok(logs.some(([level, message]) => level === 'info' && message.includes('Updated alpha 1.0.0 -> 1.1.0')))
})

test('continues after a refused check and an update failure with rollback', async () => {
  const manager = fakeManager({
    bundles: [
      bundle('refused', { version: '1.0.0' }),
      bundle('failing', { version: '1.0.0' }),
      bundle('throwing', { version: '1.0.0' }),
      bundle('good', { version: '1.0.0' }),
    ],
    versions: {
      refused: { status: 'refused', problem: 'network', reason: 'registry timed out', attempts: [] },
      failing: { status: 'listed', installed: '1.0.0', versions: [version('1.1.0')] },
      throwing: { status: 'listed', installed: '1.0.0', versions: [version('1.1.0')] },
      good: { status: 'listed', installed: '1.0.0', versions: [version('1.1.0')] },
    },
    async update(name, to) {
      if (name === 'failing') {
        return {
          from: '1.0.0',
          to,
          step: 'install',
          result: {
            changed: false,
            application: 'failed',
            stage: 'install',
            target: name,
            error: { code: 'operation-error', diagnostic: 'pnpm failed to build' },
            packageResult: { exitCode: 1, output: 'line one\nline two\nerr', truncated: false, logPath: 'x' },
          },
          restore: { changed: true, application: 'applied', stage: 'install', target: name },
        }
      }
      if (name === 'throwing') throw new Error('network crashed')
      return success(name, to)
    },
  })
  const summary = await updateInstalledPlugins(manager)

  assert.deepEqual(summary.updated, [{ name: 'good', from: '1.0.0', to: '1.1.0', restartRequired: false }])
  assert.equal(summary.failed.length, 3)
  assert.deepEqual(summary.failed.map(item => [item.name, item.phase]), [
    ['refused', 'check'],
    ['failing', 'install'],
    ['throwing', 'exception'],
  ])
  assert.match(summary.failed[0].message, /network: registry timed out/)
  assert.match(summary.failed[1].message, /failed: operation-error: pnpm failed to build/)
  assert.match(summary.failed[1].message, /previous version restore: applied/)
  assert.match(summary.failed[2].message, /network crashed/)
  assert.equal(manager.installed.get('failing'), '1.0.0')
  assert.equal(manager.installed.get('good'), '1.1.0')
})

test('reports a failed restore and a disk version mismatch as failures and keeps going', async () => {
  const manager = fakeManager({
    bundles: [
      bundle('broken-restore', { version: '1.0.0' }),
      bundle('wrong-version', { version: '1.0.0' }),
      bundle('after', { version: '1.0.0' }),
    ],
    versions: {
      'broken-restore': { status: 'listed', installed: '1.0.0', versions: [version('1.1.0')] },
      'wrong-version': { status: 'listed', installed: '1.0.0', versions: [version('1.1.0')] },
      after: { status: 'listed', installed: '1.0.0', versions: [version('1.1.0')] },
    },
    async update(name, to) {
      if (name === 'broken-restore') {
        return {
          from: '1.0.0', to, step: 'install',
          result: { changed: false, application: 'failed', stage: 'install', target: name, error: { code: 'operation-error', diagnostic: 'install failed' } },
          restore: { changed: false, application: 'failed', stage: 'install', target: name, error: { code: 'operation-error', diagnostic: 'restore failed' } },
        }
      }
      return success(name, to)
    },
    mutateInstalled: true,
  })
  const originalUpdate = manager.updateBundle
  manager.updateBundle = async (name, to) => {
    const answer = await originalUpdate(name, to)
    if (name === 'wrong-version') manager.installed.set(name, '1.0.0')
    return answer
  }

  const summary = await updateInstalledPlugins(manager)
  assert.deepEqual(summary.failed.map(item => [item.name, item.phase]), [
    ['broken-restore', 'install'],
    ['wrong-version', 'verify'],
  ])
  assert.match(summary.failed[0].message, /previous version restore: failed \(operation-error\)/)
  assert.match(summary.failed[1].message, /expected version 1\.1\.0 on disk, found 1\.0\.0/)
  assert.deepEqual(summary.updated, [{ name: 'after', from: '1.0.0', to: '1.1.0', restartRequired: false }])
})

test('accepts restart-required updates and stops starting packages once aborted', async () => {
  const controller = new AbortController()
  const manager = fakeManager({
    bundles: [bundle('first', { version: '1.0.0' }), bundle('second', { version: '1.0.0' })],
    versions: {
      first: { status: 'listed', installed: '1.0.0', versions: [version('1.1.0')] },
      second: { status: 'listed', installed: '1.0.0', versions: [version('1.1.0')] },
    },
    async update(name, to) {
      const answer = success(name, to)
      answer.result.application = 'restart-required'
      controller.abort()
      return answer
    },
  })
  const summary = await updateInstalledPlugins(manager, {
    signal: controller.signal,
    isStopped: () => controller.signal.aborted,
  })
  assert.equal(summary.updated.length, 1)
  assert.equal(summary.updated[0].restartRequired, true)
  assert.deepEqual(summary.skipped, [])
  assert.deepEqual(manager.calls.filter(call => call[0] === 'updateBundle').map(call => call[1]), ['first'])
})

test('records a listBundles failure as a thrown error for the caller', async () => {
  await assert.rejects(
    updateInstalledPlugins({ async listBundles() { throw new Error('profile unreadable') } }),
    /profile unreadable/,
  )
})
