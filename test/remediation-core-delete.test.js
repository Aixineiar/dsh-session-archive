/**
 * Remediation regressions for the backend core (delete pipeline, activity
 * admission, persistence of the pending-deletion queue, footprint projections,
 * cascade previews, archive/detach batching and backend support).
 *
 * Every fixture is a temporary Harness home with an explicit `homeDir`; no real
 * profile or session data is touched.
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import * as fs from 'node:fs/promises'
import { join } from 'node:path'

import { createService } from '../lib/archive-service.js'
import { createTombstoneStore } from '../lib/tombstones.js'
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

/** A service whose queue-temp writes are counted, to prove batch coalescing. */
function countingQueueWrites() {
  const counter = {
    writes: 0,
    effects: {
      writeFile: async (path, ...rest) => {
        if (String(path).endsWith('tombstones.json.tmp')) counter.writes += 1
        return fs.writeFile(path, ...rest)
      },
    },
  }
  return counter
}

/** A service whose queue-temp writes always fail with ENOSPC. */
function failingQueueWrites() {
  return {
    writeFile: async (path, ...rest) => {
      if (String(path).endsWith('tombstones.json.tmp')) {
        const error = new Error('ENOSPC: no space left on device')
        error.code = 'ENOSPC'
        throw error
      }
      return fs.writeFile(path, ...rest)
    },
  }
}

/* ------------------------------------------------------- D10-#2 / ST-07(a) */

test('TK-4: overlapping compensation passes coalesce; busy never consumes a retry', async () => {
  const state = await fx.createFixture()
  try {
    fx.addWorkspace(state, 'W1', ['session-a'])
    await fx.addSession(state, 'session-a', { archived: true, live: true })
    const service = createService({ homeDir: state.home })
    const firstCtx = fx.contextOf(state)
    /* Queue a deferred resident deletion, then release the Session so the
     * compensation pass has real work to do. */
    const deferred = await service.deleteMany(firstCtx, ['session-a'])
    assert.deepEqual(deferred.deferred, [{ id: 'session-a', reason: 'resident' }])
    state.live.delete('session-a')

    /* Hold the first delete inside the registry write queue (its artifact span). */
    let entered = false
    let releaseGate
    const gate = new Promise((resolve) => { releaseGate = resolve })
    state.operationQueue = async (operation) => {
      if (!entered) {
        entered = true
        await gate
      }
      return operation()
    }
    /* The context captures the registry queue at build time. */
    const ctx = fx.contextOf(state)
    const pending = service.compensate(ctx)
    for (let tick = 0; tick < 1000 && !entered; tick += 1) await new Promise((resolve) => setImmediate(resolve))
    assert.equal(entered, true, 'the first compensation reached the registry queue')

    /* The timer/retry button lands while the first pass still owns the id. The
     * pass is single-flight: the overlap answers busy and does not touch the
     * queue at all. */
    const overlap = await service.compensate(ctx)
    assert.equal(overlap.ok, true)
    assert.equal(overlap.busy, true)
    assert.equal(overlap.checked, 0)
    assert.equal(overlap.completed, 0)
    const during = await readQueue(state)
    assert.equal(during.entries['session-a'].attempts, 0)
    assert.equal(during.entries['session-a'].lastError ?? null, null)

    releaseGate()
    const result = await pending
    assert.equal(result.ok, true)
    assert.equal(result.completed, 1)
    assert.equal(result.dropped, 0)
    assert.equal(await exists(fx.logPath(state, 'session-a')), false)
    /* The completed entry is gone; at no point did the overlap record a failed
     * attempt against it. */
    const after = await readQueue(state)
    assert.deepEqual(Object.keys(after.entries), [])
  } finally {
    await fx.destroyFixture(state)
  }
})

test('TK-4: a direct delete holding the id makes compensation skip busy without a failed attempt', async () => {
  const state = await fx.createFixture()
  try {
    fx.addWorkspace(state, 'W1', ['session-a'])
    await fx.addSession(state, 'session-a', { archived: true, live: true })
    const service = createService({ homeDir: state.home })
    const ctx = fx.contextOf(state)

    /* Queue a resident deletion first, then release the Session so a later pass
     * would happily finish it. */
    const deferred = await service.deleteMany(ctx, ['session-a'])
    assert.deepEqual(deferred.deferred, [{ id: 'session-a', reason: 'resident' }])
    state.live.delete('session-a')

    let entered = false
    let releaseGate
    const gate = new Promise((resolve) => { releaseGate = resolve })
    state.operationQueue = async (operation) => {
      if (!entered) {
        entered = true
        await gate
      }
      return operation()
    }
    /* A fresh context captures the registry queue installed above. */
    const queuedCtx = fx.contextOf(state)
    /* A forced delete from another tab takes the in-flight guard for the id. */
    const pending = service.deleteMany(queuedCtx, ['session-a'], { force: true })
    for (let tick = 0; tick < 1000 && !entered; tick += 1) await new Promise((resolve) => setImmediate(resolve))
    assert.equal(entered, true, 'the forced delete reached the registry queue')

    const summary = await service.compensate(queuedCtx)
    assert.equal(summary.ok, true)
    assert.equal(summary.completed, 0)
    assert.equal(summary.partial, 0)
    const waitingQueue = await readQueue(state)
    /* Busy is "in flight", not a failed attempt. */
    assert.equal(waitingQueue.entries['session-a'].attempts, 0)
    assert.equal(waitingQueue.entries['session-a'].lastError ?? null, null)

    releaseGate()
    const outcome = await pending
    assert.equal(outcome.deleted[0].complete, true)
    assert.equal(await exists(fx.logPath(state, 'session-a')), false)
  } finally {
    await fx.destroyFixture(state)
  }
})

