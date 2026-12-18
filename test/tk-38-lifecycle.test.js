// TK-38 (absorb A12, experimental): a captured idle AgentHandle releases the
// resident Session before the delete — no force sweep, no written-back log.
// Uncaptured Sessions keep the existing force path, byte for byte.
import test from 'node:test'
import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import { join } from 'node:path'

import { createService } from '../lib/archive-service.js'
import { installLifecycle, lifecycleFor, releaseResident } from '../lib/lifecycle.js'
import { Config } from '../index.js'
import * as fx from './helpers.js'

async function tombstones(state) {
  try {
    return JSON.parse(await readFile(join(state.home, 'session-archive', 'tombstones.json'), 'utf8'))
  } catch {
    return {}
  }
}

test('TK-38: a captured idle resident Session is released and deleted with no force entry', async () => {
  const state = await fx.createFixture()
  try {
    fx.addWorkspace(state, 'W1', ['session-a'])
    await fx.addSession(state, 'session-a', { archived: true, live: true })
    const agents = fx.installAgentsService(state)
    const ctx = fx.contextOf(state)
    const uninstall = installLifecycle(ctx)
    await agents.create({ sessionId: 'session-a' })
    assert.notEqual(lifecycleFor(ctx, 'session-a'), null)

    const service = createService({ homeDir: state.home })
    const outcome = await service.deleteMany(ctx, ['session-a'], { force: true })
    assert.equal(outcome.deleted.length, 1)
    const row = outcome.deleted[0]
    assert.equal(row.complete, true)
    assert.equal(row.resident, false)
    assert.equal(row.released, true)
    /* Truly gone: the store no longer serves it, and no sweep entry remains. */
    assert.equal(ctx.sessions.get('session-a'), undefined)
    const queued = await tombstones(state)
    assert.deepEqual(Object.keys(queued.entries ?? queued), [])
    uninstall()
  } finally {
    await fx.destroyFixture(state)
  }
})

test('TK-38: an unforced delete of a captured idle resident also completes now', async () => {
  const state = await fx.createFixture()
  try {
    fx.addWorkspace(state, 'W1', ['session-a'])
    await fx.addSession(state, 'session-a', { archived: true, live: true })
    const agents = fx.installAgentsService(state)
    const ctx = fx.contextOf(state)
    const uninstall = installLifecycle(ctx)
    await agents.create({ sessionId: 'session-a' })
    const service = createService({ homeDir: state.home })
    const outcome = await service.deleteMany(ctx, ['session-a'])
    assert.deepEqual(outcome.deferred, [])
    assert.equal(outcome.deleted[0].complete, true)
    assert.equal(outcome.deleted[0].released, true)
    uninstall()
  } finally {
    await fx.destroyFixture(state)
  }
})

test('TK-38: a running captured agent is refused, never disposed', async () => {
  const state = await fx.createFixture()
  try {
    fx.addWorkspace(state, 'W1', ['session-a'])
    await fx.addSession(state, 'session-a', { archived: true, live: true })
    const agents = fx.installAgentsService(state)
    const ctx = fx.contextOf(state)
    const uninstall = installLifecycle(ctx)
    await agents.create({ sessionId: 'session-a' })
    state.agentRegistry.get('session-a').status = 'running'
    const service = createService({ homeDir: state.home })
    const outcome = await service.deleteMany(ctx, ['session-a'], { force: true })
    assert.deepEqual(outcome.failed, [{ id: 'session-a', error: 'running' }])
    assert.equal(state.live.has('session-a'), true)
    uninstall()
  } finally {
    await fx.destroyFixture(state)
  }
})

