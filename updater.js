const SELF_PACKAGE = 'dsh-auto-plugin-updater'
const MAX_MESSAGE_LENGTH = 600

function bounded(text, limit = MAX_MESSAGE_LENGTH) {
  const singleLine = String(text).replace(/\x1b\[[0-9;]*[A-Za-z]/g, '').replace(/\s+/g, ' ').trim()
  return singleLine.length > limit ? `${singleLine.slice(0, limit - 1)}…` : singleLine
}

function isEligible(version) {
  return version.bundle === true
    && version.incompatible === undefined
    && version.deprecated === undefined
}

/**
 * Pick what an unattended update may install: the newest compatible, non-deprecated
 * release carrying the `latest` tag; without one, the newest compatible stable release.
 * Prereleases are only taken when their own package tags them `latest`.
 */
export function chooseUpdate(versions) {
  const eligible = versions.filter(isEligible)
  return eligible.find(version => version.tags?.includes('latest'))
    ?? eligible.find(version => version.prerelease === false)
}

function describeFailure(outcome) {
  if (outcome === undefined || outcome === null) return 'the plugin manager returned no update result'
  const result = outcome.result
  const parts = []
  if (result?.application !== undefined) parts.push(result.application)
  if (result?.error?.code !== undefined) parts.push(result.error.code)
  if (result?.error?.diagnostic !== undefined) parts.push(bounded(result.error.diagnostic, 300))
  const outputTail = result?.packageResult?.output?.trim().split(/\r?\n/).slice(-4).join(' | ')
  if (outputTail) parts.push(bounded(outputTail, 240))
  if (outcome.restore !== undefined) {
    const restore = outcome.restore
    parts.push(`previous version restore: ${restore.application}${restore.error?.code ? ` (${restore.error.code})` : ''}`)
  }
  return bounded(parts.join(': ') || `update stopped at step ${outcome.step ?? 'unknown'}`)
}

/**
 * Check every installed profile bundle and sequentially upgrade the eligible registry copies.
 * One package's failure never prevents later packages from being checked.
 *
 * @param manager the Host `pluginManager` service
 * @param options.log receives (level, message); level is 'info' or 'warn'
 * @param options.signal aborts in-flight version checks and stops new packages
 * @param options.isStopped checked between packages
 */
export async function updateInstalledPlugins(manager, options = {}) {
  const { log = () => {}, isStopped = () => false, signal } = options
  const summary = { checked: 0, updated: [], upToDate: [], skipped: [], failed: [] }

  const bundles = await manager.listBundles()
  const installed = bundles.filter(bundle => bundle.installed && bundle.availability === 'profile')
  summary.checked = installed.length
  log('info', `Found ${installed.length} installed profile bundles`)

  for (const bundle of installed) {
    if (isStopped()) break
    const name = bundle.name

    if (name === SELF_PACKAGE) {
      summary.skipped.push({ name, reason: 'self' })
      continue
    }
    if (bundle.official) {
      summary.skipped.push({ name, reason: 'official' })
      continue
    }
    if (bundle.update === 'git') {
      summary.skipped.push({ name, reason: 'git' })
      log('info', `Skipped ${name}: Git copies have no automatic version target`)
      continue
    }
    if (bundle.update !== 'registry') {
      summary.skipped.push({ name, reason: 'not-registry' })
      continue
    }

    const from = bundle.version
    try {
      const listed = await manager.listVersions(name, undefined, signal)
      if (listed.status !== 'listed') {
        const message = bounded(`${listed.problem}: ${listed.reason}`)
        summary.failed.push({ name, phase: 'check', from, message })
        log('warn', `Could not check ${name}: ${message}`)
        continue
      }
      if (listed.versions.length === 0) {
        summary.upToDate.push(name)
        log('info', `${name} ${from} is up to date`)
        continue
      }

      const target = chooseUpdate(listed.versions)
      if (target === undefined) {
        summary.skipped.push({ name, reason: 'no-eligible-version' })
        log('info', `Skipped ${name}: newer versions are prerelease, deprecated, incompatible, or not bundles`)
        continue
      }
      if (isStopped()) {
        summary.skipped.push({ name, reason: 'stopped' })
        break
      }

      log('info', `Updating ${name} ${from} -> ${target.version}`)
      const outcome = await manager.updateBundle(name, target.version)
      const result = outcome?.result
      const succeeded = outcome?.step === 'install'
        && result !== undefined
        && result.application !== 'failed'
        && result.application !== 'cancelled'
      if (!succeeded) {
        const message = describeFailure(outcome)
        summary.failed.push({ name, phase: outcome?.step ?? 'install', from, to: target.version, message })
        log('warn', `Update failed for ${name} ${from} -> ${target.version}: ${message}`)
        continue
      }

      const [after] = await manager.listBundles({ names: [name] })
      if (after?.version !== target.version) {
        const message = `expected version ${target.version} on disk, found ${after?.version ?? 'no installed package'}`
        summary.failed.push({ name, phase: 'verify', from, to: target.version, message })
        log('warn', `Update verification failed for ${name}: ${message}`)
        continue
      }

      const restartRequired = result.application === 'restart-required'
      summary.updated.push({ name, from, to: target.version, restartRequired })
      log('info', `Updated ${name} ${from} -> ${target.version}${restartRequired ? ' (restart required)' : ''}`)
    } catch (error) {
      if (isStopped()) break
      const message = bounded(error?.message ?? String(error))
      summary.failed.push({ name, phase: 'exception', from, message })
      log('warn', `Update error for ${name}: ${message}`)
    }
  }

  return summary
}
