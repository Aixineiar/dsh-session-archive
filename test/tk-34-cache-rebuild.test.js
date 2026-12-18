// TK-34 (absorb A8): missing list-cache rows are diagnosed header-only and
// rebuilt by folding the stored log through the 0.3.0 State Map into the official
// cache record; a confirmed-missing source is suppressed per persistence instance,
// and a refused or unconfirmed write is never reported as a rebuild.
import test from 'node:test'
import assert from 'node:assert/strict'

import { createService } from '../lib/archive-service.js'
import { cacheIdentityOf } from '../lib/cache-rebuild.js'
import * as fx from './helpers.js'

const EVENTS = [
  { type: 'user/message', seq: 0, data: { message: { role: 'user', content: 'hello cache' } } },
  { type: 'assistant/message', seq: 1, data: { message: { role: 'assistant', content: 'hi' } } },
]

test('TK-34: diagnose lists cold Sessions without a usable row and excludes the protected kinds', async () => {
  const state = await fx.createFixture()
  try {
    fx.addWorkspace(state, 'W1', ['session-a', 'session-b', 'session-c', 'session-d', 'session-e'])
    await fx.addSession(state, 'session-a')
    await fx.addSession(state, 'session-b')
    await fx.addSession(state, 'session-c', { origin: 'subagent', parent: 'session-a' })
    await fx.addSession(state, 'session-d', { live: true })
    await fx.addSession(state, 'session-e', { running: true })
    await fx.addSession(state, 'im:bridge', { dirName: 'im~003Abridge' })
    fx.installProjectionCache(state)
    /* session-b already has a usable row: it must not be offered. */
    const headerB = state.snapshots.get('session-b').header
    state.projection.set('session-b', {
      identity: fx.cacheRecordIdentity(headerB),
      rows: { title: { ver: 1, seq: 2, val: 'T session-b' } },
    })
    const service = createService({ homeDir: state.home })
    const diagnosis = await service.diagnoseCaches(fx.contextOf(state))
    assert.equal(diagnosis.ok, true)
    assert.deepEqual(diagnosis.items.map((item) => item.id), ['session-a'])
    assert.equal(diagnosis.items[0].identity, cacheIdentityOf(state.snapshots.get('session-a').header))
  } finally {
    await fx.destroyFixture(state)
  }
})

test('TK-34: the activity waterfall excludes a Session the Host names as active', async () => {
  const state = await fx.createFixture()
  try {
    fx.addWorkspace(state, 'W1', ['session-a'])
    await fx.addSession(state, 'session-a')
    fx.installProjectionCache(state)
    fx.setActive(state, 'session-a')
    const service = createService({ homeDir: state.home })
    const diagnosis = await service.diagnoseCaches(fx.contextOf(state))
    assert.equal(diagnosis.count, 0)
  } finally {
    await fx.destroyFixture(state)
  }
})

test('TK-34: no official cache service is a coded refusal, never a guess', async () => {
  const state = await fx.createFixture()
  try {
    fx.addWorkspace(state, 'W1', ['session-a'])
    await fx.addSession(state, 'session-a')
    const service = createService({ homeDir: state.home })
    const diagnosis = await service.diagnoseCaches(fx.contextOf(state))
    assert.deepEqual(diagnosis, { ok: false, error: 'cache-unavailable' })
    const rebuild = await service.rebuildCaches(fx.contextOf(state), [{ id: 'session-a', identity: 'x' }])
    assert.deepEqual(rebuild, { ok: false, error: 'cache-unavailable' })
  } finally {
    await fx.destroyFixture(state)
  }
})

test('TK-34: rebuild folds the stored log through the State Map and confirms the durable row', async () => {
  const state = await fx.createFixture()
  try {
    fx.addWorkspace(state, 'W1', ['session-a'])
    await fx.addSession(state, 'session-a')
    fx.installSessionEvents(state, 'session-a', EVENTS)
    fx.installProjectionCache(state)
    const service = createService({ homeDir: state.home })
    const ctx = fx.contextOf(state)
    const diagnosis = await service.diagnoseCaches(ctx)
    const outcome = await service.rebuildCaches(ctx, diagnosis.items)
    assert.deepEqual(outcome.rebuilt, ['session-a'])
    assert.deepEqual(outcome.failed, [])
    assert.deepEqual(state.cacheWrites, ['session-a'])
    /* The read-mode data is released, and the record is the one the cache reads. */
    assert.deepEqual(state.dataCloses, ['session-a'])
    const stored = state.projection.get('session-a')
    assert.equal(stored.identity.formatVersion, 4)
    assert.equal(stored.identity.createdAt, state.snapshots.get('session-a').header.createdAt)
    assert.equal(stored.identity.inheritedEventCount, 0)
    assert.deepEqual(Object.keys(stored.rows).sort(), ['title', 'titleSnapshot'])
    assert.deepEqual(stored.rows.title, { ver: 1, seq: 1, val: null })
    const after = await service.diagnoseCaches(ctx)
    assert.equal(after.count, 0)
  } finally {
    await fx.destroyFixture(state)
  }
})

