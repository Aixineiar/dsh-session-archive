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

test('normalizeIds keeps order, drops junk, dedupes and caps', () => {
  const service = createService()
  assert.deepEqual(service.normalizeIds(['a', 'a', 3, '', 'b/c', '../x', 'ok-1']), ['a', 'ok-1'])
  assert.deepEqual(service.normalizeIds('nope'), [])
  const many = Array.from({ length: 600 }, (_, index) => `session-${index}`)
  assert.equal(service.normalizeIds(many).length, 500)
})

test('list splits untracked Sessions by stored and live', async () => {
  const state = await fx.createFixture()
  try {
    fx.addWorkspace(state, 'W1', ['session-a'])
    await fx.addSession(state, 'session-a', { live: true })
    await fx.addSession(state, 'session-c')
    state.records.set('session-d', { header: { id: 'session-d' }, live: true, persisted: false })
    /* A live-only Session is resident in the Host's sessions service; the
     * corpus derived by the service reads liveness from there. */
    state.live.add('session-d')
    const service = createService({ homeDir: state.home })
    const payload = await service.listSessions(fx.contextOf(state))
    assert.equal(payload.ok, true)
    assert.equal(payload.active.length, 1)
    assert.equal(payload.untrackedStored, 1)
    assert.equal(payload.untrackedLive, 1)
    assert.equal(payload.active[0].title, 'T session-a')
    assert.equal(payload.active[0].live, true)
  } finally {
    await fx.destroyFixture(state)
  }
})

test('list reports an unavailable archive state instead of pretending it is empty', async () => {
  const state = await fx.createFixture()
  try {
    state.archiveUnavailable = true
    const service = createService({ homeDir: state.home })
    const payload = await service.listSessions(fx.contextOf(state))
    assert.equal(payload.ok, false)
    assert.equal(payload.error, 'archive-state-unavailable')
    assert.equal(state.logs.some(([, message]) => message.includes('archive set is unavailable')), true)
  } finally {
    await fx.destroyFixture(state)
  }
})

test('delete refuses a Session that is not archived', async () => {
  const state = await fx.createFixture()
  try {
    fx.addWorkspace(state, 'W1', ['session-a'])
    await fx.addSession(state, 'session-a')
    const service = createService({ homeDir: state.home })
    const outcome = await service.deleteMany(fx.contextOf(state), ['session-a'])
    assert.equal(outcome.deleted.length, 0)
    assert.deepEqual(outcome.failed, [{ id: 'session-a', error: 'not-archived' }])
    assert.equal(await exists(fx.logPath(state, 'session-a')), true)
  } finally {
    await fx.destroyFixture(state)
  }
})

test('delete refuses a Session with a running Turn', async () => {
  const state = await fx.createFixture()
  try {
    fx.addWorkspace(state, 'W1', ['session-a'])
    await fx.addSession(state, 'session-a', { archived: true, running: true })
    const service = createService({ homeDir: state.home })
    const outcome = await service.deleteMany(fx.contextOf(state), ['session-a'])
    assert.deepEqual(outcome.failed, [{ id: 'session-a', error: 'running' }])
    assert.equal(await exists(fx.logPath(state, 'session-a')), true)
  } finally {
    await fx.destroyFixture(state)
  }
})

test('delete defers a resident Session, leaving every artifact in place', async () => {
  const state = await fx.createFixture()
  try {
    fx.addWorkspace(state, 'W1', ['session-a'])
    await fx.addSession(state, 'session-a', { archived: true, live: true })
    const service = createService({ homeDir: state.home })
    const ctx = fx.contextOf(state)
    const outcome = await service.deleteMany(ctx, ['session-a'])
    assert.deepEqual(outcome.deferred, [{ id: 'session-a', reason: 'resident' }])
    assert.equal(outcome.deleted.length, 0)
    assert.equal(await exists(fx.logPath(state, 'session-a')), true)
    assert.equal(state.detachCalls.length, 0)
    assert.equal(state.emits.length, 0)
    const queue = await readQueue(state)
    assert.equal(typeof queue.entries['session-a'].at, 'number')
  } finally {
    await fx.destroyFixture(state)
  }
})

test('a forced delete removes a resident Session now and keeps a sweep entry', async () => {
  const state = await fx.createFixture()
  try {
    fx.addWorkspace(state, 'W1', ['session-a'])
    await fx.addSession(state, 'session-a', { archived: true, live: true })
    const service = createService({ homeDir: state.home })
    const ctx = fx.contextOf(state)
    const outcome = await service.deleteMany(ctx, ['session-a'], { force: true })
    assert.deepEqual(outcome.deferred, [])
    assert.deepEqual(outcome.failed, [])
    assert.equal(outcome.deleted.length, 1)
    /* The row says the Session itself is still in memory, and that the files are not. */
    assert.equal(outcome.deleted[0].resident, true)
    assert.equal(outcome.deleted[0].complete, true)
    assert.equal(outcome.deleted[0].announced, true)
    assert.equal(await exists(fx.logPath(state, 'session-a')), false)
    assert.equal(await exists(fx.sessionDir(state, 'session-a')), false)
    /* The writer was settled before the files went, so a buffered batch cannot
     * bring the log straight back. */
    assert.deepEqual(state.flushCalls, ['session-a'])
    assert.deepEqual(state.detachCalls, ['session-a'])
    assert.deepEqual(state.emits, [['api-session/removed', 'session-a']])
    /* Residency means the request has to stay: it is the sweep, not a queue item. */
    const queue = await readQueue(state)
    assert.equal(queue.entries['session-a'].reason, 'resident')
    assert.equal(queue.entries['session-a'].force, true)
    const listed = await service.listSessions(ctx)
    assert.deepEqual(listed.pendingDeletion, [])
    assert.deepEqual(listed.archived, [])
    const info = await service.footprint(ctx, ['session-a'])
    assert.equal(info.items[0].pendingDelete, false)
  } finally {
    await fx.destroyFixture(state)
  }
})

test('a forced delete admits a Session that was never archived', async () => {
  const state = await fx.createFixture()
  try {
    fx.addWorkspace(state, 'W1', ['session-a'])
    await fx.addSession(state, 'session-a')
    const service = createService({ homeDir: state.home })
    const outcome = await service.deleteMany(fx.contextOf(state), ['session-a'], { force: true })
    assert.deepEqual(outcome.failed, [])
    assert.equal(outcome.deleted.length, 1)
    assert.equal(outcome.deleted[0].resident, false)
    assert.equal(await exists(fx.logPath(state, 'session-a')), false)
    /* Nothing is left resident, so nothing is left to sweep. */
    assert.equal(await exists(join(state.home, 'session-archive', 'tombstones.json')), false)
  } finally {
    await fx.destroyFixture(state)
  }
})

test('a forced delete still refuses a Session with a running Turn', async () => {
  const state = await fx.createFixture()
  try {
    fx.addWorkspace(state, 'W1', ['session-a'])
    await fx.addSession(state, 'session-a', { running: true })
    const service = createService({ homeDir: state.home })
    const ctx = fx.contextOf(state)
    const outcome = await service.deleteMany(ctx, ['session-a'], { force: true })
    assert.deepEqual(outcome.failed, [{ id: 'session-a', error: 'running' }])
    assert.equal(await exists(fx.logPath(state, 'session-a')), true)
    assert.deepEqual(state.flushCalls, [])
  } finally {
    await fx.destroyFixture(state)
  }
})

