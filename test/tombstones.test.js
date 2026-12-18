import test from 'node:test'
import assert from 'node:assert/strict'
import * as fs from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { createTombstoneStore } from '../lib/tombstones.js'

async function tempDir() {
  return fs.mkdtemp(join(tmpdir(), 'dsh-session-archive-queue-'))
}

test('the queue survives a new store instance', async () => {
  const dir = await tempDir()
  try {
    const file = join(dir, 'state', 'tombstones.json')
    const first = createTombstoneStore({ filePath: file, now: () => 1_000 })
    await first.add('session-a', 'resident')
    const reopened = createTombstoneStore({ filePath: file, now: () => 2_000 })
    const entries = await reopened.list()
    assert.equal(entries.length, 1)
    assert.equal(entries[0].id, 'session-a')
    assert.equal(entries[0].at, 1_000)
    assert.equal(entries[0].reason, 'resident')
    await reopened.remove('session-a')
    const third = createTombstoneStore({ filePath: file })
    assert.deepEqual(await third.list(), [])
  } finally {
    await fs.rm(dir, { recursive: true, force: true })
  }
})

test('add is idempotent and keeps the first request time', async () => {
  const dir = await tempDir()
  try {
    const file = join(dir, 'tombstones.json')
    let clock = 5_000
    const store = createTombstoneStore({ filePath: file, now: () => clock })
    await store.add('session-a')
    clock = 9_000
    await store.add('session-a')
    const entries = await store.list()
    assert.equal(entries.length, 1)
    assert.equal(entries[0].at, 5_000)
    await store.noteAttempt('session-a', 'still resident')
    const attempted = (await store.list())[0]
    assert.equal(attempted.attempts, 1)
    assert.equal(attempted.lastError, 'still resident')
  } finally {
    await fs.rm(dir, { recursive: true, force: true })
  }
})

test('a corrupt queue starts empty instead of throwing', async () => {
  const dir = await tempDir()
  try {
    const file = join(dir, 'tombstones.json')
    await fs.writeFile(file, '{ not json')
    const warnings = []
    const store = createTombstoneStore({
      filePath: file,
      logger: { warn: (message) => warnings.push(message) },
    })
    assert.deepEqual(await store.list(), [])
    assert.equal(warnings.some((message) => message.includes('unreadable')), true)
    const backups = (await fs.readdir(dir)).filter((name) => name.includes('.corrupt-'))
    assert.equal(backups.length, 1)
  } finally {
    await fs.rm(dir, { recursive: true, force: true })
  }
})

test('a memory-only queue works without a file', async () => {
  const store = createTombstoneStore({ filePath: null })
  await store.add('session-a')
  assert.equal((await store.list()).length, 1)
  await store.remove('session-a')
  assert.equal((await store.list()).length, 0)
})

test('the force flag is sticky and survives a reload', async () => {
  const dir = await tempDir()
  try {
    const file = join(dir, 'tombstones.json')
    const first = createTombstoneStore({ filePath: file, now: () => 1_000 })
    await first.add('session-a', 'resident')
    /* A plain retry of a forced request may not drop the sweep. */
    await first.add('session-a', 'resident', { force: true })
    await first.add('session-a', 'partial')
    const entries = (await createTombstoneStore({ filePath: file })).list()
    const [entry] = await entries
    assert.equal(entry.reason, 'partial')
    assert.equal(entry.force, true)
    /* A request that was never forced does not acquire the flag by being stored. */
    await first.add('session-b', 'resident')
    const stored = await first.get('session-b')
    assert.equal(stored.force, false)
  } finally {
    await fs.rm(dir, { recursive: true, force: true })
  }
})

test('a persisted queue entry with a non-plain id is ignored on load', async () => {
  const dir = await tempDir()
  try {
    const file = join(dir, 'tombstones.json')
    /* A tampered/old queue must not be able to hand a path-like id to the
     * delete pipeline: only entries passing the shared plain-id whitelist load. */
    await fs.writeFile(file, JSON.stringify({
      version: 2,
      entries: {
        '../decoy': { at: 1_000, attempts: 0, reason: 'resident' },
        '..': { at: 1_000, attempts: 0, reason: 'resident' },
        'a/b': { at: 1_000, attempts: 0, reason: 'resident' },
        'C:\\outside': { at: 1_000, attempts: 0, reason: 'resident' },
        'session-ok': { at: 1_000, attempts: 2, reason: 'partial' },
      },
    }))
    const store = createTombstoneStore({ filePath: file })
    const entries = await store.list()
    assert.deepEqual(entries.map((entry) => entry.id), ['session-ok'])
    assert.equal(await store.has('../decoy'), false)
  } finally {
    await fs.rm(dir, { recursive: true, force: true })
  }
})

