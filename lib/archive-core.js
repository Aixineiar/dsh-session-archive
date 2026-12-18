/**
 * Shared state and primitives of the archive service.
 *
 * One `createCore(options)` builds the per-service mutable surface every
 * section of the service shares explicitly: the filesystem effects bag, the
 * clock, the Harness home override, the logger facade, the per-id in-flight
 * guard, the durable pending-deletion queues and the title caches. It also
 * holds the leaf helpers that only depend on that state (id normalization,
 * archive-set reads, workspace reads, residency, the Host activity gate and
 * title resolution). Nothing here orchestrates listing, maintenance, deletion
 * or compensation; those are separate modules assembled by
 * `lib/archive-service.js`.
 *
 * @module dsh-session-archive/archive-core
 */
import * as nodeFs from 'node:fs/promises'
import { join } from 'node:path'
import { createTombstoneStore } from './tombstones.js'
import { SESSION_ID_PATTERN } from './footprint.js'
import { messageOf, serviceOf } from './util.js'

/** Session ids are opaque, but never a path: accept the plain id spelling only. */
const ID_PATTERN = SESSION_ID_PATTERN

/** One request may address at most this many Sessions. */
export const MAX_IDS = 500

/** Directory (under the Harness home) that holds this plugin's durable state. */
const STATE_DIR = 'session-archive'

/**
 * How many folded titles a long-lived Host keeps. Titles are derived data that
 * costs a whole-log read to produce, so the cache is bounded and evicts in
 * insertion order.
 */
const MAX_TITLE_CACHE = 4096

/** Map a registry refusal onto the page's short reason vocabulary (never a message with a path). */
export function reasonOf(error) {
  const name = typeof error?.name === 'string' ? error.name : ''
  if (name.includes('ActiveSession')) return 'active'
  if (name.includes('UnknownSession')) return 'unknown'
  return name === '' ? 'failed' : name
}

/** Append one per-id refusal in the wire shape the page reads. */
export function refuse(outcome, id, error, detail) {
  const entry = { id, error }
  if (detail !== undefined && detail !== null) entry.detail = detail
  outcome.failed.push(entry)
}

/**
 * Build the shared state and leaf helpers of one archive service.
 * @param options - `{ effects, now, homeDir, logger, notify }`.
 * @returns the shared core object the section modules read from.
 */
