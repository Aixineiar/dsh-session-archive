/**
 * The delete pipeline and delete footprint: admission, planning, artifact
 * removal, accounting release, the physical proof stages, cascade expansion,
 * batch deletion and the per-Session footprint projection.
 *
 * @module dsh-session-archive/archive-delete
 */
import { basename, join } from 'node:path'
import {
  isValidSessionId,
  physicalAbsence,
  purgeSessionProjection,
  rewindDirOf,
  scanRewindDir,
  scanSessionDir,
  scanSpillDir,
  sessionDirOf,
  sessionLineage,
  spillDirOf,
} from './footprint.js'
import { forgetScheduleTask, scheduleBindingsOf } from './schedule.js'
import { releaseResident } from './lifecycle.js'
import { TOMBSTONE_PARTIAL, TOMBSTONE_RESIDENT } from './tombstones.js'
import { MAX_IDS, refuse } from './archive-core.js'
import { messageOf } from './util.js'

/** How deep a cascade follows `parentSession` links. */
const MAX_CASCADE_DEPTH = 4

/**
 * Build the deletion section over the shared core and the listing section.
 * @param core - shared state and helpers; listing functions are already attached.
 * @returns the delete-pipeline functions.
 */
export function createDeletion(core) {
  const { effects, log, inFlight, warn, info, announce, invalidateAdvisory, normalizeIds, readArchivedSet, readPinnedSet, workspaceIds, isResident, settleResident, agentRunning, sessionActivityOf, operationQueueOf, buildEnv } = core
  let warnedNoQueue = false

  /**
   * Resolve what one Session is, and what deleting it would touch.
   * @param ctx - Host plugin context.
   * @param id - Session id.
   * @param env - resolved environment.
   * @returns a plan whose `kind` says what can be done with the id.
   */
  async function planOne(ctx, id, env) {
    const resident = isResident(ctx, id, env)
    const snapshot = env.snapshots.get(id)
    const record = env.records.get(id)
    if (snapshot === undefined) {
      /* A missing snapshot is not proof of a missing artifact: the jsonl backend
       * answers `undefined` for a corrupt-header log that is still on disk. Before
       * calling this id a ghost (and cleaning its bookkeeping), confirm physical
       * absence three ways; a readable artifact plans a delete from evidence. */
      const worthProbing = record === undefined || record?.persisted === true
      if (worthProbing) {
        const absence = await physicalAbsence(ctx, id, { effects, home: env.home, projects: env.projects })
        if (absence.present === true) {
          if (typeof absence.dir !== 'string') return { id, kind: 'read-failed', resident, detail: 'unexpected-layout' }
          let scan
          try {
            scan = await scanSessionDir(effects, absence.dir, { warn: (message) => warn(ctx, message) })
          } catch (error) {
            warn(ctx, `reading '${absence.dir}' failed: ${messageOf(error)}`)
            return { id, kind: 'read-failed', resident, dir: absence.dir, detail: typeof error?.code === 'string' ? error.code : 'read-failed' }
          }
          if (scan.state !== 'absent') {
            warn(ctx, `'${id}' has artifacts but no readable snapshot (${absence.via}); planning the delete from physical evidence`)
            return { id, kind: 'stored', resident, dir: absence.dir, scan, observedName: undefined, statBlind: true }
          }
        } else if (absence.missing !== true) {
          /* A read fault is never a ghost: refuse rather than clean bookkeeping. */
          return { id, kind: 'read-failed', resident, detail: absence.via }
        }
      }
      if (record === undefined) return { id, kind: 'ghost', resident }
      return { id, kind: 'no-artifact', resident, detail: 'stat-missing' }
    }
    const location = snapshot.location
    if (location === undefined || location === null || typeof location.path !== 'string') {
      /* A stored snapshot without a materialized JSONL file is not necessarily
       * an empty one: the official SQLite provider reports every stored row
       * with `eventCount` and no `location` (its data lives in its database).
       * This plugin only deletes JSONL artifacts, so say so instead of calling
       * it `no-artifact`/0 bytes. An unmaterialized JSONL Session (no
       * eventCount, no location yet) keeps the old `no-artifact` answer. */
      if (typeof snapshot.eventCount === 'number') {
        return { id, kind: 'unsupported-backend', resident, detail: 'non-jsonl' }
      }
      return { id, kind: 'no-artifact', resident }
    }
    if (typeof location.kind === 'string' && location.kind !== 'jsonl') {
      return { id, kind: 'unsupported-backend', resident, detail: 'non-jsonl' }
    }
    const dir = sessionDirOf(snapshot, id)
    if (dir === undefined) return { id, kind: 'unexpected-layout', resident }
    /* The Host names files, not this plugin: the generation rule is only a mirror
     * of the naming the Host is expected to use, so the name the persistence
     * layer actually reports is always accepted as a generation. */
    const observedName = basename(location.path)
    let scan
    try {
      scan = await scanSessionDir(effects, dir, {
        observedName,
        warn: (message) => warn(ctx, message),
      })
    } catch (error) {
      warn(ctx, `reading '${dir}' failed: ${messageOf(error)}`)
      return { id, kind: 'read-failed', resident, dir, detail: typeof error?.code === 'string' ? error.code : 'read-failed' }
    }
    if (scan.state === 'absent') return { id, kind: 'ghost', resident, dir }
    return { id, kind: 'stored', resident, dir, scan, observedName }
  }

  /**
   * Split one parent's children by how a delete treats them:
   * - `cascadeChildren`: archived ordinary children that follow when `cascade` is on;
   * - `subagentChildren`: subagent descendants that always follow their parent;
   * - `keptChildren`: ordinary children that are not archived and stay.
   * `children` stays the complete list for existing readers.
   */
  function childrenFacts(env, id) {
    const children = env.children.get(id) ?? []
    const cascadeChildren = []
    const subagentChildren = []
    const keptChildren = []
    for (const childId of children) {
      const subagent = sessionLineage(env.snapshots.get(childId)).subagent
      if (subagent) subagentChildren.push(childId)
      if (env.archive.has(childId)) cascadeChildren.push(childId)
      if (!subagent && !env.archive.has(childId)) keptChildren.push(childId)
    }
    return { children, cascadeChildren, subagentChildren, keptChildren }
  }

  /**
   * One dry-run preview row for one plan.
   *
   * `taken` says why a row is in the plan at all: `subagent` rows always leave with
   * their parent (no workspace can reach them), `child` rows are archived children
   * the caller opted into, and a null row is the user's own selection. The dialog
   * needs that split to say what an unchecked cascade would keep.
   */
  async function previewOf(ctx, plan, env, options = {}) {
    const cache = await purgeSessionProjection(ctx, plan.id, { effects, home: env.home, dryRun: true })
    const scan = plan.scan
    const { children, cascadeChildren, subagentChildren, keptChildren } = childrenFacts(env, plan.id)
    const schedule = scheduleBindingsOf(ctx, [plan.id]).get(plan.id) ?? []
    /* The rewind plugin's snapshots belong to this Session alone, so they are part
     * of what the delete frees and part of what the dialog sums. */
    const rewind = await scanRewindDir(effects, rewindDirOf(env.home, plan.id))
    /* Oversized tool output the Session spilled is its own user content too. */
    const spill = await scanSpillDir(effects, spillDirOf(ctx, plan.id))
    return {
      id: plan.id,
      kind: plan.kind,
      bytes: (scan?.bytes ?? 0) + (rewind.bytes ?? 0) + (spill.bytes ?? 0),
      files: (scan?.generations ?? []).map((entry) => ({ name: entry.name, bytes: entry.bytes })),
      /* Publish and migration temp files belong to this Session and are removed
       * with it, so they are listed apart from the generations a reader recognises. */
      derived: (scan?.derived ?? []).map((entry) => ({ name: entry.name, bytes: entry.bytes })),
      rewind: { files: rewind.files ?? 0, bytes: rewind.bytes ?? 0 },
      spill: { files: spill.files ?? 0, bytes: spill.bytes ?? 0 },
      lock: scan?.lock === true,
      unknown: scan?.unknown ?? [],
      kept: scan?.unknown ?? [],
      cache: cache.existed === true,
      cacheBackups: cache.backupCount ?? 0,
      cacheBytes: cache.bytes ?? 0,
      children,
      /* Archived ordinary children follow only when the caller enabled the
       * cascade; subagent children always follow. `planned` rows are the
       * authoritative deletion set for the options a dry run was given. */
      cascadeChildren,
      subagentChildren,
      keptChildren,
      taken: options.derived?.has(plan.id) !== true
        ? null
        : (sessionLineage(env.snapshots.get(plan.id)).subagent ? 'subagent' : 'child'),
      schedule,
      resident: plan.resident === true,
      detail: plan.detail ?? null,
    }
  }

  /**
   * What a scan says about the directory itself, independent of who removed the
   * log.
   *
   * Anything unaccounted for — an unknown entry, the lock file — is a reason to
   * keep the directory. Both removal paths read this one rule, so the seam path and
   * the plugin path cannot disagree about what "kept" means.
   * @param scan - a `scanSessionDir` result.
   * @returns `{ dirKept, dirError }`; the rmdir failure is the caller's to add.
   */
  function leftoversOf(scan) {
    const unknown = Array.isArray(scan?.unknown) ? scan.unknown : []
    return { dirKept: unknown.length > 0 || scan?.lock === true, dirError: null }
  }

  /**
   * Delete every generation and derived temp file of one plan, then its
   * directory once nothing is left to keep.
   * @returns `{ released, removed, failures, dirKept, dirError }`.
   */
  async function deleteArtifacts(plan) {
    const failures = []
    let released = 0
    let removed = 0
    const entries = [...plan.scan.generations, ...(plan.scan.derived ?? [])]
    for (const entry of entries) {
      try {
        await effects.unlink(join(plan.dir, entry.name))
        released += entry.bytes
        removed += 1
      } catch (error) {
        if (error?.code === 'ENOENT') continue
        failures.push({ name: entry.name, error: messageOf(error), code: error?.code ?? null })
      }
    }
    let dirKept = leftoversOf(plan.scan).dirKept
    let dirError = null
    if (failures.length > 0) dirKept = true
    else if (dirKept !== true) {
      try {
        await effects.rmdir(plan.dir)
      } catch (error) {
        if (error?.code !== 'ENOENT') {
          dirKept = true
          dirError = typeof error?.code === 'string' ? error.code : 'rmdir-failed'
        }
      }
    }
    return { released, removed, failures, dirKept, dirError }
  }

  /**
   * The Host's own delete seam as DSH 0.4.0-alpha.1 ships it: the backend must
   * report `capabilities().delete === true` and `reserveDeletion(id)` returns a
   * held reservation whose `delete()` removes the stored Session and releases
   * the reservation. Without that capability (the SQLite provider reports
   * `delete: false`) no seam is returned and the self-built pipeline runs.
   *
   * The reservation's `delete()` is the only operation that carries the
   * cross-process write claim; `reserveDeletion` rejects while a writer owns the
   * Session (a resident Session), and the caller then falls back to the plugin
   * pipeline. A failed `delete()` releases the reservation before rethrowing so
   * the Session is not left locked. The caller still re-reads the persistence
   * layer after the seam resolves (`verifyLogGone`) instead of trusting it.
   */
  function deleteSeamOf(ctx) {
    let persistence
    try {
      persistence = ctx.sessionPersistence
    } catch {
      return null
    }
    if (typeof persistence?.reserveDeletion !== 'function') return null
    if (typeof persistence.capabilities === 'function') {
      let capabilities
      try {
        capabilities = persistence.capabilities()
      } catch {
        return null
      }
      if (capabilities?.delete !== true) return null
    }
    return async (id) => {
      const reservation = await persistence.reserveDeletion(id)
      try {
        await reservation.delete()
      } catch (error) {
        try {
          await reservation.release?.()
        } catch {
          /* a failed release must not hide the deletion error */
        }
        throw error
      }
    }
  }

  /**
   * Remove the log of one plan: the Host seam when it exists, the plugin
   * pipeline otherwise, with one re-scan retry for a writer that republished a
   * generation between planning and applying.
   * @param ctx - Host plugin context.
   * @param plan - a `kind: 'stored'` plan.
   * @returns `{ ok, released, removed, dirKept, dirError, via, error?, detail? }`.
   */
  /**
   * Remove the rewind plugin's snapshots for one Session.
   *
   * Those directories hold the file versions behind "rewind to this message", so
   * they are this Session's own user content. The store is keyed by the Session id
   * and is not shared between Sessions, which is why a delete takes it along. An
   * absent directory is a success; one that survives the removal is reported
   * instead of being assumed away.
   * @param env - resolved environment (`home` is where the store lives).
   * @param id - Session id.
   * @returns `{ ok, files, bytes, error }`.
   */
  async function removeRewind(env, id) {
    const dir = rewindDirOf(env.home, id)
    if (dir === undefined) return { ok: true, files: 0, bytes: 0 }
    const before = await scanRewindDir(effects, dir)
    if (before.present !== true) return { ok: true, files: 0, bytes: 0 }
    try {
      await effects.rm(dir, { recursive: true, force: true })
    } catch (error) {
      return { ok: false, files: before.files ?? 0, bytes: 0, error: messageOf(error) }
    }
    const after = await scanRewindDir(effects, dir)
    if (after.present === true && (after.files ?? 0) > 0) {
      return { ok: false, files: before.files ?? 0, bytes: 0, error: 'the snapshot directory is still there' }
    }
    return { ok: true, files: before.files ?? 0, bytes: before.bytes ?? 0 }
  }

  /**
   * Remove one Session's spill directory (oversized tool output it owns).
   *
   * Same shape as {@link removeRewind}: an absent directory is a success, a
   * removal is proven by a re-scan, and a survivor is reported rather than
   * assumed away. No spill backend (or a backend without a `root`) means there
   * is nothing to take along, reported as `via: 'none'`.
   * @param ctx - Host plugin context.
   * @param id - Session id.
   * @returns `{ ok, files, bytes, via, error? }`.
   */
  async function removeSpill(ctx, id) {
    const dir = spillDirOf(ctx, id)
    if (dir === undefined) return { ok: true, files: 0, bytes: 0, via: 'none' }
    const before = await scanSpillDir(effects, dir)
    if (before.present !== true) return { ok: true, files: 0, bytes: 0, via: 'spill' }
    try {
      await effects.rm(dir, { recursive: true, force: true })
    } catch (error) {
      return { ok: false, files: before.files ?? 0, bytes: 0, via: 'spill', error: messageOf(error) }
    }
    const after = await scanSpillDir(effects, dir)
    if (after.present === true && (after.files ?? 0) > 0) {
      return { ok: false, files: before.files ?? 0, bytes: 0, via: 'spill', error: 'the spill directory is still there' }
    }
    return { ok: true, files: before.files ?? 0, bytes: before.bytes ?? 0, via: 'spill' }
  }

  async function deleteLogs(ctx, plan) {
    if (plan.kind !== 'stored') {
      return { ok: true, released: 0, removed: 0, dirKept: false, dirError: null, via: 'none' }
    }
    const seam = deleteSeamOf(ctx)
    if (seam !== null) {
      try {
        await seam(plan.id)
        /* The seam's answer is not the evidence: only the Host's own state is. A
         * same-named method that emptied something else, returned without doing the
         * work, or dropped a resident Session must fall through to the self-built
         * flow instead of being reported as a delete that never happened. */
        const verdict = await verifyLogGone(ctx, plan.id, plan)
        if (verdict.gone) {
          /* The seam removed the log and this plugin did not watch the bytes go by,
           * so the numbers come from a fresh scan of the directory the seam owns:
           * whatever is left there is what the page has to see, and a directory that
           * cannot be read is reported as kept instead of claimed clean. */
          let after
          try {
            after = await scanSessionDir(effects, plan.dir, { observedName: plan.observedName })
          } catch (error) {
            warn(ctx, `re-reading '${plan.dir}' after the Host delete seam failed: ${messageOf(error)}`)
            return {
              ok: true,
              released: 0,
              removed: plan.scan.generations.length,
              dirKept: true,
              dirError: 'read-failed',
              via: 'seam',
            }
          }
          const remaining = typeof after.bytes === 'number' && Number.isFinite(after.bytes)
            ? after.bytes
            : plan.scan.bytes
          return {
            ok: true,
            released: Math.max(0, plan.scan.bytes - remaining),
            removed: plan.scan.generations.length,
            ...leftoversOf(after),
            via: 'seam',
          }
        }
        warn(ctx, `the Host delete seam left '${plan.id}' readable (${verdict.error ?? 'log-still-present'}); using the plugin pipeline`)
      } catch (error) {
        warn(ctx, `the Host delete seam refused '${plan.id}' (${messageOf(error)}); using the plugin pipeline`)
      }
    }
    const artifacts = await deleteArtifacts(plan)
    let { released, removed } = artifacts
    let { dirKept, dirError } = artifacts
    if (artifacts.failures.length > 0) {
      for (const failure of artifacts.failures) {
        warn(ctx, `removing '${plan.id}' left '${failure.name}' behind: ${failure.error}`)
      }
      /* Basenames and error codes only: the page never needs a Host path. */
      return {
        ok: false,
        error: 'unlink-failed',
        detail: artifacts.failures.map((failure) => ({ name: failure.name, code: failure.code })),
      }
    }
    /* A writer that republished a generation between plan and apply must not
     * leave a complete log behind a "deleted" answer. One retry, then refuse. */
    for (let attempt = 0; attempt < 2; attempt += 1) {
      let again
      try {
        again = await scanSessionDir(effects, plan.dir, { observedName: plan.observedName })
      } catch (error) {
        warn(ctx, `re-reading '${plan.dir}' after removal failed: ${messageOf(error)}`)
        return { ok: false, error: 'verify-failed', detail: 'read-failed' }
      }
      if (again.state !== 'ok' || again.generations.length === 0) break
      const retry = await deleteArtifacts({ ...plan, scan: again })
      released += retry.released
      removed += retry.removed
      dirKept = retry.dirKept
      dirError = retry.dirError
      if (retry.failures.length > 0) {
        return {
          ok: false,
          error: 'unlink-failed',
          detail: retry.failures.map((failure) => ({ name: failure.name, code: failure.code })),
        }
      }
    }
    return { ok: true, released, removed, dirKept, dirError, via: 'plugin' }
  }

  /**
   * Leave an id in the queue as a bookkeeping leftover: the artifacts are gone,
   * so no later attempt may be refused for a missing log. The page gets both a
   * `partial` row (what to retry) and a `deleted` row with `complete: false`
   * (what survived), because a row that silently stays in place without a
   * reason reads as a failed click.
   * @param ctx - Host plugin context.
   * @param id - Session id.
   * @param env - resolved environment.
   * @param outcome - the batch accumulator.
   * @param step - stage name: `cache`, `accounting`, `rewind`, `spill` or `schedule`.
   * @param detail - short machine reason for the page.
   * @param record - the artifact facts gathered so far.
   * @param force - whether the request was forced; a forced leftover keeps sweeping
   *   for a written-back log while it converges. The entry stays visible as a
   *   partial either way; only a forced `resident` sweep is hidden.
   */
  async function markPartial(ctx, id, env, outcome, step, detail, record, force) {
    outcome.partial.push({ id, step, detail })
    /* If the retry handle itself cannot be made durable, say so on the rows:
     * the delete is still partial, and a restart may forget to retry it. */
    const queued = await env.tombstones.add(id, TOMBSTONE_PARTIAL, { force: force === true })
    const durable = queued?.ok !== false
    if (!durable) {
      warn(ctx, `the partial deletion of '${id}' could not be written to the pending-deletion queue: ${queued?.error ?? 'write-failed'}`)
      outcome.partial[outcome.partial.length - 1].durable = false
    }
    outcome.deleted.push({
      ...record,
      complete: false,
      remaining: detail,
      announced: record.announced === true,
      ...(durable ? {} : { durable: false }),
    })
    warn(ctx, `'${id}' is not fully gone (${step}: ${detail})`)
  }

  /**
   * Drop the id from every workspace's accounting, and only then from the
   * archive set. The archive entry is the retry handle: leaving it in place
   * while a detach is still failing is what lets the next attempt run at all.
   * @returns `{ blocked, failures }`; `blocked` means accounting is untouched.
   */
  async function releaseAccounting(ctx, id, env) {
    const failures = []
    /* Only a workspace that actually names the id is asked to detach it. The
     * Host's detachSession runs a write transaction even when nothing changes,
     * so touching every workspace per id multiplied the batch by W×K. */
    const owners = env.workspaces.filter((workspace) => workspaceIds(workspace).some((sessionId) => String(sessionId) === id))
    for (const workspace of owners) {
      try {
        if (typeof workspace.detachSession === 'function') await workspace.detachSession(id)
      } catch (error) {
        failures.push({ step: 'detach', error: messageOf(error) })
      }
    }
    if (failures.length > 0) return { blocked: true, failures }
    try {
      await ctx.workspaceRegistry.unarchiveSession(id)
    } catch (error) {
      failures.push({ step: 'unarchive', error: messageOf(error) })
    }
    /* Nothing else drops a pin: `detachSession` leaves the registry-global pin set
     * alone (`dsh-workspace` `entity.ts`), and only an archive write would have
     * cleared it. Without this the registry keeps naming a Session that no longer
     * exists. Idempotent for an id that is not pinned, and non-blocking on purpose:
     * a refusal is reported and the final verdict (`still-pinned`) decides. */
    try {
      if (typeof ctx.workspaceRegistry.unpinSession === 'function') await ctx.workspaceRegistry.unpinSession(id)
    } catch (error) {
      failures.push({ step: 'unpin', error: messageOf(error) })
    }
    return { blocked: false, failures }
  }

  /**
   * Physical re-read of one plan's directory: are the log files really gone?
   *
   * Only used as additional evidence when `stat` cannot vouch for itself — it
   * threw, or the plan was built stat-blind from a corrupt-header artifact. The
   * plan must have seen files before the delete (`existed`), so a directory that
   * was already empty is never accepted as proof of a removal that never happened.
   * @param plan - a `kind: 'stored'` plan, or null.
   * @returns `{ gone }`.
   */
  async function physicalLogGone(plan) {
    if (typeof plan?.dir !== 'string') return { gone: false }
    const existed = (plan.scan?.generations?.length ?? 0) > 0 || (plan.scan?.derived?.length ?? 0) > 0
    if (!existed) return { gone: false }
    let after
    try {
      after = await scanSessionDir(effects, plan.dir, { observedName: plan.observedName })
    } catch {
      return { gone: false }
    }
    if (after.state === 'absent') return { gone: true }
    return { gone: after.generations.length === 0 && after.derived.length === 0 }
  }

  /**
   * Re-read the persistence layer: is this Session's log really gone?
   *
   * `stat` is the default authority. Two cases add physical evidence instead of
   * trusting a blind answer, and neither replaces the strict default:
   * - `stat` itself threw: accept only "the plan saw files before + the directory
   *   is physically clean now", and say so (`via: 'physical'`).
   * - the plan was built stat-blind (corrupt header): `stat` answers `undefined`
   *   both before and after, so the physical re-read is the only proof there is.
   * @param ctx - Host plugin context.
   * @param id - Session id.
   * @param plan - the plan this delete ran, when one is available.
   */
  async function verifyLogGone(ctx, id, plan = null) {
    let snapshot
    try {
      snapshot = await ctx.sessionPersistence.stat(id)
    } catch (error) {
      const physical = await physicalLogGone(plan)
      if (physical.gone) {
        warn(ctx, `stat of '${id}' failed (${messageOf(error)}); accepting physical evidence that the log is gone`)
        return { gone: true, via: 'physical', detail: messageOf(error) }
      }
      return { gone: false, error: 'stat-failed', detail: messageOf(error) }
    }
    if (snapshot !== undefined && snapshot !== null && snapshot.location !== undefined) {
      return { gone: false, error: 'log-still-present' }
    }
    if (plan?.statBlind === true) {
      const physical = await physicalLogGone(plan)
      if (!physical.gone) return { gone: false, error: 'log-still-present' }
      return { gone: true, via: 'physical' }
    }
    return { gone: true }
  }

  /**
   * Re-read every authority and decide whether the Session is really gone.
   *
   * Five authorities answer here, in the order a delete releases them: the log, the
   * in-memory object (relaxed for a forced delete the caller accepted), the workspace
   * accounting, the archive set and the registry-global pin set.
   * @param ctx - Host plugin context.
   * @param id - Session id.
   * @param env - resolved environment.
   * @param options - `{ residentAccepted }`: a forced delete of a resident Session
   *   has already accepted that the Session object stays, so residency is not a
   *   surviving authority here.
   */
  async function verifyGone(ctx, id, env, options = {}) {
    const log = await verifyLogGone(ctx, id, options.plan ?? null)
    if (!log.gone) return log
    if (options.residentAccepted !== true && isResident(ctx, id, env)) {
      return { gone: false, error: 'still-resident' }
    }
    /* Workspace entities are live views over the registry record, so this reads
     * the accounting after the detach without rebuilding the entity list. */
    for (const workspace of env.workspaces) {
      for (const sessionId of workspaceIds(workspace)) {
        if (String(sessionId) === id) return { gone: false, error: 'still-accounted' }
      }
    }
    const archive = readArchivedSet(ctx)
    if (archive.ok && archive.ids.has(id)) return { gone: false, error: 'still-archived' }
    const pinned = readPinnedSet(ctx)
    if (pinned.ok && pinned.ids.has(id)) return { gone: false, error: 'still-pinned' }
    return { gone: true }
  }

  /** Tell every Client that one Session no longer exists. */
  function announceDeletion(ctx, id) {
    try {
      ctx.emit('api-session/removed', id)
      return true
    } catch (error) {
      warn(ctx, `announcing the removal of '${id}' failed: ${messageOf(error)}`)
      return false
    }
  }

  /**
   * Cancel the schedule tasks that delivered to a Session that is now gone.
   *
   * Only the binding the Host's own archive-stop also removes is dropped: an
   * **active** task whose target *is* this Session. Everything else is user data
   * with delivery history attached, so it is kept and counted:
   *
   * - `paused` / `ended` tasks keep `lastDelivery` and `deliveryHistory`; the Host
   *   only reaps `active` ones when a Session is archived (`dsh-schedule`'s
   *   `activeSessionTasks`), and a delete is not a stronger operation than the
   *   Host's own lifecycle.
   * - A task that merely names the Session among its participants still works.
   * - `pendingDelivery` names a Session that has not been committed yet, and a
   *   `new`-target task never names one at all; neither is removable on this
   *   evidence.
   * - Without the scheduler's own service nothing is removable at all: a raw table
   *   delete bypasses its queue, so a task can be written back after the page has
   *   been told it was removed. Those tasks are kept and counted like the rest.
   * @returns `{ removed, kept, failed }` counts.
   */
  async function releaseSchedule(ctx, id) {
    const bindings = scheduleBindingsOf(ctx, [id]).get(id) ?? []
    const summary = { removed: 0, kept: 0, failed: 0 }
    const failedIds = []
    for (const binding of bindings) {
      /* `removable` is decided where the binding is read: it folds in the role, the
       * status, and whether the scheduler's own service is reachable — the three
       * facts a removal that sticks actually needs. */
      if (binding.removable !== true) {
        summary.kept += 1
        continue
      }
      const forgotten = await forgetScheduleTask(ctx, binding.taskId)
      /* A bare boolean and the `{ removed }` shape are both accepted, so the two
       * sides cannot silently disagree about a removal. */
      const removed = forgotten === true || forgotten?.removed === true
      if (removed) summary.removed += 1
      else {
        summary.failed += 1
        failedIds.push(binding.taskId)
      }
    }
    /* A failed removal is reported AND retried: the caller marks the delete
     * partial and keeps a `partial` tombstone entry, so the next compensation
     * pass (or an explicit retry) asks the scheduler again. A task the
     * scheduler keeps refusing stays a bounded partial until the queue's own
     * attempt budget ends, and its count is on the wire as `schedule.failed`. */
    if (failedIds.length > 0) {
      warn(ctx, `could not remove ${failedIds.length} schedule task(s) bound to '${id}': ${failedIds.join(', ')}`)
    }
    return summary
  }

  /**
   * Admission stage: everything a delete must refuse, defer, or preview.
   *
   * Archived is the normal ticket in. Three other tickets exist and all mean "this
   * id was already vetted": a forced request (the caller named the id on a surface
   * that does not require archiving first), a subagent Session taken along by a
   * cascade (it can never be archived, because it belongs to no workspace), and an
   * id that is already queued from an earlier attempt.
   */
  async function admitStage(ctx, id, env, options, outcome) {
    const queued = await env.tombstones.get(id)
    const derived = options.derived?.has(id) === true
    const taken = derived && sessionLineage(env.snapshots.get(id)).subagent
    /* `orphanTicket` is an internal Set built by `cleanOrphans` after re-vetting
     * every id against the orphan predicate (subagent or side); the HTTP route
     * never forwards a caller-supplied ticket. */
    const orphanTicketed = options.orphanTicket?.has(id) === true
    if (!env.archive.has(id) && !taken && queued === undefined && options.forced !== true && !orphanTicketed) {
      refuse(outcome, id, 'not-archived')
      return null
    }
    if (agentRunning(ctx, id)) {
      refuse(outcome, id, 'running')
      return null
    }
    /* The Host's activity waterfall (running/stopping jobs, running subagent
     * descendants, other providers) is authoritative for deletion exactly as
     * it is for the registry's own archive gate. A build without the waterfall
     * falls back to `agentRunning` (state `'idle'`); a waterfall that throws is
     * fail-closed (`'unknown'` → refused as `active`) because the question that
     * decides whether running work loses its log was not answered. */
    const activity = await sessionActivityOf(ctx, id)
    if (activity !== 'idle') {
      if (activity === 'unknown') warn(ctx, `refusing to delete '${id}': the Host activity waterfall could not be read`)
      refuse(outcome, id, 'active')
      return null
    }
    const plan = await planOne(ctx, id, env)
    if (plan.kind === 'unsupported-backend') {
      /* Never "finish bookkeeping" for a backend this plugin cannot delete:
       * evidence from `stat` cannot prove a non-JSONL row gone, and detaching
       * its accounting would leave the database row behind unmanaged. */
      refuse(outcome, id, 'unsupported-backend')
      return null
    }
    const unmappable = plan.kind === 'no-artifact' || plan.kind === 'unexpected-layout' || plan.kind === 'read-failed'
    if (unmappable) {
      /* A bookkeeping leftover from an earlier attempt has no log left to prove
       * anything with; refusing it here is what used to make the documented
       * "delete again" path unreachable. */
      const recovering = queued?.reason === TOMBSTONE_PARTIAL
      if (!recovering) {
        refuse(outcome, id, plan.kind, plan.detail ?? null)
        return null
      }
      info(ctx, `'${id}' has no artifact left (${plan.kind}); finishing its bookkeeping instead`)
    }
    return plan
  }

  /**
   * Run one delete pipeline for one id, appending to `outcome`.
   *
   * A forced request differs in exactly three places, and every one of them is a
   * fact about residency rather than a shortcut: it settles the writer first, it
   * keeps the request as a sweep instead of clearing it, and it accepts residency
   * in the final verdict.
   */
  async function deleteOne(ctx, id, env, options, outcome) {
    /* The pipeline re-checks the id at its own boundary: every id here either
     * came from a request or from a derived child list, and neither may put a
     * non-plain id into a path, a projection key or the pending-deletion queue. */
    if (!isValidSessionId(id)) {
      refuse(outcome, id, 'invalid-id')
      return
    }
    /* A `dryRun` preview is read-only (every effect inside `previewOf` is a dry
     * run too), so it must neither take nor be refused by the write lock. Two
     * previews of the same id used to collide here and answer `busy`. */
    const holdsWriteLock = options.dryRun !== true
    if (holdsWriteLock && inFlight.has(id)) {
      refuse(outcome, id, 'busy')
      return
    }
    if (holdsWriteLock) inFlight.add(id)
    try {
      const forced = options.forced === true
      let plan = await admitStage(ctx, id, env, options, outcome)
      if (plan === null) return
      if (options.dryRun === true) {
        outcome.planned.push(await previewOf(ctx, plan, env, options))
        /* Residency is already `planned[].resident`; a forced preview is not a
         * deferral, so it must not be counted as one. */
        if (plan.resident === true && forced !== true) outcome.deferred.push({ id, reason: 'resident' })
        return
      }
      /* Experimental true release (captureAgentHandles): a captured, idle handle
       * disposes the Session through the Host's own capability, so the delete
       * completes with no force sweep and no written-back log. Not captured — the
       * default — leaves both residency paths below exactly as they were. */
      let released = false
      if (plan.resident === true) {
        const release = await releaseResident(ctx, id)
        if (release.released === true && !isResident(ctx, id, env)) {
          plan = { ...plan, resident: false }
          released = true
          info(ctx, `'${id}' was released through its captured agent handle before deletion`)
        } else if (release.reason === 'dispose-failed') {
          warn(ctx, `releasing '${id}' through its captured handle failed: ${messageOf(release.error)}`)
        }
      }
      if (plan.resident === true && forced !== true) {
        if (Array.isArray(options.stagedAdds)) {
          /* Batch the queue write when the caller is deleting many resident
           * Sessions: the whole batch is written once at the end of deleteMany,
           * and a failed write then moves these rows to `failed`. */
          options.stagedAdds.push({
            id,
            reason: TOMBSTONE_RESIDENT,
            options: { derived: options.derived?.has(id) === true },
          })
          outcome.deferred.push({ id, reason: 'resident' })
          info(ctx, `'${id}' is still resident; deletion is queued until it is released`)
          return
        }
        const queued = await env.tombstones.add(id, TOMBSTONE_RESIDENT, { derived: options.derived?.has(id) === true })
        if (queued?.ok === false) {
          /* Without the durable queue entry a restart would forget the request
           * while the page was told it is queued. Refuse instead: nothing was
           * touched yet, and the in-process queue still holds the entry. */
          warn(ctx, `the deferred deletion of resident '${id}' could not be written to the pending-deletion queue: ${queued.error ?? 'write-failed'}`)
          refuse(outcome, id, 'queue-write-failed')
          return
        }
        outcome.deferred.push({ id, reason: 'resident' })
        info(ctx, `'${id}' is still resident; deletion is queued until it is released`)
        return
      }
      if (plan.resident === true) {
        /* Forced: settle the writer, delete now, and leave a sweep entry. The Session
         * object stays in `ctx.sessions` — a plugin cannot release it — so its log can
         * be written back at any time, and the entry is what removes it again. */
        await settleResident(ctx, id)
        const queued = await env.tombstones.add(id, TOMBSTONE_RESIDENT, { derived: options.derived?.has(id) === true, force: true })
        if (queued?.ok === false) {
          /* A forced delete of a resident Session is only final through the
           * sweep that removes a written-back log; with no durable sweep entry
           * the artifacts must not go. */
          warn(ctx, `the forced deletion of resident '${id}' could not be written to the pending-deletion queue: ${queued.error ?? 'write-failed'}`)
          refuse(outcome, id, 'queue-write-failed')
          return
        }
      }

      /* The artifact span — projection record, log files, proof, rewind and spill
       * — is one multi-step mutation the Host registry knows nothing about. Run it
       * inside the registry's own write queue when the build exposes one, so a host
       * archive write cannot observe a half-deleted Session; without the queue it
       * runs inline under the per-id guard. Bookkeeping stays outside the slot: the
       * registry's public methods enqueue themselves (see operationQueueOf). The
       * projection record goes first because it is derived data the Host rebuilds
       * from the log if the log removal then fails. */
      const runArtifacts = async () => {
        const cache = await purgeSessionProjection(ctx, id, { effects, home: env.home })
        const log = await deleteLogs(ctx, plan)
        if (log.ok !== true) return { cache, log }
        /* The log must be provably gone before accounting is touched: detaching a
         * workspace from a Session whose log survived is what produces a ghost row
         * no page can explain. */
        const logVerdict = await verifyLogGone(ctx, id, plan)
        if (!logVerdict.gone) return { cache, log, logVerdict }
        /* Rewind snapshots and spilled tool output are user content of this Session
         * and nobody else's; they go only after the log is proven gone, so a delete
         * that aborts cannot leave a surviving Session without its file history. */
        const rewind = await removeRewind(env, id)
        const spill = await removeSpill(ctx, id)
        return { cache, log, logVerdict, rewind, spill }
      }
      const queue = operationQueueOf(ctx)
      if (queue === null && warnedNoQueue === false) {
        warnedNoQueue = true
        /* The private `enqueueOperation` seam is probed, not required: without
         * it the artifact span still runs under the per-id in-flight guard.
         * Say once that the cross-operation serialization is degraded. */
        info(ctx, 'this Host exposes no workspaceRegistry.enqueueOperation; artifact removal runs under the per-id in-flight guard only')
      }
      const art = queue !== null ? await queue(runArtifacts) : await runArtifacts()
      const { cache, log } = art
      if (log.ok !== true) {
        refuse(outcome, id, log.error, log.detail)
        return
      }
      const logVerdict = art.logVerdict
      if (!logVerdict.gone) {
        refuse(outcome, id, 'verify-failed', logVerdict.error)
        warn(ctx, `'${id}' still has a log after removal: ${logVerdict.error}${
          logVerdict.detail === undefined ? '' : ` (${logVerdict.detail})`}`)
        return
      }

      /* Facts that survive into both the success row and a partial row: they are
       * what the page needs to explain a delete that is only half done. */
      const facts = {
        id,
        bytes: log.released,
        files: log.removed,
        cache: cache.via,
        cacheExisted: cache.existed === true,
        cacheBackups: cache.backupCount ?? 0,
        dirKept: log.dirKept === true,
        dirError: log.dirError ?? null,
        kind: plan.kind,
        via: log.via,
        /* The caller has to be able to tell "the Session is gone" from "its files are
         * gone while the Host still serves it from memory". */
        resident: plan.resident === true,
        /* True when a captured agent handle released the Session before the delete
         * (experimental capture); false on every default-path row. */
        released: released === true,
      }

      const rewind = art.rewind
      const spill = art.spill
      facts.bytes += (rewind.bytes ?? 0) + (spill.bytes ?? 0)
      facts.rewind = { files: rewind.files ?? 0, bytes: rewind.bytes ?? 0 }
      facts.spill = { files: spill.files ?? 0, bytes: spill.bytes ?? 0 }
      if (rewind.ok !== true) {
        await markPartial(ctx, id, env, outcome, 'rewind', 'rewind-failed', { ...facts, schedule: null }, forced)
        warn(ctx, `removing the rewind snapshots of '${id}' failed: ${rewind.error}`)
        return
      }

      /* User content that survived is not a completed delete, even though the
       * log is gone. Bookkeeping stays untouched so the next attempt can finish
       * this id instead of reporting a clean removal it cannot prove. */
      if (spill.ok !== true) {
        await markPartial(ctx, id, env, outcome, 'spill', 'spill-failed', { ...facts, schedule: null }, forced)
        warn(ctx, `removing the spill directory of '${id}' failed: ${spill.error}`)
        return
      }
      if (cache.error !== undefined) {
        await markPartial(ctx, id, env, outcome, 'cache', 'cache-failed', { ...facts, schedule: null }, forced)
        warn(ctx, `dropping the projection record of '${id}' failed: ${cache.error}`)
        return
      }

      const accounting = await releaseAccounting(ctx, id, env)
      for (const failure of accounting.failures) warn(ctx, `releasing '${id}' (${failure.step}) failed: ${failure.error}`)
      if (accounting.blocked === true) {
        await markPartial(ctx, id, env, outcome, 'accounting', 'still-accounted', { ...facts, schedule: null }, forced)
        return
      }

      const verdict = await verifyGone(ctx, id, env, { residentAccepted: plan.resident === true, plan })
      if (!verdict.gone) {
        await markPartial(ctx, id, env, outcome, 'accounting', verdict.error, { ...facts, schedule: null }, forced)
        return
      }

      const schedule = await releaseSchedule(ctx, id)
      if (schedule.failed > 0) {
        /* The Session itself is gone, so its removal is announced; the schedule
         * step is not done. Keep a partial tombstone so the next compensation
         * pass (or a manual retry) asks the scheduler again, and report both
         * the counts and the incomplete verdict on the wire. */
        const announced = announceDeletion(ctx, id)
        await markPartial(
          ctx, id, env, outcome, 'schedule', 'schedule-failed',
          { ...facts, schedule, announced }, forced,
        )
        warn(ctx, `${schedule.failed} schedule task(s) bound to '${id}' could not be removed; they are kept and will be retried`)
        return
      }
      /* A resident Session cannot be released here, so its sweep entry stays: it is
       * what removes a log the writer brings back. A non-resident id is done with. */
      if (plan.resident !== true) {
        if (Array.isArray(options.forget)) {
          /* Collected by deleteMany and removed with one atomic queue write. A
           * leftover entry is harmless: the next compensation drops an id that
           * is no longer archived. */
          options.forget.push(id)
        } else {
          const forgotten = await env.tombstones.remove(id)
          if (forgotten?.ok === false) {
            warn(ctx, `the pending-deletion entry of '${id}' could not be removed after the delete completed: ${forgotten.error ?? 'write-failed'}`)
          }
        }
      }
      const announced = announceDeletion(ctx, id)
      outcome.deleted.push({
        ...facts,
        schedule,
        announced,
        complete: true,
        remaining: null,
      })
      info(ctx, `deleted '${id}': ${log.removed} log file(s), ${log.released} byte(s)${
        schedule.removed > 0 ? `, ${schedule.removed} schedule task(s)` : ''}`)
    } catch (error) {
      refuse(outcome, id, 'internal-error')
      warn(ctx, `deleting '${id}' failed: ${messageOf(error)}`)
    } finally {
      /* A finishing preview must never clear a real delete's in-flight mark. */
      if (holdsWriteLock) inFlight.delete(id)
    }
  }

  /**
   * Expand a request into the ids that must be deleted, children first.
   *
   * A subagent child always follows its parent: it belongs to no workspace, so it
   * can never be archived and no page can ever reach it on its own; leaving it
   * behind is precisely how orphan logs are made. An ordinary child is a Session
   * the sidebar can still reach, so it only follows when the caller asked for the
   * archive children too (`cascade`).
   * @param ids - requested ids.
   * @param env - resolved environment.
   * @param options - `{ archived, seeds }`: follow archived ordinary children as
   *   well, and only expand below the roots the caller actually admitted. A
   *   requested id that will be refused must not take its children down with it.
   * @returns ids to delete, children before parents.
   */
  function expandCascade(ids, env, options = {}) {
    const order = []
    const seen = new Set()
    const seeds = options.seeds ?? new Set(ids)
    const visit = (id, depth) => {
      /* Neither a requested id nor a derived child is trusted here: only a
       * plain id may enter the deletion order. `childrenMap` already drops
       * non-plain child ids; this is the pipeline's own second boundary. */
      if (!isValidSessionId(id) || seen.has(id) || order.length >= MAX_IDS) return
      seen.add(id)
      /* Depth 0 is a root: only an admitted root may cascade. Everything below it
       * is already following an admitted Session. */
      if (depth < MAX_CASCADE_DEPTH && (depth > 0 || seeds.has(id))) {
        for (const childId of env.children.get(id) ?? []) {
          if (!isValidSessionId(childId)) continue
          const subagent = sessionLineage(env.snapshots.get(childId)).subagent
          if (!subagent && !(options.archived === true && env.archive.has(childId))) continue
          visit(childId, depth + 1)
        }
      }
      order.push(id)
    }
    for (const id of ids) visit(id, 0)
    return order
  }

  /**
   * Delete Sessions.
   *
   * With `dryRun` nothing changes and the response is the impact preview the
   * confirmation dialog shows.
   * @param ctx - Host plugin context.
   * @param ids - normalized Session ids.
   * @param options - `{ dryRun, cascade, force, admitSubagents }`. `force` answers
   *   one question: may this request remove what the caller could not remove
   *   before — an unarchived id, or one still resident in this process. It is
   *   all-or-nothing for the request, so a cascade never mixes a forced root with
   *   an ordinary child. `admitSubagents` is the narrower ticket the orphan sweep
   *   uses: it admits unarchived subagent Sessions without relaxing residency, so
   *   a resident orphan is still deferred and a running one still refused.
   * @returns preview or outcome, plus per-id refusals.
   */
  async function deleteMany(ctx, ids, options = {}) {
    const env = await buildEnv(ctx)
    if (!env.archiveOk) return { ok: false, error: 'archive-state-unavailable' }
    /* Without the stored snapshots every id would look like a ghost: a delete
     * (forced or not, preview or real) must not treat "storage could not be
     * read" as "the artifacts are gone". Refuse before any admission work. */
    if (!env.storageOk) return { ok: false, error: 'storage-unreadable' }
    /* A workspace list that threw is not an empty bookkeeping: detaching and
     * the final verdict both need it, so nothing is admitted on a guess. */
    if (!env.workspacesOk) return { ok: false, error: 'workspace-state-unavailable' }
    const raw = Array.isArray(ids) ? ids : []
    ids = normalizeIds(raw)
    const accepted = new Set(ids)
    const rejected = []
    const rejectedSeen = new Set()
    for (const value of raw) {
      if (typeof value !== 'string' || value === '' || accepted.has(value) || rejectedSeen.has(value)) continue
      rejectedSeen.add(value)
      if (!isValidSessionId(value)) rejected.push(value)
    }
    const forced = options.force === true
    /* The order is children first; `derived` marks the ids that came along rather
     * than being asked for, which is what lets an unarchived subagent through the
     * admission stage. Roots are the ids that can actually be deleted: archived,
     * already queued from an earlier admitted attempt, named by a forced request
     * (the surface that offers a delete without archiving first), or — for the
     * orphan sweep — a subagent the caller vetted as parentless. */
    const settled = new Set((await env.tombstones.list()).map((entry) => entry.id))
    const admitSubagents = options.admitSubagents === true
    const isSubagent = (id) => sessionLineage(env.snapshots.get(id)).subagent
    const ticketed = (id) => forced || env.archive.has(id) || settled.has(id) || (admitSubagents && isSubagent(id))
      || options.orphanTicket?.has(id) === true
    const seeds = new Set(ids.filter(ticketed))
    const order = expandCascade(ids, env, { archived: options.cascade === true, seeds })
    const requested = new Set(ids)
    const derived = new Set(order.filter((id) => !requested.has(id) || (admitSubagents && isSubagent(id))))
    /* Queue mutations are collected across the batch and written once each:
     * deferred requests by one `addMany`, completed ids by one `removeMany`.
     * A force sweep entry stays an individual write: it must be durable before
     * the artifacts it guards are removed. */
    const stagedAdds = []
    const forget = []
    const run = { ...options, requested, derived, forced, stagedAdds, forget }
    const outcome = { ok: true, planned: [], deleted: [], deferred: [], failed: [], partial: [] }
    for (const id of order) await deleteOne(ctx, id, env, run, outcome)
    if (forget.length > 0) {
      const forgotten = await env.tombstones.removeMany(forget)
      if (forgotten?.ok === false) {
        warn(ctx, `the pending-deletion entries of ${forget.length} completed delete(s) could not be removed from the queue: ${forgotten.error ?? 'write-failed'}`)
      }
    }
    if (stagedAdds.length > 0) {
      const added = await env.tombstones.addMany(stagedAdds)
      if (added?.ok !== true) {
        /* Per-item truth: a full queue refuses only the new ids that did not
         * fit (existing requests are never evicted); a failed write fails every
         * staged id. Either way only the ids that are NOT durably queued move
         * from `deferred` to `failed` (`queue-write-failed`), never the whole
         * batch and never as "queued until release". */
        const failedResults = Array.isArray(added?.results)
          ? added.results.filter((item) => item?.ok !== true)
          : []
        const refused = new Set(failedResults.map((item) => item.id))
        /* Defensive: an unknown answer cannot vouch for any staged id. */
        if (refused.size === 0) for (const request of stagedAdds) refused.add(request.id)
        warn(ctx, `the deferred deletions of ${refused.size} resident Session(s) could not be queued durably (${added?.error ?? 'write-failed'}); they are reported as failed`)
        outcome.deferred = outcome.deferred.filter((item) => !refused.has(item.id))
        for (const request of stagedAdds) {
          if (refused.has(request.id)) refuse(outcome, request.id, 'queue-write-failed')
        }
      }
    }
    /* A non-plain id the direct caller supplied is refused explicitly; the
     * route already answered `invalid-id` before reaching here. */
    for (const value of rejected) refuse(outcome, value, 'invalid-id')
    if (options.dryRun === true) {
      return { ok: true, planned: outcome.planned, deferred: outcome.deferred, failed: outcome.failed }
    }
    invalidateAdvisory()
    if (outcome.deleted.length > 0 || outcome.deferred.length > 0 || outcome.partial.length > 0) announce('deleted')
    return { ok: true, deleted: outcome.deleted, deferred: outcome.deferred, failed: outcome.failed, partial: outcome.partial }
  }

  /**
   * Footprint detail for one or more Sessions, for the page's expandable row.
   * @param ctx - Host plugin context.
   * @param ids - normalized Session ids.
   * @returns per-id footprint facts plus the shared attachment survey.
   */
  async function footprint(ctx, ids) {
    const env = await buildEnv(ctx)
    /* A failed persistence listing is not a zero-byte/ghost footprint: refuse
     * with the same code the list uses instead of describing artifacts it
     * could not read. */
    if (!env.storageOk) return { ok: false, error: 'storage-unreadable' }
    if (!env.workspacesOk) return { ok: false, error: 'workspace-state-unavailable' }
    const bindings = scheduleBindingsOf(ctx, ids)
    const items = []
    for (const id of ids) {
      const plan = await planOne(ctx, id, env)
      /* The preview cannot describe a footprint this plugin cannot measure or
       * delete: answer with the short code the page knows, not a 0-byte row. */
      if (plan.kind === 'unsupported-backend') return { ok: false, error: 'unsupported-backend' }
      const cache = await purgeSessionProjection(ctx, id, { effects, home: env.home, dryRun: true })
      const queued = await env.tombstones.get(id)
      const rewind = await scanRewindDir(effects, rewindDirOf(env.home, id))
      const spill = await scanSpillDir(effects, spillDirOf(ctx, id))
      const { children, cascadeChildren, subagentChildren, keptChildren } = childrenFacts(env, id)
      /* No directory path here: the browser has no use for a Host absolute path
       * and every field it does use is derived from the scan. */
      items.push({
        id,
        kind: plan.kind,
        resident: plan.resident === true,
        /* Same projection as the delete dry run: log generations + derived temp
         * files + rewind snapshots + spilled tool output. A backend this plugin
         * cannot delete has no measurable JSONL footprint: null, never 0. */
        bytes: (plan.scan?.bytes ?? 0) + (rewind.bytes ?? 0) + (spill.bytes ?? 0),
        rewind: { files: rewind.files ?? 0, bytes: rewind.bytes ?? 0 },
        spill: { files: spill.files ?? 0, bytes: spill.bytes ?? 0 },
        files: (plan.scan?.generations ?? []).map((entry) => ({ name: entry.name, bytes: entry.bytes })),
        derived: (plan.scan?.derived ?? []).map((entry) => ({ name: entry.name, bytes: entry.bytes })),
        lock: plan.scan?.lock === true,
        unknown: plan.scan?.unknown ?? [],
        kept: plan.scan?.unknown ?? [],
        cache: cache.existed === true,
        cacheBackups: cache.backupCount ?? 0,
        cacheBytes: cache.bytes ?? 0,
        children,
        cascadeChildren,
        subagentChildren,
        keptChildren,
        /* A force sweep is not a pending deletion the reader could act on. */
        pendingDelete: queued !== undefined && queued.force !== true && queued.reason !== TOMBSTONE_PARTIAL,
        schedule: bindings.get(id) ?? [],
        detail: plan.detail ?? null,
      })
    }
    return { ok: true, items }
  }

  return {
    planOne, childrenFacts, previewOf, leftoversOf, deleteArtifacts, deleteSeamOf, removeRewind, removeSpill, operationQueueOf,
    deleteLogs, markPartial, releaseAccounting, physicalLogGone, verifyLogGone, verifyGone, announceDeletion,
    releaseSchedule, admitStage, deleteOne, expandCascade, deleteMany, footprint,
  }
}