test('ST-07(a): active and running refusals during compensation are waiting states, not failures', async () => {
  const state = await fx.createFixture()
  try {
    fx.addWorkspace(state, 'W1', ['session-a'])
    await fx.addSession(state, 'session-a', { archived: true, live: true })
    const service = createService({ homeDir: state.home })
    const ctx = fx.contextOf(state)
    await service.deleteMany(ctx, ['session-a'])
    state.live.delete('session-a')

    /* The Agent is idle, but a Host activity listener names the Session. */
    fx.setActive(state, 'session-a')
    for (let tick = 0; tick < 15; tick += 1) await service.compensate(ctx)
    let queue = await readQueue(state)
    assert.equal(queue.entries['session-a'].attempts, 0)
    assert.equal(queue.entries['session-a'].lastError ?? null, null)
    assert.equal(await exists(fx.logPath(state, 'session-a')), true)

    /* A running Turn is the other waiting state. */
    state.activity.delete('session-a')
    state.running.add('session-a')
    for (let tick = 0; tick < 15; tick += 1) await service.compensate(ctx)
    queue = await readQueue(state)
    assert.equal(queue.entries['session-a'].attempts, 0)
    assert.equal(await exists(fx.logPath(state, 'session-a')), true)

    /* Once the work settles the same queued deletion completes. */
    state.running.delete('session-a')
    const done = await service.compensate(ctx)
    assert.equal(done.dropped, 0)
    assert.equal(done.completed, 1)
    assert.equal(await exists(fx.logPath(state, 'session-a')), false)
    assert.deepEqual(Object.keys((await readQueue(state)).entries), [])
  } finally {
    await fx.destroyFixture(state)
  }
})

/* -------------------------------------------- D10-#1 / ST-07(b) / ST-09 */

test('TK-6: the Host activity waterfall blocks deletion (force or not) and keeps the log', async () => {
  const state = await fx.createFixture()
  try {
    fx.addWorkspace(state, 'W1', ['session-a'])
    /* Agent idle, Session not resident: only the Host waterfall reports activity. */
    await fx.addSession(state, 'session-a', { archived: true })
    fx.setActive(state, 'session-a')
    const service = createService({ homeDir: state.home })
    const ctx = fx.contextOf(state)

    for (const options of [{}, { force: true }]) {
      const outcome = await service.deleteMany(ctx, ['session-a'], options)
      assert.deepEqual(outcome.failed, [{ id: 'session-a', error: 'active' }])
      assert.deepEqual(outcome.deleted, [])
      assert.equal(await exists(fx.logPath(state, 'session-a')), true)
      assert.equal(state.detachCalls.length, 0)
      assert.equal(state.unarchiveCalls.length, 0)
      assert.equal(state.emits.length, 0)
    }
    assert.equal(await exists(join(state.home, 'session-archive', 'tombstones.json')), false)

    /* The list uses the same gate: the row must not look deletable. */
    const listed = await service.listSessions(ctx)
    const row = listed.archived.find((entry) => entry.id === 'session-a')
    assert.equal(row.running, true)
    assert.equal(row.canDelete, false)
    assert.equal(listed.active.some((entry) => entry.id === 'session-a'), false)
  } finally {
    await fx.destroyFixture(state)
  }
})

test('TK-6: a cascade checks every child against the activity waterfall', async () => {
  const state = await fx.createFixture()
  try {
    fx.addWorkspace(state, 'W1', ['session-parent'])
    await fx.addSession(state, 'session-parent', { archived: true })
    await fx.addSession(state, 'sub-1', { parent: 'session-parent', origin: 'subagent', depth: 1 })
    fx.setActive(state, 'sub-1')
    const service = createService({ homeDir: state.home })
    const outcome = await service.deleteMany(fx.contextOf(state), ['session-parent'], { force: true })
    assert.deepEqual(outcome.deleted.map((item) => item.id), ['session-parent'])
    assert.deepEqual(outcome.failed, [{ id: 'sub-1', error: 'active' }])
    assert.equal(await exists(fx.sessionDir(state, 'sub-1')), true)
    assert.equal(await exists(fx.sessionDir(state, 'session-parent')), false)
  } finally {
    await fx.destroyFixture(state)
  }
})

test('ST-09: a throwing activity listener is fail-closed for delete and list; no waterfall falls back', async () => {
  const state = await fx.createFixture()
  try {
    fx.addWorkspace(state, 'W1', ['session-a'])
    await fx.addSession(state, 'session-a', { archived: true })
    state.activityErrors.add('session-a')
    const service = createService({ homeDir: state.home })
    const ctx = fx.contextOf(state)

    for (const options of [{}, { force: true }]) {
      const outcome = await service.deleteMany(ctx, ['session-a'], options)
      assert.deepEqual(outcome.failed, [{ id: 'session-a', error: 'active' }])
      assert.equal(await exists(fx.logPath(state, 'session-a')), true)
    }
    assert.equal(state.logs.some(([level, message]) => level === 'warn' && message.includes("reading the activity of 'session-a' failed")), true)

    const listed = await service.listSessions(ctx)
    const row = listed.archived.find((entry) => entry.id === 'session-a')
    assert.equal(row.running, true)
    assert.equal(row.canDelete, false)

    /* A build without the waterfall capability keeps the old agentRunning +
     * residency gate instead of refusing everything. */
    const fallbackCtx = fx.contextOf(state)
    delete fallbackCtx.waterfall
    const fallback = await service.deleteMany(fallbackCtx, ['session-a'], { force: true })
    assert.deepEqual(fallback.failed, [])
    assert.equal(fallback.deleted.length, 1)
    assert.equal(await exists(fx.logPath(state, 'session-a')), false)
  } finally {
    await fx.destroyFixture(state)
  }
})

test('ST-09: with no waterfall capability at all, agentRunning still blocks and an idle delete proceeds', async () => {
  const state = await fx.createFixture()
  try {
    fx.addWorkspace(state, 'W1', ['session-idle', 'session-running'])
    await fx.addSession(state, 'session-idle', { archived: true })
    await fx.addSession(state, 'session-running', { archived: true, running: true })
    const service = createService({ homeDir: state.home })
    const ctx = fx.contextOf(state)
    delete ctx.waterfall
    const outcome = await service.deleteMany(ctx, ['session-idle', 'session-running'], { force: true })
    assert.deepEqual(outcome.deleted.map((item) => item.id), ['session-idle'])
    assert.deepEqual(outcome.failed, [{ id: 'session-running', error: 'running' }])
    assert.equal(await exists(fx.logPath(state, 'session-running')), true)
    /* list keeps reporting the running row as not deletable without the seam. */
    const listed = await service.listSessions(fx.contextOf(state))
    assert.equal(listed.archived.find((row) => row.id === 'session-running').canDelete, false)
  } finally {
    await fx.destroyFixture(state)
  }
})

