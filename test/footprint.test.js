/**
 * Footprint contract: the mirrored Host encodings, entry classification, a real
 * directory scan, and both projection-store layouts.
 *
 * Every rule here mirrors a Host source line, so these tests are the alarm that
 * fires when the Host moves and the mirror does not.
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import * as nodeFs from 'node:fs/promises'
import { basename, join } from 'node:path'
import {
  addDerivedFile,
  addExtraFile,
  addProjectionBackup,
  addScheduleTask,
  addSession,
  contextOf,
  createFixture,
  destroyFixture,
  installProjectionDomain,
  installScheduleDomain,
  projectionDir,
  sessionDir,
} from './helpers.js'
import {
  classifyEntry,
  childrenMap,
  isValidSessionId,
  purgeSessionProjection,
  purgeProjectionRecord,
  encodeSegment,
  isDerivedName,
  isGenerationName,
  isLockName,
  scanProjectionStore,
  scanSessionDir,
  sessionDirOf,
  rewindDirOf,
} from '../lib/footprint.js'
import { forgetScheduleTask, scheduleBindingsOf } from '../lib/schedule.js'

/** Run one test body against a fresh temp home, destroyed even on failure. */
async function withFixture(run) {
  const state = await createFixture()
  try {
    await run(state)
  } finally {
    await destroyFixture(state)
  }
}

/** Warn sink that keeps every message, for "exactly one warning" assertions. */
function collector() {
  const messages = []
  return { messages, warn: (message) => messages.push(String(message)) }
}

test('encodeSegment mirrors the Host escaping for every code-unit class', () => {
  /* Safe units stay literal, including the dot that separates a generation suffix. */
  assert.equal(encodeSegment('session-a.1_b'), 'session-a.1_b')
  assert.equal(encodeSegment('0123456789'), '0123456789')
  /* Separators, spaces, punctuation and non-ASCII are all escaped. */
  assert.equal(encodeSegment('a:b'), 'a~003Ab')
  assert.equal(encodeSegment('a b'), 'a~0020b')
  assert.equal(encodeSegment('a/b'), 'a~002Fb')
  assert.equal(encodeSegment('a#b'), 'a~0023b')
  assert.equal(encodeSegment('\u0000'), '~0000')
  assert.equal(encodeSegment('caf\u00e9'), 'caf~00E9')
  /* `~` itself is escaped, which is what keeps the encoding injective. */
  assert.equal(encodeSegment('~'), '~007E')
  assert.equal(encodeSegment('a~003Ab'), 'a~007E003Ab')
  /* Working on code units keeps a lone surrogate and a surrogate pair distinct. */
  assert.equal(encodeSegment('\u{1F600}'), '~D83D~DE00')
  assert.equal(encodeSegment('\uD83D'), '~D83D')
  /* The two traversal spellings are escaped whole, never partially. */
  assert.equal(encodeSegment('.'), '~002E')
  assert.equal(encodeSegment('..'), '~002E~002E')
  /* An empty segment is a bug, not a directory name. */
  assert.throws(() => encodeSegment(''), /cannot encode an empty path segment/u)
  assert.throws(() => encodeSegment(undefined), TypeError)
})

test('classifyEntry sorts entries into lock, generation, derived and unknown', () => {
  assert.equal(isLockName('session.lock'), true)
  assert.equal(isGenerationName('session.jsonl'), true)
  assert.equal(isGenerationName('session.v12.jsonl.zstd'), true)
  assert.equal(isDerivedName('session.v4.jsonl.zstd.deadbeef.tmp'), true)
  assert.equal(isDerivedName('session.migration.deadbeef.tmp'), true)

  assert.equal(classifyEntry('session.lock'), 'lock')
  assert.equal(classifyEntry('session.jsonl'), 'generation')
  assert.equal(classifyEntry('session.v4.jsonl.zstd'), 'generation')
  assert.equal(classifyEntry('session.migration.deadbeef.tmp'), 'derived')
  assert.equal(classifyEntry('session.v4.jsonl.zstd.9f3a.tmp'), 'derived')
  assert.equal(classifyEntry('notes.txt'), 'unknown')
  assert.equal(classifyEntry(''), 'unknown')
  /* The lease is not a generation even with a generation-shaped name around it. */
  assert.equal(classifyEntry('session.lock', 'session.lock'), 'lock')
})