test('a forced preview reports residency without calling it a deferral', async () => {
  const state = await fx.createFixture()
  try {
    fx.addWorkspace(state, 'W1', ['session-a'])
    await fx.addSession(state, 'session-a', { archived: true, live: true })
    const service = createService({ homeDir: state.home })
    const preview = await service.deleteMany(fx.contextOf(state), ['session-a'], {
      force: true,
      dryRun: true,
      cascade: true,
    })
    assert.deepEqual(preview.deferred, [])
    assert.equal(preview.planned.length, 1)
    assert.equal(preview.planned[0].resident, true)
    assert.equal(await exists(fx.logPath(state, 'session-a')), true)
  } finally {
    await fx.destroyFixture(state)
  }
})

test('a durability barrier that refuses does not stop a forced delete', async () => {
  const state = await fx.createFixture()
  try {
    fx.addWorkspace(state, 'W1', ['session-a'])
    await fx.addSession(state, 'session-a', { archived: true, live: true })
    state.flushFailures.add('session-a')
    const service = createService({ homeDir: state.home })
    const ctx = fx.contextOf(state)
    const outcome = await service.deleteMany(ctx, ['session-a'], { force: true })
    assert.equal(outcome.deleted.length, 1)
    assert.equal(await exists(fx.logPath(state, 'session-a')), false)
    assert.equal(
      state.logs.some(([level, message]) => level === 'warn' && message.includes('flushing resident Session')),
      true,
    )
  } finally {
    await fx.destroyFixture(state)
  }
})

test('compensation removes a log a resident Session wrote back', async () => {
  const state = await fx.createFixture()
  try {
    fx.addWorkspace(state, 'W1', ['session-a'])
    await fx.addSession(state, 'session-a', { archived: true, live: true })
    const service = createService({ homeDir: state.home })
    const ctx = fx.contextOf(state)
    await service.deleteMany(ctx, ['session-a'], { force: true })
    /* The Session is still open, so it can append again — the log comes back. */
    await fx.addSession(state, 'session-a', { live: true })
    assert.equal(await exists(fx.logPath(state, 'session-a')), true)
    const summary = await service.compensate(ctx)
    assert.equal(summary.ok, true)
    assert.equal(await exists(fx.logPath(state, 'session-a')), false)
    /* The sweep stays until the retention window ends: the writer may come back again. */
    const queue = await readQueue(state)
    assert.equal(queue.entries['session-a'].force, true)
  } finally {
    await fx.destroyFixture(state)
  }
})

test('a sweep with nothing to remove costs one stat and touches no authority', async () => {
  const state = await fx.createFixture()
  try {
    fx.addWorkspace(state, 'W1', ['session-a'])
    await fx.addSession(state, 'session-a', { archived: true, live: true })
    const service = createService({ homeDir: state.home })
    const ctx = fx.contextOf(state)
    await service.deleteMany(ctx, ['session-a'], { force: true })
    const detached = state.detachCalls.length
    const unarchived = state.unarchiveCalls.length
    const flushed = state.flushCalls.length
    const summary = await service.compensate(ctx)
    assert.equal(summary.completed, 0)
    assert.equal(state.detachCalls.length, detached)
    assert.equal(state.unarchiveCalls.length, unarchived)
    assert.equal(state.flushCalls.length, flushed)
  } finally {
    await fx.destroyFixture(state)
  }
})

test('delete refuses an unmaterialized Session instead of faking success', async () => {
  const state = await fx.createFixture()
  try {
    fx.addWorkspace(state, 'W1', ['session-p'])
    await fx.addSession(state, 'session-p', { archived: true, pending: true, live: true })
    const service = createService({ homeDir: state.home })
    const ctx = fx.contextOf(state)
    /* A pending Session is resident by definition; release it to reach the
     * no-artifact branch the Host reports for a materialized-but-empty id. */
    state.live.delete('session-p')
    const outcome = await service.deleteMany(ctx, ['session-p'])
    assert.deepEqual(outcome.failed, [{ id: 'session-p', error: 'no-artifact' }])
    assert.equal(state.detachCalls.length, 0)
    assert.equal(state.unarchiveCalls.length, 0)
  } finally {
    await fx.destroyFixture(state)
  }
})

test('delete cleans accounting-only rows without touching files', async () => {
  const state = await fx.createFixture()
  try {
    fx.addWorkspace(state, 'W1', ['session-g'])
    state.archived.add('session-g')
    const service = createService({ homeDir: state.home })
    const ctx = fx.contextOf(state)
    const outcome = await service.deleteMany(ctx, ['session-g'])
    assert.equal(outcome.deleted.length, 1)
    assert.equal(outcome.deleted[0].kind, 'ghost')
    assert.equal(outcome.deleted[0].bytes, 0)
    assert.deepEqual(state.detachCalls, ['session-g'])
    assert.deepEqual(state.unarchiveCalls, ['session-g'])
    assert.deepEqual(state.emits, [['api-session/removed', 'session-g']])
  } finally {
    await fx.destroyFixture(state)
  }
})

test('delete removes the generation, the empty directory and every bookkeeping row', async () => {
  const state = await fx.createFixture()
  try {
    fx.addWorkspace(state, 'W1', ['session-a'])
    await fx.addSession(state, 'session-a', { archived: true, bytes: 256 })
    const service = createService({ homeDir: state.home })
    const ctx = fx.contextOf(state)
    const outcome = await service.deleteMany(ctx, ['session-a'])
    assert.equal(outcome.deleted.length, 1)
    assert.equal(outcome.deleted[0].bytes, 256)
    assert.equal(outcome.deleted[0].files, 1)
    assert.equal(outcome.deleted[0].announced, true)
    assert.equal(await exists(fx.sessionDir(state, 'session-a')), false)
    assert.deepEqual(state.detachCalls, ['session-a'])
    assert.deepEqual(state.unarchiveCalls, ['session-a'])
    assert.deepEqual(state.emits, [['api-session/removed', 'session-a']])
    assert.equal(outcome.deleted[0].dirKept, false)
  } finally {
    await fx.destroyFixture(state)
  }
})

test('delete keeps unknown entries and the POSIX lease, and still removes the log', async () => {
  const state = await fx.createFixture()
  try {
    fx.addWorkspace(state, 'W1', ['session-a'])
    await fx.addSession(state, 'session-a', { archived: true, extra: ['session.lock', 'notes.txt'] })
    const service = createService({ homeDir: state.home })
    const outcome = await service.deleteMany(fx.contextOf(state), ['session-a'])
    assert.equal(outcome.deleted.length, 1)
    assert.equal(outcome.deleted[0].dirKept, true)
    assert.equal(await exists(fx.logPath(state, 'session-a')), false)
    assert.equal(await exists(join(fx.sessionDir(state, 'session-a'), 'session.lock')), true)
    assert.equal(await exists(join(fx.sessionDir(state, 'session-a'), 'notes.txt')), true)
  } finally {
    await fx.destroyFixture(state)
  }
})

test('delete reports a stubborn file and leaves accounting untouched', async () => {
  const state = await fx.createFixture()
  try {
    fx.addWorkspace(state, 'W1', ['session-a'])
    await fx.addSession(state, 'session-a', { archived: true })
    const service = createService({
      homeDir: state.home,
      effects: fx.failingEffects((path) => path === fx.logPath(state, 'session-a'), fs),
    })
    const ctx = fx.contextOf(state)
    const outcome = await service.deleteMany(ctx, ['session-a'])
    assert.equal(outcome.deleted.length, 0)
    assert.equal(outcome.failed.length, 1)
    assert.equal(outcome.failed[0].error, 'unlink-failed')
    assert.equal(state.detachCalls.length, 0)
    assert.equal(state.unarchiveCalls.length, 0)
    assert.equal(state.emits.length, 0)
    assert.equal(await exists(fx.logPath(state, 'session-a')), true)
    assert.equal(state.logs.some(([, message]) => message.includes('EPERM')), true)
  } finally {
    await fx.destroyFixture(state)
  }
})

