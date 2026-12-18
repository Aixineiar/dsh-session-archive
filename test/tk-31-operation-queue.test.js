// TK-31 (absorb A4): the plugin's artifact removal shares the registry's serial
// write queue, so a host archive write cannot observe a half-deleted Session.
// Bookkeeping stays outside the slot because the registry's public methods
// enqueue themselves — wrapping them too would wait on their own tail.
import test from 'node:test'
import assert from 'node:assert/strict'
import * as fs from 'node:fs/promises'

import { createService } from '../lib/archive-service.js'
import * as fx from './helpers.js'

async function exists(path) {
  try {
    await fs.stat(path)
    return true
  } catch {
    return false
  }
}

const tick = () => new Promise((resolve) => setTimeout(resolve, 5))

test('TK-31: artifact removal waits behind a host write holding the queue', async () => {
  const state = await fx.createFixture()
  try {
    fx.addWorkspace(state, 'W1', ['session-a'])
    await fx.addSession(state, 'session-a', { archived: true })
    const log = fx.logPath(state, 'session-a')
    const { enqueue } = fx.installOperationQueue(state)
    const ctx = fx.contextOf(state)

    let releaseHost
    const hostHolding = new Promise((resolve) => { releaseHost = resolve })
    let hostStarted = false
    const hostOp = enqueue(async () => {
      hostStarted = true
      await hostHolding
    })

    const service = createService({ homeDir: state.home })
    const deleting = service.deleteMany(ctx, ['session-a'])
    await tick()
    /* The host write holds the tail, so the plugin's files must still be there. */
    assert.equal(hostStarted, true)
    assert.equal(await exists(log), true)

    releaseHost()
    await hostOp
    const outcome = await deleting
    assert.equal(outcome.deleted.length, 1)
    assert.equal(outcome.deleted[0].complete, true)
    assert.equal(await exists(log), false)
  } finally {
    await fx.destroyFixture(state)
  }
})

test('TK-31: self-enqueuing registry methods do not deadlock the delete', async () => {
  const state = await fx.createFixture()
  try {
    fx.addWorkspace(state, 'W1', ['session-a'])
    await fx.addSession(state, 'session-a', { archived: true, pinned: false })
    fx.installOperationQueue(state)
    const ctx = fx.contextOf(state)
    const queue = state.operationQueue
    /* Model the real registry: public writes enqueue themselves on the same tail. */
    ctx.workspaceRegistry.unarchiveSession = (id) => queue(async () => {
      state.unarchiveCalls.push(id)
      state.archived.delete(id)
    })
    ctx.workspaceRegistry.unpinSession = (id) => queue(async () => {
      state.unpinCalls.push(id)
      state.pinned.delete(id)
    })

    const service = createService({ homeDir: state.home })
    const outcome = await service.deleteMany(ctx, ['session-a'])
    assert.equal(outcome.deleted.length, 1)
    assert.equal(outcome.deleted[0].complete, true)
    assert.equal(state.archived.has('session-a'), false)
  } finally {
    await fx.destroyFixture(state)
  }
})

test('TK-31: a cascade completes through the queue without re-entrant deadlock', async () => {
  const state = await fx.createFixture()
  try {
    fx.addWorkspace(state, 'W1', ['p'])
    await fx.addSession(state, 'p', { archived: true })
    await fx.addSession(state, 'c', { origin: 'subagent', parent: 'p' })
    fx.installOperationQueue(state)
    const service = createService({ homeDir: state.home })
    const outcome = await service.deleteMany(fx.contextOf(state), ['p'], { cascade: true })
    assert.equal(outcome.failed.length, 0)
    assert.equal(outcome.deleted.length, 2)
    assert.equal(await exists(fx.logPath(state, 'c')), false)
    assert.equal(await exists(fx.logPath(state, 'p')), false)
  } finally {
    await fx.destroyFixture(state)
  }
})