test('classifyEntry reports rule drift once per name and still honours observedName', () => {
  const { messages, warn } = collector()
  /* A leading zero is a name the Host never writes: keep it, and say so. */
  assert.equal(classifyEntry('session.v04.jsonl', undefined, warn), 'unknown')
  assert.equal(messages.length, 1)
  assert.match(messages[0], /session\.v04\.jsonl/u)
  assert.equal(classifyEntry('session.v04.jsonl', undefined, warn), 'unknown')
  assert.equal(messages.length, 1)

  /* The snapshot's own log is deleted even when the mirrored rule misses it,
   * and that gap is reported just as loudly. */
  assert.equal(classifyEntry('session.partial-7.jsonl', 'session.partial-7.jsonl', warn), 'generation')
  assert.equal(messages.length, 2)
  assert.match(messages[1], /by observation/u)
  assert.equal(classifyEntry('session.partial-7.jsonl', 'session.partial-7.jsonl', warn), 'generation')
  assert.equal(messages.length, 2)

  /* Without a sink the classification still holds and nothing is swallowed later. */
  assert.equal(classifyEntry('session.v04.jsonl'), 'unknown')
})

test('scanSessionDir classifies a real directory and counts the bytes a delete frees', async () => {
  await withFixture(async (state) => {
    await addSession(state, 'session-a', { bytes: 120 })
    await addExtraFile(state, 'session-a', 'session.v5.jsonl.zstd', 'y'.repeat(40))
    await addDerivedFile(state, 'session-a', 'session.migration.beef.tmp', 'tmp')
    await addExtraFile(state, 'session-a', 'session.lock', '')
    await addExtraFile(state, 'session-a', 'notes.txt', 'note')

    const scan = await scanSessionDir(nodeFs, sessionDir(state, 'session-a'), { observedName: 'session.v5.jsonl.zstd' })
    assert.equal(scan.state, 'ok')
    assert.deepEqual(scan.generations.map((entry) => entry.name), ['session.v4.jsonl.zstd', 'session.v5.jsonl.zstd'])
    assert.deepEqual(scan.generations.map((entry) => entry.bytes), [120, 40])
    assert.deepEqual(scan.derived.map((entry) => entry.name), ['session.migration.beef.tmp'])
    assert.deepEqual(scan.derived.map((entry) => entry.bytes), [3])
    /* bytes is what unlinking the reported files frees: generations plus derived. */
    assert.equal(scan.bytes, 120 + 40 + 3)
    assert.equal(scan.lock, true)
    assert.deepEqual(scan.unknown, ['notes.txt'])
  })
})

test('scanSessionDir reports absence and lets a real read failure escape', async () => {
  await withFixture(async (state) => {
    const absent = await scanSessionDir(nodeFs, join(state.project, 'missing-id'))
    assert.deepEqual(absent, { state: 'absent', generations: [], derived: [], lock: false, unknown: [], bytes: 0 })

    const denied = {
      readdir: async () => {
        const error = new Error('EACCES: permission denied, scandir')
        error.code = 'EACCES'
        throw error
      },
    }
    await assert.rejects(() => scanSessionDir(denied, sessionDir(state, 'session-a')), /EACCES/u)
  })
})

test('sessionDirOf owns a Session directory under either spelling of the id', async () => {
  await withFixture(async (state) => {
    const plain = await addSession(state, 'session-plain')
    assert.equal(sessionDirOf(plain, 'session-plain'), sessionDir(state, 'session-plain'))
    assert.equal(sessionDirOf(plain, 'session-other'), undefined)

    /* The Host names the directory encodeSegment(id): `a:b` lives in `a~003Ab`. */
    const escaped = await addSession(state, 'a:b', { dirName: 'a~003Ab' })
    assert.equal(basename(sessionDir(state, 'a:b')), 'a~003Ab')
    assert.equal(sessionDirOf(escaped, 'a:b'), sessionDir(state, 'a:b'))
    assert.equal(sessionDirOf(escaped, 'a~003Ab'), sessionDir(state, 'a:b'))
    assert.equal(sessionDirOf(escaped, 'a:bc'), undefined)

    /* A snapshot without a location, or an unusable id, names no directory. */
    assert.equal(sessionDirOf({ header: { id: 'x' } }, 'x'), undefined)
    assert.equal(sessionDirOf(escaped, ''), undefined)
    assert.equal(sessionDirOf(undefined, 'a:b'), undefined)
  })
})