test('delete drops the projection-cache record through the open domain', async () => {
  const state = await fx.createFixture()
  try {
    fx.installProjectionDomain(state)
    state.projection.set('session-a', true)
    fx.addWorkspace(state, 'W1', ['session-a'])
    await fx.addSession(state, 'session-a', { archived: true })
    const service = createService({ homeDir: state.home })
    const outcome = await service.deleteMany(fx.contextOf(state), ['session-a'])
    assert.equal(outcome.deleted[0].cache, 'domain')
    assert.equal(outcome.deleted[0].cacheExisted, true)
    assert.equal(state.projection.has('session-a'), false)
  } finally {
    await fx.destroyFixture(state)
  }
})

test('delete drops an orphaned projection-cache document when the domain is closed', async () => {
  const state = await fx.createFixture()
  try {
    const cachePath = join(state.home, 'storages', 'session_projcache', 'sessions', 'session-a.json')
    await fs.mkdir(join(state.home, 'storages', 'session_projcache', 'sessions'), { recursive: true })
    await fs.writeFile(cachePath, '{"titleInput":{"val":{"first":{"text":"secret"}}}}')
    fx.addWorkspace(state, 'W1', ['session-a'])
    await fx.addSession(state, 'session-a', { archived: true })
    const service = createService({ homeDir: state.home })
    const outcome = await service.deleteMany(fx.contextOf(state), ['session-a'])
    assert.equal(outcome.deleted[0].cache, 'file')
    assert.equal(await exists(cachePath), false)
  } finally {
    await fx.destroyFixture(state)
  }
})

test('dry run previews the footprint and changes nothing', async () => {
  const state = await fx.createFixture()
  try {
    fx.addWorkspace(state, 'W1', ['session-a', 'session-child'])
    await fx.addSession(state, 'session-a', { archived: true, bytes: 64 })
    await fx.addSession(state, 'session-child', { archived: true, parent: 'session-a' })
    const service = createService({ homeDir: state.home })
    const ctx = fx.contextOf(state)
    const preview = await service.deleteMany(ctx, ['session-a'], { dryRun: true })
    assert.equal(preview.planned.length, 1)
    assert.equal(preview.planned[0].bytes, 64)
    assert.equal(preview.planned[0].files.length, 1)
    assert.deepEqual(preview.planned[0].children, ['session-child'])
    assert.equal(await exists(fx.logPath(state, 'session-a')), true)
    assert.equal(state.detachCalls.length, 0)
    assert.equal(state.emits.length, 0)
  } finally {
    await fx.destroyFixture(state)
  }
})

test('delete cascade removes archived children before their parent', async () => {
  const state = await fx.createFixture()
  try {
    fx.addWorkspace(state, 'W1', ['session-a', 'session-child'])
    await fx.addSession(state, 'session-a', { archived: true })
    await fx.addSession(state, 'session-child', { archived: true, parent: 'session-a' })
    const service = createService({ homeDir: state.home })
    const outcome = await service.deleteMany(fx.contextOf(state), ['session-a'], { cascade: true })
    assert.deepEqual(outcome.deleted.map((item) => item.id), ['session-child', 'session-a'])
    assert.equal(await exists(fx.sessionDir(state, 'session-child')), false)
    assert.equal(await exists(fx.sessionDir(state, 'session-a')), false)
  } finally {
    await fx.destroyFixture(state)
  }
})

test('a subagent child leaves with its parent although it was never archived', async () => {
  const state = await fx.createFixture()
  try {
    fx.addWorkspace(state, 'W1', ['session-a'])
    await fx.addSession(state, 'session-a', { archived: true, bytes: 64 })
    await fx.addSession(state, 'sub-1', { parent: 'session-a', origin: 'subagent', depth: 1 })
    const service = createService({ homeDir: state.home })
    const ctx = fx.contextOf(state)
    const preview = await service.deleteMany(ctx, ['session-a'], { dryRun: true })
    assert.deepEqual(preview.planned.map((item) => item.id), ['sub-1', 'session-a'])
    /* The dialog needs to know which row came along by itself. */
    assert.deepEqual(preview.planned.map((item) => item.taken), ['subagent', null])
    const outcome = await service.deleteMany(ctx, ['session-a'])
    assert.deepEqual(outcome.deleted.map((item) => item.id), ['sub-1', 'session-a'])
    assert.equal(await exists(fx.sessionDir(state, 'sub-1')), false)
    assert.equal(await exists(fx.sessionDir(state, 'session-a')), false)
  } finally {
    await fx.destroyFixture(state)
  }
})

test('an ordinary child that was never archived stays put', async () => {
  const state = await fx.createFixture()
  try {
    fx.addWorkspace(state, 'W1', ['session-a', 'session-child'])
    await fx.addSession(state, 'session-a', { archived: true })
    await fx.addSession(state, 'session-child', { parent: 'session-a' })
    const service = createService({ homeDir: state.home })
    const outcome = await service.deleteMany(fx.contextOf(state), ['session-a'])
    assert.deepEqual(outcome.deleted.map((item) => item.id), ['session-a'])
    assert.equal(await exists(fx.sessionDir(state, 'session-child')), true)
  } finally {
    await fx.destroyFixture(state)
  }
})

test('an archived ordinary child is marked as the toggle it depends on', async () => {
  const state = await fx.createFixture()
  try {
    fx.addWorkspace(state, 'W1', ['session-a', 'session-child'])
    await fx.addSession(state, 'session-a', { archived: true })
    await fx.addSession(state, 'session-child', { archived: true, parent: 'session-a' })
    const service = createService({ homeDir: state.home })
    const preview = await service.deleteMany(fx.contextOf(state), ['session-a'], { dryRun: true, cascade: true })
    assert.deepEqual(preview.planned.map((item) => [item.id, item.taken]), [
      ['session-child', 'child'],
      ['session-a', null],
    ])
  } finally {
    await fx.destroyFixture(state)
  }
})

test('a refused parent takes none of its children with it', async () => {
  const state = await fx.createFixture()
  try {
    fx.addWorkspace(state, 'W1', ['session-a'])
    await fx.addSession(state, 'session-a')
    await fx.addSession(state, 'sub-1', { parent: 'session-a', origin: 'subagent', depth: 1 })
    const service = createService({ homeDir: state.home })
    const outcome = await service.deleteMany(fx.contextOf(state), ['session-a'], { cascade: true })
    assert.deepEqual(outcome.failed.map((item) => [item.id, item.error]), [['session-a', 'not-archived']])
    assert.equal(await exists(fx.sessionDir(state, 'sub-1')), true)
  } finally {
    await fx.destroyFixture(state)
  }
})

test('a resident subagent child is queued and the queue keeps it', async () => {
  const state = await fx.createFixture()
  try {
    fx.addWorkspace(state, 'W1', ['session-a'])
    await fx.addSession(state, 'session-a', { archived: true })
    await fx.addSession(state, 'sub-1', { parent: 'session-a', origin: 'subagent', depth: 1, live: true })
    const service = createService({ homeDir: state.home })
    const ctx = fx.contextOf(state)
    const first = await service.deleteMany(ctx, ['session-a'])
    assert.deepEqual(first.deleted.map((item) => item.id), ['session-a'])
    assert.deepEqual(first.deferred.map((item) => item.id), ['sub-1'])
    /* Still resident: the pass may not drop a queued child for being unarchived. */
    const waiting = await service.compensate(ctx)
    assert.equal(waiting.dropped, 0)
    assert.equal(waiting.completed, 0)
    state.live.delete('sub-1')
    const summary = await service.compensate(ctx)
    assert.equal(summary.dropped, 0)
    assert.equal(summary.completed, 1)
    assert.equal(await exists(fx.sessionDir(state, 'sub-1')), false)
  } finally {
    await fx.destroyFixture(state)
  }
})

