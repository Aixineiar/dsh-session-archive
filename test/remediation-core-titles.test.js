/**
 * Remediation regressions for the listing hot path: title resolution through
 * the zero-I/O projection cache and the live log watermark, one persistence
 * enumeration per environment, and the cached advisory maintenance counts.
 *
 * Temporary fixture homes only; no real profile or session data is touched.
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { performance } from 'node:perf_hooks'
import * as fs from 'node:fs/promises'

import { createService } from '../lib/archive-service.js'
import * as fx from './helpers.js'

function withCachedTitle(state, id, title) {
  state.projection.set(id, {
    identity: fx.cacheRecordIdentity(state.snapshots.get(id).header),
    rows: { title: { ver: 1, seq: 2, val: title } },
  })
}

test('TK-10: cold titles come from the projection cache with zero log folds; only cache misses fall back', async () => {
  const state = await fx.createFixture()
  try {
    fx.addWorkspace(state, 'W1', ['session-a', 'session-b', 'session-c', 'session-d'])
    for (const id of ['session-a', 'session-b', 'session-c', 'session-d']) await fx.addSession(state, id)
    fx.installProjectionCache(state)
    withCachedTitle(state, 'session-a', 'Cached A')
    withCachedTitle(state, 'session-b', 'Cached B')
    /* A cached row that says "no title yet" is an answer too, not a miss. */
    withCachedTitle(state, 'session-c', null)
    const service = createService({ homeDir: state.home })
    const ctx = fx.contextOf(state)

    const first = await service.listSessions(ctx)
    assert.equal(state.titleCalls.length, 1)
    assert.deepEqual(state.titleCalls[0], ['session-d'], 'only the Session without a usable cache row is folded')
    const titles = new Map([...first.active, ...first.archived].map((row) => [row.id, row.title]))
    assert.equal(titles.get('session-a'), 'Cached A')
    assert.equal(titles.get('session-b'), 'Cached B')
    assert.equal(titles.get('session-c'), null)
    assert.equal(titles.get('session-d'), 'T session-d')
    const projectionReads = state.titleProjectionReads

    /* The revision-keyed title cache makes the second list fold nothing and
     * read no projection row again. */
    const second = await service.listSessions(ctx)
    assert.equal(state.titleCalls.length, 1)
    assert.equal(state.titleProjectionReads, projectionReads)
    assert.equal(second.active.find((row) => row.id === 'session-a').title, 'Cached A')

    /* A new persistence revision re-reads the projection cache (still no log
     * read) and caches the answer under the new revision. */
    await fx.republish(state, 'session-a')
    await service.listSessions(ctx)
    assert.equal(state.titleCalls.length, 1)
    assert.equal(state.titleProjectionReads, projectionReads + 1)

    /* Once the cache row disappears AND the log revision moves, only that id
     * falls back to the log fold. */
    state.projection.delete('session-b')
    await fx.republish(state, 'session-b')
    await service.listSessions(ctx)
    assert.equal(state.titleCalls.length, 2)
    assert.deepEqual(state.titleCalls[1], ['session-b'])
    const cachedAgain = await service.listSessions(ctx)
    assert.equal(state.titleCalls.length, 2, 'the fallback result is cached by revision')
    assert.equal(cachedAgain.active.find((row) => row.id === 'session-b').title, 'T session-b')
  } finally {
    await fx.destroyFixture(state)
  }
})

test('TK-10: without a projection cache the first fold reads every cold id once, then only the gaps', async () => {
  const state = await fx.createFixture()
  try {
    fx.addWorkspace(state, 'W1', ['session-a', 'session-b', 'session-c'])
    for (const id of ['session-a', 'session-b', 'session-c']) await fx.addSession(state, id)
    const service = createService({ homeDir: state.home })
    const ctx = fx.contextOf(state)
    const first = await service.listSessions(ctx)
    assert.equal(first.active.length, 3)
    assert.deepEqual(state.titleCalls, [['session-a', 'session-b', 'session-c']])

    await service.listSessions(ctx)
    assert.equal(state.titleCalls.length, 1, 'an unchanged cold Session is never folded twice')

    await fx.addSession(state, 'session-d')
    fx.addWorkspace(state, 'W1', ['session-a', 'session-b', 'session-c', 'session-d'])
    await service.listSessions(ctx)
    assert.equal(state.titleCalls.length, 2)
    assert.deepEqual(state.titleCalls[1], ['session-d'], 'only the newly visible Session is read')

    await fx.republish(state, 'session-c')
    await service.listSessions(ctx)
    assert.deepEqual(state.titleCalls[2], ['session-c'], 'a changed revision re-reads that id only')
  } finally {
    await fx.destroyFixture(state)
  }
})