/* ---------------------------------------------------------------- D8-#1 */

test('TK-8: a tampered child id never enters the cascade, the rewind path or any directory', async () => {
  const state = await fx.createFixture()
  try {
    fx.addWorkspace(state, 'W1', ['parent-clean'])
    await fx.addSession(state, 'parent-clean', { archived: true, bytes: 32 })
    /* Sentinels in the places the raw joins used to resolve to. */
    await fs.mkdir(join(state.home, 'decoy'), { recursive: true })
    await fs.writeFile(join(state.home, 'decoy', 'precious.txt'), 'keep')
    await fs.mkdir(join(state.home, 'rewind-snapshots', 'parent-clean', 'versions'), { recursive: true })
    await fs.writeFile(join(state.home, 'rewind-snapshots', 'parent-clean', 'versions', 'blob'), 'x'.repeat(20))
    await fs.writeFile(join(state.home, 'outside.txt'), 'keep-outside')

    const malicious = ['..', '../decoy', '../../outside', '.', '/etc/passwd', 'C:\\evil', 'a/b', 'a\\b']
    for (const childId of malicious) {
      /* In-memory only: the fixture writes a real file for non-pending ids. */
      await fx.addSession(state, childId, { pending: true, parent: 'parent-clean', origin: 'subagent', depth: 1 })
    }
    const service = createService({ homeDir: state.home })
    const ctx = fx.contextOf(state)
    const footprint = await service.footprint(ctx, ['parent-clean'])
    assert.deepEqual(footprint.items[0].children, [])
    assert.deepEqual(footprint.items[0].subagentChildren, [])

    const outcome = await service.deleteMany(ctx, ['parent-clean'], { force: true })
    assert.deepEqual(outcome.deleted.map((item) => item.id), ['parent-clean'])
    assert.deepEqual(outcome.failed, [])
    /* The legitimate own rewind snapshots still go with the Session. */
    assert.equal(await exists(join(state.home, 'rewind-snapshots', 'parent-clean')), false)
    /* Nothing outside it was removed, and none of the tampered rows was touched. */
    assert.equal(await exists(join(state.home, 'decoy', 'precious.txt')), true)
    assert.equal(await exists(join(state.home, 'outside.txt')), true)
    for (const childId of malicious) assert.equal(state.snapshots.has(childId), true, childId)
    assert.equal(await exists(join(state.home, 'session-archive', 'tombstones.json')), false)

    /* A direct non-plain request is refused explicitly by the service too. */
    const direct = await service.deleteMany(fx.contextOf(state), ['../decoy'], { force: true })
    assert.deepEqual(direct.deleted, [])
    assert.deepEqual(direct.failed, [{ id: '../decoy', error: 'invalid-id' }])
    assert.equal(await exists(join(state.home, 'decoy', 'precious.txt')), true)
    assert.equal(await exists(join(state.home, 'outside.txt')), true)
  } finally {
    await fx.destroyFixture(state)
  }
})

/* ------------------------------------------------- D7-#1 / D7-#2 / D2-#3 */

test('TK-15: a forced partial deletion stays visible in the list as accounting-pending', async () => {
  const state = await fx.createFixture()
  try {
    fx.installProjectionDomain(state)
    state.projection.set('session-a', true)
    fx.addWorkspace(state, 'W1', ['session-a'])
    await fx.addSession(state, 'session-a', { archived: true })
    state.detachFailures.add('session-a')
    const service = createService({ homeDir: state.home })
    const ctx = fx.contextOf(state)
    const outcome = await service.deleteMany(ctx, ['session-a'], { force: true })
    assert.deepEqual(outcome.partial, [{ id: 'session-a', step: 'accounting', detail: 'still-accounted' }])
    const queue = await readQueue(state)
    assert.equal(queue.entries['session-a'].reason, 'partial')
    assert.equal(queue.entries['session-a'].force, true)

    const listed = await service.listSessions(ctx)
    assert.deepEqual(listed.partial, ['session-a'])
    assert.deepEqual(listed.pendingDeletion, [])
    const row = listed.archived.find((entry) => entry.id === 'session-a')
    assert.equal(row.accountingPending, true)
    assert.equal(row.pendingDelete, false)
    assert.equal(row.canDelete, true)
    const info = await service.footprint(ctx, ['session-a'])
    assert.equal(info.items[0].pendingDelete, false)

    /* The forced partial is retried by the sweep path and converges. */
    state.detachFailures.delete('session-a')
    const summary = await service.compensate(ctx)
    assert.equal(summary.dropped, 0)
    assert.equal(state.archived.has('session-a'), false)
    assert.deepEqual(Object.keys((await readQueue(state)).entries), [])
    const after = await service.listSessions(ctx)
    assert.deepEqual(after.partial, [])
  } finally {
    await fx.destroyFixture(state)
  }
})