test('a running subagent child is refused, and its log survives', async () => {
  const state = await fx.createFixture()
  try {
    fx.addWorkspace(state, 'W1', ['session-a'])
    await fx.addSession(state, 'session-a', { archived: true })
    await fx.addSession(state, 'sub-1', { parent: 'session-a', origin: 'subagent', depth: 1, running: true })
    const service = createService({ homeDir: state.home })
    const outcome = await service.deleteMany(fx.contextOf(state), ['session-a'])
    assert.deepEqual(outcome.deleted.map((item) => item.id), ['session-a'])
    assert.deepEqual(outcome.failed.map((item) => [item.id, item.error]), [['sub-1', 'running']])
    assert.equal(await exists(fx.sessionDir(state, 'sub-1')), true)
  } finally {
    await fx.destroyFixture(state)
  }
})

test('deleting a Session also removes its rewind snapshots', async () => {
  const state = await fx.createFixture()
  try {
    fx.addWorkspace(state, 'W1', ['session-a'])
    await fx.addSession(state, 'session-a', { archived: true, bytes: 32 })
    /* The rewind plugin's layout: meta + one checkpoint manifest + one blob. */
    const rewind = join(state.home, 'rewind-snapshots', 'session-a')
    await fs.mkdir(join(rewind, 'versions'), { recursive: true })
    await fs.writeFile(join(rewind, 'meta.json'), '{"store":3,"sessionFormat":4}')
    await fs.writeFile(join(rewind, 'versions', 'blob-1'), 'x'.repeat(40))
    const service = createService({ homeDir: state.home })
    const ctx = fx.contextOf(state)
    const preview = await service.deleteMany(ctx, ['session-a'], { dryRun: true })
    assert.equal(preview.planned[0].rewind.files, 2)
    assert.equal(preview.planned[0].rewind.bytes > 40, true)
    const outcome = await service.deleteMany(ctx, ['session-a'])
    assert.equal(outcome.deleted[0].complete, true)
    assert.equal(outcome.deleted[0].rewind.files, 2)
    assert.equal(await exists(rewind), false)
  } finally {
    await fx.destroyFixture(state)
  }
})

test('a snapshot directory that survives keeps the delete incomplete', async () => {
  const state = await fx.createFixture()
  try {
    fx.addWorkspace(state, 'W1', ['session-a'])
    await fx.addSession(state, 'session-a', { archived: true })
    const rewind = join(state.home, 'rewind-snapshots', 'session-a')
    await fs.mkdir(join(rewind, 'versions'), { recursive: true })
    await fs.writeFile(join(rewind, 'versions', 'blob-1'), 'x'.repeat(40))
    const effects = {
      rm: async (path) => {
        const error = new Error(`EBUSY: resource busy or locked, rm '${path}'`)
        error.code = 'EBUSY'
        throw error
      },
    }
    const service = createService({ homeDir: state.home, effects })
    const outcome = await service.deleteMany(fx.contextOf(state), ['session-a'])
    assert.equal(outcome.deleted[0].complete, false)
    assert.equal(outcome.deleted[0].remaining, 'rewind-failed')
    assert.deepEqual(outcome.partial.map((item) => [item.id, item.step, item.detail]), [
      ['session-a', 'rewind', 'rewind-failed'],
    ])
    assert.equal(await exists(rewind), true)
    /* Accounting is the retry handle: it must still name the Session. */
    assert.equal(state.archived.has('session-a'), true)
  } finally {
    await fx.destroyFixture(state)
  }
})

test('compensation finishes a deferred deletion once the Session is released', async () => {
  const state = await fx.createFixture()
  try {
    fx.addWorkspace(state, 'W1', ['session-a'])
    await fx.addSession(state, 'session-a', { archived: true, live: true })
    const service = createService({ homeDir: state.home })
    const ctx = fx.contextOf(state)
    const first = await service.deleteMany(ctx, ['session-a'])
    assert.equal(first.deferred.length, 1)
    assert.equal((await service.compensate(ctx)).completed, 0)
    state.live.delete('session-a')
    const summary = await service.compensate(ctx)
    assert.equal(summary.completed, 1)
    assert.equal(await exists(fx.logPath(state, 'session-a')), false)
    assert.deepEqual(state.emits, [['api-session/removed', 'session-a']])
    const queue = await readQueue(state)
    assert.deepEqual(Object.keys(queue.entries), [])
  } finally {
    await fx.destroyFixture(state)
  }
})

test('unarchiving cancels a pending deletion', async () => {
  const state = await fx.createFixture()
  try {
    fx.addWorkspace(state, 'W1', ['session-a'])
    await fx.addSession(state, 'session-a', { archived: true, live: true })
    const service = createService({ homeDir: state.home })
    const ctx = fx.contextOf(state)
    await service.deleteMany(ctx, ['session-a'])
    await service.unarchiveMany(ctx, ['session-a'])
    const queue = await readQueue(state)
    assert.deepEqual(Object.keys(queue.entries), [])
  } finally {
    await fx.destroyFixture(state)
  }
})

test('footprint reports logs, cache and children without a per-Session attachment count', async () => {
  const state = await fx.createFixture()
  try {
    fx.installProjectionDomain(state)
    state.projection.set('session-a', true)
    fx.addWorkspace(state, 'W1', ['session-a', 'session-child'])
    await fx.addSession(state, 'session-a', { archived: true, bytes: 32, extra: ['notes.txt'] })
    await fx.addSession(state, 'session-child', { archived: true, parent: 'session-a' })
    const service = createService({ homeDir: state.home })
    const payload = await service.footprint(fx.contextOf(state), ['session-a'])
    assert.equal(payload.ok, true)
    const item = payload.items[0]
    assert.equal(item.bytes, 32)
    assert.deepEqual(item.files.map((entry) => entry.name), ['session.v4.jsonl.zstd'])
    assert.deepEqual(item.children, ['session-child'])
    assert.deepEqual(item.unknown, ['notes.txt'])
    assert.equal(item.cache, true)
    /* Attachments are a shared, content-addressed store: no per-Session figure. */
    assert.equal('attachments' in item, false)
    assert.equal('attachments' in payload, false)
  } finally {
    await fx.destroyFixture(state)
  }
})

test('a batch delete reads the workspace registry once', async () => {
  const state = await fx.createFixture()
  try {
    const ids = ['session-a', 'session-b', 'session-c']
    fx.addWorkspace(state, 'W1', ids)
    for (const id of ids) await fx.addSession(state, id, { archived: true })
    state.listCalls = 0
    const service = createService({ homeDir: state.home })
    const outcome = await service.deleteMany(fx.contextOf(state), ids)
    assert.equal(outcome.deleted.length, 3)
    assert.equal(state.listCalls, 1)
  } finally {
    await fx.destroyFixture(state)
  }
})

test('compensation with an empty queue does not scan the Host', async () => {
  const state = await fx.createFixture()
  try {
    const service = createService({ homeDir: state.home })
    state.listCalls = 0
    const summary = await service.compensate(fx.contextOf(state))
    assert.deepEqual(summary, { ok: true, checked: 0, completed: 0, retried: 0, dropped: 0, partial: 0 })
    assert.equal(state.listCalls, 0)
  } finally {
    await fx.destroyFixture(state)
  }
})