test('TK-34: a client-echoed identity that no longer matches is skipped, not trusted', async () => {
  const state = await fx.createFixture()
  try {
    fx.addWorkspace(state, 'W1', ['session-a'])
    await fx.addSession(state, 'session-a')
    fx.installSessionEvents(state, 'session-a', EVENTS)
    fx.installProjectionCache(state)
    const service = createService({ homeDir: state.home })
    const outcome = await service.rebuildCaches(fx.contextOf(state), [{ id: 'session-a', identity: '[99,0,null,false]' }])
    assert.deepEqual(outcome.rebuilt, [])
    assert.deepEqual(outcome.skipped, ['session-a'])
    assert.deepEqual(state.cacheWrites, [])
  } finally {
    await fx.destroyFixture(state)
  }
})

test('TK-34: a physically missing source is skipped, suppressed, and unsuppressed when it returns', async () => {
  const state = await fx.createFixture()
  try {
    fx.addWorkspace(state, 'W1', ['session-a'])
    const snapshot = await fx.addSession(state, 'session-a')
    fx.installProjectionCache(state)
    const service = createService({ homeDir: state.home })
    const ctx = fx.contextOf(state)
    /* The log is gone, but a stale header index still lists the Session and stat
     * answers undefined — the exact race the suppression exists for. */
    const { rm } = await import('node:fs/promises')
    await rm(fx.sessionDir(state, 'session-a'), { recursive: true, force: true })
    state.statBlind.add('session-a')
    state.keepListed.add('session-a')

    const first = await service.diagnoseCaches(ctx)
    assert.deepEqual(first.items.map((item) => item.id), ['session-a'])
    const outcome = await service.rebuildCaches(ctx, first.items)
    assert.deepEqual(outcome.missingSource, ['session-a'])
    assert.deepEqual(outcome.skipped, ['session-a'])
    /* Suppressed: diagnose no longer offers the confirmed-dead source. */
    const suppressed = await service.diagnoseCaches(ctx)
    assert.equal(suppressed.count, 0)

    /* The log comes back: the suppression lifts and the rebuild succeeds. */
    state.statBlind.delete('session-a')
    state.keepListed.delete('session-a')
    await fx.addSession(state, 'session-a')
    fx.installSessionEvents(state, 'session-a', EVENTS)
    const revived = await service.diagnoseCaches(ctx)
    assert.deepEqual(revived.items.map((item) => item.id), ['session-a'])
    const rebuilt = await service.rebuildCaches(ctx, revived.items)
    assert.deepEqual(rebuilt.rebuilt, ['session-a'])
  } finally {
    await fx.destroyFixture(state)
  }
})

test('TK-34: a read fault is a failure, never a confirmed missing source', async () => {
  const state = await fx.createFixture()
  try {
    fx.addWorkspace(state, 'W1', ['session-a'])
    await fx.addSession(state, 'session-a')
    fx.installProjectionCache(state)
    state.openFailures.add('session-a')
    const service = createService({ homeDir: state.home })
    const ctx = fx.contextOf(state)
    const diagnosis = await service.diagnoseCaches(ctx)
    const outcome = await service.rebuildCaches(ctx, diagnosis.items)
    assert.deepEqual(outcome.rebuilt, [])
    assert.deepEqual(outcome.missingSource, [])
    assert.equal(outcome.failed.length, 1)
    assert.equal(outcome.failed[0].error, 'read-failed')
    assert.equal(outcome.failed[0].stage, 'read')
    /* Not suppressed: the next diagnose still offers it for triage. */
    const again = await service.diagnoseCaches(ctx)
    assert.equal(again.count, 1)
  } finally {
    await fx.destroyFixture(state)
  }
})

test('TK-34: a refused domain write is unconfirmed, never a rebuild', async () => {
  const state = await fx.createFixture()
  try {
    fx.addWorkspace(state, 'W1', ['session-a'])
    await fx.addSession(state, 'session-a')
    fx.installSessionEvents(state, 'session-a', EVENTS)
    fx.installProjectionCache(state)
    state.projectionPutFailures.add('session-a')
    const service = createService({ homeDir: state.home })
    const ctx = fx.contextOf(state)
    const diagnosis = await service.diagnoseCaches(ctx)
    const outcome = await service.rebuildCaches(ctx, diagnosis.items, { confirmAttempts: 2, confirmWait: async () => {} })
    assert.deepEqual(outcome.rebuilt, [])
    assert.equal(outcome.failed[0].error, 'cache-write-unconfirmed')
    assert.equal(outcome.failed[0].stage, 'save')
    assert.deepEqual(state.cacheWrites, [])
    /* The row never landed, so the next diagnose still offers the Session. */
    const again = await service.diagnoseCaches(ctx)
    assert.equal(again.count, 1)
    /* Lifting the refusal lets a later attempt finish. */
    state.projectionPutFailures.delete('session-a')
    const retry = await service.rebuildCaches(ctx, again.items)
    assert.deepEqual(retry.rebuilt, ['session-a'])
    assert.deepEqual(state.cacheWrites, ['session-a'])
  } finally {
    await fx.destroyFixture(state)
  }
})

test('TK-34: the list payload carries an advisory missing-cache count', async () => {
  const state = await fx.createFixture()
  try {
    fx.addWorkspace(state, 'W1', ['session-a', 'session-b'])
    await fx.addSession(state, 'session-a', { archived: true })
    await fx.addSession(state, 'session-b', { archived: true, origin: 'subagent', parent: 'session-a' })
    fx.installProjectionCache(state)
    const service = createService({ homeDir: state.home })
    const payload = await service.listSessions(fx.contextOf(state))
    assert.equal(payload.cacheMissing.count, 1)
  } finally {
    await fx.destroyFixture(state)
  }
})
