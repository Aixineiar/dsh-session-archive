/**
 * Compensation of unfinished deletions: one pass at a time over the durable
 * pending-deletion queues, retrying eligible ids, force sweeps, and bounded
 * attempt accounting.
 *
 * @module dsh-session-archive/archive-compensation
 */
import { resolveHomeDir } from './footprint.js'
import {
  TOMBSTONE_MAX_ATTEMPTS,
  TOMBSTONE_PARTIAL,
  TOMBSTONE_TTL_MS,
} from './tombstones.js'

/** Refusals that only mean "not now": retrying must not consume a retry budget. */
const WAITING_REFUSALS = new Set(['busy', 'active', 'running'])

/**
 * Build the compensation section over the shared core, listing and deletion.
 * @param core - shared state and helpers; listing and deletion are attached.
 * @returns `{ compensate }`.
 */
export function createCompensation(core) {
  const {
    clock, homeOverride, warn, info, rememberLogger, storeFor, stores, buildEnv, deleteMany, verifyLogGone,
  } = core
  /** The compensation pass in flight, if any: one pass per service at a time. */
  let compensating = null

  /**
   * Consume the pending-deletion queue: try every queued id that is no longer
   * resident, drop requests the user has cancelled, bound retries, and re-delete a
   * log a forced (still resident) delete had removed before it came back.
   * @param ctx - Host plugin context.
   * @returns a summary of what happened.
   */
  async function runCompensation(ctx) {
    rememberLogger(ctx)
    /* The queues are consulted before any persistence scan: an empty queue must
     * not cost a directory walk on every timer tick. Every store this process
     * has opened is checked, so a home that became unresolvable still has its
     * file-backed queue drained. */
    storeFor(resolveHomeDir(homeOverride, new Map()))
    let queued = 0
    for (const store of stores.values()) {
      if ((await store.list()).length > 0) {
        queued += 1
        break
      }
    }
    if (queued === 0) return { ok: true, checked: 0, completed: 0, retried: 0, dropped: 0, partial: 0 }
    const env = await buildEnv(ctx)
    if (!env.archiveOk) return { ok: false, error: 'archive-state-unavailable' }
    /* A failed persistence listing cannot prove any queued artifact absent:
     * waiting for storage to answer again is the only safe answer. */
    if (!env.storageOk) return { ok: false, error: 'storage-unreadable' }
    if (!env.workspacesOk) return { ok: false, error: 'workspace-state-unavailable' }
    const entries = await env.tombstones.list()
    if (entries.length === 0) return { ok: true, checked: 0, completed: 0, retried: 0, dropped: 0, partial: 0 }
    const summary = { ok: true, checked: entries.length, completed: 0, retried: 0, dropped: 0, partial: 0 }
    const eligible = []
    const sweep = []
    const droppedIds = []
    /** Attempt updates are collected and flushed with ONE atomic queue write. */
    const attempts = []
    const flushAttempts = async () => {
      if (attempts.length === 0) return
      const written = await env.tombstones.noteAttemptsMany(attempts)
      if (written?.ok === false) {
        warn(ctx, `recording pending-deletion attempts failed: ${written.error ?? 'write-failed'}`)
      }
      attempts.length = 0
    }
    for (const entry of entries) {
      if (clock() - entry.at > TOMBSTONE_TTL_MS) {
        warn(ctx, `dropping the pending deletion of '${entry.id}': older than the retention window`)
        droppedIds.push(entry.id)
        summary.dropped += 1
        continue
      }
      if (entry.attempts >= TOMBSTONE_MAX_ATTEMPTS) {
        warn(ctx, `dropping the pending deletion of '${entry.id}': ${entry.attempts} failed attempts`)
        droppedIds.push(entry.id)
        summary.dropped += 1
        continue
      }
      /* A force sweep is not a queue position: its artifacts are already gone, and
       * the entry only asks for a written-back log to be removed again. */
      if (entry.force === true) {
        sweep.push(entry)
        continue
      }
      /* A subagent Session is never in the archive set, so its queued deletion is
       * kept on the entry's own flag instead. A `partial` entry is already a
       * retry handle whose artifacts are gone: its archive entry may have been
       * released before a later step (schedule, pin) failed, and it must still
       * be retried rather than dropped as "not archived". */
      if (!env.archive.has(entry.id) && entry.derived !== true && entry.reason !== TOMBSTONE_PARTIAL) {
        droppedIds.push(entry.id)
        summary.dropped += 1
        continue
      }
      eligible.push(entry)
    }
    if (droppedIds.length > 0) {
      const dropped = await env.tombstones.removeMany(droppedIds)
      if (dropped?.ok === false) {
        warn(ctx, `removing ${droppedIds.length} dropped pending deletion(s) from the queue failed: ${dropped.error ?? 'write-failed'}`)
      }
    }
    /* One stat per sweep id is the whole check: while the log stays gone there is
     * nothing to re-delete, and a bookkeeping leftover still earns a retry. */
    const resurgent = []
    for (const entry of sweep) {
      if (entry.reason === TOMBSTONE_PARTIAL) resurgent.push(entry.id)
      else if ((await verifyLogGone(ctx, entry.id)).gone !== true) resurgent.push(entry.id)
    }
    if (resurgent.length > 0) {
      const redone = await deleteMany(ctx, resurgent, { source: 'compensation', cascade: true, force: true })
      for (const item of redone.failed ?? []) {
        const code = typeof item.error === 'string' ? item.error : 'unknown'
        if (WAITING_REFUSALS.has(code)) {
          /* Busy/active/running are in-flight or temporary states: the request
           * is still valid, so it waits without spending a retry. */
          continue
        }
        warn(ctx, `re-deleting '${item.id}' failed: ${item.error}`)
        attempts.push([item.id, item.error])
      }
      for (const item of redone.partial ?? []) {
        summary.partial += 1
        attempts.push([item.id, 'still-partial'])
      }
      const gone = (redone.deleted ?? []).filter((item) => item.complete !== false)
      if (gone.length > 0) info(ctx, `force sweeps removed ${gone.length} written-back artifact set(s)`)
    }
    if (eligible.length === 0) {
      await flushAttempts()
      return summary
    }
    const outcome = await deleteMany(ctx, eligible.map((entry) => entry.id), { source: 'compensation', cascade: true })
    /* A `deleted` row with `complete: false` is a bookkeeping leftover, not a
     * finished deletion: counting it here would report the queue as drained. */
    const deleted = new Set((outcome.deleted ?? []).filter((item) => item.complete !== false).map((item) => item.id))
    const deferred = new Set((outcome.deferred ?? []).map((item) => item.id))
    const partial = new Set((outcome.partial ?? []).map((item) => item.id))
    const failed = new Map((outcome.failed ?? []).map((item) => [item.id, item.error]))
    for (const entry of eligible) {
      if (deleted.has(entry.id)) {
        summary.completed += 1
        continue
      }
      if (deferred.has(entry.id)) {
        /* Still resident is a waiting state, not a failure: counting it would
         * drop a perfectly healthy request after a dozen timer ticks. */
        summary.retried += 1
        continue
      }
      if (partial.has(entry.id)) {
        /* A bookkeeping leftover is retried on the next pass, but it may not
         * consume the attempt budget of a request that is still making progress. */
        summary.partial += 1
        attempts.push([entry.id, 'still-partial'])
        continue
      }
      const code = failed.get(entry.id) ?? 'unknown'
      if (WAITING_REFUSALS.has(code)) {
        /* Busy/active/running: in flight or temporarily active. Waiting is not
         * a failed attempt; counting it is how a healthy queued deletion used
         * to be dropped after twelve timer ticks (busy) or while a job ran. */
        summary.retried += 1
        continue
      }
      attempts.push([entry.id, code])
      summary.retried += 1
    }
    await flushAttempts()
    if (summary.completed > 0) info(ctx, `pending deletions completed: ${summary.completed}`)
    return summary
  }

  /**
   * Compensate every unfinished deletion in the durable queues, one pass at a
   * time. Overlapping callers (the Host timer, the page's retry button, another
   * tab) share the pass already running: a second pass used to hit the per-id
   * `busy` guard and count every busy id as a failed attempt, dropping a
   * perfectly healthy pending deletion after twelve overlapping ticks.
   * @param ctx - Host plugin context.
   * @returns the running pass' summary, or a `busy` summary for an overlap.
   */
  async function compensate(ctx) {
    if (compensating !== null) {
      return { ok: true, checked: 0, completed: 0, retried: 0, dropped: 0, partial: 0, busy: true }
    }
    const run = runCompensation(ctx)
    compensating = run
    try {
      return await run
    } finally {
      if (compensating === run) compensating = null
    }
  }

  return { compensate }
}