test('list refuses to render ghosts when the storage layer is unreadable', async () => {
  const state = await fx.createFixture()
  try {
    fx.addWorkspace(state, 'W1', ['session-a'])
    await fx.addSession(state, 'session-a', { archived: true })
    state.listFailures = true
    const service = createService({ homeDir: state.home })
    assert.deepEqual(await service.listSessions(fx.contextOf(state)), { ok: false, error: 'storage-unreadable' })
  } finally {
    await fx.destroyFixture(state)
  }
})

test('residue finds and purges projection records of Sessions that are gone', async () => {
  const state = await fx.createFixture()
  try {
    fx.installProjectionDomain(state)
    fx.addWorkspace(state, 'W1', ['session-a'])
    await fx.addSession(state, 'session-a', { archived: true })
    state.projection.set('session-a', true)
    state.projection.set('session-old', true)
    state.projection.set('session-older', true)
    const service = createService({ homeDir: state.home })
    const ctx = fx.contextOf(state)
    const listed = await service.listSessions(ctx)
    assert.equal(listed.residue.count, 2)
    const survey = await service.residue(ctx)
    assert.equal(survey.count, 2)
    assert.deepEqual(survey.ids, ['session-old', 'session-older'])
    const purged = await service.purgeResidue(ctx)
    assert.equal(purged.removed, 2)
    assert.deepEqual(purged.failed, [])
    assert.equal(state.projection.has('session-old'), false)
    assert.equal(state.projection.has('session-a'), true)
  } finally {
    await fx.destroyFixture(state)
  }
})

test('residue does not touch a record whose Session is only resident', async () => {
  const state = await fx.createFixture()
  try {
    fx.installProjectionDomain(state)
    state.projection.set('session-live', true)
    state.records.set('session-live', { header: { id: 'session-live' }, live: true, persisted: false })
    state.live.add('session-live')
    const service = createService({ homeDir: state.home })
    const survey = await service.residue(fx.contextOf(state))
    assert.equal(survey.count, 0)
  } finally {
    await fx.destroyFixture(state)
  }
})

test('the preview reports the cache record and only the children a cascade deletes', async () => {
  const state = await fx.createFixture()
  try {
    fx.installProjectionDomain(state)
    state.projection.set('session-a', true)
    fx.addWorkspace(state, 'W1', ['session-a', 'session-child', 'session-active'])
    await fx.addSession(state, 'session-a', { archived: true })
    await fx.addSession(state, 'session-child', { archived: true, parent: 'session-a' })
    await fx.addSession(state, 'session-active', { parent: 'session-a' })
    const service = createService({ homeDir: state.home })
    const preview = await service.deleteMany(fx.contextOf(state), ['session-a'], { dryRun: true })
    assert.equal(preview.planned[0].cache, true)
    assert.deepEqual(preview.planned[0].cascadeChildren, ['session-child'])
    assert.deepEqual(preview.planned[0].children, ['session-active', 'session-child'])
  } finally {
    await fx.destroyFixture(state)
  }
})

test('a bookkeeping failure keeps the archive entry and reports a retryable partial', async () => {
  const state = await fx.createFixture()
  try {
    fx.addWorkspace(state, 'W1', ['session-a'])
    await fx.addSession(state, 'session-a', { archived: true })
    state.detachFailures.add('session-a')
    const service = createService({ homeDir: state.home })
    const ctx = fx.contextOf(state)
    const outcome = await service.deleteMany(ctx, ['session-a'])
    assert.equal(outcome.deleted.length, 1)
    assert.equal(outcome.deleted[0].complete, false)
    assert.equal(outcome.deleted[0].remaining, 'still-accounted')
    assert.equal(outcome.deleted[0].announced, false)
    assert.equal(outcome.failed.length, 0)
    assert.deepEqual(outcome.partial, [{ id: 'session-a', step: 'accounting', detail: 'still-accounted' }])
    assert.equal(state.emits.length, 0)
    assert.equal(await exists(fx.logPath(state, 'session-a')), false)
    /* The archive entry is the retry handle: leaving it in place is what keeps
     * the row visible, and therefore deletable, after a half-finished delete. */
    assert.equal(state.archived.has('session-a'), true)
    assert.equal(state.unarchiveCalls.includes('session-a'), false)
    const queue = await readQueue(state)
    assert.equal(queue.entries['session-a'].reason, 'partial')
  } finally {
    await fx.destroyFixture(state)
  }
})

test('the documented retry converges: a second delete finishes the bookkeeping', async () => {
  const state = await fx.createFixture()
  try {
    fx.addWorkspace(state, 'W1', ['session-a'])
    await fx.addSession(state, 'session-a', { archived: true })
    state.detachFailures.add('session-a')
    const service = createService({ homeDir: state.home })
    const ctx = fx.contextOf(state)
    await service.deleteMany(ctx, ['session-a'])

    /* Between the two attempts the page re-reads the list: the row must still be
     * in the archive group, marked as a bookkeeping leftover, and still deletable. */
    const listed = await service.listSessions(ctx)
    assert.deepEqual(listed.partial, ['session-a'])
    assert.deepEqual(listed.pendingDeletion, [])
    const row = listed.archived.find((entry) => entry.id === 'session-a')
    assert.equal(row.accountingPending, true)
    assert.equal(row.canDelete, true)

    state.detachFailures.delete('session-a')
    const second = await service.deleteMany(ctx, ['session-a'])
    assert.equal(second.failed.length, 0)
    assert.equal(second.deleted.length, 1)
    assert.equal(second.deleted[0].complete, true)
    assert.equal(second.deleted[0].announced, true)
    assert.deepEqual(second.partial, [])
    assert.equal(state.archived.has('session-a'), false)
    assert.deepEqual(state.emits, [['api-session/removed', 'session-a']])
    const queue = await readQueue(state)
    assert.deepEqual(Object.keys(queue.entries), [])
  } finally {
    await fx.destroyFixture(state)
  }
})

test('a projection-record failure is never reported as a completed delete', async () => {
  const state = await fx.createFixture()
  try {
    fx.installProjectionDomain(state)
    state.projection.set('session-a', true)
    fx.addWorkspace(state, 'W1', ['session-a'])
    await fx.addSession(state, 'session-a', { archived: true })
    state.projectionDeleteFailures.add('session-a')
    const service = createService({ homeDir: state.home })
    const ctx = fx.contextOf(state)
    const outcome = await service.deleteMany(ctx, ['session-a'])
    assert.equal(outcome.deleted.length, 1)
    assert.equal(outcome.deleted[0].complete, false)
    assert.equal(outcome.deleted[0].remaining, 'cache-failed')
    assert.deepEqual(outcome.partial, [{ id: 'session-a', step: 'cache', detail: 'cache-failed' }])
    assert.equal(outcome.failed.length, 0)
    /* The log is gone, the user content is not, so nothing claims completion. */
    assert.equal(await exists(fx.logPath(state, 'session-a')), false)
    assert.equal(state.projection.has('session-a'), true)
    assert.equal(state.detachCalls.length, 0)
    assert.equal(state.emits.length, 0)
    assert.equal(state.archived.has('session-a'), true)
    assert.equal(state.logs.some(([, message]) => message.includes('projection record')), true)

    /* Once the store stops refusing, the same id converges. */
    state.projectionDeleteFailures.delete('session-a')
    const second = await service.deleteMany(ctx, ['session-a'])
    assert.equal(second.deleted[0].complete, true)
    assert.equal(state.projection.has('session-a'), false)
    assert.deepEqual(state.emits, [['api-session/removed', 'session-a']])
  } finally {
    await fx.destroyFixture(state)
  }
})

