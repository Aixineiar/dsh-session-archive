/**
 * Maintenance operations of the archive service: list-cache diagnosis and
 * rebuild, idle organization, the workspace directory resolver and the
 * registry archive/unarchive batch operations.
 *
 * @module dsh-session-archive/archive-maintenance
 */
import { isAbsolute } from 'node:path'
import {
  isValidSessionId,
  physicalAbsence,
  resolveHomeDir,
  sessionLineage,
} from './footprint.js'
import {
  cacheIdentityOf,
  clearMissingSource,
  closeListCacheSource,
  listCacheReadFace,
  listCacheWriteFace,
  missingSourceNote,
  noteMissingSource,
  openListCacheSource,
  saveColdCacheRecord,
  usableListCache,
} from './cache-rebuild.js'
import { MAX_IDS, reasonOf } from './archive-core.js'
import { messageOf } from './util.js'

/** One cache rebuild request accepts at most this many candidates. */
const CACHE_REBUILD_BATCH_MAX = 20

/**
 * Build the maintenance section over the shared core and the listing section.
 * @param core - shared state and helpers; listing functions are already attached.
 * @returns the maintenance functions.
 */
export function createMaintenance(core) {
  const { effects, clock, homeOverride, log, warn, info, announce, rememberLogger, invalidateAdvisory, storeFor, normalizeIds, readArchivedSet, listWorkspaces, workspaceIds, storedSnapshots, liveSet, isResident, agentRunning, sessionActive, storedTitles, operationQueueOf, buildEnv } = core

  /**
   * Whether one stored Session may have its list cache rebuilt: an ordinary cold
   * Session. Subagents, IM bridges, resident or running Sessions, and anything
   * the Host's own activity gate names are excluded — their rows belong to the
   * live write path, and a cold fold must not race it.
   */
  async function cacheRebuildEligible(ctx, id, snapshot, env) {
    if (snapshot?.header === undefined) return false
    if (sessionLineage(snapshot).subagent || id.startsWith('im:')) return false
    if (isResident(ctx, id, env)) return false
    if (agentRunning(ctx, id)) return false
    if (await sessionActive(ctx, id)) return false
    /* The activity answer may have taken time; residency is re-read after it. */
    return !isResident(ctx, id, env)
  }

  /** One targeted header read: stat first, never a full enumeration. */
  async function directHeader(ctx, id) {
    try {
      return (await ctx.sessionPersistence.stat(id))?.header
    } catch {
      return undefined
    }
  }

  /** A light environment for per-item residency checks (no storage enumeration). */
  function lightEnv(ctx) {
    return { live: liveSet(ctx) }
  }

  /**
   * Diagnose stored Sessions whose official list-cache row is missing or lacks
   * the title projection. Header-only reads: no message body is touched.
   * A confirmed-missing source stays suppressed (per persistence instance) until
   * the log is back or the probe cannot confirm, so the card never warns forever
   * about a Session whose log is gone.
   * @returns `{ ok, count, items: [{ id, identity }] }`.
   */
  async function diagnoseCaches(ctx) {
    if (listCacheReadFace(ctx) === null) {
      return { ok: false, error: 'cache-unavailable' }
    }
    const env = await buildEnv(ctx)
    if (!env.storageOk) return { ok: false, error: 'storage-unreadable' }
    const persistence = ctx.sessionPersistence
    const items = []
    for (const [id, snapshot] of env.snapshots) {
      if (!(await cacheRebuildEligible(ctx, id, snapshot, env))) continue
      if (usableListCache(ctx, snapshot.header)) continue
      const identity = cacheIdentityOf(snapshot.header)
      if (missingSourceNote(persistence, id) === identity) {
        let suppressed = false
        try {
          const absence = await physicalAbsence(ctx, id, { effects, home: env.home, projects: env.projects })
          if (absence.missing === true) suppressed = true
          else if (absence.present !== true && (await directHeader(ctx, id)) === undefined) suppressed = true
        } catch {
          /* cannot confirm the absence: keep the candidate visible for triage */
        }
        if (suppressed) continue
        clearMissingSource(persistence, id)
      }
      items.push({ id, identity })
    }
    items.sort((left, right) => left.id.localeCompare(right.id))
    return { ok: true, count: items.length, items: items.slice(0, MAX_IDS) }
  }

  /** Whether one read failure is the backend's "session not found" shape. */
  function isNotFoundError(error, id) {
    const name = typeof error?.name === 'string' ? error.name : ''
    if (name === 'SessionPersistenceNotFoundError') return true
    if (error?.code === 'ENOENT') return true
    const message = messageOf(error)
    return message.includes(`session "${id}" not found`) || (message.endsWith('not found') && message.includes('session'))
  }

  /**
   * Rebuild missing list-cache rows through the official State Map and domain.
   *
   * Every candidate is re-validated against a FRESH header before and after the
   * fold (a client-echoed identity is a comparison token, never an authority),
   * and the durable record is confirmed by the cache's own read-back. A record
   * whose read-back never matches is reported as unconfirmed, never as a
   * rebuild.
   * @param items - `[{ id, identity }]` from a diagnose, capped at one batch.
   * @param options - `{ confirmAttempts, confirmWait }` test seams.
   * @returns `{ ok, rebuilt, skipped, missingSource, failed }`.
   */
  async function rebuildCaches(ctx, items, options = {}) {
    const face = listCacheWriteFace(ctx)
    if (face === null) {
      return { ok: false, error: 'cache-unavailable' }
    }
    const candidates = []
    const seen = new Set()
    for (const item of Array.isArray(items) ? items : []) {
      const id = item?.id
      const identity = item?.identity
      if (typeof id !== 'string' || !isValidSessionId(id)) continue
      if (typeof identity !== 'string' || identity === '' || identity.length > 4096) continue
      if (seen.has(id)) continue
      seen.add(id)
      candidates.push({ id, identity })
      if (candidates.length >= CACHE_REBUILD_BATCH_MAX) break
    }
    if (candidates.length === 0) return { ok: false, error: 'invalid-id' }
    const env = await buildEnv(ctx)
    if (!env.storageOk) return { ok: false, error: 'storage-unreadable' }
    const persistence = ctx.sessionPersistence
    const result = { ok: true, rebuilt: [], skipped: [], missingSource: [], failed: [] }
    for (const item of candidates) {
      const run = async () => {
        let stage = 'lookup'
        let source
        try {
          const header = await directHeader(ctx, item.id)
          if (header === undefined) {
            const absence = await physicalAbsence(ctx, item.id, { effects, home: env.home, projects: env.projects })
            if (absence.missing === true) {
              noteMissingSource(persistence, item.id, item.identity)
              result.missingSource.push(item.id)
              result.skipped.push(item.id)
              return
            }
            result.failed.push({ id: item.id, stage, error: absence.present === true ? 'header-unreadable' : 'read-failed' })
            return
          }
          const snapshot = env.snapshots.get(item.id) ?? { header }
          if (cacheIdentityOf(header) !== item.identity
            || !(await cacheRebuildEligible(ctx, item.id, snapshot, lightEnv(ctx)))
            || usableListCache(ctx, header)) {
            result.skipped.push(item.id)
            return
          }
          stage = 'read'
          try {
            source = await openListCacheSource(ctx, item.id)
          } catch (readError) {
            const absence = await physicalAbsence(ctx, item.id, { effects, home: env.home, projects: env.projects })
            if (absence.missing === true || (absence.present !== true && isNotFoundError(readError, item.id))) {
              noteMissingSource(persistence, item.id, item.identity)
              result.missingSource.push(item.id)
              result.skipped.push(item.id)
              return
            }
            warn(ctx, `reading the log of '${item.id}' for a cache rebuild failed: ${messageOf(readError)}`)
            result.failed.push({ id: item.id, stage, error: 'read-failed' })
            return
          }
          stage = 'lookup'
          const current = await directHeader(ctx, item.id)
          if (current === undefined
            || cacheIdentityOf(current) !== item.identity
            || cacheIdentityOf(source.header) !== item.identity
            || !(await cacheRebuildEligible(ctx, item.id, { header: current }, lightEnv(ctx)))) {
            result.skipped.push(item.id)
            return
          }
          stage = 'save'
          await saveColdCacheRecord(ctx, face.cache, source, {
            attempts: options.confirmAttempts,
            wait: options.confirmWait,
          })
          result.rebuilt.push(item.id)
        } catch (error) {
          const code = error?.code === 'cache-write-unconfirmed' ? 'cache-write-unconfirmed' : 'internal-error'
          result.failed.push({ id: item.id, stage, error: code })
          warn(ctx, `rebuilding the list cache of '${item.id}' failed (${stage}): ${messageOf(error)}`)
        } finally {
          if (source !== undefined) await closeListCacheSource(source)
        }
      }
      /* Share the registry's write queue with archive writes and deletes, so a
       * rebuild never observes (or produces) a half-mutated Session. */
      const queue = operationQueueOf(ctx)
      if (queue !== null) await queue(run)
      else await run()
    }
    if (result.rebuilt.length > 0) {
      info(ctx, `rebuilt ${result.rebuilt.length} missing list-cache row(s)`)
      announce('cache')
      invalidateAdvisory()
    }
    return result
  }

  /**
   * The idle-archive protection set, evaluated against one resolved environment.
   * Excludes: archived, caller-protected (current Session, main-view retained,
   * pending interaction — facts only the Client holds), queued for deletion,
   * running, with a running subagent child, named by the Host's activity gate,
   * or updated inside the window.
   */
  async function idleCandidate(ctx, id, env, titles, guards) {
    if (env.archive.has(id)) return false
    if (guards.protect.has(id) || guards.queued.has(id)) return false
    if (agentRunning(ctx, id)) return false
    for (const child of env.children.get(id) ?? []) {
      if (agentRunning(ctx, child)) return false
    }
    if (await sessionActive(ctx, id)) return false
    const updated = titles.get(id)?.at ?? env.snapshots.get(id)?.header?.createdAt
    return typeof updated === 'number' && Number.isFinite(updated) && updated <= guards.cutoff
  }

  /**
   * Archive Sessions idle for at least `days`, re-validating every id against
   * fresh authorities at write time (state can move during the candidate pass).
   * The registry's own activity gate remains the final authority per id.
   * @param options - `{ days, protect, currentId, dryRun }`.
   * @returns preview `{ planned }` or outcome `{ done, skipped }`.
   */
  async function archiveIdle(ctx, options = {}) {
    const days = options.days
    if (!Number.isSafeInteger(days) || days < 1 || days > 36500) return { ok: false, error: 'invalid-days' }
    const env = await buildEnv(ctx)
    if (!env.archiveOk) return { ok: false, error: 'archive-state-unavailable' }
    if (!env.storageOk) return { ok: false, error: 'storage-unreadable' }
    const protect = new Set(normalizeIds(options.protect))
    if (typeof options.currentId === 'string' && isValidSessionId(options.currentId)) protect.add(options.currentId)
    const queued = new Set((await env.tombstones.list()).filter((entry) => entry.force !== true).map((entry) => entry.id))
    const guards = { protect, queued, cutoff: clock() - days * 86400000 }
    const storedIds = [...env.snapshots.keys()]
    const titles = await storedTitles(ctx, storedIds, env.snapshots, env.live)
    const planned = []
    for (const id of storedIds) {
      if (await idleCandidate(ctx, id, env, titles, guards)) planned.push(id)
    }
    if (options.dryRun === true) return { ok: true, planned, count: planned.length }
    if (planned.length === 0) return { ok: true, done: [], skipped: [] }
    /* Write-time revalidation: a Session that became active, protected or
     * queued since the preview is skipped, never archived. */
    const fresh = await buildEnv(ctx)
    const freshTitles = await storedTitles(ctx, planned, fresh.snapshots, fresh.live)
    const freshQueued = new Set((await fresh.tombstones.list()).filter((entry) => entry.force !== true).map((entry) => entry.id))
    const freshGuards = { protect, queued: freshQueued, cutoff: clock() - days * 86400000 }
    const qualified = []
    const skipped = []
    for (const id of planned) {
      if (await idleCandidate(ctx, id, fresh, freshTitles, freshGuards)) qualified.push(id)
      else skipped.push({ id, reason: 'protected' })
    }
    const outcome = await archiveMany(ctx, qualified)
    return { ok: true, done: outcome.done, skipped: [...skipped, ...outcome.skipped] }
  }

  /**
   * Resolve one Session's WORKSPACE directory for the file manager, from the
   * Host's own facts alone: the main directory of the default environment of the
   * workspace that owns the id in the registry, or the Session header's `cwd`
   * when no workspace claims it. Since the `workspace` storage domain moved to
   * version 3 a workspace no longer stores `path`; its default environment does
   * (`ctx.workspaceRegistry.environments.mainDirectory(defaultEnvironmentId)`).
   * This is the same directory the Host's native "open in app" Session menu
   * launches (`sessions.list.byId[id].cwd`), so the effect matches it exactly.
   * The client never supplies a path, and the directory must still exist at call
   * time — a workspace folder removed since the header was written is reported,
   * not handed to a launcher.
   * @returns `{ ok, path }` or a short refusal code.
   */
  async function openDir(ctx, id) {
    const env = await buildEnv(ctx)
    const owner = env.workspaces.find((workspace) => workspaceIds(workspace).some((sessionId) => String(sessionId) === id))
    let dir = ''
    const environments = ctx.workspaceRegistry?.environments
    const environmentId = owner?.defaultEnvironmentId
    if (typeof environments?.mainDirectory === 'function' && typeof environmentId === 'string' && environmentId !== '') {
      try {
        const resolved = environments.mainDirectory(environmentId)
        if (typeof resolved === 'string') dir = resolved
      } catch {
        /* an unreadable environment falls through to the Session header's cwd */
      }
    }
    if (dir === '') {
      const header = env.snapshots.get(id)?.header ?? env.records.get(id)?.header
      dir = typeof header?.cwd === 'string' ? header.cwd : ''
    }
    if (dir === '' || !isAbsolute(dir)) return { ok: false, error: 'no-workspace' }
    try {
      const info = await effects.stat(dir)
      if (info?.isDirectory?.() !== true) return { ok: false, error: 'workspace-missing' }
    } catch {
      return { ok: false, error: 'workspace-missing' }
    }
    return { ok: true, path: dir }
  }

  /**
   * Archive every Session of one workspace, by the registry's own id. The
   * workspace menu captures the id; the server resolves the membership, so a
   * stale client list cannot archive the wrong set.
   */
  async function archiveWorkspace(ctx, workspaceId) {
    if (typeof workspaceId !== 'string' || workspaceId === '' || workspaceId.length > 128) {
      return { ok: false, error: 'invalid-id' }
    }
    const env = await buildEnv(ctx)
    if (!env.archiveOk) return { ok: false, error: 'archive-state-unavailable' }
    if (!env.storageOk) return { ok: false, error: 'storage-unreadable' }
    if (!env.workspacesOk) return { ok: false, error: 'workspace-state-unavailable' }
    const workspace = env.workspaces.find((entry) => String(entry?.id) === workspaceId)
    if (workspace === undefined) return { ok: false, error: 'unknown-workspace' }
    const ids = normalizeIds(workspaceIds(workspace))
    if (ids.length === 0) return { ok: true, done: [], skipped: [] }
    return archiveMany(ctx, ids)
  }

  /**
   * Archive every requested Session that is not archived yet.
   * A Session with running work is skipped, never stopped: the registry's
   * activity gate refuses it and this reports why.
   *
   * A request that covers every not-yet-archived member of a workspace uses
   * the registry's batch write (`archiveAllSessions`) once instead of one
   * durable write per Session; anything else falls back to per-id writes. The
   * batch is only taken when it cannot archive a Session outside the request,
   * and each member the batch did not archive gets the registry's own per-id
   * answer (so an active Session still reports `active`).
   */
  async function archiveMany(ctx, ids) {
    rememberLogger(ctx)
    const archive = readArchivedSet(ctx)
    if (!archive.ok) return { ok: false, error: 'archive-state-unavailable' }
    const done = []
    const skipped = []
    const wanted = []
    const seen = new Set()
    const rank = new Map()
    for (let index = 0; index < ids.length; index += 1) {
      const id = ids[index]
      if (typeof id !== 'string' || !isValidSessionId(id)) continue
      if (!rank.has(id)) rank.set(id, index)
      if (seen.has(id)) continue
      seen.add(id)
      if (archive.ids.has(id)) {
        skipped.push({ id, reason: 'archived' })
        continue
      }
      wanted.push(id)
    }
    const byRequestOrder = (left, right) => (rank.get(left.id) ?? 0) - (rank.get(right.id) ?? 0)
    if (wanted.length === 0) return { ok: true, done, skipped }
    const handled = new Set()
    if (typeof ctx.workspaceRegistry.archiveAllSessions === 'function') {
      const listed = listWorkspaces(ctx)
      if (listed.ok) {
        const wantedSet = new Set(wanted)
        for (const workspace of listed.workspaces) {
          const workspaceId = workspace?.id
          if (workspaceId === undefined || workspaceId === null || String(workspaceId) === '') continue
          const members = [...new Set(workspaceIds(workspace).map(String))]
          const pendingMembers = members.filter((id) => isValidSessionId(id) && !archive.ids.has(id))
          if (pendingMembers.length === 0 || pendingMembers.length > MAX_IDS) continue
          /* Only a workspace whose every not-yet-archived member was requested
           * may be archived as a whole: a batch must never widen the request. */
          if (!pendingMembers.every((id) => wantedSet.has(id))) continue
          let batchRefused = false
          try {
            await ctx.workspaceRegistry.archiveAllSessions(workspaceId)
          } catch (error) {
            warn(ctx, `archiving workspace '${String(workspaceId)}' in one call failed: ${messageOf(error)}`)
            batchRefused = true
          }
          const after = readArchivedSet(ctx)
          const afterSet = after.ok ? after.ids : null
          for (const id of pendingMembers) {
            handled.add(id)
            if (afterSet !== null && afterSet.has(id)) {
              archive.ids.add(id)
              done.push(id)
            }
          }
          /* A refused batch, or a member the batch left untouched (typically an
           * active Session), gets the registry's own per-id answer. */
          for (const id of pendingMembers) {
            if (done.includes(id)) continue
            if (batchRefused) warn(ctx, `archiving '${id}' through the batch failed; retrying it alone`)
            try {
              await ctx.workspaceRegistry.archiveSession(id)
              archive.ids.add(id)
              done.push(id)
            } catch (error) {
              skipped.push({ id, reason: reasonOf(error) })
            }
          }
        }
      }
    }
    for (const id of wanted) {
      if (handled.has(id)) continue
      try {
        await ctx.workspaceRegistry.archiveSession(id)
        archive.ids.add(id)
        done.push(id)
      } catch (error) {
        skipped.push({ id, reason: reasonOf(error) })
      }
    }
    done.sort(byRequestOrder)
    skipped.sort(byRequestOrder)
    if (done.length > 0) {
      announce('archived')
      invalidateAdvisory()
    }
    return { ok: true, done, skipped }
  }

  /** Unarchive every requested Session; leaving the archive set also cancels a pending delete. */
  async function unarchiveMany(ctx, ids) {
    rememberLogger(ctx)
    const done = []
    const failed = []
    const stored = await storedSnapshots(ctx)
    const store = storeFor(resolveHomeDir(homeOverride, stored.snapshots))
    for (const id of ids) {
      try {
        await ctx.workspaceRegistry.unarchiveSession(id)
        done.push(id)
        if (await store.has(id)) await store.remove(id)
      } catch (error) {
        failed.push({ id, error: reasonOf(error) })
      }
    }
    if (done.length > 0) {
      announce('archived')
      invalidateAdvisory()
    }
    return { ok: true, done, failed }
  }

  return {
    cacheRebuildEligible, directHeader, lightEnv, diagnoseCaches, isNotFoundError, rebuildCaches, idleCandidate,
    archiveIdle, openDir, archiveWorkspace, archiveMany, unarchiveMany,
  }
}