test('TK-23/TK-24: footprint and delete dry run share one projection; own backups are disclosed and deleted', async () => {
  const state = await fx.createFixture()
  try {
    fx.addWorkspace(state, 'W1', ['session-a'])
    await fx.addSession(state, 'session-a', { archived: true, bytes: 128 })
    const rewind = join(state.home, 'rewind-snapshots', 'session-a')
    await fs.mkdir(join(rewind, 'versions'), { recursive: true })
    await fs.writeFile(join(rewind, 'meta.json'), '{"store":3}')
    await fs.writeFile(join(rewind, 'versions', 'blob-1'), 'x'.repeat(40))
    fx.installSpillStore(state)
    await fx.addSpillFile(state, 'session-a', 'tool-output', 's'.repeat(25))
    fx.installScheduleDomain(state)
    fx.addScheduleTask(state, 'task-bound', { sessionId: 'session-a' })
    fx.installScheduleService(state)

    /* File-backed projection store: the Session record plus its own backup. */
    const storeDir = fx.projectionDir(state)
    await fs.mkdir(storeDir, { recursive: true })
    await fs.writeFile(join(storeDir, 'session-a.json'), '{"first":"secret"}')
    const ownBackup = await fx.addProjectionBackup(state, 'session-a')
    const siblingBackup = await fx.addProjectionBackup(state, 'session-ab')

    const service = createService({ homeDir: state.home })
    const ctx = fx.contextOf(state)
    const footprint = await service.footprint(ctx, ['session-a'])
    const item = footprint.items[0]
    const preview = await service.deleteMany(ctx, ['session-a'], { dryRun: true })
    const planned = preview.planned[0]

    assert.equal(item.bytes, 128 + 11 + 40 + 25)
    assert.equal(planned.bytes, item.bytes)
    assert.deepEqual(planned.rewind, item.rewind)
    assert.deepEqual(planned.rewind, { files: 2, bytes: 51 })
    assert.deepEqual(planned.spill, item.spill)
    assert.deepEqual(planned.spill, { files: 1, bytes: 25 })
    assert.equal(item.cache, true)
    assert.equal(planned.cache, true)
    assert.equal(item.cacheBackups, 1)
    assert.equal(planned.cacheBackups, 1)
    assert.equal(item.cacheBytes, 20)
    assert.equal(planned.cacheBytes, 20)
    assert.deepEqual(item.schedule.map((entry) => entry.taskId), ['task-bound'])
    assert.deepEqual(item.keptChildren, [])
    /* A dry run changes nothing: the backup is still there. */
    assert.equal(await exists(join(storeDir, ownBackup)), true)

    const outcome = await service.deleteMany(ctx, ['session-a'])
    assert.equal(outcome.deleted[0].complete, true)
    assert.equal(outcome.deleted[0].cacheBackups, 1)
    assert.equal(outcome.deleted[0].bytes, item.bytes, 'the actual release matches both previews')
    assert.equal(await exists(join(storeDir, ownBackup)), false)
    assert.equal(await exists(join(storeDir, 'session-a.json')), false)
    assert.equal(await exists(join(storeDir, siblingBackup)), true, "a prefix sibling's backup is not this Session's")
    assert.equal(await exists(rewind), false)
    assert.equal(await exists(fx.spillDir(state, 'session-a')), false)
    assert.equal(state.schedule.has('task-bound'), false)
  } finally {
    await fx.destroyFixture(state)
  }
})

/* ---------------------------------------------------------------- D11-#2 */

test('TK-26: an unwritable pending-deletion queue refuses an ENOSPC force/deferred delete without touching the log', async () => {
  for (const force of [false, true]) {
    const state = await fx.createFixture()
    try {
      fx.addWorkspace(state, 'W1', ['session-a'])
      await fx.addSession(state, 'session-a', { archived: true, live: true })
      const service = createService({ homeDir: state.home, effects: failingQueueWrites() })
      const ctx = fx.contextOf(state)
      const outcome = await service.deleteMany(ctx, ['session-a'], force ? { force: true } : {})
      assert.deepEqual(outcome.deleted, [])
      assert.deepEqual(outcome.deferred, [])
      assert.deepEqual(outcome.failed, [{ id: 'session-a', error: 'queue-write-failed' }])
      assert.equal(await exists(fx.logPath(state, 'session-a')), true)
      assert.equal(await exists(join(state.home, 'session-archive', 'tombstones.json')), false)
      assert.equal(state.detachCalls.length, 0)
      assert.equal(state.emits.length, 0)
      /* The queue write failure is visible in the Host log through ctx.logger. */
      assert.equal(state.logs.some(([level, message]) => level === 'warn'
        && message.includes('writing the pending-deletion queue') && message.includes('ENOSPC')), true)
    } finally {
      await fx.destroyFixture(state)
    }
  }
})

test('TK-26: a partial whose tombstone cannot be persisted reports durable:false and logs it', async () => {
  const state = await fx.createFixture()
  try {
    fx.addWorkspace(state, 'W1', ['session-a'])
    await fx.addSession(state, 'session-a', { archived: true })
    state.detachFailures.add('session-a')
    const service = createService({ homeDir: state.home, effects: failingQueueWrites() })
    const ctx = fx.contextOf(state)
    const outcome = await service.deleteMany(ctx, ['session-a'])
    assert.deepEqual(outcome.partial, [{ id: 'session-a', step: 'accounting', detail: 'still-accounted', durable: false }])
    assert.equal(outcome.deleted[0].complete, false)
    assert.equal(outcome.deleted[0].durable, false)
    assert.equal(await exists(fx.logPath(state, 'session-a')), false)
    assert.equal(await exists(join(state.home, 'session-archive', 'tombstones.json')), false)
    assert.equal(state.logs.some(([level, message]) => level === 'warn' && message.includes('could not be written to the pending-deletion queue')), true)
  } finally {
    await fx.destroyFixture(state)
  }
})

/* ---------------------------------------------------------------- D11-#3 */

test('TK-27: a refused schedule removal keeps the task, reports partial and is retried by compensation', async () => {
  const state = await fx.createFixture()
  try {
    fx.addWorkspace(state, 'W1', ['session-a'])
    await fx.addSession(state, 'session-a', { archived: true })
    fx.installScheduleDomain(state)
    fx.addScheduleTask(state, 'task-bound', { sessionId: 'session-a' })
    fx.installScheduleService(state, { refuse: true })
    const service = createService({ homeDir: state.home })
    const ctx = fx.contextOf(state)
    const preview = await service.deleteMany(ctx, ['session-a'], { dryRun: true })
    assert.deepEqual(preview.planned[0].schedule.map((entry) => [entry.taskId, entry.removable]), [['task-bound', true]])

    const outcome = await service.deleteMany(ctx, ['session-a'])
    assert.equal(outcome.deleted.length, 1)
    assert.equal(outcome.deleted[0].complete, false)
    assert.equal(outcome.deleted[0].remaining, 'schedule-failed')
    assert.equal(outcome.deleted[0].announced, true)
    assert.deepEqual(outcome.deleted[0].schedule, { removed: 0, kept: 0, failed: 1 })
    assert.deepEqual(outcome.partial, [{ id: 'session-a', step: 'schedule', detail: 'schedule-failed' }])
    assert.equal(state.schedule.has('task-bound'), true, 'the scheduler kept the task')
    assert.equal(await exists(fx.logPath(state, 'session-a')), false)
    let queue = await readQueue(state)
    assert.equal(queue.entries['session-a'].reason, 'partial')
    const listed = await service.listSessions(ctx)
    assert.deepEqual(listed.partial, ['session-a'])
    assert.deepEqual(listed.pendingDeletion, [])

    /* The scheduler accepts the removal again: the next pass converges. */
    fx.installScheduleService(state)
    const summary = await service.compensate(ctx)
    assert.equal(summary.completed, 1)
    assert.equal(summary.dropped, 0)
    assert.equal(state.schedule.has('task-bound'), false)
    queue = await readQueue(state)
    assert.deepEqual(Object.keys(queue.entries), [])
    const after = await service.listSessions(ctx)
    assert.deepEqual(after.partial, [])
  } finally {
    await fx.destroyFixture(state)
  }
})