test('a Host delete reservation is trusted only when the log is really gone', async () => {
  const state = await fx.createFixture()
  try {
    fx.addWorkspace(state, 'W1', ['session-a'])
    await fx.addSession(state, 'session-a', { archived: true })
    const service = createService({ homeDir: state.home })
    const ctx = fx.contextOf(state)
    /* A reservation whose delete() does nothing. The plugin must never take its
     * silence for a removal; only a fresh stat/scan may. */
    ctx.sessionPersistence.capabilities = () => ({ delete: true })
    ctx.sessionPersistence.reserveDeletion = async (id) => ({
      delete: async () => { void id },
      release: async () => {},
    })
    const outcome = await service.deleteMany(ctx, ['session-a'])
    assert.equal(outcome.deleted.length, 1)
    assert.equal(outcome.deleted[0].complete, true)
    /* `plugin` is the honest answer: the seam was called, the re-read disagreed,
     * and the self-built pipeline did the work. */
    assert.equal(outcome.deleted[0].via, 'plugin')
    assert.equal(state.logs.some(([, message]) => message.includes('delete seam left')), true)
    assert.equal(state.snapshots.get('session-a')?.location, undefined)
  } finally {
    await fx.destroyFixture(state)
  }
})

test('a Host delete reservation that really removes the log is used and reported as such', async () => {
  const state = await fx.createFixture()
  try {
    fx.addWorkspace(state, 'W1', ['session-a'])
    await fx.addSession(state, 'session-a', { archived: true })
    const service = createService({ homeDir: state.home })
    const ctx = fx.contextOf(state)
    ctx.sessionPersistence.capabilities = () => ({ delete: true })
    ctx.sessionPersistence.reserveDeletion = async (id) => ({
      delete: async () => { state.snapshots.delete(id) },
      release: async () => {},
    })
    const outcome = await service.deleteMany(ctx, ['session-a'])
    assert.equal(outcome.deleted[0].complete, true)
    assert.equal(outcome.deleted[0].via, 'seam')
  } finally {
    await fx.destroyFixture(state)
  }
})

test('a backend reporting capabilities().delete false keeps the plugin pipeline and is never asked to reserve', async () => {
  const state = await fx.createFixture()
  try {
    fx.addWorkspace(state, 'W1', ['session-a'])
    await fx.addSession(state, 'session-a', { archived: true })
    const service = createService({ homeDir: state.home })
    const ctx = fx.contextOf(state)
    let reserved = 0
    ctx.sessionPersistence.capabilities = () => ({ delete: false })
    ctx.sessionPersistence.reserveDeletion = async () => {
      reserved += 1
      throw new Error('reserveDeletion must not be called when delete is unsupported')
    }
    const outcome = await service.deleteMany(ctx, ['session-a'])
    assert.equal(reserved, 0)
    assert.equal(outcome.deleted[0].complete, true)
    assert.equal(outcome.deleted[0].via, 'plugin')
  } finally {
    await fx.destroyFixture(state)
  }
})

test('a refused delete reservation falls back to the plugin pipeline', async () => {
  const state = await fx.createFixture()
  try {
    fx.addWorkspace(state, 'W1', ['session-a'])
    await fx.addSession(state, 'session-a', { archived: true })
    const service = createService({ homeDir: state.home })
    const ctx = fx.contextOf(state)
    ctx.sessionPersistence.capabilities = () => ({ delete: true })
    ctx.sessionPersistence.reserveDeletion = async () => {
      const error = new Error('the Session already has a writer')
      error.name = 'SessionAlreadyOwnedError'
      throw error
    }
    const outcome = await service.deleteMany(ctx, ['session-a'])
    assert.equal(outcome.deleted[0].complete, true)
    assert.equal(outcome.deleted[0].via, 'plugin')
    assert.equal(state.logs.some(([, message]) => message.includes('delete seam refused')), true)
  } finally {
    await fx.destroyFixture(state)
  }
})

test('a failed reservation delete releases the reservation before falling back', async () => {
  const state = await fx.createFixture()
  try {
    fx.addWorkspace(state, 'W1', ['session-a'])
    await fx.addSession(state, 'session-a', { archived: true })
    const service = createService({ homeDir: state.home })
    const ctx = fx.contextOf(state)
    let releases = 0
    ctx.sessionPersistence.capabilities = () => ({ delete: true })
    ctx.sessionPersistence.reserveDeletion = async () => ({
      delete: async () => { throw new Error('rename failed') },
      release: async () => { releases += 1 },
    })
    const outcome = await service.deleteMany(ctx, ['session-a'])
    assert.equal(releases, 1, 'the reservation must be released when delete() rejects')
    assert.equal(outcome.deleted[0].complete, true)
    assert.equal(outcome.deleted[0].via, 'plugin')
  } finally {
    await fx.destroyFixture(state)
  }
})

test('a second list reuses folded titles until a snapshot revision changes', async () => {
  const state = await fx.createFixture()
  try {
    fx.addWorkspace(state, 'W1', ['session-a'])
    await fx.addSession(state, 'session-a')
    const service = createService({ homeDir: state.home })
    const ctx = fx.contextOf(state)
    await service.listSessions(ctx)
    assert.deepEqual(state.titleCalls, [['session-a']])
    const second = await service.listSessions(ctx)
    assert.equal(state.titleCalls.length, 1, 'an unchanged snapshot must not be folded again')
    assert.equal(second.active[0].title, 'T session-a')
    await fx.republish(state, 'session-a')
    await service.listSessions(ctx)
    assert.equal(state.titleCalls.length, 2)
    assert.deepEqual(state.titleCalls[1], ['session-a'])
  } finally {
    await fx.destroyFixture(state)
  }
})

test('derived publish temp files are removed with the Session', async () => {
  const state = await fx.createFixture()
  try {
    fx.addWorkspace(state, 'W1', ['session-a'])
    await fx.addSession(state, 'session-a', { archived: true })
    const derived = await fx.addDerivedFile(state, 'session-a')
    const service = createService({ homeDir: state.home })
    const ctx = fx.contextOf(state)
    const preview = await service.deleteMany(ctx, ['session-a'], { dryRun: true })
    assert.deepEqual(preview.planned[0].derived.map((entry) => entry.name), [derived])
    assert.deepEqual(preview.planned[0].unknown, [])
    const outcome = await service.deleteMany(ctx, ['session-a'])
    assert.equal(outcome.deleted[0].files, 2)
    assert.equal(await exists(fx.sessionDir(state, 'session-a')), false)
  } finally {
    await fx.destroyFixture(state)
  }
})

