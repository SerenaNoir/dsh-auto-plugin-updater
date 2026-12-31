import assert from 'node:assert/strict'
import { test } from 'node:test'
import { apply } from '../index.js'

const STATE_KEY = Symbol.for('dsh-auto-plugin-updater.startup-pass.v2')

async function flush() {
  for (let index = 0; index < 20; index += 1) await Promise.resolve()
}

function fakeContext(manager) {
  const disposers = []
  return {
    disposers,
    pluginManager: manager,
    logger: { info() {}, warn() {} },
    get() {
      return undefined
    },
    effect(callback) {
      const dispose = callback()
      disposers.push(dispose)
      return dispose
    },
  }
}

test('waits 15 seconds, runs one pass, and never runs again in the same process', async (t) => {
  delete globalThis[STATE_KEY]
  t.after(() => delete globalThis[STATE_KEY])
  t.mock.timers.enable({ apis: ['setTimeout'] })

  let listCalls = 0
  const manager = {
    async listBundles() {
      listCalls += 1
      return []
    },
  }
  const ctx = fakeContext(manager)
  apply(ctx)
  assert.equal(ctx.disposers.length, 1)

  t.mock.timers.tick(14_999)
  await flush()
  assert.equal(listCalls, 0)

  t.mock.timers.tick(1)
  await flush()
  assert.equal(listCalls, 1)
  assert.equal(globalThis[STATE_KEY].status, 'done')

  apply(fakeContext(manager))
  t.mock.timers.tick(15_000)
  await flush()
  assert.equal(listCalls, 1)
})

test('disposing before the delay cancels the pass, and a later apply reschedules it', async (t) => {
  delete globalThis[STATE_KEY]
  t.after(() => delete globalThis[STATE_KEY])
  t.mock.timers.enable({ apis: ['setTimeout'] })

  let listCalls = 0
  const manager = {
    async listBundles() {
      listCalls += 1
      return []
    },
  }
  const first = fakeContext(manager)
  apply(first)
  first.disposers[0]()
  t.mock.timers.tick(15_000)
  await flush()
  assert.equal(listCalls, 0)

  const second = fakeContext(manager)
  apply(second)
  t.mock.timers.tick(15_000)
  await flush()
  assert.equal(listCalls, 1)
})
