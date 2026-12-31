import { updateInstalledPlugins } from './updater.js'
import { renameSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

// Let DSH finish starting its own plugins and UI before touching the profile.
const STARTUP_DELAY_MS = 15_000
// Shared across module reloads so HMR or a plugin-row restart cannot run the pass twice in one process.
const STATE_KEY = Symbol.for('dsh-auto-plugin-updater.startup-pass.v2')
const REPORT_PATH = join(dirname(fileURLToPath(import.meta.url)), 'last-run.json')

export const inject = ['pluginManager']

function formatSummary(summary) {
  return [
    `checked ${summary.checked}`,
    `updated ${summary.updated.length}`,
    `up to date ${summary.upToDate.length}`,
    `skipped ${summary.skipped.length}`,
    `failed ${summary.failed.length}`,
  ].join(', ')
}

function writeReport(report) {
  try {
    const temporary = `${REPORT_PATH}.tmp`
    writeFileSync(temporary, `${JSON.stringify(report, null, 2)}\n`, 'utf8')
    renameSync(temporary, REPORT_PATH)
  } catch {
    // The report is a convenience; a read-only package directory must not fail the update pass.
  }
}

export function apply(ctx) {
  const previous = globalThis[STATE_KEY]
  if (previous?.status === 'running' || previous?.status === 'done') return
  if (previous?.timer !== undefined) clearTimeout(previous.timer)

  const state = { status: 'scheduled', timer: undefined, controller: undefined }
  globalThis[STATE_KEY] = state

  const log = (level, message) => {
    const text = `[auto-plugin-updater] ${message}`
    const logger = ctx.logger
    const write = logger?.[level]
    if (typeof write === 'function') write.call(logger, text)
    else if (level === 'warn' || level === 'error') console.error(text)
    else console.log(text)
  }

  ctx.effect(() => {
    state.timer = setTimeout(() => {
      if (state.status !== 'scheduled') return
      state.status = 'running'
      const start = () => {
        const controller = new AbortController()
        state.controller = controller
        const startedAt = new Date().toISOString()
        log('info', 'Starting the once-per-startup plugin update pass')
        void updateInstalledPlugins(ctx.pluginManager, {
          signal: controller.signal,
          isStopped: () => controller.signal.aborted,
          log,
        }).then((summary) => {
          writeReport({ startedAt, finishedAt: new Date().toISOString(), summary })
          log(summary.failed.length > 0 ? 'warn' : 'info', `Finished: ${formatSummary(summary)}`)
        }, (error) => {
          writeReport({ startedAt, finishedAt: new Date().toISOString(), error: error?.message ?? String(error) })
          log('warn', `Update pass could not run: ${error?.message ?? String(error)}`)
        }).finally(() => {
          state.status = 'done'
        })
      }
      // A timer created while DSH applies this plugin inherits the HMR transaction's async context.
      // Profile mutations reject inside that stale context, so leave it before calling pluginManager.
      const executing = typeof ctx.get === 'function' ? ctx.get('hmr')?.executing : undefined
      if (typeof executing?.exit === 'function' && executing.getStore?.() === true) {
        executing.exit(start)
      } else {
        start()
      }
    }, STARTUP_DELAY_MS)
    state.timer.unref?.()
    return () => {
      if (state.status === 'scheduled') {
        clearTimeout(state.timer)
        state.status = 'aborted'
      } else if (state.status === 'running') {
        state.controller?.abort()
      }
    }
  }, 'auto-plugin-updater: one startup update pass')
}