test('scanProjectionStore reads an open domain and the file layout behind it', async () => {
  await withFixture(async (state) => {
    installProjectionDomain(state)
    state.projection.set('session-b', { identity: {}, rows: {} })
    state.projection.set('session-a', { identity: {}, rows: {} })
    const viaDomain = await scanProjectionStore(contextOf(state), { effects: nodeFs, home: state.home })
    assert.equal(viaDomain.via, 'domain')
    assert.deepEqual(viaDomain.records.map((record) => record.key), ['session-a', 'session-b'])
    assert.deepEqual(viaDomain.backups, [])

    /* A `backup-and-skip` repair renames an invalid document aside, and an open
     * domain answers records from memory — so the directory is the only place that
     * backup exists. A domain-only survey reported zero backups forever. */
    await nodeFs.mkdir(projectionDir(state), { recursive: true })
    const backup = await addProjectionBackup(state, 'session-z')
    const withBackup = await scanProjectionStore(contextOf(state), { effects: nodeFs, home: state.home })
    assert.equal(withBackup.via, 'domain+files')
    assert.deepEqual(withBackup.records.map((record) => record.key), ['session-a', 'session-b'])
    assert.deepEqual(withBackup.backups.map((entry) => entry.name), [backup])
    assert.deepEqual(withBackup.backups.map((entry) => entry.key), ['session-z'])
  })

  await withFixture(async (state) => {
    /* No projection domain: the shipped per-record layout under the home. */
    const empty = await scanProjectionStore(contextOf(state), { effects: nodeFs, home: state.home })
    assert.deepEqual(empty, { records: [], backups: [], via: 'file' })

    await nodeFs.mkdir(projectionDir(state), { recursive: true })
    await nodeFs.writeFile(join(projectionDir(state), 'session-c.json'), '{}')
    await nodeFs.writeFile(join(projectionDir(state), 'notes.txt'), 'ignored')
    const backup = await addProjectionBackup(state, 'session-d')
    await nodeFs.mkdir(join(projectionDir(state), 'session-e.json'), { recursive: true })

    const store = await scanProjectionStore(contextOf(state), { effects: nodeFs, home: state.home })
    assert.equal(store.via, 'file')
    assert.deepEqual(store.records.map((record) => record.key), ['session-c'])
    assert.deepEqual(store.records.map((record) => record.bytes), [2])
    assert.deepEqual(store.backups.map((entry) => entry.name), [backup])
    assert.deepEqual(store.backups.map((entry) => entry.key), ['session-d'])
    assert.deepEqual(store.backups.map((entry) => entry.bytes), [2])
  })
})