test('TK-27: a schedule failure on a resident sweep is still reported as partial and remains visible', async () => {
  const state = await fx.createFixture()
  try {
    fx.addWorkspace(state, 'W1', ['session-a'])
    await fx.addSession(state, 'session-a', { archived: true, live: true })
    fx.installScheduleDomain(state)
    fx.addScheduleTask(state, 'task-bound', { sessionId: 'session-a' })
    fx.installScheduleService(state, { refuse: true })
    const service = createService({ homeDir: state.home })
    const ctx = fx.contextOf(state)
    const outcome = await service.deleteMany(ctx, ['session-a'], { force: true })
    assert.equal(outcome.deleted[0].complete, false)
    assert.equal(outcome.deleted[0].remaining, 'schedule-failed')
    assert.deepEqual(outcome.partial, [{ id: 'session-a', step: 'schedule', detail: 'schedule-failed' }])
    const listed = await service.listSessions(ctx)
    assert.deepEqual(listed.partial, ['session-a'])
    const queue = await readQueue(state)
    assert.equal(queue.entries['session-a'].reason, 'partial')
    assert.equal(queue.entries['session-a'].force, true)
  } finally {
    await fx.destroyFixture(state)
  }
})

/* ---------------------------------------------------------------- D11-#4 */

test('TK-17: a throwing workspace list refuses delete/list/compensation instead of treating it as empty', async () => {
  const state = await fx.createFixture()
  try {
    fx.addWorkspace(state, 'W1', ['session-a'])
    await fx.addSession(state, 'session-a', { archived: true, live: true })
    const service = createService({ homeDir: state.home })
    const ctx = fx.contextOf(state)
    const deferred = await service.deleteMany(ctx, ['session-a'])
    assert.deepEqual(deferred.deferred, [{ id: 'session-a', reason: 'resident' }])
    state.live.delete('session-a')

    ctx.workspaceRegistry.list = () => { throw new Error('workspace list unavailable') }
    assert.deepEqual(await service.deleteMany(ctx, ['session-a']), { ok: false, error: 'workspace-state-unavailable' })
    assert.deepEqual(await service.deleteMany(ctx, ['session-a'], { force: true }), { ok: false, error: 'workspace-state-unavailable' })
    assert.deepEqual(await service.listSessions(ctx), { ok: false, error: 'workspace-state-unavailable' })
    assert.deepEqual(await service.compensate(ctx), { ok: false, error: 'workspace-state-unavailable' })

    assert.equal(await exists(fx.logPath(state, 'session-a')), true)
    assert.equal(state.detachCalls.length, 0)
    assert.equal(state.unarchiveCalls.length, 0)
    assert.equal(state.emits.length, 0)
    let queue = await readQueue(state)
    assert.equal(queue.entries['session-a'].attempts, 0)
    assert.equal(queue.entries['session-a'].reason, 'resident')
    assert.equal(await exists(fx.logPath(state, 'session-a')), true)

    /* A fresh context whose registry answers again converges the queue. */
    const summary = await service.compensate(fx.contextOf(state))
    assert.equal(summary.completed, 1)
    queue = await readQueue(state)
    assert.deepEqual(Object.keys(queue.entries), [])
  } finally {
    await fx.destroyFixture(state)
  }
})

/* ---------------------------------------------------------- D9-#3 / D9-#4 */

test('TK-20: archiving every member of a workspace uses one archiveAllSessions call; subsets stay per id', async () => {
  const state = await fx.createFixture()
  try {
    const ids = Array.from({ length: 50 }, (_, index) => `session-${String(index).padStart(2, '0')}`)
    fx.addWorkspace(state, 'W1', ids)
    for (const id of ids) await fx.addSession(state, id)
    const service = createService({ homeDir: state.home })
    const ctx = fx.contextOf(state)
    const outcome = await service.archiveMany(ctx, ids)
    assert.equal(outcome.done.length, 50)
    assert.deepEqual(outcome.skipped, [])
    assert.deepEqual(state.archiveAllCalls, ['W1'])
    assert.equal(state.archiveSessionCalls, 0)
    for (const id of ids) assert.equal(state.archived.has(id), true)

    /* A subset must never widen to the whole workspace. */
    fx.addWorkspace(state, 'W2', ['session-x', 'session-y', 'session-z'])
    await fx.addSession(state, 'session-x')
    await fx.addSession(state, 'session-y')
    await fx.addSession(state, 'session-z')
    state.archiveAllCalls.length = 0
    state.archiveSessionCalls = 0
    const subset = await service.archiveMany(ctx, ['session-x'])
    assert.deepEqual(subset.done, ['session-x'])
    assert.deepEqual(state.archiveAllCalls, [])
    assert.equal(state.archiveSessionCalls, 1)
    assert.equal(state.archived.has('session-y'), false)
    assert.equal(state.archived.has('session-z'), false)

    /* archiveWorkspace resolves the membership and takes the same batch path. */
    const second = createService({ homeDir: state.home })
    const workspaceOutcome = await second.archiveWorkspace(fx.contextOf(state), 'W2')
    assert.deepEqual(workspaceOutcome.done.sort(), ['session-y', 'session-z'])
    assert.deepEqual(state.archiveAllCalls, ['W2'])
    assert.equal(state.archiveSessionCalls, 1, 'the two remaining members were archived in one call')

    /* A registry without archiveAllSessions falls back to the per-id loop. */
    const legacy = fx.contextOf(state)
    delete legacy.workspaceRegistry.archiveAllSessions
    fx.addWorkspace(state, 'W3', ['legacy-a', 'legacy-b'])
    await fx.addSession(state, 'legacy-a')
    await fx.addSession(state, 'legacy-b')
    state.archiveSessionCalls = 0
    const fallback = await second.archiveWorkspace(legacy, 'W3')
    assert.deepEqual(fallback.done, ['legacy-a', 'legacy-b'])
    assert.equal(state.archiveSessionCalls, 2)
  } finally {
    await fx.destroyFixture(state)
  }
})

