/**
 * Listing and read-side maintenance of the archive service: one resolved
 * environment per operation, the list payload, projection-cache leftovers,
 * orphan diagnosis and the orphan cleanup that hands vetted ids to the delete
 * pipeline.
 *
 * @module dsh-session-archive/archive-listing
 */
import {
  childrenMap,
  isValidSessionId,
  physicalAbsence,
  projectDirsOf,
  purgeProjectionRecord,
  resolveHomeDir,
  scanProjectionStore,
  sessionLineage,
} from './footprint.js'
import { listCacheReadFace, usableListCache } from './cache-rebuild.js'
import { TOMBSTONE_PARTIAL } from './tombstones.js'
import { MAX_IDS } from './archive-core.js'
import { messageOf, serviceOf } from './util.js'

/**
 * How long an advisory maintenance count (projection leftovers, missing list
 * caches) stays fresh. They are recomputed after every write this service makes
 * and at most this long after a foreign change, so the list hot path does not
 * stat the projection store or read every cache row on every refresh.
 */
const ADVISORY_TTL_MS = 30_000

/**
 * Build the listing section over the shared core.
 * @param core - shared state and helpers from `createCore`.
 * @returns the listing/maintenance functions.
 */
export function createListing(core) {
  const { effects, clock, homeOverride, log, inFlight, advisory, warn, info, announce, rememberLogger, invalidateAdvisory, storeFor, readArchivedSet, listWorkspaces, workspaceIds, storedSnapshots, deriveRecords, liveSet, isResident, agentRunning, sessionActivityOf, sessionActive, sessionActivities, storedTitles } = core

  /** Origins eligible for the parentless-orphan sweep: subagent and side sessions. */
  function isOrphanOrigin(snapshot) {
    const origin = snapshot?.header?.origin
    return origin === 'subagent' || origin === 'side'
  }

  /**
   * Whether one listed Session is still a blank (zero-turn) Session, using the
   * same `sessionListMetadata` unit the Host sidebar's `blank` filter reads.
   * Live Sessions ask the live unit; cold Sessions read the projection cache
   * without opening or folding any log. Unknown answers stay `false`.
   */
  function blankOf(ctx, id, snapshot, live) {
    if (live.has(id)) {
      try {
        const query = serviceOf(ctx, 'sessionQuery') ?? ctx.sessionQuery
        const session = ctx.sessions?.get?.(id)
        if (session !== undefined && typeof query?.getListMetadata === 'function') {
          return query.getListMetadata(session)?.blank === true
        }
      } catch {
        /* fall through to the cache read */
      }
    }
    if (snapshot?.header === undefined) return false
    try {
      const cache = serviceOf(ctx, 'sessionProjectionCache') ?? ctx.sessionProjectionCache
      if (typeof cache?.checkpointRowsForHeader === 'function') {
        /* Identity-checked cache read; never probe `getProjectionsFromCache`
         * when this face is present (keeps title projection reads at one per
         * fold and avoids decoding a second view per cold row). */
        const value = cache.checkpointRowsForHeader(snapshot.header)?.sessionListMetadata?.val?.blank
        return value === true
      }
    } catch {
      return false
    }
    try {
      const projections = serviceOf(ctx, 'sessionProjections')
      if (typeof projections?.getProjectionsFromCache === 'function') {
        const view = projections.getProjectionsFromCache(snapshot.header, ['sessionListMetadata'])
        return view?.values?.sessionListMetadata?.blank === true
      }
    } catch {
      /* unknown stays false */
    }
    return false
  }

  /** Everything one operation needs, resolved once. */
  async function buildEnv(ctx) {
    rememberLogger(ctx)
    const archive = readArchivedSet(ctx)
    const listed = listWorkspaces(ctx)
    const stored = await storedSnapshots(ctx)
    const snapshots = stored.snapshots
    const live = liveSet(ctx)
    const records = deriveRecords(ctx, snapshots, live)
    const home = resolveHomeDir(homeOverride, snapshots)
    return {
      archiveOk: archive.ok,
      archive: archive.ok ? archive.ids : new Set(),
      storageOk: stored.ok,
      workspacesOk: listed.ok,
      workspaces: listed.workspaces,
      snapshots,
      records,
      children: childrenMap(snapshots),
      live,
      home,
      /* Prefetched once so a batch physical-absence probe reuses one root listing. */
      projects: await projectDirsOf(effects, home),
      tombstones: storeFor(home),
    }
  }

  function totalBytesOf(rows) {
    let total = 0
    for (const row of rows) if (typeof row.bytes === 'number') total += row.bytes
    return total
  }

  /** Every id this process still knows about, from every authority. */
  function knownIds(env) {
    const known = new Set([...env.snapshots.keys(), ...env.records.keys(), ...env.archive, ...env.live])
    for (const workspace of env.workspaces) {
      for (const sessionId of workspaceIds(workspace)) known.add(String(sessionId))
    }
    return known
  }

  /**
   * Projection-cache leftovers whose Session no longer exists anywhere: both
   * live records (`<id>.json`) and the backup documents the store leaves behind
   * when it skips an unreadable record (`<id>.json.bak.<stamp>`).
   * @param ctx - Host plugin context.
   * @param env - resolved environment.
   * @returns sorted orphan keys and orphan backup names.
   */
  async function orphanSurvey(ctx, env) {
    const known = knownIds(env)
    /* Counts and names only: the list hot path never stats every document. */
    const store = await scanProjectionStore(ctx, { effects, home: env.home, measureBytes: false })
    const records = []
    for (const record of store.records ?? []) {
      const key = String(record.key)
      if (known.has(key)) continue
      records.push(key)
    }
    const backups = []
    for (const backup of store.backups ?? []) {
      const key = String(backup.key)
      if (known.has(key)) continue
      backups.push({ name: String(backup.name), key })
    }
    records.sort()
    backups.sort((left, right) => left.name.localeCompare(right.name))
    return { records, backups, via: store.via ?? 'none' }
  }

  /**
   * Recompute the advisory maintenance counts for the list payload:
   * - projection leftovers (orphan records and their backups),
   * - subagents whose parent no authority names,
   * - cold, non-running Sessions without a usable official list cache.
   *
   * None of these is authoritative for a write: the destructive residue sweep
   * re-confirms physical absence per id, and the cache rebuild re-validates
   * identity and activity per id. They exist for the maintenance card, so the
   * list hot path caches them (`ADVISORY_TTL_MS`) and every write here drops
   * the cache; a foreign change is picked up at most one TTL later.
   * @param ctx - Host plugin context.
   * @param env - resolved environment.
   * @param activity - optional `Map<id, 'active'|'idle'|'unknown'>` already read
   *   for this list (the same answer the rows use); an untracked snapshot not in
   *   the map falls back to the strict single-id query.
   */
  async function computeAdvisory(ctx, env, activity = null) {
    const known = knownIds(env)
    let orphanCandidates = 0
    for (const snapshot of env.snapshots.values()) {
      if (!isOrphanOrigin(snapshot)) continue
      const parent = snapshot?.header?.parentSession
      if (typeof parent === 'string' && parent !== '' && !known.has(parent)) orphanCandidates += 1
    }
    const orphans = env.storageOk ? await orphanSurvey(ctx, env) : { records: [], backups: [] }
    const cacheReadable = listCacheReadFace(ctx) !== null
    let cacheMissing = 0
    if (cacheReadable) {
      for (const [id, snapshot] of env.snapshots) {
        if (snapshot?.header === undefined) continue
        if (sessionLineage(snapshot).subagent || id.startsWith('im:')) continue
        if (env.live.has(id) || agentRunning(ctx, id)) continue
        const state = activity?.get(id)
        if (state !== undefined) {
          /* Same tri-state as the delete admission: active AND unknown (a
           * throwing listener) are skipped, never counted as rebuildable. */
          if (state !== 'idle') continue
        } else if (await sessionActive(ctx, id)) continue
        if (!usableListCache(ctx, snapshot.header)) cacheMissing += 1
      }
    }
    return { orphans, orphanCandidates, cacheMissing }
  }

  /**
   * Advisory counts for one list call: the cached value when fresh, a single
   * shared computation for concurrent callers, otherwise recomputed.
   */
  async function advisoryCounts(ctx, env, activity = null) {
    const now = clock()
    if (advisory.value !== null && advisory.value.home === env.home && now - advisory.value.at < ADVISORY_TTL_MS) return advisory.value
    if (advisory.inFlight !== null) return advisory.inFlight
    const run = (async () => {
        const value = await computeAdvisory(ctx, env, activity)
      advisory.value = { ...value, at: clock(), home: env.home }
      return advisory.value
    })()
    advisory.inFlight = run
    try {
      return await run
    } finally {
      if (advisory.inFlight === run) advisory.inFlight = null
    }
  }

  /**
   * List the Sessions a sidebar can show: workspace accounting plus the archive
   * set. Sessions that exist outside that union are counted, split by whether
   * they are on disk or only resident in this process.
   * @param ctx - Host plugin context.
   * @returns the page payload.
   */
  async function listSessions(ctx) {
    const env = await buildEnv(ctx)
    if (!env.archiveOk) return { ok: false, error: 'archive-state-unavailable' }
    /* Without the stored snapshot every row would look like a ghost, so the
     * page is told the storage layer is unreadable instead of shown a lie. */
    if (!env.storageOk) return { ok: false, error: 'storage-unreadable' }
    /* An unreadable workspace list is not "no workspaces": rows would silently
     * disappear from the page. Report it the same way the delete path does. */
    if (!env.workspacesOk) return { ok: false, error: 'workspace-state-unavailable' }

    const owners = new Map()
    const registered = new Set()
    const ids = []
    for (const workspace of env.workspaces) {
      for (const sessionId of workspaceIds(workspace)) {
        const id = String(sessionId)
        if (!owners.has(id)) owners.set(id, typeof workspace.title === 'string' ? workspace.title : null)
        if (registered.has(id)) continue
        registered.add(id)
        ids.push(id)
      }
    }
    for (const id of env.archive) {
      if (registered.has(id)) continue
      registered.add(id)
      ids.push(id)
    }

    const titles = await storedTitles(ctx, ids, env.snapshots, env.live)
    /* The row's `running`/`canDelete` use the SAME activity gate as the delete
     * admission: an Agent-idle Session with a running job or subagent reports
     * activity on the Host waterfall and must not look deletable. A listener
     * that threw is treated as blocked here exactly as admission does. */
    /* Independent per-id waterfall reads run through a bounded worker pool
     * instead of one serial await per row; the same answer map is reused by
     * the advisory missing-cache walk, so one list does not ask twice. */
    const activity = await sessionActivities(ctx, ids)
    const pending = await env.tombstones.list()
    const pendingIds = new Set()
    const partialIds = new Set()
    for (const entry of pending) {
      /* A partial leftover is ALWAYS shown, even when the request that produced
       * it was forced: its artifacts may be gone, but a bookkeeping or schedule
       * step is still unfinished and the reader (and the retry path) must see
       * it. Only a forced `resident` entry is the internal sweep keeping a
       * written-back log deleted; that one is not work the reader can retry. */
      if (entry.reason === TOMBSTONE_PARTIAL) partialIds.add(entry.id)
      else if (entry.force !== true) pendingIds.add(entry.id)
    }

    /* Side conversations live in a workspace's accounting but are hidden from
     * the sidebar; disclose when their parent is physically gone so the reader
     * can tell an orphan side conversation from a main conversation. */
    const headerOf = (id) => env.snapshots.get(id)?.header ?? env.records.get(id)?.header
    const sideIds = ids.filter((id) => headerOf(id)?.origin === 'side')
    const sideParentMissing = new Map()
    await Promise.all(sideIds.map(async (id) => {
      const parent = headerOf(id)?.parentSession
      if (typeof parent !== 'string' || parent === '') return
      try {
        const absence = await physicalAbsence(ctx, parent, { effects, home: env.home, projects: env.projects })
        sideParentMissing.set(id, absence.missing === true)
      } catch {
        sideParentMissing.set(id, false)
      }
    }))

    const rows = ids.map((id) => {
      const snapshot = env.snapshots.get(id)
      const title = titles.get(id)
      const createdAt = snapshot?.header?.createdAt
      const updatedAt = title?.at ?? (typeof createdAt === 'number' ? createdAt : null)
      const running = agentRunning(ctx, id) || activity.get(id) !== 'idle'
      const live = env.live.has(id)
      const persisted = snapshot !== undefined
      const ghost = !persisted && !live
      const pendingDelete = pendingIds.has(id)
      const accountingPending = partialIds.has(id)
      return {
        id,
        title: title?.text ?? null,
        workspace: owners.get(id) ?? null,
        archived: env.archive.has(id),
        live,
        running,
        persisted,
        origin: headerOf(id)?.origin ?? null,
        blank: blankOf(ctx, id, snapshot, env.live),
        parentMissing: sideParentMissing.get(id) ?? false,
        ghost,
        pendingDelete,
        accountingPending,
        bytes: typeof snapshot?.sizeBytes === 'number' ? snapshot.sizeBytes : null,
        updatedAt,
        /* A queue entry for a resident Session hides the button; a bookkeeping
         * leftover must keep it, because that is the only way out. Archiving is not
         * a precondition any more: a forced delete admits an unarchived Session, and
         * deleting one is what the sidebar row menu offers. */
        canDelete: !running && !pendingDelete,
      }
    })

    const byRecency = (left, right) => (right.updatedAt ?? 0) - (left.updatedAt ?? 0)
    const archivedRows = rows.filter((row) => row.archived).sort(byRecency)
    const activeRows = rows.filter((row) => !row.archived).sort(byRecency)

    let untrackedStored = 0
    let untrackedLive = 0
    for (const [id, record] of env.records) {
      if (registered.has(id)) continue
      if (record.live === true) untrackedLive += 1
      if (record.persisted === true) untrackedStored += 1
    }

    const advisoryValue = await advisoryCounts(ctx, env, activity)
    const orphans = advisoryValue.orphans

    return {
      ok: true,
      active: activeRows,
      archived: archivedRows,
      untrackedStored,
      untrackedLive,
      pendingDeletion: [...pendingIds],
      partial: [...partialIds],
      residue: { count: orphans.records.length + orphans.backups.length, backups: orphans.backups.length },
      orphans: { count: advisoryValue.orphanCandidates },
      cacheMissing: { count: advisoryValue.cacheMissing },
      totalBytes: totalBytesOf(rows),
    }
  }

  /**
   * Survey the projection-cache leftovers of Sessions that no longer exist (an
   * older build deleted only the log, and the store skips damaged records into
   * `.bak` documents).
   * @param ctx - Host plugin context.
   * @returns the orphan count, up to {@link MAX_IDS} keys, and the backup survey.
   */
  async function residue(ctx) {
    const env = await buildEnv(ctx)
    if (!env.storageOk) return { ok: false, error: 'storage-unreadable' }
    const orphans = await orphanSurvey(ctx, env)
    return {
      ok: true,
      count: orphans.records.length + orphans.backups.length,
      ids: orphans.records.slice(0, MAX_IDS),
      backups: { count: orphans.backups.length, ids: orphans.backups.slice(0, MAX_IDS).map((item) => item.name) },
    }
  }

  /**
   * Purge the projection-cache leftovers of Sessions that no longer exist. Only
   * derived data is touched: a live Session's record is rebuilt from its log.
   * @param ctx - Host plugin context.
   * @param options - `{ dryRun }`.
   * @returns how many documents were removed, plus per-id failures.
   */
  async function purgeResidue(ctx, options = {}) {
    const env = await buildEnv(ctx)
    /* An unreadable persistence layer would make every stored Session look
     * absent, so no record may be treated as orphaned in that state. */
    if (!env.storageOk) return { ok: false, error: 'storage-unreadable' }
    const orphans = await orphanSurvey(ctx, env)
    /* A cache key is only a leftover when its Session is physically gone. The
     * known-id survey alone would purge the record of a corrupt-header Session
     * that every authority skips but whose log is still on disk, so each candidate
     * is confirmed three ways before it is touched (or planned). */
    const skipped = []
    const gate = async (key) => {
      const absence = await physicalAbsence(ctx, key, { effects, home: env.home, projects: env.projects })
      if (absence.missing === true) return true
      skipped.push({ id: key, reason: absence.present === true ? 'session-present' : 'unverified' })
      return false
    }
    const records = []
    for (const key of orphans.records) {
      if (!isValidSessionId(key)) {
        skipped.push({ id: key, reason: 'invalid-id' })
        continue
      }
      if (await gate(key)) records.push(key)
    }
    const backups = []
    for (const backup of orphans.backups) {
      if (await gate(backup.key)) backups.push(backup)
    }
    if (options.dryRun === true) {
      return {
        ok: true,
        planned: records.length + backups.length,
        ids: records.slice(0, MAX_IDS),
        backups: { count: backups.length, ids: backups.slice(0, MAX_IDS).map((item) => item.name) },
        removed: 0,
        failed: [],
        skipped,
      }
    }
    const failed = []
    let removed = 0
    let bytes = 0
    for (const key of records) {
      const result = await purgeProjectionRecord(ctx, key, { effects, home: env.home })
      if (result.error !== undefined) {
        /* Only a short code leaves the server: an fs message carries the Host's
         * absolute paths. The detail stays in the Host log. */
        warn(ctx, `purging the projection-cache record of '${key}' failed: ${result.error}`)
        failed.push({ id: key, error: 'cache-failed' })
        continue
      }
      if (result.existed) {
        removed += 1
        if (typeof result.bytes === 'number') bytes += result.bytes
      }
    }
    for (const backup of backups) {
      const result = await purgeProjectionRecord(ctx, backup.key, { effects, home: env.home, backupName: backup.name })
      if (result.error !== undefined) {
        warn(ctx, `purging the projection-cache backup '${backup.name}' failed: ${result.error}`)
        failed.push({ id: backup.name, error: 'cache-failed' })
        continue
      }
      if (result.existed) {
        removed += 1
        if (typeof result.bytes === 'number') bytes += result.bytes
      }
    }
    if (removed > 0) {
      info(ctx, `purged ${removed} orphaned projection-cache document(s), ${bytes} byte(s)`)
      announce('residue')
    }
    invalidateAdvisory()
    return { ok: true, removed, bytes, failed, skipped }
  }

  /**
   * Subagent or side-conversation Sessions whose parent is physically gone — the
   * safety net under a cascade that could not follow every child (side children
   * are not archived and therefore never cascaded on their own).
   *
   * Two hard gates keep this from guessing ownership: only the Host's own
   * `origin: 'subagent'` or `origin: 'side'` marker qualifies (never a plain
   * child), and the parent must be confirmed physically absent three ways. A
   * parent that is merely missing from the authorities (corrupt header, read
   * fault) is NOT an orphan. Resident and running Sessions are excluded: they
   * are not cleanable now.
   * @param ctx - Host plugin context.
   * @returns `{ ok, count, items }`, items `{ id, parent, bytes, via }`.
   */
  async function diagnoseOrphans(ctx) {
    const env = await buildEnv(ctx)
    if (!env.storageOk) return { ok: false, error: 'storage-unreadable' }
    const known = knownIds(env)
    const items = []
    for (const [id, snapshot] of env.snapshots) {
      if (!isOrphanOrigin(snapshot)) continue
      const parent = snapshot?.header?.parentSession
      if (typeof parent !== 'string' || parent === '' || !isValidSessionId(parent)) continue
      if (known.has(parent)) continue
      if (isResident(ctx, id, env) || agentRunning(ctx, id) || await sessionActive(ctx, id)) continue
      const absence = await physicalAbsence(ctx, parent, { effects, home: env.home, projects: env.projects })
      if (absence.missing !== true) continue
      items.push({ id, parent, origin: snapshot.header.origin, bytes: typeof snapshot.sizeBytes === 'number' ? snapshot.sizeBytes : 0, via: absence.via })
    }
    items.sort((left, right) => left.id.localeCompare(right.id))
    return { ok: true, count: items.length, items: items.slice(0, MAX_IDS) }
  }

  /**
   * Delete vetted orphan subagents through the normal delete pipeline.
   *
   * Every id — even one the caller names explicitly — is re-checked against the
   * orphan predicate, so a parent that came back (or was never gone) is skipped,
   * not deleted. The sweep uses the `admitSubagents` ticket, not `force`: a
   * resident orphan is deferred and a running one refused, exactly as elsewhere.
   * @param ctx - Host plugin context.
   * @param ids - optional explicit ids; omitted means every diagnosed orphan.
   * @param options - `{ dryRun }`.
   * @returns the delete outcome plus per-id `skipped` reasons.
   */
  async function cleanOrphans(ctx, ids, options = {}) {
    const env = await buildEnv(ctx)
    if (!env.storageOk) return { ok: false, error: 'storage-unreadable' }
    const known = knownIds(env)
    const candidates = Array.isArray(ids) && ids.length > 0 ? ids : [...env.snapshots.keys()]
    const qualified = []
    const skipped = []
    for (const id of candidates) {
      if (!isValidSessionId(id)) {
        skipped.push({ id, reason: 'invalid-id' })
        continue
      }
      const snapshot = env.snapshots.get(id)
      /* `not-subagent` is the existing skipped-reason literal for "wrong origin";
       * kept on the wire for compatibility now that `side` also qualifies. */
      if (!isOrphanOrigin(snapshot)) {
        skipped.push({ id, reason: 'not-subagent' })
        continue
      }
      const parent = snapshot?.header?.parentSession
      if (typeof parent !== 'string' || parent === '' || !isValidSessionId(parent)) {
        skipped.push({ id, reason: 'no-parent' })
        continue
      }
      if (known.has(parent)) {
        skipped.push({ id, reason: 'parent-present' })
        continue
      }
      if (agentRunning(ctx, id) || await sessionActive(ctx, id)) {
        skipped.push({ id, reason: 'running' })
        continue
      }
      if (isResident(ctx, id, env)) {
        skipped.push({ id, reason: 'resident' })
        continue
      }
      const absence = await physicalAbsence(ctx, parent, { effects, home: env.home, projects: env.projects })
      if (absence.missing !== true) {
        skipped.push({ id, reason: absence.present === true ? 'parent-present' : 'parent-unverified' })
        continue
      }
      qualified.push(id)
    }
    if (options.dryRun === true) {
      return { ok: true, planned: qualified, skipped, deleted: [], deferred: [], failed: [], partial: [] }
    }
    if (qualified.length === 0) return { ok: true, deleted: [], deferred: [], failed: [], partial: [], skipped }
    const outcome = await core.deleteMany(ctx, qualified, {
      cascade: true, admitSubagents: true, orphanTicket: new Set(qualified), source: 'orphan-clean',
    })
    return {
      ok: true,
      deleted: outcome.deleted,
      deferred: outcome.deferred,
      failed: outcome.failed,
      partial: outcome.partial,
      skipped,
    }
  }

  return {
    buildEnv, totalBytesOf, knownIds, orphanSurvey, computeAdvisory, advisoryCounts, listSessions, residue, purgeResidue,
    diagnoseOrphans, cleanOrphans,
  }
}