test('batch add, attempt and remove write the queue once per call', async () => {
  const dir = await tempDir()
  try {
    const file = join(dir, 'tombstones.json')
    let writes = 0
    const effects = {
      mkdir: fs.mkdir,
      readFile: fs.readFile,
      rename: fs.rename,
      writeFile: async (...args) => {
        writes += 1
        return fs.writeFile(...args)
      },
    }
    const store = createTombstoneStore({ filePath: file, effects, now: () => 1_000 })
    const ids = Array.from({ length: 12 }, (_, index) => `session-${index}`)
    const added = await store.addMany(ids.map((id) => ({ id, reason: 'resident', options: { derived: id === 'session-0' } })))
    assert.equal(added.ok, true)
    assert.equal(added.persisted, true)
    assert.equal(added.results.length, 12)
    assert.equal(writes, 1, 'one addMany is one atomic write')
    assert.equal((await store.list()).length, 12)

    const noted = await store.noteAttemptsMany(ids.map((id) => [id, 'still-partial']))
    assert.equal(noted.ok, true)
    assert.equal(noted.updated.length, 12)
    assert.equal(writes, 2, 'one noteAttemptsMany is one atomic write')
    for (const entry of await store.list()) {
      assert.equal(entry.attempts, 1)
      assert.equal(entry.lastError, 'still-partial')
    }

    const removed = await store.removeMany(ids)
    assert.equal(removed.ok, true)
    assert.equal(removed.removed.length, 12)
    assert.equal(writes, 3, 'one removeMany is one atomic write')
    assert.deepEqual(await (await createTombstoneStore({ filePath: file })).list(), [])
    /* An operation that changes nothing never writes at all. */
    const noop = await store.removeMany(['session-missing'])
    assert.deepEqual(noop.removed, [])
    assert.equal(writes, 3)
  } finally {
    await fs.rm(dir, { recursive: true, force: true })
  }
})

test('a queue write failure is returned to the caller and does not poison later writes', async () => {
  const dir = await tempDir()
  try {
    const file = join(dir, 'state', 'tombstones.json')
    let failWrites = true
    const warnings = []
    const effects = {
      mkdir: fs.mkdir,
      readFile: fs.readFile,
      rename: fs.rename,
      writeFile: async (...args) => {
        if (failWrites) {
          const error = new Error('ENOSPC: no space left on device')
          error.code = 'ENOSPC'
          throw error
        }
        return fs.writeFile(...args)
      },
    }
    const store = createTombstoneStore({
      filePath: file,
      effects,
      now: () => 1_000,
      logger: { warn: (message) => warnings.push(message) },
    })
    const failed = await store.add('session-a', 'resident', { force: true })
    assert.equal(failed.ok, false)
    assert.equal(failed.persisted, false)
    assert.match(failed.error, /ENOSPC/u)
    assert.equal(warnings.some((message) => message.includes('ENOSPC')), true)
    /* The in-memory queue still serves this process; the failure was reported,
     * not thrown and not hidden. */
    assert.equal((await store.list()).length, 1)
    /* A later write is attempted again and can succeed once the disk recovers. */
    failWrites = false
    const retried = await store.add('session-b', 'resident')
    assert.equal(retried.ok, true)
    assert.equal(retried.persisted, true)
    const reloaded = await createTombstoneStore({ filePath: file }).list()
    assert.deepEqual(reloaded.map((entry) => entry.id).sort(), ['session-a', 'session-b'])
  } finally {
    await fs.rm(dir, { recursive: true, force: true })
  }
})