test('TK-21: a batch delete only detaches the workspaces that actually own each Session', async () => {
  const state = await fx.createFixture()
  try {
    const ids = Array.from({ length: 10 }, (_, index) => `session-d${index}`)
    fx.addWorkspace(state, 'owner', ids)
    for (let index = 0; index < 20; index += 1) fx.addWorkspace(state, `empty-${index}`, [])
    for (const id of ids) await fx.addSession(state, id, { archived: true })
    const service = createService({ homeDir: state.home })
    const outcome = await service.deleteMany(fx.contextOf(state), ids)
    assert.equal(outcome.deleted.length, 10)
    assert.equal(state.detachCalls.length, 10)
    assert.deepEqual([...state.detachCalls].sort(), [...ids].sort())
    assert.equal(state.unarchiveCalls.length, 10)
    assert.deepEqual([...state.unarchiveCalls].sort(), [...ids].sort())
  } finally {
    await fx.destroyFixture(state)
  }
})

/* ----------------------------------------------------------------- D8-#3 */

test('TK-43: purgeResidue failures are short codes, never fs messages with paths', async () => {
  const state = await fx.createFixture()
  try {
    fx.installProjectionDomain(state)
    state.projection.set('session-old', { identity: {}, rows: {} })
    state.projectionDeleteFailures.add('session-old')
    const service = createService({ homeDir: state.home })
    const ctx = fx.contextOf(state)
    const result = await service.purgeResidue(ctx)
    assert.deepEqual(result.failed, [{ id: 'session-old', error: 'cache-failed' }])
    const wire = JSON.stringify(result)
    assert.equal(wire.includes('EACCES'), false)
    assert.equal(wire.includes(state.home), false)
    assert.equal(state.logs.some(([level, message]) => level === 'warn' && message.includes('EACCES')), true)
  } finally {
    await fx.destroyFixture(state)
  }

  const backupState = await fx.createFixture()
  try {
    const backup = await fx.addProjectionBackup(backupState, 'session-old')
    const backupPath = join(fx.projectionDir(backupState), backup)
    const service = createService({
      homeDir: backupState.home,
      effects: fx.failingEffects((path) => path === backupPath, fs),
    })
    const result = await service.purgeResidue(fx.contextOf(backupState))
    assert.deepEqual(result.failed, [{ id: backup, error: 'cache-failed' }])
    const wire = JSON.stringify(result)
    assert.equal(wire.includes('EPERM'), false)
    assert.equal(wire.includes(backupState.home), false)
    assert.equal(await exists(backupPath), true)
  } finally {
    await fx.destroyFixture(backupState)
  }
})

/* ------------------------------------------------------------ T-Plugin-#2 */

test('TK-13: a non-JSONL (SQLite-shaped) stored Session is refused explicitly, never no-artifact or 0 bytes', async () => {
  const state = await fx.createFixture()
  try {
    fx.addWorkspace(state, 'W1', ['session-sql'])
    await fx.addSession(state, 'session-sql', { archived: true, backend: 'sqlite', eventCount: 7 })
    const service = createService({ homeDir: state.home })
    const ctx = fx.contextOf(state)

    const footprint = await service.footprint(ctx, ['session-sql'])
    assert.deepEqual(footprint, { ok: false, error: 'unsupported-backend' })
    assert.equal(JSON.stringify(footprint).includes('bytes'), false, 'an unsupported backend has no 0-byte footprint to report')

    for (const options of [{}, { force: true }]) {
      const outcome = await service.deleteMany(ctx, ['session-sql'], options)
      assert.deepEqual(outcome.deleted, [])
      assert.deepEqual(outcome.failed, [{ id: 'session-sql', error: 'unsupported-backend' }])
      assert.equal(state.archived.has('session-sql'), true)
      assert.equal(state.detachCalls.length, 0)
      assert.equal(state.unarchiveCalls.length, 0)
      assert.equal(state.emits.length, 0)
    }
    const listed = await service.listSessions(ctx)
    assert.equal(listed.ok, true)
    assert.equal(listed.archived.some((row) => row.id === 'session-sql'), true)
    assert.equal(await exists(join(state.home, 'session-archive', 'tombstones.json')), false)
  } finally {
    await fx.destroyFixture(state)
  }
})

/* ---------------------------------------------------------------- D7-#3 */

