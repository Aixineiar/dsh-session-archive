/**
 * Durable queue of Sessions whose deletion is not finished yet.
 *
 * Two states live here, both keyed by Session id and both retried by the same
 * compensation pass:
 *
 * - `resident`: the Session is open in a tab, which keeps its Agent and its
 *   in-memory store entry alive; the fiber that created them owns their
 *   disposers, so a third-party plugin cannot release them. Deleting such a
 *   Session's log leaves a Session the Host still lists and can still open, so
 *   the request is recorded and the Session is left untouched until it is
 *   released — unless the request is forced (see `force` below), in which case
 *   the artifacts are removed anyway and the entry becomes the sweep that keeps
 *   a written-back log deleted.
 * - `partial`: the log and the projection cache are gone, but a bookkeeping row
 *   or the archive entry survived. The artifacts cannot come back, so this is
 *   not a failed delete: it is a delete that still has to converge, and it is
 *   recorded so the next attempt — manual or timer-driven — is allowed to finish
 *   the bookkeeping step instead of being refused for an id whose log is already
 *   missing.
 *
 * `force` is a sticky flag, not a reason. It marks a request whose artifacts were
 * already removed while the Session stayed resident in this process: because the
 * disposer that would release it is owned by the fiber that created it, the
 * deletion can only be made sticky, not made final. Such an entry is never shown
 * as a pending deletion — the work the reader could retry is already done — and
 * the compensation pass re-deletes a log the resident writer brings back.
 *
 * The queue is a small JSON document under the Harness home. Every write is
 * atomic (temp file + rename). Every write answers whether it reached the
 * disk: the mutating calls return `{ ok, persisted, error? }` so the caller can
 * refuse a destructive step whose retry handle could not be made durable,
 * instead of reporting a queued deletion that a restart would forget. A write
 * failure is still reported through the logger and never thrown, because a
 * broken queue must not turn a delete into a crash. When the home cannot be
 * resolved the store degrades to memory-only (`persisted: false`,
 * `memoryOnly: true`): deferral still works inside the current process, it just
 * does not survive a restart.
 *
 * @module dsh-session-archive/tombstones
 */
import { mkdir, readFile, rename, writeFile } from 'node:fs/promises'
import { dirname } from 'node:path'
import { isValidSessionId } from './footprint.js'
import { messageOf } from './util.js'

/** On-disk document version. */
const DOCUMENT_VERSION = 2

/** A single queue may hold at most this many requests. */
const MAX_ENTRIES = 200

/**
 * Internal result code: a new request was refused because the bounded queue is
 * at capacity. Existing requests are never evicted to make room, so this is a
 * real refusal, not a successful write. The service maps it onto the same
 * `queue-write-failed` wire code as a failed disk write.
 */
const QUEUE_FULL = 'queue-full'

/** Reasons a request may be queued under. */
export const TOMBSTONE_RESIDENT = 'resident'
export const TOMBSTONE_PARTIAL = 'partial'

/** A request that cannot be completed within this window is dropped with a warning. */
export const TOMBSTONE_TTL_MS = 7 * 24 * 60 * 60 * 1000

/** Attempts after which a permanently failing request stops being retried. */
export const TOMBSTONE_MAX_ATTEMPTS = 12

/** Normalize one loaded record, dropping anything that is not a usable request. */
function normalizeEntry(id, raw, now) {
  /* A persisted id is eventually handed to the delete pipeline: it must obey the
   * same plain-id whitelist as a request, so a tampered queue can never name a
   * path or another session's storage key. */
  if (!isValidSessionId(id)) return undefined
  const at = typeof raw?.at === 'number' && Number.isFinite(raw.at) ? raw.at : now
  const attempts = Number.isSafeInteger(raw?.attempts) && raw.attempts > 0 ? raw.attempts : 0
  const reason = raw?.reason === TOMBSTONE_PARTIAL ? TOMBSTONE_PARTIAL : TOMBSTONE_RESIDENT
  const lastError = typeof raw?.lastError === 'string' ? raw.lastError : null
  /* `derived` marks a request that arrived with a parent's cascade: such an id is
   * a subagent Session, never in the archive set, so the queue has to remember it
   * itself or the compensation pass would drop the request. */
  const derived = raw?.derived === true
  /* `force` marks a request whose artifacts were already removed while the
   * Session stayed resident (see the module note). */
  const force = raw?.force === true
  return { id, at, attempts, reason, lastError, derived, force }
}