test('ST-11: addMany past the 200-entry cap refuses the overflow and never evicts existing requests', async () => {
  const dir = await tempDir()
  try {
    const file = join(dir, 'tombstones.json')
    const store = createTombstoneStore({ filePath: file, now: () => 1_000 })
    const first = Array.from({ length: 200 }, (_, index) => ({ id: `session-${String(index).padStart(3, '0')}`, reason: 'resident' }))
    const full = await store.addMany(first)
    assert.equal(full.ok, true)
    assert.equal(full.persisted, true)
    assert.equal(full.queued, 200)
    assert.equal(full.results.length, 200)
    assert.equal(full.results.every((entry) => entry.ok === true), true)
    assert.deepEqual(full.rejected, [])
    assert.deepEqual(full.evicted, [])

    /* 201st request: accepted count stays 200, the overflow is a real refusal,
     * and every already-queued id (including the oldest) is still there. */
    const overflow = await store.addMany([{ id: 'session-200', reason: 'resident' }])
    assert.equal(overflow.ok, false)
    assert.equal(overflow.queued, 0)
    assert.equal(overflow.persisted, true)
    assert.deepEqual(overflow.results, [{ id: 'session-200', ok: false, error: 'queue-full' }])
    assert.deepEqual(overflow.rejected, [{ id: 'session-200', error: 'queue-full' }])
    assert.deepEqual(overflow.evicted, [])
    assert.equal(overflow.error, 'queue-full')
    let entries = await store.list()
    assert.equal(entries.length, 200)
    assert.equal(entries.some((entry) => entry.id === 'session-000'), true)
    assert.equal(entries.some((entry) => entry.id === 'session-200'), false)
    const reloaded = await createTombstoneStore({ filePath: file }).list()
    assert.equal(reloaded.length, 200)
    assert.equal(reloaded.some((entry) => entry.id === 'session-000'), true)
    assert.equal(reloaded.some((entry) => entry.id === 'session-200'), false)

    /* A full queue still accepts an update of an already-queued id; new ids in
     * the same batch are refused individually. */
    const mixed = await store.addMany([
      { id: 'session-005', reason: 'partial', options: { force: true } },
      { id: 'session-201', reason: 'resident' },
    ])
    assert.equal(mixed.ok, false)
    assert.deepEqual(mixed.results, [
      { id: 'session-005', ok: true },
      { id: 'session-201', ok: false, error: 'queue-full' },
    ])
    assert.equal(mixed.queued, 1)
    entries = await store.list()
    assert.equal(entries.length, 200)
    assert.equal(entries.find((entry) => entry.id === 'session-005').reason, 'partial')
    assert.equal(entries.find((entry) => entry.id === 'session-005').force, true)
    assert.equal(entries.some((entry) => entry.id === 'session-201'), false)

    /* Single add on a full queue is refused too, without dropping anyone. */
    const single = await store.add('session-202', 'resident')
    assert.equal(single.ok, false)
    assert.equal(single.persisted, false)
    assert.equal(single.error, 'queue-full')
    assert.equal((await store.list()).length, 200)
    assert.equal((await store.list()).some((entry) => entry.id === 'session-000'), true)

    /* Freeing a slot makes room for exactly one more new request. */
    const freed = await store.removeMany(['session-000'])
    assert.equal(freed.ok, true)
    const next = await store.addMany([{ id: 'session-203', reason: 'resident' }])
    assert.equal(next.ok, true)
    assert.deepEqual(next.results, [{ id: 'session-203', ok: true }])
    entries = await store.list()
    assert.equal(entries.length, 200)
    assert.equal(entries.some((entry) => entry.id === 'session-000'), false)
    assert.equal(entries.some((entry) => entry.id === 'session-203'), true)
    const reloadedAgain = await createTombstoneStore({ filePath: file }).list()
    assert.equal(reloadedAgain.length, 200)
    assert.equal(reloadedAgain.some((entry) => entry.id === 'session-203'), true)
  } finally {
    await fs.rm(dir, { recursive: true, force: true })
  }
})

test('ST-11: a failed addMany write marks every staged id not-durable and reports per item', async () => {
  const dir = await tempDir()
  try {
    const file = join(dir, 'state', 'tombstones.json')
    let failWrites = true
    const warnings = []
    const effects = {
      mkdir: fs.mkdir,
      readFile: fs.readFile,
      rename: fs.rename,
      writeFile: async (...args) => {
        if (failWrites) {
          const error = new Error('ENOSPC: no space left on device')
          error.code = 'ENOSPC'
          throw error
        }
        return fs.writeFile(...args)
      },
    }
    const store = createTombstoneStore({
      filePath: file,
      effects,
      logger: { warn: (message) => warnings.push(message) },
    })
    const failed = await store.addMany([
      { id: 'session-a', reason: 'resident' },
      { id: 'session-b', reason: 'resident' },
    ])
    assert.equal(failed.ok, false)
    assert.equal(failed.persisted, false)
    assert.equal(failed.queued, 0)
    assert.equal(failed.results.length, 2)
    assert.equal(failed.results.every((entry) => entry.ok === false && /ENOSPC/u.test(entry.error)), true)
    assert.equal(failed.rejected.length, 2)
    assert.equal(warnings.some((message) => message.includes('ENOSPC')), true)
    assert.equal(await fs.access(file).then(() => true, () => false), false)

    /* In-memory queue still holds them; a later write persists the whole state. */
    assert.equal((await store.list()).length, 2)
    failWrites = false
    const retried = await store.addMany([
      { id: 'session-a', reason: 'resident' },
      { id: 'session-b', reason: 'resident' },
    ])
    assert.equal(retried.ok, true)
    assert.equal(retried.persisted, true)
    assert.deepEqual(retried.results, [{ id: 'session-a', ok: true }, { id: 'session-b', ok: true }])
    const reloaded = await createTombstoneStore({ filePath: file }).list()
    assert.deepEqual(reloaded.map((entry) => entry.id).sort(), ['session-a', 'session-b'])
  } finally {
    await fs.rm(dir, { recursive: true, force: true })
  }
})