test('TK-25: the dry-run planned set is the exact deletion set of the same options', async () => {
  const state = await fx.createFixture()
  try {
    fx.addWorkspace(state, 'W1', ['session-p', 'session-a-sub', 'session-b-arch', 'session-c-kept', 'session-d-subsub'])
    await fx.addSession(state, 'session-p', { archived: true })
    await fx.addSession(state, 'session-a-sub', { parent: 'session-p', origin: 'subagent', depth: 1 })
    await fx.addSession(state, 'session-b-arch', { parent: 'session-p', archived: true })
    await fx.addSession(state, 'session-c-kept', { parent: 'session-p' })
    await fx.addSession(state, 'session-d-subsub', { parent: 'session-c-kept', origin: 'subagent', depth: 1 })
    const service = createService({ homeDir: state.home })
    const ctx = fx.contextOf(state)

    const noCascade = await service.deleteMany(ctx, ['session-p'], { dryRun: true })
    assert.deepEqual(noCascade.planned.map((item) => item.id), ['session-a-sub', 'session-p'])
    assert.deepEqual(noCascade.planned.map((item) => item.taken), ['subagent', null])
    assert.deepEqual(noCascade.planned[1].children, ['session-a-sub', 'session-b-arch', 'session-c-kept'])
    assert.deepEqual(noCascade.planned[1].cascadeChildren, ['session-b-arch'])
    assert.deepEqual(noCascade.planned[1].subagentChildren, ['session-a-sub'])
    assert.deepEqual(noCascade.planned[1].keptChildren, ['session-c-kept'])

    const withCascade = await service.deleteMany(ctx, ['session-p'], { dryRun: true, cascade: true })
    assert.deepEqual(withCascade.planned.map((item) => item.id), ['session-a-sub', 'session-b-arch', 'session-p'])
    assert.deepEqual(withCascade.planned.map((item) => item.taken), ['subagent', 'child', null])
    /* An ordinary kept child's subagent descendant is not reached even then. */
    assert.equal(withCascade.planned.some((item) => item.id === 'session-d-subsub'), false)

    /* Read-only: nothing changed between the two previews. */
    assert.equal(await exists(fx.logPath(state, 'session-a-sub')), true)

    const actual = await service.deleteMany(ctx, ['session-p'], { cascade: true })
    assert.deepEqual(actual.deleted.map((item) => item.id), withCascade.planned.map((item) => item.id))
    assert.deepEqual(actual.deleted.map((item) => item.id), ['session-a-sub', 'session-b-arch', 'session-p'])
    assert.equal(await exists(fx.sessionDir(state, 'session-c-kept')), true)
    assert.equal(await exists(fx.sessionDir(state, 'session-d-subsub')), true)
  } finally {
    await fx.destroyFixture(state)
  }
})

/* --------------------------------------------------------------- D9-#6 */

test('TK-46: a batch of deferred deletions writes the queue once, and the completing pass removes once', async () => {
  const state = await fx.createFixture()
  try {
    const ids = Array.from({ length: 5 }, (_, index) => `session-q${index}`)
    fx.addWorkspace(state, 'W1', ids)
    for (const id of ids) await fx.addSession(state, id, { archived: true, live: true })
    const counter = countingQueueWrites()
    const service = createService({ homeDir: state.home, effects: counter.effects })
    const ctx = fx.contextOf(state)
    const first = await service.deleteMany(ctx, ids)
    assert.equal(first.deferred.length, 5)
    assert.equal(counter.writes, 1, 'five deferred requests share one atomic queue write')
    assert.equal((await readQueue(state)).entries && Object.keys((await readQueue(state)).entries).length, 5)

    state.live.clear()
    counter.writes = 0
    const summary = await service.compensate(ctx)
    assert.equal(summary.completed, 5)
    assert.equal(counter.writes, 1, 'five completed removals share one atomic queue write')
    assert.deepEqual(Object.keys((await readQueue(state)).entries), [])
  } finally {
    await fx.destroyFixture(state)
  }
})

/* ------------------------------------------------------- TK-19 / private seams */

test('TK-19: a Host without enqueueOperation degrades to the per-id guard and says so once', async () => {
  const state = await fx.createFixture()
  try {
    fx.addWorkspace(state, 'W1', ['session-a', 'session-b'])
    await fx.addSession(state, 'session-a', { archived: true })
    await fx.addSession(state, 'session-b', { archived: true })
    const service = createService({ homeDir: state.home })
    const ctx = fx.contextOf(state)
    assert.equal(typeof ctx.workspaceRegistry.enqueueOperation, 'undefined')
    const outcome = await service.deleteMany(ctx, ['session-a', 'session-b'])
    assert.equal(outcome.deleted.length, 2)
    assert.equal(outcome.failed.length, 0)
    assert.equal(state.logs.filter(([, message]) => message.includes('exposes no workspaceRegistry.enqueueOperation')).length, 1)
  } finally {
    await fx.destroyFixture(state)
  }
})

test('TK-19: a throwing enqueueOperation refuses the delete cleanly and leaves the log/accounting intact', async () => {
  const state = await fx.createFixture()
  try {
    fx.addWorkspace(state, 'W1', ['session-a'])
    await fx.addSession(state, 'session-a', { archived: true })
    state.operationQueue = async () => { throw new Error('registry queue broken') }
    const service = createService({ homeDir: state.home })
    const ctx = fx.contextOf(state)
    const outcome = await service.deleteMany(ctx, ['session-a'])
    assert.deepEqual(outcome.failed, [{ id: 'session-a', error: 'internal-error' }])
    assert.deepEqual(outcome.deleted, [])
    assert.equal(await exists(fx.logPath(state, 'session-a')), true)
    assert.equal(state.detachCalls.length, 0)
    assert.equal(state.unarchiveCalls.length, 0)
    assert.equal(state.logs.some(([level, message]) => level === 'warn' && message.includes("deleting 'session-a' failed: registry queue broken")), true)
  } finally {
    await fx.destroyFixture(state)
  }
})

test('TK-19: without the private findLog seam, physical absence still uses the encoded directory scan and stat', async () => {
  const state = await fx.createFixture()
  try {
    fx.addWorkspace(state, 'W1', ['session-a'])
    await fx.addSession(state, 'session-a', { archived: true })
    fx.makeCorruptHeader(state, 'session-a')
    const service = createService({ homeDir: state.home })
    const ctx = fx.contextOf(state)
    assert.equal(typeof ctx.sessionPersistence.findLog, 'undefined')
    const footprint = await service.footprint(ctx, ['session-a'])
    assert.equal(footprint.items[0].kind, 'stored', 'the physical scan locates the corrupt-header artifact without findLog')
    const outcome = await service.deleteMany(ctx, ['session-a'], { force: true })
    assert.equal(outcome.failed.length, 0)
    assert.equal(outcome.deleted.length, 1)
    assert.equal(outcome.deleted[0].complete, true)
    assert.equal(await exists(fx.logPath(state, 'session-a')), false)
  } finally {
    await fx.destroyFixture(state)
  }
})

