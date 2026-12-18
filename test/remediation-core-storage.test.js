/**
 * ST-15 regressions: an unreadable persistence listing must make every
 * snapshot-dependent preview/delete/compensation answer `storage-unreadable`
 * before touching logs, archive/workspace accounting or the pending queue.
 * A failed listing is not evidence that a Session has no artifacts.
 *
 * Temporary fixture homes only; no real profile or session data is touched.
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import * as fs from 'node:fs/promises'
import { join } from 'node:path'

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

async function readQueue(state) {
  const raw = await fs.readFile(join(state.home, 'session-archive', 'tombstones.json'), 'utf8')
  return JSON.parse(raw)
}

test('ST-15: with the persistence listing failing, list/footprint/dry-run/force refuse and touch nothing', async () => {
  const state = await fx.createFixture()
  try {
    fx.addWorkspace(state, 'W1', ['session-a', 'session-sql'])
    await fx.addSession(state, 'session-a', { archived: true })
    /* SQLite-shaped stored row: eventCount, no materialized JSONL location. */
    await fx.addSession(state, 'session-sql', { archived: true, backend: 'sqlite', eventCount: 5 })
    state.listFailures = true
    const service = createService({ homeDir: state.home })
    const ctx = fx.contextOf(state)

    assert.deepEqual(await service.listSessions(ctx), { ok: false, error: 'storage-unreadable' })
    for (const id of ['session-a', 'session-sql']) {
      assert.deepEqual(await service.footprint(ctx, [id]), { ok: false, error: 'storage-unreadable' }, `footprint ${id}`)
    }
    /* Preview, plain delete, forced delete and a forced cascade all refuse with
     * the same short code before admission: a failed listing is not a ghost. */
    const shapes = [
      { dryRun: true },
      { dryRun: true, force: true },
      { dryRun: true, force: true, cascade: true },
      {},
      { force: true },
      { force: true, cascade: true },
    ]
    for (const id of ['session-a', 'session-sql']) {
      for (const options of shapes) {
        const outcome = await service.deleteMany(ctx, [id], options)
        assert.deepEqual(outcome, { ok: false, error: 'storage-unreadable' }, `${id} ${JSON.stringify(options)}`)
      }
    }
    /* No side effect of any kind: both logs exist, accounting is intact, no
     * detach/unarchive/unpin/announce happened and no queue was written. */
    assert.equal(await exists(fx.logPath(state, 'session-a')), true)
    assert.deepEqual([...state.archived].sort(), ['session-a', 'session-sql'])
    assert.equal(state.snapshots.has('session-a'), true)
    assert.equal(state.snapshots.has('session-sql'), true)
    assert.deepEqual(state.detachCalls, [])
    assert.deepEqual(state.unarchiveCalls, [])
    assert.deepEqual(state.unpinCalls, [])
    assert.deepEqual(state.emits, [])
    assert.equal(await exists(join(state.home, 'session-archive', 'tombstones.json')), false)
    assert.equal(state.logs.some(([level, message]) => level === 'warn' && message.includes('listing stored Sessions failed')), true)

    /* Once storage answers again the SQLite row is still reported as the
     * unsupported backend (never a ghost), and the JSONL Session still deletes
     * normally. */
    state.listFailures = false
    assert.deepEqual(await service.footprint(ctx, ['session-sql']), { ok: false, error: 'unsupported-backend' })
    const refused = await service.deleteMany(ctx, ['session-sql'], { force: true })
    assert.deepEqual(refused.deleted, [])
    assert.deepEqual(refused.failed, [{ id: 'session-sql', error: 'unsupported-backend' }])
    assert.equal(state.archived.has('session-sql'), true)
    const listed = await service.listSessions(ctx)
    assert.equal(listed.ok, true)
    assert.equal(listed.archived.some((row) => row.id === 'session-sql'), true)

    const normal = await service.deleteMany(ctx, ['session-a'], { force: true })
    assert.equal(normal.deleted.length, 1)
    assert.equal(normal.deleted[0].complete, true)
    assert.equal(await exists(fx.logPath(state, 'session-a')), false)
    assert.equal(state.archived.has('session-a'), false)
  } finally {
    await fx.destroyFixture(state)
  }
})

test('ST-15: compensation refuses while the storage listing fails, keeping the queue and log; it converges after recovery', async () => {
  const state = await fx.createFixture()
  try {
    fx.addWorkspace(state, 'W1', ['session-a'])
    await fx.addSession(state, 'session-a', { archived: true, live: true })
    const service = createService({ homeDir: state.home })
    const ctx = fx.contextOf(state)
    const first = await service.deleteMany(ctx, ['session-a'])
    assert.deepEqual(first.deferred, [{ id: 'session-a', reason: 'resident' }])
    state.live.delete('session-a')

    state.listFailures = true
    const blocked = await service.compensate(ctx)
    assert.deepEqual(blocked, { ok: false, error: 'storage-unreadable' })
    assert.equal(await exists(fx.logPath(state, 'session-a')), true)
    assert.deepEqual(state.detachCalls, [])
    assert.deepEqual(state.emits, [])
    let queue = await readQueue(state)
    assert.equal(queue.entries['session-a'].attempts, 0)
    assert.equal(queue.entries['session-a'].lastError ?? null, null)
    assert.equal(queue.entries['session-a'].reason, 'resident')

    /* A second blocked tick still consumes no attempt. */
    assert.deepEqual(await service.compensate(ctx), { ok: false, error: 'storage-unreadable' })
    queue = await readQueue(state)
    assert.equal(queue.entries['session-a'].attempts, 0)

    state.listFailures = false
    const done = await service.compensate(ctx)
    assert.equal(done.ok, true)
    assert.equal(done.completed, 1)
    assert.equal(done.dropped, 0)
    assert.equal(await exists(fx.logPath(state, 'session-a')), false)
    assert.deepEqual(Object.keys((await readQueue(state)).entries), [])
  } finally {
    await fx.destroyFixture(state)
  }
})

test('ST-15: archiveWorkspace also refuses on unreadable storage instead of archiving on a failed snapshot read', async () => {
  const state = await fx.createFixture()
  try {
    fx.addWorkspace(state, 'W1', ['session-a', 'session-b'])
    await fx.addSession(state, 'session-a')
    await fx.addSession(state, 'session-b')
    const service = createService({ homeDir: state.home })
    const ctx = fx.contextOf(state)
    state.listFailures = true
    assert.deepEqual(await service.archiveWorkspace(ctx, 'W1'), { ok: false, error: 'storage-unreadable' })
    assert.equal(state.archived.size, 0)
    assert.equal(state.archiveSessionCalls, 0)
    assert.deepEqual(state.archiveAllCalls, [])
    state.listFailures = false
    const outcome = await service.archiveWorkspace(ctx, 'W1')
    assert.deepEqual(outcome.done.sort(), ['session-a', 'session-b'])
    assert.equal(state.archived.size, 2)
  } finally {
    await fx.destroyFixture(state)
  }
})