test('TK-38: uncaptured residents keep the force-sweep path unchanged', async () => {
  const state = await fx.createFixture()
  try {
    fx.addWorkspace(state, 'W1', ['session-a'])
    await fx.addSession(state, 'session-a', { archived: true, live: true })
    fx.installAgentsService(state)
    const ctx = fx.contextOf(state)
    /* No installLifecycle: the handle is never captured. */
    await ctx.get('agents').create({ sessionId: 'session-a' })
    const service = createService({ homeDir: state.home })
    const outcome = await service.deleteMany(ctx, ['session-a'], { force: true })
    const row = outcome.deleted[0]
    assert.equal(row.complete, true)
    assert.equal(row.resident, true)
    assert.equal(row.released, false)
    const queued = await tombstones(state)
    const entries = queued.entries ?? queued
    assert.equal(entries['session-a'].force, true)
  } finally {
    await fx.destroyFixture(state)
  }
})

test('TK-38: a failed dispose falls back to the force path', async () => {
  const state = await fx.createFixture()
  try {
    fx.addWorkspace(state, 'W1', ['session-a'])
    await fx.addSession(state, 'session-a', { archived: true, live: true })
    const agents = fx.installAgentsService(state)
    const ctx = fx.contextOf(state)
    const uninstall = installLifecycle(ctx)
    await agents.create({ sessionId: 'session-a' })
    state.disposeFailures.add('session-a')
    const service = createService({ homeDir: state.home })
    const outcome = await service.deleteMany(ctx, ['session-a'], { force: true })
    const row = outcome.deleted[0]
    assert.equal(row.complete, true)
    assert.equal(row.resident, true)
    assert.equal(row.released, false)
    uninstall()
  } finally {
    await fx.destroyFixture(state)
  }
})

test('TK-38: uninstall restores the original methods and guards', async () => {
  const state = await fx.createFixture()
  try {
    fx.addWorkspace(state, 'W1', ['session-a'])
    await fx.addSession(state, 'session-a', { archived: true, live: true })
    const agents = fx.installAgentsService(state)
    const originalCreate = agents.create
    const ctx = fx.contextOf(state)
    const uninstall = installLifecycle(ctx)
    assert.notEqual(agents.create, originalCreate)
    await agents.create({ sessionId: 'session-a' })
    const agent = state.agentRegistry.get('session-a')
    const guardedSend = agent.send
    uninstall()
    assert.equal(agents.create, originalCreate)
    assert.notEqual(agent.send, guardedSend)
    /* After uninstall the capture is gone: release is a no-op refusal. */
    assert.deepEqual(await releaseResident(ctx, 'session-a'), { released: false, reason: 'not-captured' })
  } finally {
    await fx.destroyFixture(state)
  }
})

test('TK-38: a stale agent reference cannot drive a released Session', async () => {
  const state = await fx.createFixture()
  try {
    fx.addWorkspace(state, 'W1', ['session-a'])
    await fx.addSession(state, 'session-a', { archived: true, live: true })
    const agents = fx.installAgentsService(state)
    const ctx = fx.contextOf(state)
    const uninstall = installLifecycle(ctx)
    await agents.create({ sessionId: 'session-a' })
    const stale = state.agentRegistry.get('session-a')
    const service = createService({ homeDir: state.home })
    await service.deleteMany(ctx, ['session-a'], { force: true })
    await assert.rejects(async () => stale.send(), (error) => error.code === 'agent-released')
    assert.deepEqual(state.agentSends, [])
    uninstall()
  } finally {
    await fx.destroyFixture(state)
  }
})

test('TK-38: the capture switch is a validated boolean, default off', () => {
  const validate = (value) => Config['~standard'].validate(value)
  assert.deepEqual(validate(undefined), { value: {} })
  assert.deepEqual(validate({ captureAgentHandles: true }), { value: { captureAgentHandles: true } })
  assert.deepEqual(validate({ captureAgentHandles: false }), { value: { captureAgentHandles: false } })
  assert.equal(Array.isArray(validate({ captureAgentHandles: 'yes' }).issues), true)
  /* The remote-peer knob keeps its 0.4.0 behaviour. */
  assert.deepEqual(validate({ allowRemotePeers: true }), { value: { allowRemotePeers: true } })
})