test('a delete keeps schedule tasks that are paused, pending, or only involved', async () => {
  const state = await fx.createFixture()
  try {
    fx.installProjectionDomain(state)
    fx.addWorkspace(state, 'W1', ['session-a'])
    await fx.addSession(state, 'session-a', { archived: true })
    fx.addScheduleTask(state, 'task-active', { sessionId: 'session-a' })
    fx.addScheduleTask(state, 'task-paused', { sessionId: 'session-a', status: 'paused' })
    fx.addScheduleTask(state, 'task-pending', { target: { kind: 'new' }, pendingSessionId: 'session-a' })
    fx.addScheduleTask(state, 'task-involved', { involved: ['session-a'] })
    fx.installScheduleService(state)
    const service = createService({ homeDir: state.home })
    const ctx = fx.contextOf(state)
    const preview = await service.deleteMany(ctx, ['session-a'], { dryRun: true })
    /* The preview discloses every binding with the facts the delete judges by — the
     * role, the status, and whether the scheduler's service can remove it — so the
     * dialog can say which tasks go and which stay. */
    assert.deepEqual(
      preview.planned[0].schedule.map((entry) => [entry.taskId, entry.role, entry.status, entry.removable]),
      [
        ['task-active', 'target', 'active', true],
        ['task-involved', 'involved', 'active', false],
        ['task-paused', 'target', 'paused', false],
        ['task-pending', 'pending', 'active', false],
      ],
    )
    const outcome = await service.deleteMany(ctx, ['session-a'])
    /* One task delivered to the gone Session; the other three are user data with
     * delivery history attached and are kept. */
    assert.deepEqual(outcome.deleted[0].schedule, { removed: 1, kept: 3, failed: 0 })
    assert.equal(state.schedule.has('task-active'), false)
    for (const id of ['task-paused', 'task-pending', 'task-involved']) {
      assert.equal(state.schedule.has(id), true, `${id} must be kept`)
    }
  } finally {
    await fx.destroyFixture(state)
  }
})

test('a delete keeps every schedule task when the scheduler service is absent', async () => {
  const state = await fx.createFixture()
  try {
    fx.installProjectionDomain(state)
    fx.addWorkspace(state, 'W1', ['session-a'])
    await fx.addSession(state, 'session-a', { archived: true })
    fx.addScheduleTask(state, 'task-bound', { sessionId: 'session-a' })
    const service = createService({ homeDir: state.home })
    const ctx = fx.contextOf(state)
    const preview = await service.deleteMany(ctx, ['session-a'], { dryRun: true })
    /* No service means no removal: the page is told so before anything happens,
     * instead of promising a task away and quietly leaving it behind. */
    assert.deepEqual(preview.planned[0].schedule.map((entry) => [entry.role, entry.removable]), [['target', false]])
    const outcome = await service.deleteMany(ctx, ['session-a'])
    assert.deepEqual(outcome.deleted[0].schedule, { removed: 0, kept: 1, failed: 0 })
    assert.equal(state.schedule.has('task-bound'), true)
    /* Keeping a secondary effect is not a failed delete: the Session itself is gone. */
    assert.equal(outcome.deleted[0].complete, true)
  } finally {
    await fx.destroyFixture(state)
  }
})

test('a seam delete that leaves an unaccounted file reports the directory as kept', async () => {
  const state = await fx.createFixture()
  try {
    fx.addWorkspace(state, 'W1', ['session-a'])
    await fx.addSession(state, 'session-a', { archived: true })
    /* Two things the seam will not touch: an entry the plugin cannot account for
     * (which is a reason to keep the directory) and a derived temp file (which is
     * still counted in `bytes`, so the released figure has to come from a fresh
     * scan rather than from the pre-delete budget). */
    await fx.addExtraFile(state, 'session-a', 'notes.txt')
    await fx.addDerivedFile(state, 'session-a')
    const service = createService({ homeDir: state.home })
    const ctx = fx.contextOf(state)
    /* A Host reservation that really removes the log and nothing else. */
    const log = fx.logPath(state, 'session-a')
    ctx.sessionPersistence.capabilities = () => ({ delete: true })
    ctx.sessionPersistence.reserveDeletion = async (id) => ({
      delete: async () => {
        state.snapshots.delete(id)
        await fs.rm(log, { force: true })
      },
      release: async () => {},
    })
    const preview = await service.deleteMany(ctx, ['session-a'], { dryRun: true })
    const before = preview.planned[0].bytes
    const outcome = await service.deleteMany(ctx, ['session-a'])
    /* `via: 'seam'` is honest — the log went through the Host — but the numbers now
     * come from a fresh scan instead of the pre-delete budget. */
    assert.equal(outcome.deleted[0].via, 'seam')
    assert.equal(outcome.deleted[0].dirKept, true)
    assert.equal(outcome.deleted[0].bytes < before, true)
  } finally {
    await fx.destroyFixture(state)
  }
})

test('a resident Session title is cached by its log watermark and refolded when it moves', async () => {
  const state = await fx.createFixture()
  try {
    fx.addWorkspace(state, 'W1', ['session-a'])
    await fx.addSession(state, 'session-a', { live: true })
    const service = createService({ homeDir: state.home })
    const ctx = fx.contextOf(state)
    const first = await service.listSessions(ctx)
    assert.equal(first.active[0].title, 'T session-a')
    assert.equal(state.titleCalls.length, 1)
    /* The persistence revision is a file fingerprint and does not move until the
     * next durable write; the live watermark (`seq`, the log length) does not move
     * either while the Session is unchanged, so the second list reuses the fold. */
    const second = await service.listSessions(ctx)
    assert.equal(state.titleCalls.length, 1, 'an unchanged resident Session must not be folded on every refresh')
    assert.equal(second.active[0].title, 'T session-a')
    /* A new title event moves the watermark: the next list folds again and serves
     * the new name, never the stale cached one. */
    state.titleOverrides.set('session-a', 'T session-a renamed')
    state.liveSeq.set('session-a', 1)
    const third = await service.listSessions(ctx)
    assert.equal(state.titleCalls.length, 2)
    assert.deepEqual(state.titleCalls[1], ['session-a'])
    assert.equal(third.active[0].title, 'T session-a renamed')
  } finally {
    await fx.destroyFixture(state)
  }
})

test('a delete removes the schedule task bound to the Session and reports the rest', async () => {
  const state = await fx.createFixture()
  try {
    fx.installProjectionDomain(state)
    fx.addWorkspace(state, 'W1', ['session-a', 'session-b'])
    await fx.addSession(state, 'session-a', { archived: true })
    await fx.addSession(state, 'session-b', { archived: true })
    fx.addScheduleTask(state, 'task-bound', { sessionId: 'session-a' })
    fx.addScheduleTask(state, 'task-involved', { involved: ['session-a'] })
    fx.addScheduleTask(state, 'task-other', { sessionId: 'session-b' })
    /* Removal goes through the scheduler's own service, so a Host that has it is the
     * only shape where anything is removable at all. */
    fx.installScheduleService(state)
    const service = createService({ homeDir: state.home })
    const ctx = fx.contextOf(state)
    const preview = await service.deleteMany(ctx, ['session-a'], { dryRun: true })
    assert.deepEqual(
      preview.planned[0].schedule.map((entry) => [entry.taskId, entry.role, entry.removable]).sort(),
      [['task-bound', 'target', true], ['task-involved', 'involved', false]],
    )
    const outcome = await service.deleteMany(ctx, ['session-a'])
    assert.deepEqual(outcome.deleted[0].schedule, { removed: 1, kept: 1, failed: 0 })
    assert.equal(state.schedule.has('task-bound'), false)
    assert.equal(state.schedule.has('task-involved'), true)
    assert.equal(state.schedule.has('task-other'), true)
  } finally {
    await fx.destroyFixture(state)
  }
})

test('leftover-cache cleanup also purges orphaned backup documents', async () => {
  const state = await fx.createFixture()
  try {
    fx.addWorkspace(state, 'W1', ['session-a'])
    await fx.addSession(state, 'session-a', { archived: true })
    const orphan = await fx.addProjectionBackup(state, 'session-old')
    const kept = await fx.addProjectionBackup(state, 'session-a')
    const service = createService({ homeDir: state.home })
    const ctx = fx.contextOf(state)
    const survey = await service.residue(ctx)
    assert.equal(survey.count, 1)
    assert.deepEqual(survey.backups, { count: 1, ids: [orphan] })
    const purged = await service.purgeResidue(ctx, { dryRun: true })
    assert.equal(purged.planned, 1)
    assert.equal(await exists(join(fx.projectionDir(state), orphan)), true)
    const real = await service.purgeResidue(ctx)
    assert.equal(real.removed, 1)
    assert.equal(await exists(join(fx.projectionDir(state), orphan)), false)
    assert.equal(await exists(join(fx.projectionDir(state), kept)), true)
  } finally {
    await fx.destroyFixture(state)
  }
})

