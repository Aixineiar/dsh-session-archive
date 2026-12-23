/**
 * Test fixtures: a temporary Harness home shaped like the DSH 0.4.0-alpha.1
 * layout (default JSONL persistence, plus the SQLite-shaped snapshot metadata
 * where a test asks for it), and a fake `ctx` whose every seam records what
 * the service did to it. The shapes mirror the installed Host sources:
 * `dsh-session-persistence-jsonl` / `-sqlite` `stat`/`list`, the 0.4.0-alpha.1
 * workspace registry (domain v3: each workspace names a default environment
 * whose main directory replaces the removed `Workspace.path`), the batch/queue
 * seams, and the Host activity waterfall.
 *
 * The fixture is the only place that knows the Host's on-disk shape, so a
 * change of layout is a change here and nowhere else. Storage domains are
 * opt-in: a fixture without `installProjectionDomain` runs the file-backed
 * branch of every projection-cache helper, which is the state a Host without
 * that plugin is in.
 */
import { createHash } from 'node:crypto'
import { mkdir, mkdtemp, readdir, rm, stat, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { encodeSegment, isGenerationName } from '../lib/footprint.js'

/** The generation file the fixture writes for every stored Session. */
const GENERATION_NAME = 'session.v4.jsonl.zstd'

/** Build one Session directory name the way the Host does. */
function sessionDirNameOf(id, state) {
  return (state?.dirNames?.get(id)) ?? id
}

/** The path of a Session's current generation. */
function logPathOf(state, id) {
  return join(state.project, sessionDirNameOf(id, state), GENERATION_NAME)
}

/** Create a temporary home with the rc.4 `sessions/<project>/<id>` layout. */
export async function createFixture() {
  const home = await mkdtemp(join(tmpdir(), 'dsh-session-archive-'))
  const project = join(home, 'sessions', '--test-project--')
  await mkdir(project, { recursive: true })
  const state = {
    home,
    project,
    accounts: new Map(),
    /** Workspace id -> canonical directory path, when a test names one. */
    workspacePaths: new Map(),
    archived: new Set(),
    pinned: new Set(),
    snapshots: new Map(),
    records: new Map(),
    live: new Set(),
    /** Stable in-memory Session objects, one per resident id (Host-like). */
    liveSessions: new Map(),
    /** Cheap live-log watermark per resident id: the Session's `seq`. */
    liveSeq: new Map(),
    /** Titles the fake title fold returns instead of the default `T <id>`. */
    titleOverrides: new Map(),
    /** Ids for which the fake title fold answers a custom list. */
    titleFailures: new Set(),
    running: new Set(),
    projection: new Map(),
    /** key ->directory name override, for ids the Host encodes. */
    dirNames: new Map(),
    /** Names of projection-cache backup documents written by the fixture. */
    projectionBackups: new Map(),
    /** Schedule tasks keyed by task id. */
    schedule: new Map(),
    emits: [],
    logs: [],
    detachCalls: [],
    flushCalls: [],
    archiveCalls: [],
    unarchiveCalls: [],
    unpinCalls: [],
    titleCalls: [],
    /** Enumeration counters: persistence.list() and sessionQuery.listSessions(). */
    persistListCalls: 0,
    queryListSessionsCalls: 0,
    archiveSessionCalls: 0,
    archiveAllCalls: [],
    storageDomainCalls: 0,
    statFailures: new Set(),
    detachFailures: new Set(),
    /** Ids whose unpin refuses, so the final verdict has to catch the leftover. */
    unpinFailures: new Set(),
    /** Ids whose durability barrier refuses. */
    flushFailures: new Set(),
    /** Ids whose projection record refuses to be deleted. */
    projectionDeleteFailures: new Set(),
    /** Domain names whose `get()` throws. */
    domainFailures: new Set(),
    listFailures: false,
    archiveUnavailable: false,
    storageDomain: undefined,
    /** Ids whose log is on disk but whose header is unreadable: stat/list skip them. */
    statBlind: new Set(),
    /** Ids a stale header index still lists even though stat/list would skip them. */
    keepListed: new Set(),
    /** The local spill backend, when a test installs one (`{ root }`). */
    spillStore: undefined,
    /** Optional physical `findLog` seam: async (id) => resolved | undefined. */
    findLogImpl: undefined,
    /** The registry's serialized write queue, when a test installs one. */
    operationQueue: undefined,
    /* The Host's own schedule service, when a test wants the seam instead of the
     * domain table. Undefined means "not installed", which is also a real state. */
    scheduleService: undefined,
    scheduleEdits: [],
    /* Optional Host seams the capability tests install (all undefined = absent). */
    projectionCache: undefined,
    sessionProjections: undefined,
    sessionData: undefined,
    cacheWrites: [],
    /* Ids whose projection-cache record refuses the rebuild's table write. */
    projectionPutFailures: new Set(),
    dataOpens: [],
    dataCloses: [],
    sessionEvents: new Map(),
    openFailures: new Set(),
    agentsOverride: undefined,
    agentRegistry: undefined,
    handles: new Map(),
    agentSends: [],
    disposeFailures: new Set(),
    listeners: {},
    activity: new Map(),
    /** Ids whose activity-waterfall query throws (a broken provider listener). */
    activityErrors: new Set(),
  }
  return state
}

/** Remove a fixture home. */
export async function destroyFixture(state) {
  await rm(state.home, { recursive: true, force: true })
}

/** Register one workspace with the given id set and, optionally, its default environment's main directory. */
export function addWorkspace(state, title, ids = [], path) {
  state.accounts.set(title, new Set(ids))
  if (typeof path === 'string') state.workspacePaths.set(title, path)
  return state.accounts.get(title)
}

/**
 * Materialize one Session on disk and in every fake authority.
 * @param state - fixture.
 * @param id - Session id.
 * @param options - `{ bytes, parent, origin, depth, archived, live, running, pending, extra, dirName, revision, cwd, backend, eventCount }`.
 */
export async function addSession(state, id, options = {}) {
  const bytes = typeof options.bytes === 'number' ? options.bytes : 128
  const header = {
    id,
    version: 4,
    createdAt: 1_700_000_000_000,
    cwd: typeof options.cwd === 'string' ? options.cwd : '/tmp/project',
    isSeeded: false,
    ...(options.parent === undefined ? {} : { parentSession: options.parent }),
    ...(options.origin === undefined ? {} : { origin: options.origin }),
    ...(options.depth === undefined ? {} : { delegationDepth: options.depth }),
  }
  const pending = options.pending === true
  if (typeof options.dirName === 'string') state.dirNames.set(id, options.dirName)
  if (options.backend === 'sqlite') {
    /* The official SQLite provider's stat/list shape: a stored row with an
     * eventCount and no materialized file location. */
    state.snapshots.set(id, {
      header,
      revision: 'sqlite:1',
      formatStatus: 'current',
      eventCount: typeof options.eventCount === 'number' ? options.eventCount : 1,
    })
  } else if (pending !== true) {
    const dir = join(state.project, sessionDirNameOf(id, state))
    await mkdir(dir, { recursive: true })
    await writeFile(join(dir, GENERATION_NAME), 'x'.repeat(bytes))
    for (const name of options.extra ?? []) await writeFile(join(dir, name), 'extra')
    state.snapshots.set(id, {
      header,
      revision: typeof options.revision === 'string' ? options.revision : '1',
      sizeBytes: bytes,
      location: { kind: 'jsonl', path: join(dir, GENERATION_NAME) },
    })
  } else {
    state.snapshots.set(id, { header, revision: '1' })
  }
  state.records.set(id, { header, live: options.live === true, persisted: pending !== true || options.backend === 'sqlite' })
  if (options.live === true) state.live.add(id)
  if (options.running === true) {
    state.running.add(id)
    state.live.add(id)
  }
  if (options.archived === true) state.archived.add(id)
  if (options.pinned === true) state.pinned.add(id)
  return state.snapshots.get(id)
}

/** Publish one more generation for a stored Session and bump its revision. */
export async function republish(state, id, options = {}) {
  const snapshot = state.snapshots.get(id)
  const dir = join(state.project, sessionDirNameOf(id, state))
  const name = options.name ?? GENERATION_NAME
  const bytes = typeof options.bytes === 'number' ? options.bytes : 64
  await mkdir(dir, { recursive: true })
  await writeFile(join(dir, name), 'y'.repeat(bytes))
  if (snapshot === undefined) return undefined
  snapshot.revision = String(Number(snapshot.revision) + 1)
  snapshot.location = { kind: 'jsonl', path: join(dir, name) }
  snapshot.sizeBytes = bytes
  return snapshot
}

/** A directory entry that is neither a generation nor the lease. */
export async function addExtraFile(state, id, name, content = 'x') {
  await writeFile(join(state.project, sessionDirNameOf(id, state), name), content)
}

/** A publish/migration temp file beside a Session's generation. */
export async function addDerivedFile(state, id, name = 'session.migration.deadbeef.tmp', content = 'tmp') {
  await addExtraFile(state, id, name, content)
  return name
}

/** A directory that outlives the fixture, for the Session directory of `id`. */
export function sessionDir(state, id) {
  return join(state.project, sessionDirNameOf(id, state))
}

/** The path of a Session's current generation. */
export function logPath(state, id) {
  return logPathOf(state, id)
}

/** The projection-cache directory under the fixture home. */
export function projectionDir(state) {
  return join(state.home, 'storages', 'session_projcache', 'sessions')
}

/** Write one projection-cache backup document the Host would leave behind. */
export async function addProjectionBackup(state, key, stamp = '2026-01-01T00-00-00-000Z') {
  const dir = projectionDir(state)
  await mkdir(dir, { recursive: true })
  const name = `${key}.json.bak.${stamp}`
  await writeFile(join(dir, name), '{}')
  state.projectionBackups.set(name, key)
  return name
}

/** A filesystem surface that refuses to unlink paths matching `matcher`. */
export function failingEffects(matcher, resolved) {
  return {
    unlink: async (path) => {
      if (matcher(path)) {
        const error = new Error(`EPERM: operation not permitted, unlink '${path}'`)
        error.code = 'EPERM'
        throw error
      }
      return resolved.unlink(path)
    },
  }
}

/**
 * The stable in-memory Session object the fake `sessions` service returns for
 * one resident id. The Host returns the same object for the life of the
 * Session, and `seq` is the cheap log watermark its log length exposes; both
 * facts are what the title cache keys on.
 */
function liveSessionOf(state, id) {
  let session = state.liveSessions.get(id)
  if (session === undefined) {
    session = {
      id,
      get header() {
        return state.records.get(id)?.header ?? state.snapshots.get(id)?.header ?? { id }
      },
      get seq() {
        return state.liveSeq.get(id) ?? 0
      },
    }
    state.liveSessions.set(id, session)
  }
  return session
}


/** Build the fake Host context over one fixture. */
export function contextOf(state) {
  const ctx = {
    logger: {
      warn: (message) => state.logs.push(['warn', message]),
      info: (message) => state.logs.push(['info', message]),
      error: (message) => state.logs.push(['error', message]),
    },
    workspaceRegistry: {
      get archivedSessionIds() {
        if (state.archiveUnavailable) throw new Error('workspace state is not ready')
        return [...state.archived]
      },
      list() {
        state.listCalls = (state.listCalls ?? 0) + 1
        return [...state.accounts.entries()].map(([title, ids]) => ({
          id: title,
          title,
          defaultEnvironmentId: `env:${title}`,
          get sessionIds() {
            return [...ids]
          },
          detachSession: async (id) => {
            if (state.detachFailures.has(id)) throw new Error('detach failed')
            state.detachCalls.push(id)
            ids.delete(id)
          },
        }))
      },
      /* Workspace domain v3: the directory lives on the default environment,
       * not on the Workspace record (the old `Workspace.path` getter is gone). */
      environments: {
        mainDirectory(environmentId) {
          const title = typeof environmentId === 'string' && environmentId.startsWith('env:')
            ? environmentId.slice('env:'.length)
            : ''
          if (title === '' || !state.workspacePaths.has(title)) {
            const error = new Error(`environment '${String(environmentId)}' is unknown`)
            error.name = 'EnvironmentUnknownError'
            throw error
          }
          return state.workspacePaths.get(title)
        },
        get(environmentId) {
          const title = typeof environmentId === 'string' && environmentId.startsWith('env:')
            ? environmentId.slice('env:'.length)
            : ''
          if (title === '' || !state.workspacePaths.has(title)) return undefined
          return {
            id: environmentId,
            resources: [{ kind: 'dir', path: state.workspacePaths.get(title) }],
            createdAt: '2026-01-01T00:00:00.000Z',
            updatedAt: '2026-01-01T00:00:00.000Z',
          }
        },
      },
      async archiveSession(id) {
        state.archiveSessionCalls += 1
        state.archiveCalls.push(id)
        state.archived.add(id)
        /* Archiving drops the pin in the same durable write (the registry's rule). */
        state.pinned.delete(id)
      },
      /* The rc.4 registry's batch write: archive every member of one workspace
       * in a single durable operation. Members already archived are untouched. */
      async archiveAllSessions(workspaceId) {
        const ids = state.accounts.get(workspaceId)
        if (ids === undefined) {
          const error = new Error(`unknown workspace '${workspaceId}'`)
          error.name = 'UnknownWorkspace'
          throw error
        }
        state.archiveAllCalls.push(workspaceId)
        for (const id of [...ids]) {
          if (state.archived.has(id)) continue
          state.archiveCalls.push(id)
          state.archived.add(id)
          state.pinned.delete(id)
        }
      },
      async unarchiveSession(id) {
        state.unarchiveCalls.push(id)
        state.archived.delete(id)
      },
      /* The registry-global pin set, and the only writer that removes one pin. */
      get pinnedSessionIds() {
        return [...state.pinned]
      },
      async unpinSession(id) {
        if (state.unpinFailures.has(id)) throw new Error('unpin failed')
        state.unpinCalls.push(id)
        state.pinned.delete(id)
      },
      /* The registry's serialized write queue, when a test installs one. */
      ...(state.operationQueue === undefined ? {} : {
        enqueueOperation: (operation) => state.operationQueue(operation),
      }),
    },
    sessionPersistence: {
      async list() {
        if (state.listFailures) throw new Error('listing stored Sessions failed')
        state.persistListCalls += 1
        const visible = []
        for (const [id, snapshot] of state.snapshots) {
          /* A corrupt header is skipped by the real backend's listing too — unless
           * a stale index still names it (keepListed), the suppression race. */
          if (state.statBlind.has(id) && !state.keepListed.has(id)) continue
          if (state.keepListed.has(id)) {
            visible.push(snapshot)
            continue
          }
          if (snapshot.location === undefined) {
            visible.push(snapshot)
            continue
          }
          try {
            await stat(snapshot.location.path)
            visible.push(snapshot)
          } catch {
            /* the backend lists what is on disk, not what it once planned */
            state.snapshots.delete(id)
          }
        }
        return visible
      },
      async stat(id) {
        if (state.statFailures.has(id)) throw new Error('stat failed')
        /* The corrupt-header trap: the file is on disk, but reading its header
         * fails, so the backend answers undefined exactly as the jsonl one does. */
        if (state.statBlind.has(id)) return undefined
        const snapshot = state.snapshots.get(id)
        if (snapshot === undefined) return undefined
        if (snapshot.location === undefined) return snapshot
        try {
          await stat(snapshot.location.path)
        } catch {
          state.snapshots.delete(id)
          return undefined
        }
        return snapshot
      },
      /* Present only when a test installs the physical locate seam. */
      ...(state.findLogImpl === undefined ? {} : {
        findLog: (id) => state.findLogImpl(id),
      }),
    },
    sessionQuery: {
      async listSessions() {
        state.queryListSessionsCalls += 1
        /* The Host implementation enumerates persistence.list() internally. */
        state.persistListCalls += 1
        return [...state.records.values()]
      },
      async readTitleSnapshots(ids) {
        state.titleCalls.push([...ids])
        return ids.map((id) => {
          if (state.titleFailures.has(id)) return { status: 'rejected', sessionId: id, reason: new Error('title fold failed') }
          return {
            status: 'fulfilled',
            sessionId: id,
            value: { title: { title: state.titleOverrides.get(id) ?? `T ${id}`, updatedAt: 1_700_000_100_000 } },
          }
        })
      },
    },
    sessions: {
      list() {
        return [...state.live].map((id) => liveSessionOf(state, id))
      },
      get(id) {
        return state.live.has(id) ? liveSessionOf(state, id) : undefined
      },
      /* The Host's durability barrier. A fixture can refuse it to prove the delete
       * still runs; the sweep entry covers whatever the writer kept. */
      async flush(session) {
        if (state.flushFailures.has(session.id)) throw new Error('flush failed')
        state.flushCalls.push(session.id)
        return true
      },
    },
    emit(event, id) {
      state.emits.push([event, id])
    },
    /* The cordis event seam the lifecycle capture listens on. */
    on(event, listener) {
      const list = state.listeners[event] ??= []
      list.push(listener)
      return () => {
        const index = list.indexOf(listener)
        if (index !== -1) list.splice(index, 1)
      }
    },
    /* The Host's activity waterfall: a fixture can name active ids. */
    async waterfall(name, payload, fallback) {
      if (name === 'workspace/session-activity' && state.activityErrors.has(payload?.sessionId)) {
        throw new Error('activity provider failed')
      }
      if (name === 'workspace/session-activity' && state.activity.has(payload?.sessionId)) {
        return [{ kind: 'fixture-activity' }]
      }
      return typeof fallback === 'function' ? fallback() : []
    },
    get(name) {
      if (name === 'agents') {
        if (state.agentsOverride !== undefined) return state.agentsOverride
        return {
          get: (id) => ({ status: state.running.has(id) ? 'running' : 'idle' }),
        }
      }
      if (name === 'storageDomain') return state.storageDomain
      if (name === 'schedule') return state.scheduleService
      if (name === 'spillStore') return state.spillStore
      if (name === 'sessionProjectionCache') return state.projectionCache
      if (name === 'sessionProjections') return state.sessionProjections
      if (name === 'sessionData') return state.sessionData
      return undefined
    },
  }
  return ctx
}

/** Fire one fixture event at every registered listener. */
export function fire(state, event, payload) {
  for (const listener of [...(state.listeners[event] ?? [])]) listener(payload)
}

/** One table surface over a Map, honouring the fixture's refusal switches. */
function mapTable(state, domainName, tableName, map) {
  return {
    has: (key) => map.has(key),
    get: (key) => map.get(key),
    keys: () => map.keys(),
    put: async (key, value) => {
      if (domainName === 'session_projcache') {
        if (state.projectionPutFailures.has(key)) {
          const error = new Error(`EACCES: permission denied, open '${key}.json'`)
          error.code = 'EACCES'
          throw error
        }
        state.cacheWrites.push(key)
      }
      map.set(key, value)
    },
    delete: async (key) => {
      if (domainName === 'session_projcache' && state.projectionDeleteFailures.has(key)) {
        const error = new Error(`EACCES: permission denied, unlink '${key}.json'`)
        error.code = 'EACCES'
        throw error
      }
      return map.delete(key)
    },
  }
}

/**
 * Install a fake storage facility covering the projection-cache domain and,
 * when the fixture holds tasks, the schedule domain.
 */
export function installProjectionDomain(state) {
  const domains = {
    session_projcache: { sessions: state.projection },
    schedule: { tasks: state.schedule },
  }
  state.storageDomain = {
    get(name) {
      state.storageDomainCalls += 1
      if (state.domainFailures.has(name)) throw new Error(`domain '${name}' is not open`)
      const tables = domains[name]
      if (tables === undefined) return undefined
      return {
        table(tableName) {
          const map = tables[tableName]
          if (map === undefined) throw new Error(`unknown table ${tableName}`)
          return mapTable(state, name, tableName, map)
        },
      }
    },
  }
  return state.storageDomain
}

/** Install only the schedule domain, so the projection store stays file-backed. */
export function installScheduleDomain(state) {
  const tasks = state.schedule
  state.storageDomain = {
    get(name) {
      state.storageDomainCalls += 1
      if (state.domainFailures.has(name)) throw new Error(`domain '${name}' is not open`)
      if (name !== 'schedule') return undefined
      return {
        table(tableName) {
          if (tableName !== 'tasks') throw new Error(`unknown table ${tableName}`)
          return mapTable(state, name, tableName, tasks)
        },
      }
    },
  }
  return state.storageDomain
}

/**
 * Add one schedule task the way the Host's domain surface hands it back.
 *
 * The domain parses a stored row with a `transform`, so what a reader gets is the
 * *decoded* value: `status` is present, `involvedSessionIds` already carries the
 * target when the target is a Session, and the legacy top-level `sessionId` is
 * gone (`dsh-schedule/src/storage.ts`). Modelling the decoded shape here is what
 * lets a test notice a reader that depends on the raw one.
 * @param state - fixture state.
 * @param taskId - task id.
 * @param options - `{ title, sessionId, target, involved, status, pendingSessionId }`.
 */
export function addScheduleTask(state, taskId, options = {}) {
  const target = options.target
    ?? (options.sessionId === undefined
      ? { kind: 'new_once', create: {} }
      : { kind: 'session', sessionId: options.sessionId })
  const defaultInvolved = target.kind === 'new' || target.sessionId === undefined ? [] : [target.sessionId]
  state.schedule.set(taskId, {
    record: { id: taskId, kind: 'after', title: options.title ?? `task ${taskId}`, prompt: 'p', afterSeconds: 60, scheduledAt: '2026-01-01T00:00:00Z' },
    status: options.status ?? 'active',
    target,
    involvedSessionIds: options.involved ?? defaultInvolved,
    ...(options.pendingSessionId === undefined ? {} : { pendingDelivery: { targetSessionId: options.pendingSessionId } }),
  })
  return state.schedule.get(taskId)
}

/**
 * Mount the Host's schedule service as the plugin sees it.
 *
 * The real one deletes inside the scheduler's own queue and answers `deleted` (or
 * `schedule_not_found` for a row that is already gone); `refuse` makes it answer a
 * non-deletion code instead, which the plugin must treat as "kept".
 * @param state - fixture state.
 * @param options - `{ refuse }`.
 * @returns the mounted service.
 */
export function installScheduleService(state, options = {}) {
  state.scheduleService = {
    async edit(request) {
      state.scheduleEdits.push(request)
      if (options.refuse === true) return { id: request.id, code: 'schedule_conflict' }
      if (state.schedule.has(request.id) === false) return { id: request.id, code: 'schedule_not_found' }
      state.schedule.delete(request.id)
      return { id: request.id, deleted: true }
    },
  }
  return state.scheduleService
}

/** Install a local spill backend rooted at `root` (defaults under the fixture home). */
export function installSpillStore(state, root) {
  state.spillStore = { root: root ?? join(state.home, 'spill') }
  return state.spillStore
}

/** The spill directory of one Session, mirroring `dsh-spill-local`'s naming. */
export function spillDir(state, id) {
  const root = state.spillStore?.root
  if (typeof root !== 'string') return undefined
  return join(root, `session-${createHash('sha256').update(id).digest('hex').slice(0, 12)}`)
}

/** Write one spilled tool-output file for a Session. */
export async function addSpillFile(state, id, name = 'deadbeef-tool-output', content = 'spilled') {
  const dir = spillDir(state, id)
  await mkdir(dir, { recursive: true })
  await writeFile(join(dir, name), content)
  return join(dir, name)
}

/**
 * Turn a stored Session into a corrupt-header artifact: the generation file stays
 * on disk, but every header-reading authority (stat/list/records) skips it. The
 * physical locate and directory scan still find it, which is the whole trap.
 */
export function makeCorruptHeader(state, id) {
  state.statBlind.add(id)
  state.snapshots.delete(id)
  state.records.delete(id)
  state.live.delete(id)
}

/** Install a physical `findLog` seam backed by an explicit implementation. */
export function installFindLog(state, impl) {
  state.findLogImpl = impl
}

/**
 * A `findLog` implementation that locates a generation file by name alone, the
 * way the shipped jsonl backend does (no header read). Returns `{ sourcePath }`.
 */
export function physicalFindLog(state) {
  return async (id) => {
    const segment = encodeSegment(id)
    let projects
    try {
      projects = await readdir(join(state.home, 'sessions'), { withFileTypes: true })
    } catch {
      return undefined
    }
    for (const project of projects) {
      if (!project.isDirectory()) continue
      const dir = join(state.home, 'sessions', project.name, segment)
      let entries
      try {
        entries = await readdir(dir, { withFileTypes: true })
      } catch {
        continue
      }
      for (const entry of entries) {
        if (entry.isFile() && isGenerationName(entry.name)) {
          return { sourcePath: join(dir, entry.name), sourceVersion: 4, currentPath: join(dir, entry.name) }
        }
      }
    }
    return undefined
  }
}

/**
 * Install a real serialized write queue on the registry, recording the order of
 * operations so a test can prove the plugin's artifact span shares the host tail.
 * @returns `{ order, enqueue }`; `order` collects labels pushed by operations.
 */
export function installOperationQueue(state) {
  const order = []
  let tail = Promise.resolve()
  const enqueue = (operation) => {
    const result = tail.then(() => operation())
    tail = result.then(() => {}, () => {})
    return result
  }
  state.operationQueue = enqueue
  return { order, enqueue }
}

/**
 * The lifecycle identity a stored projection-cache record carries, in the
 * shape `session_projcache` declares: the format generation plus the immutable
 * header fields that distinguish one lifecycle stored under a session id.
 * @param header - stored Session header.
 * @param inheritedEventCount - the log's fork-inherited prefix length.
 * @returns `{ formatVersion?, createdAt, cwd?, isSeeded, inheritedEventCount }`.
 */
export function cacheRecordIdentity(header, inheritedEventCount = 0) {
  return {
    ...(header?.version === undefined ? {} : { formatVersion: header.version }),
    createdAt: header?.createdAt,
    ...(header?.cwd === undefined ? {} : { cwd: header.cwd }),
    isSeeded: header?.isSeeded === true,
    inheritedEventCount,
  }
}

/**
 * Install the 0.3.0 official cache pair on the fixture: the cache service's
 * identity-checked row read, the `sessionProjections` view read composed on
 * `sessionData`, and a read-mode `sessionData` open that folds the fixture's
 * event log. The records live in the same `session_projcache/sessions` table
 * the plugin writes its rebuild into — exactly as the shipped cache service
 * reads the domain it wrote — so a rebuild is proven by the read path itself.
 */
export function installProjectionCache(state) {
  if (state.storageDomain === undefined) installProjectionDomain(state)
  /* The lifecycle identity a header-only read checks: the format generation and
   * the fields that distinguish one lifecycle stored under a session id. */
  const lifecycleMatches = (identity, header) => identity?.formatVersion === header?.version
    && identity?.createdAt === header?.createdAt
    && identity?.cwd === header?.cwd
    && (identity?.isSeeded ?? false) === (header?.isSeeded ?? false)
  const recordOf = (header) => {
    const record = state.projection.get(header?.id)
    if (record === undefined || record.identity === undefined) return undefined
    return lifecycleMatches(record.identity, header) ? record : undefined
  }
  state.projectionCache = {
    checkpointRowsForHeader(header) {
      return recordOf(header)?.rows
    },
  }
  state.sessionProjections = {
    getProjectionsFromCache(header, keys) {
      state.titleProjectionReads = (state.titleProjectionReads ?? 0) + 1
      const record = recordOf(header)
      if (record === undefined) return undefined
      const rows = record.rows ?? {}
      const selected = keys === undefined ? Object.keys(rows) : keys.filter((key) => Object.hasOwn(rows, key))
      const title = selected.includes('title') ? rows.title : undefined
      /* The fixture folds the title unit only; anything else decodes to no view. */
      if (title === undefined) return undefined
      return {
        asOfSeq: title.seq,
        values: { title: title.val },
        meta: { title: { seq: title.seq, stateVersion: title.ver, registered: true, error: false } },
      }
    },
  }
  state.sessionData = {
    async open(id, options) {
      if (options?.mode !== 'read') throw new Error('the fixture only opens Sessions for reading')
      if (state.openFailures.has(id)) throw new Error(`open '${id}' failed`)
      const events = state.sessionEvents.get(id)
      const snapshot = state.snapshots.get(id)
      if (events === undefined || snapshot === undefined) {
        const error = new Error(`session "${id}" not found`)
        error.name = 'SessionPersistenceNotFoundError'
        throw error
      }
      state.dataOpens.push(id)
      const title = events.filter((event) => event?.type === 'session/title').at(-1)
      const end = events.at(-1)?.seq ?? -1
      const states = {
        title: title?.data?.title ?? null,
        /* Host-only, but checkpointed like every other persisted state. */
        titleSnapshot: title === undefined ? null : { title: title.data.title, eventSeq: title.seq, updatedAt: 0 },
      }
      const meta = {
        title: { seq: end, stateVersion: 1, registered: true, error: false },
        titleSnapshot: { seq: end, stateVersion: 1, registered: true, error: false },
      }
      return {
        header: snapshot.header,
        inheritedEventCount: 0,
        getStates(keys) {
          const selected = keys === undefined ? Object.keys(states) : keys.filter((key) => Object.hasOwn(states, key))
          const out = { states: {}, meta: {} }
          for (const key of selected) {
            out.states[key] = states[key]
            out.meta[key] = meta[key]
          }
          return { asOfSeq: end, ...out }
        },
        async close() {
          state.dataCloses.push(id)
        },
      }
    },
  }
  return state.projectionCache
}

/** Give one stored Session a readable event log for the read-only open seam. */
export function installSessionEvents(state, id, events) {
  state.sessionEvents.set(id, events)
}

/** Mark one Session active in the Host's activity waterfall. */
export function setActive(state, id) {
  state.activity.set(id, true)
}

/**
 * Install an agents registry with create/resume returning official-shaped
 * handles, so the lifecycle capture can be exercised end to end.
 */
export function installAgentsService(state) {
  const registry = new Map()
  const service = {
    get: (id) => registry.get(id),
    async create(options) {
      const id = options?.sessionId
      const agent = {
        id,
        status: 'idle',
        session: { id, running: false, status: 'idle', header: state.snapshots.get(id)?.header },
        send: async () => {
          state.agentSends.push(id)
        },
      }
      registry.set(id, agent)
      state.live.add(id)
      const handle = {
        agent,
        dispose: async () => {
          if (state.disposeFailures.has(id)) throw new Error('dispose failed')
          registry.delete(id)
          state.live.delete(id)
          fire(state, 'agent/disposed', { agent })
        },
      }
      state.handles.set(id, handle)
      return handle
    },
    async resume(options) {
      return service.create({ sessionId: options?.resumeSessionId })
    },
  }
  state.agentsOverride = service
  state.agentRegistry = registry
  return service
}