export function createCore(options = {}) {
  const effects = { ...nodeFs, ...(options.effects ?? {}) }
  const clock = options.now ?? Date.now
  const homeOverride = options.homeDir
  const log = options.logger ?? null
  /** Called after any durable change, so the page can re-read without polling. */
  const notify = typeof options.notify === 'function' ? options.notify : null
  /** @type {Map<string, ReturnType<typeof createTombstoneStore>>} */
  const stores = new Map()
  /** Ids with a delete in flight; a second request is answered `busy`. */
  const inFlight = new Set()
  /** Folded titles keyed by id, with the revision they were folded from. */
  const titleCache = new Map()
  /** Folded titles of resident Sessions, keyed by id and their log watermark. */
  const liveTitleCache = new Map()
  /** The most recent Host logger a call handed in, for the durable queue. */
  let ctxLogger = null
  /** Cached advisory maintenance counts, invalidated by every write here. */
  const advisory = { value: null, inFlight: null }
  let warnedNoHome = false

  const rememberLogger = (ctx) => {
    if (ctx?.logger !== undefined && ctx.logger !== null) ctxLogger = ctx.logger
  }
  const activeLogger = () => ctxLogger ?? log
  const warn = (ctx, message) => {
    rememberLogger(ctx)
    try {
      ;(ctx?.logger ?? activeLogger())?.warn?.(`session-archive: ${message}`)
    } catch {
      /* logging is best-effort */
    }
  }
  const info = (ctx, message) => {
    rememberLogger(ctx)
    try {
      ;(ctx?.logger ?? activeLogger())?.info?.(`session-archive: ${message}`)
    } catch {
      /* logging is best-effort */
    }
  }
  const announce = (kind) => {
    if (notify === null) return
    try {
      notify(kind)
    } catch {
      /* a page that cannot be told is not a failed write */
    }
  }

  /** Invalidate the cached advisory maintenance counts after any write here. */
  function invalidateAdvisory() {
    advisory.value = null
  }

  /** The durable pending-deletion queue for one Harness home. */
  function storeFor(home) {
    const filePath = typeof home === 'string' && home !== '' ? join(home, STATE_DIR, 'tombstones.json') : null
    const key = filePath ?? 'memory'
    let store = stores.get(key)
    if (store === undefined) {
      if (filePath === null && !warnedNoHome) {
        warnedNoHome = true
        warn(null, 'no DSH_HOME and no stored Session layout: pending deletions, leftover-cache cleanup '
          + 'and attachment reporting fall back to memory-only for this process')
      }
      /* Delegate at call time: the queue may be created before any call handed
       * in `ctx.logger`, and production passes no `logger` option. The store
       * adds its own `session-archive:` prefix, so the adapter only forwards. */
      const storeLogger = {
        warn: (message) => {
          try {
            activeLogger()?.warn?.(message)
          } catch {
            /* logging is best-effort */
          }
        },
        info: (message) => {
          try {
            activeLogger()?.info?.(message)
          } catch {
            /* logging is best-effort */
          }
        },
      }
      store = createTombstoneStore({ filePath, effects, now: clock, logger: storeLogger })
      stores.set(key, store)
    }
    return store
  }

  /**
   * Keep only well-formed, unique ids.
   * @param input - raw `ids` field from the request body.
   * @returns accepted ids, in request order, capped at {@link MAX_IDS}.
   */
  function normalizeIds(input) {
    if (!Array.isArray(input)) return []
    const seen = new Set()
    const accepted = []
    for (const value of input) {
      if (accepted.length >= MAX_IDS) break
      if (typeof value !== 'string' || !ID_PATTERN.test(value)) continue
      if (seen.has(value)) continue
      seen.add(value)
      accepted.push(value)
    }
    return accepted
  }

  /**
   * Read the registry-global archive set, distinguishing "empty" from "unavailable".
   * @param ctx - Host plugin context.
   * @returns `{ ok: true, ids }` or `{ ok: false }`.
   */
  function readArchivedSet(ctx) {
    let raw
    try {
      raw = ctx.workspaceRegistry.archivedSessionIds
    } catch (error) {
      warn(ctx, `the archive set is unavailable: ${messageOf(error)}`)
      return { ok: false }
    }
    if (!Array.isArray(raw)) {
      warn(ctx, 'the archive set is unavailable: the registry exposes no archivedSessionIds getter')
      return { ok: false }
    }
    const ids = new Set()
    for (const value of raw) ids.add(String(value))
    return { ok: true, ids }
  }

  /**
   * Read the registry-global pin set, distinguishing "empty" from "unavailable".
   *
   * The pin set is a second, independent authority over the same id: a Session that
   * is still pinned is still named by the workspace domain even after its log and
   * accounting are gone. A Host without the getter reports it as unavailable, which
   * skips the check instead of inventing an answer.
   * @param ctx - Host plugin context.
   * @returns `{ ok: true, ids }` or `{ ok: false }`.
   */
  function readPinnedSet(ctx) {
    let raw
    try {
      raw = ctx.workspaceRegistry.pinnedSessionIds
    } catch (error) {
      warn(ctx, `the pin set is unavailable: ${messageOf(error)}`)
      return { ok: false }
    }
    if (!Array.isArray(raw)) return { ok: false }
    const ids = new Set()
    for (const value of raw) ids.add(String(value))
    return { ok: true, ids }
  }

  /**
   * Read the registry's workspace entities, distinguishing "none" from
   * "unreadable". A throwing or non-array list used to collapse to `[]`, which
   * turned a transient registry fault into "there is nothing to detach" on the
   * delete path; the caller now has to see that answer as unavailable.
   * @param ctx - Host plugin context.
   * @returns `{ ok, workspaces }`.
   */
  function listWorkspaces(ctx) {
    try {
      const workspaces = ctx.workspaceRegistry.list()
      if (!Array.isArray(workspaces)) {
        warn(ctx, 'listing workspaces failed: the registry returned no workspace list')
        return { ok: false, workspaces: [] }
      }
      return { ok: true, workspaces }
    } catch (error) {
      warn(ctx, `listing workspaces failed: ${messageOf(error)}`)
      return { ok: false, workspaces: [] }
    }
  }

  /** The Session ids one workspace entity names right now (never throws). */
  function workspaceIds(workspace) {
    try {
      const ids = workspace?.sessionIds
      if (Array.isArray(ids)) return ids
      if (ids !== undefined && ids !== null && typeof ids[Symbol.iterator] === 'function') return [...ids]
    } catch {
      /* a workspace whose membership cannot be read names nobody */
    }
    return []
  }

  /** Per-Session storage facts keyed by id, plus whether the backend could be read. */
  async function storedSnapshots(ctx) {
    const stored = new Map()
    try {
      for (const snapshot of await ctx.sessionPersistence.list()) {
        if (snapshot === null || snapshot === undefined) continue
        const id = snapshot.header?.id
        if (typeof id === 'string') stored.set(id, snapshot)
      }
    } catch (error) {
      warn(ctx, `listing stored Sessions failed: ${messageOf(error)}`)
      return { ok: false, snapshots: stored }
    }
    return { ok: true, snapshots: stored }
  }

  /**
   * The live-preferred corpus, derived from the ONE persistence listing this
   * environment already has plus the resident Session service.
   *
   * `sessionQuery.listSessions()` would enumerate `sessionPersistence.list()`
   * a second time and clone every header, so the list hot path would pay two
   * full directory walks per refresh. The two facts the corpus contributes
   * here are exactly the ones the snapshot listing and the Session service
   * already hold: stored rows come from the snapshots, live rows from
   * `ctx.sessions.list()`. A live-only Session keeps `persisted: false`, a
   * stored one keeps the snapshot's `formatStatus`, as the Host corpus does.
   * @param ctx - Host plugin context.
   * @param snapshots - id ->stored snapshot.
   * @param live - ids resident right now.
   * @returns id ->`{ header, live, persisted, formatStatus? }`.
   */
  function deriveRecords(ctx, snapshots, live) {
    const records = new Map()
    for (const [id, snapshot] of snapshots) {
      records.set(id, {
        header: snapshot.header,
        live: live.has(id),
        persisted: true,
        ...(snapshot.formatStatus === undefined ? {} : { formatStatus: snapshot.formatStatus }),
      })
    }
    for (const id of live) {
      if (records.has(id)) continue
      let session
      try {
        session = ctx.sessions?.get?.(id)
      } catch {
        session = undefined
      }
      records.set(id, {
        header: session?.header ?? { id },
        live: true,
        persisted: false,
        formatStatus: 'current',
      })
    }
    return records
  }

  /** Ids of Sessions that hold an in-memory store entry right now. */
  function liveSet(ctx) {
    const live = new Set()
    try {
      for (const session of ctx.sessions.list()) live.add(String(session.id))
      live.delete('undefined')
      return live
    } catch (error) {
      warn(ctx, `listing resident Sessions failed: ${messageOf(error)}`)
    }
    return live
  }

  /** Whether one Session still exists in this process right now. */
  function isResident(ctx, id, env) {
    try {
      if (typeof ctx.sessions?.get === 'function') return ctx.sessions.get(id) !== undefined
    } catch (error) {
      warn(ctx, `reading Session '${id}' residency failed: ${messageOf(error)}`)
    }
    return env.live.has(id)
  }

  /**
   * Drain a resident Session's buffered events before its files are removed.
   *
   * The backend appends by opening the generation, writing it and closing it again,
   * so a batch still buffered when the unlink happens is exactly what brings a
   * deleted log back. Flushing first makes the delete stick where it reports
   * success. A Host without the seam still deletes — the force sweep entry is what
   * covers whatever the writer kept.
   * @param ctx - Host plugin context.
   * @param id - Session id.
   */
  async function settleResident(ctx, id) {
    if (typeof ctx.sessions?.flush !== 'function') return
    const session = ctx.sessions.get(id)
    if (session === undefined) return
    try {
      await ctx.sessions.flush(session)
    } catch (error) {
      warn(ctx, `flushing resident Session '${id}' before deleting it failed: ${messageOf(error)}`)
    }
  }

  /** Whether one Session has a Turn in progress right now. */
  function agentRunning(ctx, id) {
    try {
      const agents = typeof ctx.get === 'function' ? ctx.get('agents') : ctx.agents
      return agents !== undefined && agents !== null && agents.get?.(id)?.status === 'running'
    } catch (error) {
      /* The resident check still covers an open Session, so a failed status read
       * does not by itself make deletion unsafe --but it must not be silent. */
      warn(ctx, `reading the Agent status of '${id}' failed: ${messageOf(error)}`)
      return false
    }
  }

  /**
   * The Host's own activity gate for one Session: the `workspace/session-activity`
   * waterfall every archive write consults (`dsh-agent/archive-admission.ts`);
   * Turn, running/stopping jobs and running subagent descendants all report
   * there, not only through the Agent's `running` status.
   *
   * Three answers are distinct on purpose:
   * - no `waterfall` capability at all: `'idle'` — a build without the seam is
   *   covered by `agentRunning` and the residency check, the old behaviour;
   * - a listener reports activity: `'active'`;
   * - a listener throws: `'unknown'`. The destructive admission treats it as
   *   blocked (fail-closed, refused as `active`): the one question that decides
   *   whether a running job's log may be removed was not answered.
   * @param ctx - Host plugin context.
   * @param id - Session id.
   * @returns `'active' | 'idle' | 'unknown'`.
   */
  async function sessionActivityOf(ctx, id) {
    if (typeof ctx.waterfall !== 'function') return 'idle'
    try {
      const activity = await ctx.waterfall('workspace/session-activity', { sessionId: id }, () => [])
      return Array.isArray(activity) && activity.length > 0 ? 'active' : 'idle'
    } catch (error) {
      warn(ctx, `reading the activity of '${id}' failed: ${messageOf(error)}`)
      return 'unknown'
    }
  }

  /** Whether one Session is active according to the Host waterfall (strict). */
  async function sessionActive(ctx, id) {
    return (await sessionActivityOf(ctx, id)) === 'active'
  }

  /**
   * Read the activity answer for several ids with BOUNDED concurrency.
   *
   * `ctx.waterfall` is asynchronous per id, so awaiting each id one after
   * another serializes one round-trip per listed Session (300 rows with four
   * providers = 300 serial waterfall chains). The queries are independent
   * reads, so a fixed worker pool runs a bounded number of them at once
   * (default 16): enough to collapse the latency, bounded so a large list
   * cannot flood an async provider with hundreds of concurrent queries. Each
   * id keeps its own tri-state answer: a throwing listener is `'unknown'`
   * (fail-closed at the delete admission and blocked in the list), never
   * swallowed or retried as idle.
   * @param ctx - Host plugin context.
   * @param ids - Session ids to query.
   * @param concurrency - worker count; at least 1, at most 16.
   * @returns `Map<id, 'active' | 'idle' | 'unknown'>` for every id.
   */
  async function sessionActivities(ctx, ids, concurrency = 16) {
    const states = new Map()
    const list = Array.isArray(ids) ? ids : [...(ids ?? [])]
    if (list.length === 0) return states
    const workers = Math.min(Math.max(1, Math.min(16, Math.trunc(concurrency) || 16)), list.length)
    let cursor = 0
    const worker = async () => {
      for (;;) {
        const index = cursor
        cursor += 1
        if (index >= list.length) return
        const id = list[index]
        states.set(id, await sessionActivityOf(ctx, id))
      }
    }
    await Promise.all(Array.from({ length: workers }, () => worker()))
    return states
  }

  /**
   * Remember one folded title, evicting the oldest entry when the cache is full.
   * @param id - Session id.
   * @param revision - the `list()` revision the fold was made against.
   * @param service - the persistence service identity the revision belongs to.
   * @param entry - `{ text, at }`.
   */
  function rememberTitle(id, revision, service, entry) {
    titleCache.delete(id)
    titleCache.set(id, { revision, service, text: entry.text, at: entry.at })
    while (titleCache.size > MAX_TITLE_CACHE) {
      const oldest = titleCache.keys().next()
      if (oldest.done === true) break
      titleCache.delete(oldest.value)
    }
  }

  /** The identity symbol of the persistence service a revision came from. */
  function persistenceIdentity(ctx) {
    try {
      return ctx.sessionPersistence?.identity
    } catch {
      return undefined
    }
  }

  /** Whether this Session is resident in the process right now. */
  function isLiveNow(ctx, id, live) {
    if (live.has(id) === true) return true
    try {
      return typeof ctx.sessions?.get === 'function' && ctx.sessions.get(id) !== undefined
    } catch {
      return false
    }
  }

  /** The resident Session object right now, if any. */
  function liveSessionOf(ctx, id) {
    try {
      return typeof ctx.sessions?.get === 'function' ? ctx.sessions.get(id) : undefined
    } catch {
      return undefined
    }
  }

  /**
   * The cheap watermark of a resident Session: its `seq` (the next event's
   * number, i.e. the log length). It moves on every appended event without
   * reading the log. Absent a numeric `seq`, the Session is never cached.
   */
  function liveWatermark(ctx, id) {
    const session = liveSessionOf(ctx, id)
    if (session === undefined || session === null) return null
    return { session, seq: typeof session.seq === 'number' && Number.isFinite(session.seq) ? session.seq : null }
  }

  /**
   * The title the official projection cache already holds for a cold Session.
   *
   * `getProjectionsFromCache(header, ['title'])` is the zero-I/O read: it runs
   * the registered title view over the stored row of this header's lifecycle
   * and opens no log. The title unit's value is the plain string (or null
   * before the first title event); an object carrying `title`/`updatedAt` is
   * accepted as well. `null` means "the cache has no answer"; a cache row that
   * says "no title yet" is `{ text: null, at: undefined }`.
   * @returns `{ text, at }` or null on a miss.
   */
  function cachedTitleOf(ctx, snapshot) {
    const header = snapshot?.header
    if (header === undefined) return null
    const projections = serviceOf(ctx, 'sessionProjections')
    if (typeof projections?.getProjectionsFromCache !== 'function') return null
    let view
    try {
      view = projections.getProjectionsFromCache(header, ['title'])
    } catch {
      return null
    }
    if (view === undefined || view === null || view.values === null || typeof view.values !== 'object') return null
    if (!Object.hasOwn(view.values, 'title')) return null
    const value = view.values.title
    if (typeof value === 'string') return { text: value, at: undefined }
    if (value === null || value === undefined) return { text: null, at: undefined }
    if (typeof value === 'object' && typeof value.title === 'string') {
      return { text: value.title, at: typeof value.updatedAt === 'number' ? value.updatedAt : undefined }
    }
    return null
  }

  /**
   * Latest log-backed titles keyed by id.
   *
   * Folding a title reads the whole log, and the page asks for the list on every
   * mount and after every action, so a snapshot whose revision has not changed
   * reuses the title it already produced. The rules keep that reuse honest and
   * the first list cheap:
   *
   * - A cold Session first asks the official projection cache
   *   (`getProjectionsFromCache(header, ['title'])`): zero log reads. Only a
   *   cache miss falls back to `readTitleSnapshots`, and the folded title is
   *   remembered under the snapshot revision (including "no title yet").
   * - The revision came from the same service instance. The Host's contract says a
   *   revision is comparable only against the instance and Session that minted it,
   *   and a remount mints new ones.
   * - A resident Session's persistence revision does not move until the next
   *   durable write, so its title is keyed by the live log watermark instead:
   *   the Session object plus its `seq` (the log length). Any appended event —
   *   a new title included — moves the watermark, and the next list folds
   *   again; an unchanged Session is not re-read on every refresh. When the
   *   Session exposes no numeric `seq`, it is folded on every list as before.
   *
   * A snapshot without a revision is never cached: there would be no way to notice
   * the log moving underneath it (its cache could still answer each time).
   * @param ctx - Host plugin context.
   * @param ids - ids to resolve, in page order.
   * @param snapshots - id ->stored snapshot, for the revision.
   * @param live - ids the Host reports as resident in this process.
   * @returns id ->`{ text, at }`.
   */
  async function storedTitles(ctx, ids, snapshots, live = new Set()) {
    const titles = new Map()
    if (ids.length === 0) return titles
    const service = persistenceIdentity(ctx)
    const missing = []
    const marks = new Map()
    for (const id of ids) {
      if (isLiveNow(ctx, id, live) === true) {
        const mark = liveWatermark(ctx, id)
        const cached = liveTitleCache.get(id)
        if (mark !== null && mark.seq !== null && cached !== undefined
          && cached.session === mark.session && cached.seq === mark.seq) {
          titles.set(id, { text: cached.text, at: cached.at })
          continue
        }
        if (mark !== null) marks.set(id, mark)
        missing.push(id)
        continue
      }
      const revision = snapshots.get(id)?.revision
      const cached = titleCache.get(id)
      if (cached !== undefined && revision !== undefined
        && cached.revision === revision && cached.service === service) {
        titles.set(id, { text: cached.text, at: cached.at })
        continue
      }
      const snapshot = snapshots.get(id)
      const cachedTitle = cachedTitleOf(ctx, snapshot)
      if (cachedTitle !== null) {
        titles.set(id, { text: cachedTitle.text, at: cachedTitle.at })
        if (revision !== undefined) rememberTitle(id, revision, service, cachedTitle)
        continue
      }
      missing.push(id)
    }
    if (missing.length === 0) return titles
    const wanted = new Set(missing)
    try {
      for (const result of await ctx.sessionQuery.readTitleSnapshots(missing)) {
        if (result?.status !== 'fulfilled') continue
        const id = String(result.sessionId)
        if (!wanted.has(id)) continue
        const title = result.value?.title
        if (title !== undefined && typeof title.title !== 'string') continue
        const text = title === undefined ? null : title.title
        const at = title === undefined ? undefined : title.updatedAt
        titles.set(id, { text, at })
        const revision = snapshots.get(id)?.revision
        const mark = marks.get(id)
        if (mark !== undefined && mark.seq !== null) {
          liveTitleCache.delete(id)
          liveTitleCache.set(id, { session: mark.session, seq: mark.seq, text, at })
          while (liveTitleCache.size > MAX_TITLE_CACHE) {
            const oldest = liveTitleCache.keys().next()
            if (oldest.done === true) break
            liveTitleCache.delete(oldest.value)
          }
        } else if (mark === undefined && live.has(id) === false && revision !== undefined) {
          rememberTitle(id, revision, service, { text, at })
        }
      }
    } catch (error) {
      warn(ctx, `reading Session titles failed: ${messageOf(error)}`)
    }
    return titles
  }

  /**
   * The Host registry's own serialized write queue, when the build exposes it.
   *
   * `enqueueOperation` chains every registry mutation (archive, unarchive, pin,
   * workspace create/delete) on one tail. The plugin's artifact removal is a
   * multi-step mutation the registry knows nothing about, so running it inside
   * one queue slot is what keeps a host archive write from observing a
   * half-deleted Session. Probed, not required: a build without it falls back to
   * the per-id `inFlight` guard.
   *
   * Only the artifact span is wrapped. The registry's *public* methods
   * (`unarchiveSession`, `unpinSession`, …) each enqueue themselves, so wrapping
   * a whole batch that calls them would wait on its own tail and deadlock; the
   * bookkeeping step therefore stays outside the slot and keeps its per-call
   * serialization.
   * @param ctx - Host plugin context.
   * @returns a bound `(operation) => Promise` or null.
   */
  function operationQueueOf(ctx) {
    let queue
    try {
      queue = ctx.workspaceRegistry?.enqueueOperation
    } catch {
      return null
    }
    return typeof queue === 'function' && queue.length >= 1 ? queue.bind(ctx.workspaceRegistry) : null
  }

  return {
    effects, clock, homeOverride, log, notify, stores, inFlight, titleCache, liveTitleCache, advisory,
    warn, info, announce, rememberLogger,
    storeFor, normalizeIds, readArchivedSet, readPinnedSet, listWorkspaces, workspaceIds, invalidateAdvisory,
    storedSnapshots, deriveRecords, liveSet, isResident, settleResident, agentRunning, sessionActivityOf, sessionActive,
    sessionActivities,
    rememberTitle, persistenceIdentity, isLiveNow, liveSessionOf, liveWatermark, cachedTitleOf, storedTitles,
    operationQueueOf,
  }
}