test('a resident request is never counted as a failed compensation attempt', async () => {
  const state = await fx.createFixture()
  try {
    fx.addWorkspace(state, 'W1', ['session-a'])
    await fx.addSession(state, 'session-a', { archived: true, live: true })
    const service = createService({ homeDir: state.home })
    const ctx = fx.contextOf(state)
    await service.deleteMany(ctx, ['session-a'])
    for (let tick = 0; tick < 15; tick += 1) await service.compensate(ctx)
    const queue = await readQueue(state)
    assert.equal(queue.entries['session-a'].attempts, 0)
    assert.equal(await exists(fx.logPath(state, 'session-a')), true)
  } finally {
    await fx.destroyFixture(state)
  }
})

test('leftover-cache cleanup refuses to guess when the storage listing fails', async () => {
  const state = await fx.createFixture()
  try {
    fx.installProjectionDomain(state)
    state.projection.set('session-old', true)
    state.listFailures = true
    const service = createService({ homeDir: state.home })
    const ctx = fx.contextOf(state)
    assert.deepEqual(await service.residue(ctx), { ok: false, error: 'storage-unreadable' })
    assert.deepEqual(await service.purgeResidue(ctx), { ok: false, error: 'storage-unreadable' })
    assert.equal(state.projection.has('session-old'), true)
  } finally {
    await fx.destroyFixture(state)
  }
})

test('purgeResidue honours a dry run', async () => {
  const state = await fx.createFixture()
  try {
    fx.installProjectionDomain(state)
    state.projection.set('session-old', true)
    state.projection.set('session-older', true)
    const service = createService({ homeDir: state.home })
    const ctx = fx.contextOf(state)
    const dry = await service.purgeResidue(ctx, { dryRun: true })
    assert.equal(dry.planned, 2)
    assert.equal(state.projection.size, 2)
    const real = await service.purgeResidue(ctx)
    assert.equal(real.removed, 2)
    assert.equal(state.projection.size, 0)
  } finally {
    await fx.destroyFixture(state)
  }
})

test('a republished generation aborts the delete before accounting is touched', async () => {
  const state = await fx.createFixture()
  try {
    fx.addWorkspace(state, 'W1', ['session-a'])
    await fx.addSession(state, 'session-a', { archived: true })
    const path = fx.logPath(state, 'session-a')
    const service = createService({
      homeDir: state.home,
      effects: {
        unlink: async (target) => {
          await fs.unlink(target)
          /* Simulate a writer republishing a generation between plan and apply. */
          if (target === path) await fs.writeFile(target, 'regenerated')
        },
      },
    })
    const outcome = await service.deleteMany(fx.contextOf(state), ['session-a'])
    assert.equal(outcome.deleted.length, 0)
    assert.equal(outcome.failed[0].error, 'verify-failed')
    assert.equal(outcome.failed[0].detail, 'log-still-present')
    assert.equal(state.detachCalls.length, 0)
    assert.equal(state.unarchiveCalls.length, 0)
    assert.equal(await exists(path), true)
  } finally {
    await fx.destroyFixture(state)
  }
})

test('the row-menu case deletes an open, never-archived Session', async () => {
  const state = await fx.createFixture()
  try {
    /* Exactly what the sidebar offers: a Session nobody archived, open right now. */
    fx.addWorkspace(state, 'W1', ['session-open'])
    await fx.addSession(state, 'session-open', { live: true })
    const service = createService({ homeDir: state.home })
    const ctx = fx.contextOf(state)
    const outcome = await service.deleteMany(ctx, ['session-open'], { force: true })
    assert.deepEqual(outcome.failed, [])
    assert.equal(outcome.deleted.length, 1)
    assert.equal(outcome.deleted[0].resident, true)
    assert.equal(await exists(fx.logPath(state, 'session-open')), false)
    assert.deepEqual(state.detachCalls, ['session-open'])
    assert.deepEqual(state.emits, [['api-session/removed', 'session-open']])
    const queue = await readQueue(state)
    assert.equal(queue.entries['session-open'].force, true)
  } finally {
    await fx.destroyFixture(state)
  }
})

test('an unarchived idle Session is deletable, and a running one is not', async () => {
  const state = await fx.createFixture()
  try {
    fx.addWorkspace(state, 'W1', ['session-idle', 'session-busy'])
    await fx.addSession(state, 'session-idle')
    await fx.addSession(state, 'session-busy', { running: true })
    const service = createService({ homeDir: state.home })
    const listed = await service.listSessions(fx.contextOf(state))
    /* The settings page offers the delete button on both groups now; what blocks a
     * row is a running Turn (or a queued delete), not its archive state. */
    assert.equal(listed.active.find((row) => row.id === 'session-idle').canDelete, true)
    assert.equal(listed.active.find((row) => row.id === 'session-busy').canDelete, false)
  } finally {
    await fx.destroyFixture(state)
  }
})

test('delete drops the registry pin, so no authority still names the Session', async () => {
  const state = await fx.createFixture()
  try {
    fx.addWorkspace(state, 'W1', ['session-a'])
    /* Pinned and not archived is the realistic shape: a row-menu delete admits an
     * unarchived Session through `force`, and archiving is what would clear the pin. */
    await fx.addSession(state, 'session-a', { pinned: true })
    const service = createService({ homeDir: state.home })
    const ctx = fx.contextOf(state)
    const outcome = await service.deleteMany(ctx, ['session-a'], { force: true })
    assert.equal(outcome.deleted.length, 1)
    assert.equal(outcome.deleted[0].complete, true)
    assert.deepEqual(state.unpinCalls, ['session-a'])
    assert.deepEqual([...state.pinned], [])
    assert.deepEqual(outcome.partial, [])
    assert.deepEqual(state.emits, [['api-session/removed', 'session-a']])
  } finally {
    await fx.destroyFixture(state)
  }
})

test('a pin the registry refuses to release is reported instead of claimed gone', async () => {
  const state = await fx.createFixture()
  try {
    fx.addWorkspace(state, 'W1', ['session-a'])
    await fx.addSession(state, 'session-a', { pinned: true })
    state.unpinFailures.add('session-a')
    const service = createService({ homeDir: state.home })
    const ctx = fx.contextOf(state)
    const outcome = await service.deleteMany(ctx, ['session-a'], { force: true })
    /* The files are gone, but the registry still names the id: that is a bookkeeping
     * leftover, not a finished delete. */
    assert.equal(outcome.deleted.length, 1)
    assert.equal(outcome.deleted[0].complete, false)
    assert.equal(outcome.deleted[0].remaining, 'still-pinned')
    assert.deepEqual(outcome.partial, [{ id: 'session-a', step: 'accounting', detail: 'still-pinned' }])
    assert.deepEqual([...state.pinned], ['session-a'])
    assert.equal(state.emits.length, 0, 'a leftover is not announced as a removal')
    assert.equal(state.logs.some(([, message]) => message.includes("releasing 'session-a' (unpin) failed")), true)
    const queue = await readQueue(state)
    assert.equal(queue.entries['session-a'].reason, 'partial')
    assert.equal(queue.entries['session-a'].force, true)
  } finally {
    await fx.destroyFixture(state)
  }
})