/** Keep a caller-supplied reason inside the closed set. */
function normalizeReason(reason) {
  return reason === TOMBSTONE_PARTIAL ? TOMBSTONE_PARTIAL : TOMBSTONE_RESIDENT
}

/**
 * Build one queue bound to a file (or to memory when `filePath` is null).
 * @param options - `{ filePath, effects, now, logger }`.
 * @returns the queue surface.
 */
export function createTombstoneStore(options = {}) {
  const filePath = typeof options.filePath === 'string' && options.filePath !== '' ? options.filePath : null
  const effects = options.effects ?? { mkdir, readFile, rename, writeFile }
  const now = options.now ?? Date.now
  const logger = options.logger ?? null

  /** @type {Map<string, {id: string, at: number, attempts: number, reason: string, lastError: string|null, derived: boolean, force: boolean}>} */
  const entries = new Map()
  let loaded = null
  let saving = Promise.resolve()

  const warn = (message) => {
    try {
      logger?.warn?.(`session-archive: ${message}`)
    } catch {
      /* logging is best-effort */
    }
  }

  const serialize = () => {
    const document = { version: DOCUMENT_VERSION, entries: {} }
    for (const [id, entry] of entries) {
      document.entries[id] = {
        at: entry.at,
        attempts: entry.attempts,
        reason: entry.reason,
        ...(entry.derived === true ? { derived: true } : {}),
        ...(entry.force === true ? { force: true } : {}),
        ...(entry.lastError === null ? {} : { lastError: entry.lastError }),
      }
    }
    return JSON.stringify(document)
  }

  /**
   * Write the whole queue atomically.
   * @returns `{ ok, error?, memoryOnly? }` for THIS write; never throws.
   */
  const persist = async () => {
    if (filePath === null) return { ok: true, memoryOnly: true }
    let outcome = { ok: true }
    saving = saving.then(async () => {
      try {
        await effects.mkdir(dirname(filePath), { recursive: true })
        const temp = `${filePath}.tmp`
        await effects.writeFile(temp, serialize(), 'utf8')
        await effects.rename(temp, filePath)
        outcome = { ok: true }
      } catch (error) {
        warn(`writing the pending-deletion queue at '${filePath}' failed: ${messageOf(error)}`)
        outcome = { ok: false, error: messageOf(error) }
      }
    })
    await saving
    return outcome
  }

  const load = async () => {
    if (loaded !== null) return loaded
    loaded = (async () => {
      if (filePath === null) return
      let text
      try {
        text = await effects.readFile(filePath, 'utf8')
      } catch (error) {
        if (error?.code !== 'ENOENT') warn(`reading '${filePath}' failed: ${messageOf(error)}`)
        return
      }
      let parsed
      try {
        parsed = JSON.parse(text)
      } catch (error) {
        warn(`the pending-deletion queue at '${filePath}' is unreadable (${messageOf(error)}); starting empty`)
        if (typeof effects.rename === 'function') {
          try {
            await effects.rename(filePath, `${filePath}.corrupt-${now()}`)
          } catch {
            /* keeping the corrupt file is better than losing it silently */
          }
        }
        return
      }
      const records = parsed !== null && typeof parsed === 'object' && typeof parsed.entries === 'object' && parsed.entries !== null
        ? parsed.entries
        : {}
      for (const [id, raw] of Object.entries(records)) {
        const entry = normalizeEntry(id, raw, now())
        if (entry !== undefined) entries.set(id, entry)
      }
    })()
    return loaded
  }

  /**
   * Apply one add to the in-memory map without writing. Shared by `add` and
   * `addMany`; the caller persists once after the whole batch was staged.
   * A new id is refused when the queue is full: an existing request is never
   * evicted silently, because a lost request means a deletion that no restart
   * would ever compensate.
   * @returns `{ ok: true }` or `{ ok: false, error: QUEUE_FULL }`.
   */
  const stageAdd = (id, reason, options) => {
    const previous = entries.get(id)
    if (previous === undefined && entries.size >= MAX_ENTRIES) {
      return { ok: false, error: QUEUE_FULL }
    }
    entries.set(id, {
      id,
      at: previous?.at ?? now(),
      attempts: previous?.attempts ?? 0,
      reason: normalizeReason(reason),
      lastError: previous?.lastError ?? null,
      derived: options?.derived === true || previous?.derived === true,
      force: options?.force === true || previous?.force === true,
    })
    return { ok: true }
  }

  /** One persistence result in the shape every mutating call returns. */
  const resultOf = (wrote, extra) => ({
    ok: wrote.ok === true,
    persisted: wrote.ok === true && filePath !== null,
    memoryOnly: filePath === null,
    ...(wrote.error === undefined ? {} : { error: wrote.error }),
    ...extra,
  })

  return {
    /** The backing file, or null for a memory-only queue. */
    get filePath() {
      return filePath
    },

    /** Every pending request, oldest first. */
    async list() {
      await load()
      return [...entries.values()].sort((left, right) => left.at - right.at)
    },

    /** Whether one id is pending. */
    async has(id) {
      await load()
      return entries.has(id)
    },

    /** One pending request, or undefined. */
    async get(id) {
      await load()
      return entries.get(id)
    },

    /**
     * Record one unfinished deletion request.
     * @param id - Session id.
     * @param reason - `resident` (waiting for release, or the sweep of a forced
     *   delete) or `partial` (artifacts gone, bookkeeping left). A known reason
     *   always wins over the stored one, so a retry can promote a request between
     *   the two states.
     * @param options - `{ derived, force }`: the request arrived with a parent's
     *   cascade, so it may be an unarchived subagent Session; and it was forced, so
     *   its artifacts are already gone and the entry is the sweep that keeps them
     *   gone. Both flags are sticky: once set they stay set, because a retry
     *   reaches the id as a plain request and would otherwise lose them.
     */
    async add(id, reason = TOMBSTONE_RESIDENT, options = {}) {
      await load()
      const staged = stageAdd(id, reason, options)
      if (staged.ok !== true) {
        warn(`pending-deletion queue is full (${MAX_ENTRIES} entries); refusing '${id}' without evicting existing requests`)
        return {
          ok: false, persisted: false, memoryOnly: filePath === null, id, error: staged.error,
        }
      }
      const wrote = await persist()
      return resultOf(wrote, { id })
    },

    /**
     * Record several unfinished deletion requests with ONE atomic write.
     * Each item is `{ id, reason, options }` (the shape of {@link add}'s
     * arguments). All valid ids are staged in memory first and persisted in
     * one atomic write. When the queue cannot hold every new id, the new ids
     * that do not fit are REFUSED (`ok: false`, internal code `queue-full`); existing
     * requests are never evicted, and the accepted ids are still persisted.
     * A failed write marks every staged id `ok: false` (its entry stays in
     * memory for this process, but is not durable).
     * @returns `{ ok, persisted, memoryOnly, queued, results: [{ id, ok, error? }],
     *   rejected: [{ id, error }], evicted: [], error? }`; `ok` is true only when
     *   EVERY requested item is queued and durable (or memory-only).
     */
    async addMany(items) {
      await load()
      const results = []
      const accepted = []
      let capacityRefusals = 0
      let firstError
      for (const item of Array.isArray(items) ? items : []) {
        const id = item?.id
        if (!isValidSessionId(id)) {
          results.push({ id: typeof id === 'string' ? id : null, ok: false, error: 'invalid-id' })
          firstError ??= 'invalid-id'
          continue
        }
        const staged = stageAdd(id, item.reason, item.options ?? {})
        if (staged.ok !== true) {
          results.push({ id, ok: false, error: staged.error })
          capacityRefusals += 1
          firstError ??= staged.error
          continue
        }
        accepted.push(item.id)
        results.push({ id, ok: true })
      }
      if (capacityRefusals > 0) {
        warn(`pending-deletion queue is full (${MAX_ENTRIES} entries); refused ${capacityRefusals} new request(s) without evicting existing entries`)
      }
      const wrote = accepted.length === 0 ? { ok: true } : await persist()
      const finalResults = wrote.ok === true
        ? results
        : results.map((entry) => entry.ok === true
          ? { id: entry.id, ok: false, error: wrote.error ?? 'write-failed' }
          : entry)
      if (wrote.ok !== true && firstError === undefined) firstError = wrote.error ?? 'write-failed'
      const rejected = finalResults.filter((entry) => entry.ok !== true).map((entry) => ({ id: entry.id, error: entry.error }))
      const ok = finalResults.every((entry) => entry.ok === true)
      return {
        ok,
        persisted: wrote.ok === true && filePath !== null,
        memoryOnly: filePath === null,
        queued: wrote.ok === true ? accepted.length : 0,
        results: finalResults,
        rejected,
        /* Existing requests are never evicted; kept explicit for callers that
         * assert the bounded queue stayed truthful. */
        evicted: [],
        ...(firstError === undefined ? {} : { error: firstError }),
      }
    },

    /**
     * Forget one request (completed, cancelled, or expired).
     * @returns `{ ok, removed, persisted, error? }`: `removed` says the id was
     *   queued, `ok` says the remaining queue reached the disk.
     */
    async remove(id) {
      await load()
      if (!entries.delete(id)) {
        return { ok: true, removed: false, persisted: true, memoryOnly: filePath === null }
      }
      const wrote = await persist()
      return resultOf(wrote, { removed: true })
    },

    /**
     * Forget several requests with ONE atomic write.
     * @param ids - ids to forget.
     * @returns `{ ok, removed: [id], persisted, error? }`; an id that was not
     *   queued is ignored and never causes a write by itself.
     */
    async removeMany(ids) {
      await load()
      const removed = []
      for (const id of Array.isArray(ids) ? ids : []) {
        if (typeof id === 'string' && entries.delete(id)) removed.push(id)
      }
      if (removed.length === 0) {
        return { ok: true, removed, persisted: true, memoryOnly: filePath === null }
      }
      const wrote = await persist()
      return resultOf(wrote, { removed })
    },

    /**
     * Record one failed attempt without losing the request.
     * @returns the persistence result `{ ok, persisted, error? }`.
     */
    async noteAttempt(id, error) {
      await load()
      const entry = entries.get(id)
      if (entry === undefined) return { ok: true, missing: true, persisted: true }
      entry.attempts += 1
      entry.lastError = error === undefined || error === null ? null : messageOf(error)
      const wrote = await persist()
      return resultOf(wrote)
    },

    /**
     * Record one failed attempt for several requests with ONE atomic write.
     * @param updates - `[id, error]` pairs, in attempt order.
     * @returns `{ ok, updated: [id], persisted, error? }`.
     */
    async noteAttemptsMany(updates) {
      await load()
      const updated = []
      for (const update of Array.isArray(updates) ? updates : []) {
        const id = update?.[0]
        const entry = entries.get(id)
        if (entry === undefined) continue
        entry.attempts += 1
        const error = update[1]
        entry.lastError = error === undefined || error === null ? null : messageOf(error)
        updated.push(id)
      }
      if (updated.length === 0) {
        return { ok: true, updated, persisted: true, memoryOnly: filePath === null }
      }
      const wrote = await persist()
      return resultOf(wrote, { updated })
    },
  }
}