test('purgeProjectionRecord removes a named backup document and the record beside it', async () => {
  await withFixture(async (state) => {
    await nodeFs.mkdir(projectionDir(state), { recursive: true })
    await nodeFs.writeFile(join(projectionDir(state), 'session-e.json'), '{}')
    const backup = await addProjectionBackup(state, 'session-e')
    const backupPath = join(projectionDir(state), backup)

    const preview = await purgeProjectionRecord(contextOf(state), 'session-e', { effects: nodeFs, home: state.home, backupName: backup, dryRun: true })
    assert.deepEqual({ via: preview.via, existed: preview.existed }, { via: 'backup', existed: true })
    assert.equal((await nodeFs.stat(backupPath)).size, 2)

    const dropped = await purgeProjectionRecord(contextOf(state), 'session-e', { effects: nodeFs, home: state.home, backupName: backup })
    assert.deepEqual({ via: dropped.via, existed: dropped.existed }, { via: 'backup', existed: true })
    await assert.rejects(() => nodeFs.stat(backupPath), /ENOENT/u)

    /* The record document keeps its own branch, and the record survives a backup sweep. */
    const record = await purgeProjectionRecord(contextOf(state), 'session-e', { effects: nodeFs, home: state.home })
    assert.deepEqual({ via: record.via, existed: record.existed }, { via: 'file', existed: true })
    await assert.rejects(() => nodeFs.stat(join(projectionDir(state), 'session-e.json')), /ENOENT/u)

    /* A name that could leave the store directory is refused before any unlink. */
    const escape = await purgeProjectionRecord(contextOf(state), 'session-e', { effects: nodeFs, home: state.home, backupName: '../session-e.json' })
    assert.deepEqual({ via: escape.via, existed: escape.existed, error: escape.error }, { via: 'backup', existed: false, error: 'invalid-name' })
  })
})

test('scheduleBindingsOf finds target and involved bindings and ignores unrelated tasks', async () => {
  await withFixture(async (state) => {
    installScheduleDomain(state)
    addScheduleTask(state, 'task-target', { sessionId: 'session-a', title: 'nightly' })
    addScheduleTask(state, 'task-involved', { involved: ['session-a'] })
    addScheduleTask(state, 'task-other', { sessionId: 'session-z', involved: ['session-y'] })

    const bindings = scheduleBindingsOf(contextOf(state), ['session-a'])
    const entries = bindings.get('session-a')
    assert.equal(entries.length, 2)
    assert.deepEqual(entries.map((entry) => entry.taskId), ['task-involved', 'task-target'])
    assert.deepEqual(entries.map((entry) => entry.role), ['involved', 'target'])
    assert.equal(entries[1].title, 'nightly')
    assert.equal(entries[1].kind, 'after')
    assert.equal(bindings.has('session-b'), false)

    /* One task that both targets and lists an id reports the stronger binding once. */
    addScheduleTask(state, 'task-both', { sessionId: 'session-a', involved: ['session-a'] })
    const both = scheduleBindingsOf(contextOf(state), ['session-a', 'session-z'])
    assert.deepEqual(both.get('session-a').map((entry) => `${entry.taskId}:${entry.role}`), [
      'task-both:target',
      'task-involved:involved',
      'task-target:target',
    ])
    assert.deepEqual(both.get('session-z').map((entry) => entry.taskId), ['task-other'])

    /* No ids asked for is no survey at all. */
    assert.equal(scheduleBindingsOf(contextOf(state), []).size, 0)
  })
})

test('scheduleBindingsOf answers empty when the domain is closed and warns once', async () => {
  await withFixture(async (state) => {
    assert.equal(scheduleBindingsOf(contextOf(state), ['session-a']).size, 0)
    assert.equal(scheduleBindingsOf(contextOf(state), ['session-a']).size, 0)
    const warnings = state.logs.filter(([level]) => level === 'warn')
    assert.equal(warnings.length, 1)
    assert.match(warnings[0][1], /'schedule' domain is not open/u)
  })

  await withFixture(async (state) => {
    /* A table that throws is the same answer as a closed domain: empty, no throw. */
    state.storageDomain = {
      get(name) {
        if (name !== 'schedule') return undefined
        return {
          table() {
            return { keys: () => { throw new Error('table is not readable') } }
          },
        }
      },
    }
    assert.equal(scheduleBindingsOf(contextOf(state), ['session-a']).size, 0)
    assert.match(state.logs.at(-1)[1], /table is not readable/u)
  })
})