test('ST-07(b)/D9-#1: a resident title is reused while its log watermark is unchanged and refolded when it moves', async () => {
  const state = await fx.createFixture()
  try {
    fx.addWorkspace(state, 'W1', ['session-a', 'session-b'])
    await fx.addSession(state, 'session-a', { live: true })
    await fx.addSession(state, 'session-b', { live: true })
    const service = createService({ homeDir: state.home })
    const ctx = fx.contextOf(state)
    await service.listSessions(ctx)
    assert.equal(state.titleCalls.length, 1)
    assert.deepEqual(state.titleCalls[0], ['session-a', 'session-b'])

    await service.listSessions(ctx)
    assert.equal(state.titleCalls.length, 1, 'unchanged resident Sessions are not refolded on every list')

    /* B gets a new title event: only its watermark moves. */
    state.titleOverrides.set('session-b', 'Renamed B')
    state.liveSeq.set('session-b', 1)
    const third = await service.listSessions(ctx)
    assert.equal(state.titleCalls.length, 2)
    assert.deepEqual(state.titleCalls[1], ['session-b'])
    assert.equal(third.active.find((row) => row.id === 'session-b').title, 'Renamed B')
    assert.equal(third.active.find((row) => row.id === 'session-a').title, 'T session-a')
  } finally {
    await fx.destroyFixture(state)
  }
})

test('D9-#2: one list is one persistence enumeration; advisory counts are cached and refreshed on TTL or write', async () => {
  const state = await fx.createFixture()
  try {
    fx.addWorkspace(state, 'W1', ['session-a', 'session-b', 'session-c'])
    for (const id of ['session-a', 'session-b', 'session-c']) await fx.addSession(state, id)
    fx.installProjectionCache(state)
    const reads = { projectionDir: 0 }
    const effects = {
      readdir: async (dir, options) => {
        if (String(dir) === fx.projectionDir(state)) reads.projectionDir += 1
        return fs.readdir(dir, options)
      },
    }
    let clock = 5_000_000
    const service = createService({ homeDir: state.home, now: () => clock, effects })
    const ctx = fx.contextOf(state)

    const first = await service.listSessions(ctx)
    assert.equal(first.ok, true)
    assert.equal(first.cacheMissing.count, 3)
    assert.equal(state.queryListSessionsCalls, 0, 'sessionQuery.listSessions would enumerate persistence a second time')
    assert.equal(state.persistListCalls, 1, 'exactly one persistence.list per list')
    assert.equal(reads.projectionDir, 1, 'the projection directory is surveyed once')
    const projectionReads = state.titleProjectionReads

    /* Second list inside the advisory TTL: one persistence listing, no
     * projection scan, no cache-row reads, no title fold. */
    const second = await service.listSessions(ctx)
    assert.equal(second.cacheMissing.count, 3)
    assert.equal(state.persistListCalls, 2)
    assert.equal(state.queryListSessionsCalls, 0)
    assert.equal(reads.projectionDir, 1)
    assert.equal(state.titleProjectionReads, projectionReads)
    assert.equal(state.titleCalls.length, 1)

    /* After the TTL the advisory counts are recomputed, but titles stay cached. */
    clock += 31_000
    const third = await service.listSessions(ctx)
    assert.equal(third.cacheMissing.count, 3)
    assert.equal(reads.projectionDir, 2)
    assert.equal(state.titleCalls.length, 1)
    assert.equal(state.persistListCalls, 3)

    /* A write invalidates the advisory cache immediately. */
    const before = reads.projectionDir
    await service.archiveMany(ctx, ['session-a'])
    clock += 1
    await service.listSessions(ctx)
    assert.equal(reads.projectionDir, before + 1, 'a write made the next list recompute the advisory counts')
  } finally {
    await fx.destroyFixture(state)
  }
})

test('TK-10/D12-#3: 300 cold Sessions render from cached titles with zero folds and a bounded number of reads', async () => {
  const state = await fx.createFixture()
  try {
    const ids = Array.from({ length: 300 }, (_, index) => `session-scale-${String(index).padStart(3, '0')}`)
    fx.addWorkspace(state, 'W1', ids)
    for (const id of ids) await fx.addSession(state, id, { bytes: 64 })
    fx.installProjectionCache(state)
    for (const id of ids) withCachedTitle(state, id, `Cached ${id}`)
    const service = createService({ homeDir: state.home })
    const ctx = fx.contextOf(state)

    const started = performance.now()
    const first = await service.listSessions(ctx)
    const firstElapsed = performance.now() - started
    assert.equal(first.ok, true)
    assert.equal(first.active.length, 300)
    assert.equal(first.cacheMissing.count, 0)
    assert.equal(state.titleCalls.length, 0, 'a full projection cache means no log fold on the first list')
    assert.equal(state.persistListCalls, 1)
    assert.equal(state.queryListSessionsCalls, 0)
    assert.equal(first.active.every((row) => row.title.startsWith('Cached ')), true)

    const second = await service.listSessions(ctx)
    assert.equal(state.titleCalls.length, 0)
    assert.equal(state.persistListCalls, 2)
    assert.equal(second.active.length, 300)
    /* Call-count assertions are the deterministic budget; the wall-clock bound
     * is only a generous guard against an accidental O(N * log bytes) regression. */
    assert.equal(firstElapsed < 10_000, true, `300 cached titles took ${Math.round(firstElapsed)}ms`)
  } finally {
    await fx.destroyFixture(state)
  }
})
