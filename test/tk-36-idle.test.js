// TK-36 (absorb A9): idle organization archives only unprotected, genuinely idle
// Sessions and re-validates at write time. The protection set is caller/Host
// facts only — the favorites store and the client undo batch left the feature.
import test from 'node:test'
import assert from 'node:assert/strict'

import { createService } from '../lib/archive-service.js'
import * as fx from './helpers.js'

test('TK-36: the protection set excludes current, protected, running and queued ids', async () => {
  const state = await fx.createFixture()
  try {
    const ids = ['session-current', 'session-protected', 'session-running', 'session-queued', 'session-idle']
    fx.addWorkspace(state, 'W1', ids)
    for (const id of ids) await fx.addSession(state, id)
    await fx.addSession(state, 'session-child', { origin: 'subagent', parent: 'session-running' })
    state.running.add('session-child')
    /* A resident archived Session with a queued (deferred) deletion. */
    await fx.addSession(state, 'session-queued', { archived: true, live: true })
    const service = createService({ homeDir: state.home, now: () => 2_000_000_000_000 })
    const ctx = fx.contextOf(state)
    const deferred = await service.deleteMany(ctx, ['session-queued'])
    assert.deepEqual(deferred.deferred, [{ id: 'session-queued', reason: 'resident' }])
    /* The fixture's titles are all "updated" at 1_700_000_100_000, far before the
     * fixed clock, so every unprotected id is idle by age. */
    const preview = await service.archiveIdle(ctx, {
      days: 30,
      currentId: 'session-current',
      protect: ['session-protected'],
      dryRun: true,
    })
    assert.equal(preview.ok, true)
    /* session-running is excluded by its running subagent child. */
    assert.deepEqual(preview.planned, ['session-idle'])
  } finally {
    await fx.destroyFixture(state)
  }
})

test('TK-36: commit archives through the registry and reports the done batch', async () => {
  const state = await fx.createFixture()
  try {
    fx.addWorkspace(state, 'W1', ['session-idle', 'session-fresh'])
    await fx.addSession(state, 'session-idle')
    await fx.addSession(state, 'session-fresh')
    const service = createService({ homeDir: state.home, now: () => 2_000_000_000_000 })
    const ctx = fx.contextOf(state)
    const outcome = await service.archiveIdle(ctx, { days: 30 })
    assert.equal(outcome.ok, true)
    assert.deepEqual(outcome.done.sort(), ['session-fresh', 'session-idle'])
    assert.deepEqual(state.archiveCalls.sort(), ['session-fresh', 'session-idle'])
    assert.equal(state.archived.has('session-idle'), true)
  } finally {
    await fx.destroyFixture(state)
  }
})

test('TK-36: write-time revalidation skips a Session that became running mid-run', async () => {
  const state = await fx.createFixture()
  try {
    fx.addWorkspace(state, 'W1', ['session-a', 'session-b'])
    await fx.addSession(state, 'session-a')
    await fx.addSession(state, 'session-b')
    const service = createService({ homeDir: state.home, now: () => 2_000_000_000_000 })
    const ctx = fx.contextOf(state)
    const preview = await service.archiveIdle(ctx, { days: 30, dryRun: true })
    assert.deepEqual(preview.planned.sort(), ['session-a', 'session-b'])
    /* The Session starts a Turn between the candidate pass and the write-time
     * pass of ONE commit: the second status read of session-a sees it running. */
    let reads = 0
    state.agentsOverride = {
      get: (id) => {
        if (id === 'session-a') {
          reads += 1
          if (reads >= 2) state.running.add('session-a')
        }
        return { status: state.running.has(id) ? 'running' : 'idle' }
      },
    }
    const outcome = await service.archiveIdle(ctx, { days: 30 })
    assert.deepEqual(outcome.done, ['session-b'])
    assert.deepEqual(outcome.skipped, [{ id: 'session-a', reason: 'protected' }])
    assert.equal(state.archived.has('session-a'), false)
  } finally {
    await fx.destroyFixture(state)
  }
})

test('TK-36: invalid day windows are refused; the activity gate excludes active ids', async () => {
  const state = await fx.createFixture()
  try {
    fx.addWorkspace(state, 'W1', ['session-a', 'session-b'])
    await fx.addSession(state, 'session-a')
    await fx.addSession(state, 'session-b')
    fx.setActive(state, 'session-b')
    const service = createService({ homeDir: state.home, now: () => 2_000_000_000_000 })
    const ctx = fx.contextOf(state)
    assert.deepEqual(await service.archiveIdle(ctx, { days: 0 }), { ok: false, error: 'invalid-days' })
    assert.deepEqual(await service.archiveIdle(ctx, { days: 1.5 }), { ok: false, error: 'invalid-days' })
    const preview = await service.archiveIdle(ctx, { days: 30, dryRun: true })
    assert.deepEqual(preview.planned, ['session-a'])
  } finally {
    await fx.destroyFixture(state)
  }
})

test('TK-36: the done batch unarchives cleanly again', async () => {
  const state = await fx.createFixture()
  try {
    fx.addWorkspace(state, 'W1', ['session-a', 'session-b'])
    await fx.addSession(state, 'session-a')
    await fx.addSession(state, 'session-b')
    const service = createService({ homeDir: state.home, now: () => 2_000_000_000_000 })
    const ctx = fx.contextOf(state)
    const outcome = await service.archiveIdle(ctx, { days: 30 })
    const undo = await service.unarchiveMany(ctx, outcome.done)
    assert.deepEqual(undo.done.sort(), ['session-a', 'session-b'])
    assert.equal(state.archived.size, 0)
  } finally {
    await fx.destroyFixture(state)
  }
})