test('a table that cannot be enumerated still yields the backups on disk', async () => {
  await withFixture(async (state) => {
    installProjectionDomain(state)
    /* The domain does hold a record; a working table would report it. */
    state.projection.set('session-a', { identity: {}, rows: {} })
    await nodeFs.mkdir(projectionDir(state), { recursive: true })
    const backup = await addProjectionBackup(state, 'session-b')
    const inner = state.storageDomain
    state.storageDomain = {
      get(name) {
        const domain = inner.get(name)
        if (domain === undefined) return undefined
        return {
          table(tableName) {
            const table = domain.table(tableName)
            /* Enumerable is the one thing this table cannot do; rows still answer. */
            return { get: (key) => table.get(key) }
          },
        }
      },
    }
    const store = await scanProjectionStore(contextOf(state), { effects: nodeFs, home: state.home })
    /* The unenumerable table costs the record list and nothing else: the backups are
     * files, and a broken key iterator says nothing about them. */
    assert.deepEqual(store.records, [])
    assert.deepEqual(store.backups.map((entry) => entry.name), [backup])
    assert.deepEqual(store.backups.map((entry) => entry.key), ['session-b'])
    assert.equal(store.via, 'domain+files')
  })
})

test('forgetScheduleTask keeps the task when the scheduler service is not reachable', async () => {
  await withFixture(async (state) => {
    installScheduleDomain(state)
    addScheduleTask(state, 'task-a', { sessionId: 'session-a' })

    /* No service, no write: a raw table delete would bypass the scheduler's queue,
     * and the page has already said the task would go. */
    assert.deepEqual(await forgetScheduleTask(contextOf(state), 'task-a'), { removed: false, via: 'none' })
    assert.equal(state.schedule.has('task-a'), true)
    assert.deepEqual(await forgetScheduleTask(contextOf(state), ''), { removed: false, via: 'none' })
    assert.equal(state.logs.filter(([, message]) => message.includes('is not reachable')).length, 1)
  })

  await withFixture(async (state) => {
    /* The warn is deduped per process, so this fixture adds no second line. */
    assert.deepEqual(await forgetScheduleTask(contextOf(state), 'task-a'), { removed: false, via: 'none' })
    assert.equal(state.logs.filter(([level]) => level === 'warn').length, 0)
  })
})

test('forgetScheduleTask removes the task through the scheduler service, and a refusal keeps it', async () => {
  await withFixture(async (state) => {
    installScheduleDomain(state)
    addScheduleTask(state, 'task-a', { sessionId: 'session-a' })
    addScheduleTask(state, 'task-boom', { sessionId: 'session-a' })
    const edits = []
    state.scheduleService = {
      async edit(request) {
        edits.push(request)
        /* The real service queues the write, announces it and re-drives the timers;
         * a delete of a row that is already gone answers `schedule_not_found`. */
        if (request.id === 'task-boom') throw new Error('the scheduler refused the write')
        if (state.schedule.has(request.id) === false) return { id: request.id, code: 'schedule_not_found' }
        state.schedule.delete(request.id)
        return { id: request.id, deleted: true }
      },
    }
    const ctx = contextOf(state)

    assert.deepEqual(await forgetScheduleTask(ctx, 'task-a'), { removed: true, via: 'service' })
    assert.deepEqual(edits, [{ id: 'task-a', action: 'delete' }])
    assert.equal(state.schedule.has('task-a'), false)

    /* A row that is already gone is the desired end state, not a failure. */
    assert.deepEqual(await forgetScheduleTask(ctx, 'task-absent'), { removed: true, via: 'service' })

    /* A refusing service keeps the row: there is no second path to fall back to. */
    assert.deepEqual(await forgetScheduleTask(ctx, 'task-boom'), { removed: false, via: 'service' })
    assert.equal(state.schedule.has('task-boom'), true)
    assert.equal(edits.length, 3)
  })
})

test('the shared plain-id whitelist refuses every path-like spelling', () => {
  for (const id of ['session-a', 'a.b', 'a:b', 'A_1-2.3', 'C:foo', 'x'.repeat(128)]) assert.equal(isValidSessionId(id), true, id)
  for (const id of ['', '.', '..', '../decoy', '../../outside', 'a/b', 'a\\b', '/etc/passwd', 'C:\\evil',
    'a b', 'a\u0000b', '-leading', '_leading', 'x'.repeat(129), 7, null, undefined]) {
    assert.equal(isValidSessionId(id), false, String(id))
  }
})