/* --------------------------------------------------------------- ST-11 */

test('ST-11: a 201-resident deletion batch queues the first 200 and reports the overflow as failed, never as deferred', async () => {
  const state = await fx.createFixture()
  try {
    const ids = Array.from({ length: 201 }, (_, index) => `session-batch-${String(index).padStart(3, '0')}`)
    fx.addWorkspace(state, 'W1', ids)
    for (const id of ids) await fx.addSession(state, id, { archived: true, live: true })
    const service = createService({ homeDir: state.home })
    const ctx = fx.contextOf(state)
    const outcome = await service.deleteMany(ctx, ids)
    assert.deepEqual(outcome.deleted, [])
    assert.deepEqual(outcome.partial, [])
    assert.equal(outcome.deferred.length, 200)
    assert.equal(outcome.failed.length, 1)
    assert.deepEqual(outcome.failed, [{ id: ids[200], error: 'queue-write-failed' }])
    assert.deepEqual(outcome.deferred.map((item) => item.id), ids.slice(0, 200))
    /* The accepted 200 are on disk; the refused 201st is not and its log is untouched. */
    const queue = await readQueue(state)
    assert.equal(Object.keys(queue.entries).length, 200)
    assert.equal(queue.entries[ids[0]] !== undefined, true)
    assert.equal(queue.entries[ids[199]] !== undefined, true)
    assert.equal(queue.entries[ids[200]], undefined)
    assert.equal(await exists(fx.logPath(state, ids[200])), true)
    assert.equal(await exists(fx.logPath(state, ids[0])), true)
    for (const id of ids) assert.equal(await exists(fx.logPath(state, id)), true)
    assert.equal(state.detachCalls.length, 0)
    assert.equal(state.emits.length, 0)
    assert.equal(state.logs.some(([level, message]) => level === 'warn'
      && message.includes('pending-deletion queue is full')), true)
    assert.equal(state.logs.some(([level, message]) => level === 'warn'
      && message.includes('queue-write-failed') === false && message.includes('could not be queued durably')), true)
  } finally {
    await fx.destroyFixture(state)
  }
})

test('ST-11: a queue already at capacity refuses a new resident deletion and keeps every existing entry', async () => {
  const state = await fx.createFixture()
  try {
    fx.addWorkspace(state, 'W1', ['session-new'])
    await fx.addSession(state, 'session-new', { archived: true, live: true })
    const file = join(state.home, 'session-archive', 'tombstones.json')
    const seed = createTombstoneStore({ filePath: file, now: () => 1_000 })
    const existing = Array.from({ length: 200 }, (_, index) => ({ id: `existing-${String(index).padStart(3, '0')}`, reason: 'resident' }))
    const filled = await seed.addMany(existing)
    assert.equal(filled.ok, true)
    assert.equal(filled.queued, 200)
    const before = await seed.list()

    const service = createService({ homeDir: state.home })
    const ctx = fx.contextOf(state)
    const outcome = await service.deleteMany(ctx, ['session-new'])
    assert.deepEqual(outcome.deleted, [])
    assert.deepEqual(outcome.deferred, [])
    assert.deepEqual(outcome.failed, [{ id: 'session-new', error: 'queue-write-failed' }])
    assert.deepEqual(outcome.partial, [])
    assert.equal(await exists(fx.logPath(state, 'session-new')), true)
    assert.equal(state.detachCalls.length, 0)
    assert.equal(state.emits.length, 0)

    /* Every existing request is still queued with its original fields; the new
     * one was refused instead of silently evicting the oldest entry. */
    const stored = await createTombstoneStore({ filePath: file }).list()
    assert.equal(stored.length, 200)
    assert.deepEqual(stored.map((entry) => ({ id: entry.id, at: entry.at, attempts: entry.attempts, reason: entry.reason })).sort((a, b) => a.id.localeCompare(b.id)),
      before.map((entry) => ({ id: entry.id, at: entry.at, attempts: entry.attempts, reason: entry.reason })).sort((a, b) => a.id.localeCompare(b.id)))
    assert.equal(stored.some((entry) => entry.id === 'session-new'), false)
    assert.equal(stored.some((entry) => entry.id === 'existing-000'), true)
    assert.equal(state.logs.some(([, message]) => message.includes('pending-deletion queue is full')), true)
  } finally {
    await fx.destroyFixture(state)
  }
})

test('ST-11: a partial whose retry handle cannot fit a full queue is reported durable:false and never evicts an existing entry', async () => {
  const state = await fx.createFixture()
  try {
    fx.addWorkspace(state, 'W1', ['session-p'])
    await fx.addSession(state, 'session-p', { archived: true })
    state.detachFailures.add('session-p')
    const file = join(state.home, 'session-archive', 'tombstones.json')
    const seed = createTombstoneStore({ filePath: file, now: () => 1_000 })
    const existing = Array.from({ length: 200 }, (_, index) => ({ id: `existing-${index}`, reason: 'resident' }))
    assert.equal((await seed.addMany(existing)).ok, true)

    const service = createService({ homeDir: state.home })
    const ctx = fx.contextOf(state)
    const outcome = await service.deleteMany(ctx, ['session-p'])
    assert.equal(outcome.deleted.length, 1)
    assert.equal(outcome.deleted[0].complete, false)
    assert.equal(outcome.deleted[0].remaining, 'still-accounted')
    assert.equal(outcome.deleted[0].durable, false)
    assert.deepEqual(outcome.partial, [{ id: 'session-p', step: 'accounting', detail: 'still-accounted', durable: false }])
    assert.equal(await exists(fx.logPath(state, 'session-p')), false)
    const stored = await createTombstoneStore({ filePath: file }).list()
    assert.equal(stored.length, 200)
    assert.equal(stored.some((entry) => entry.id === 'session-p'), false)
    assert.equal(stored.some((entry) => entry.id === 'existing-0'), true)
    assert.equal(state.logs.some(([, message]) => message.includes('could not be written to the pending-deletion queue')), true)
  } finally {
    await fx.destroyFixture(state)
  }
})