test('rewindDirOf only returns a direct child of the rewind store for a plain id', async () => {
  await withFixture(async (state) => {
    const root = join(state.home, 'rewind-snapshots')
    assert.equal(rewindDirOf(state.home, 'session-a'), join(root, 'session-a'))
    for (const id of ['', '.', '..', '../decoy', '../../outside', 'a/b', 'a\\b', '/etc/passwd', 'C:\\evil', 'a:b']) {
      const dir = rewindDirOf(state.home, id)
      if (dir !== undefined) {
        /* `a:b` is a plain id (a legal POSIX file name) so it may resolve; it
         * still has to be a direct child and never the store root or outside. */
        assert.equal(basename(dir), id)
        assert.equal(join(root, id), dir)
      }
    }
    assert.equal(rewindDirOf(state.home, '..'), undefined)
    assert.equal(rewindDirOf(state.home, '.'), undefined)
    assert.equal(rewindDirOf(state.home, '../decoy'), undefined)
    assert.equal(rewindDirOf(state.home, 'a/b'), undefined)
    assert.equal(rewindDirOf('', 'session-a'), undefined)
  })
})

test('childrenMap drops children whose id is not a plain segment', async () => {
  await withFixture(async (state) => {
    const header = (id, parent) => ({ header: { id, parentSession: parent, origin: 'subagent', delegationDepth: 1 } })
    const snapshots = new Map([
      ['parent-clean', { header: { id: 'parent-clean' } }],
      ['../decoy', header('../decoy', 'parent-clean')],
      ['..', header('..', 'parent-clean')],
      ['a/b', header('a/b', 'parent-clean')],
      ['good-child', header('good-child', 'parent-clean')],
    ])
    assert.deepEqual(childrenMap(snapshots).get('parent-clean'), ['good-child'])
    assert.equal(childrenMap(snapshots).has('../decoy'), false)
    assert.equal(childrenMap(snapshots).has('..'), false)
    /* A tampered parent link cannot smuggle a valid child into an invalid key. */
    const parentTraversal = new Map([['innocent', header('innocent', '../parent')]])
    assert.equal(childrenMap(parentTraversal).size, 0)
    void state
  })
})

test('purging one Session projection also removes exactly its own backup documents', async () => {
  await withFixture(async (state) => {
    await nodeFs.mkdir(projectionDir(state), { recursive: true })
    await nodeFs.writeFile(join(projectionDir(state), 'session-e.json'), '{"first":"secret"}')
    const own = await addProjectionBackup(state, 'session-e', '2026-01-01T00-00-00-000Z')
    const sibling = await addProjectionBackup(state, 'session-e2', '2026-01-01T00-00-00-000Z')
    const preview = await purgeSessionProjection(contextOf(state), 'session-e', {
      effects: nodeFs, home: state.home, dryRun: true,
    })
    assert.equal(preview.existed, true)
    assert.equal(preview.recordExisted, true)
    assert.deepEqual(preview.backups, [own])
    assert.equal(preview.backupCount, 1)
    assert.equal(await nodeFs.stat(join(projectionDir(state), own)).then(() => true), true)
    const dropped = await purgeSessionProjection(contextOf(state), 'session-e', { effects: nodeFs, home: state.home })
    assert.equal(dropped.error, undefined)
    assert.equal(dropped.existed, true)
    await assert.rejects(() => nodeFs.stat(join(projectionDir(state), own)), /ENOENT/u)
    await assert.rejects(() => nodeFs.stat(join(projectionDir(state), 'session-e.json')), /ENOENT/u)
    /* A prefix sibling is another Session's backup and must survive. */
    assert.equal(await nodeFs.stat(join(projectionDir(state), sibling)).then(() => true), true)
    /* The record path is built from the id: a non-plain id is refused outright. */
    const refused = await purgeProjectionRecord(contextOf(state), '../escape', { effects: nodeFs, home: state.home })
    assert.equal(refused.error, 'invalid-id')
    const refusedAll = await purgeSessionProjection(contextOf(state), '../escape', { effects: nodeFs, home: state.home })
    assert.equal(refusedAll.error, 'invalid-id')
  })
})
