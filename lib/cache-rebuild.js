/**
 * Rebuilding missing list-cache rows through the official projection cache.
 *
 * The Host's `sessionProjectionCache` is a fold shortcut, never an authority.
 * 0.3.0 moved Session state into `ctx.sessionData` and removed the cache's read
 * facades (`cachedSnapshot`, `coldSnapshot`); DSH 0.4.0-alpha.1 keeps that same
 * face (its `session_projcache` domain is version 7 with `compatibleVersions`
 * 3–6, and the per-Session record identity is unchanged). A stored record is
 * read through `ctx.sessionProjections.getProjectionsFromCache(header, keys)`
 * (the views of the rows the State Map decodes) or row by row through the
 * cache's own identity-checked `checkpointRowsForHeader(header)`, and nothing
 * folds a cold log on a caller's behalf. This module folds it itself: a
 * read-mode `ctx.sessionData.open(id, { mode: 'read' })` seeds from the rows the
 * cache still accepts and folds every registered state over the stored log, and
 * the resulting `key -> { ver, seq, val }` rows are exactly what
 * `sessionProjectionCache.write(session)` stores for a live Session.
 *
 * The record wraps those rows in the lifecycle identity the `session_projcache`
 * domain declares (`{ identity, rows }`) and is written through that domain's
 * own `sessions` table — the same table and write chain `write` uses. Opening
 * the log for writing instead would append a resume marker to user data, and
 * 0.3.0 exposes no checkpoint write for data that is not a live Session.
 *
 * "Saved" is proven by a read-back of the domain's coherent state
 * (`checkpointRowsForHeader`), not by the call returning: the record carries a
 * lifecycle identity a reader checks before it trusts a row, so a record this
 * module wrote is only reported rebuilt once the cache itself serves it. A
 * read-back timeout means UNCONFIRMED, never cancelled.
 *
 * The identity witness mirrors the open-source contract
 * (`dsh-session-projection-cache/src/spec.ts`): immutable header fields only,
 * and the server always re-derives it — a client-echoed identity is a
 * comparison token, never an authority.
 *
 * @module dsh-session-archive/cache-rebuild
 */
import { isDeepStrictEqual } from 'node:util'

import { projectionTableOf } from './footprint.js'
import { serviceOf } from './util.js'

/** Read-back attempts before a cold write is reported unconfirmed. */
export const CONFIRM_ATTEMPTS = 100

/** Delay between read-back attempts, in milliseconds. */
export const CONFIRM_WAIT_MS = 20

/**
 * The lifecycle witness one immutable header provides.
 * @param header - stored Session header.
 * @returns a stable JSON string of `[version, createdAt, cwd, isSeeded]`.
 */
export function cacheIdentityOf(header) {
  return JSON.stringify([header?.version, header?.createdAt, header?.cwd ?? null, header?.isSeeded])
}

/** A coded failure the page maps onto `cache-write-unconfirmed`. */
function unconfirmed(message, cause) {
  const error = new Error(message)
  error.code = 'cache-write-unconfirmed'
  if (cause !== undefined) error.cause = cause
  return error
}

/**
 * Detach one state as lossless plain JSON, the shape a checkpoint row stores.
 *
 * `sessionProjectionCache.write` refuses a state that is not losslessly
 * JSON-serializable (`snapshotJsonValue`), because a lossy row would come back
 * as a value the unit's `stateSchema` rejects. This mirrors that rule: a round
 * trip that changes the value is a contract violation, not a row to store.
 * @param value - one registered state value.
 * @returns the detached JSON value.
 * @throws when a round trip would drop or change any part of the state.
 */
function plainJsonOf(value) {
  let text
  try {
    text = JSON.stringify(value)
  } catch (error) {
    throw new Error(`a projection state is not JSON-serializable: ${String(error)}`)
  }
  if (text === undefined) throw new Error('a projection state is not JSON-serializable')
  const copy = JSON.parse(text)
  if (!isDeepStrictEqual(copy, value)) {
    throw new Error('a projection state is not lossless plain JSON (the checkpoint contract)')
  }
  return copy
}

/**
 * The Host services an official cache read is composed of, or null.
 *
 * 0.3.0's read is two services deep: the view runs on the State Map's decoded
 * rows (`sessionProjections.getProjectionsFromCache` → `sessionData`), and the
 * rows themselves come from the cache's identity-checked read. Both have to be
 * present for a stored row to be served at all, so both are probed together.
 * @param ctx - Host plugin context.
 * @returns `{ projections, cache }`, or null when either service is missing.
 */
export function listCacheReadFace(ctx) {
  const projections = serviceOf(ctx, 'sessionProjections')
  const cache = serviceOf(ctx, 'sessionProjectionCache')
  if (typeof projections?.getProjectionsFromCache !== 'function') return null
  if (typeof cache?.checkpointRowsForHeader !== 'function') return null
  return { projections, cache }
}

/**
 * Everything a rebuild needs: the read face, the State Map's read open, and the
 * domain table the record is written to.
 * @param ctx - Host plugin context.
 * @returns the read face plus `{ data, table }`, or null when a seam is missing.
 */
export function listCacheWriteFace(ctx) {
  const read = listCacheReadFace(ctx)
  if (read === null) return null
  const data = serviceOf(ctx, 'sessionData')
  if (typeof data?.open !== 'function') return null
  const table = projectionTableOf(ctx)
  if (table === undefined || typeof table.put !== 'function') return null
  return { ...read, data, table }
}

/**
 * Whether the official cache already serves a usable list row for this header.
 * "Usable" is the title projection the list actually reads; a record without it
 * does not spare the Session a rebuild. The view may reject a decoded row, and
 * the cache contract says that rejection surfaces on read — a record whose view
 * throws is not usable either.
 * @param ctx - Host plugin context.
 * @param header - stored Session header.
 * @returns true when a matching cached snapshot carries a title.
 */
export function usableListCache(ctx, header) {
  const read = listCacheReadFace(ctx)
  if (read === null) return false
  let snapshot
  try {
    snapshot = read.projections.getProjectionsFromCache(header, ['title'])
  } catch {
    return false
  }
  return snapshot !== undefined && snapshot !== null
    && snapshot.values !== null && typeof snapshot.values === 'object'
    && Object.hasOwn(snapshot.values, 'title')
}

/**
 * Fold one stored log through the State Map and return the rows a checkpoint
 * would hold.
 *
 * The read open replaces the removed cold fold: it takes no write handle and
 * writes nothing to the log, while the State Map decodes the rows the cache
 * still accepts and folds every registered state to the log end. The rows
 * below are then the same cut `write(session)` would store. A key without a
 * persisted form (`stateVersion` undefined) has no row, exactly as in `write`.
 * @param ctx - Host plugin context.
 * @param id - Session id.
 * @returns `{ id, data, header, inheritedEventCount, rows }`; the caller closes
 *   `data` through {@link closeListCacheSource}.
 * @throws when the Host offers no read open, or the open rejects.
 */
export async function openListCacheSource(ctx, id) {
  const data = serviceOf(ctx, 'sessionData')
  if (typeof data?.open !== 'function') {
    const error = new Error('the Host offers no read-mode sessionData open')
    error.code = 'read-failed'
    throw error
  }
  const opened = await data.open(id, { mode: 'read' })
  const states = typeof opened?.getStates === 'function' ? opened.getStates() : { states: {}, meta: {} }
  const values = states?.states ?? {}
  const rows = {}
  for (const [key, meta] of Object.entries(states?.meta ?? {})) {
    if (!Object.hasOwn(values, key)) continue
    const version = meta?.stateVersion
    if (!Number.isSafeInteger(version)) continue
    const seq = Number.isSafeInteger(meta?.seq) ? meta.seq : -1
    rows[key] = { ver: version, seq, val: plainJsonOf(values[key]) }
  }
  return {
    id,
    data: opened,
    header: opened?.header,
    inheritedEventCount: opened?.inheritedEventCount,
    rows,
  }
}

/**
 * Release a read-open source. Read-mode data owns no write handle, so this only
 * runs the Host's own close; a source without `close` needs nothing.
 * @param source - an {@link openListCacheSource} result.
 */
export async function closeListCacheSource(source) {
  const close = source?.data?.close
  if (typeof close === 'function') await close.call(source.data)
}

/**
 * The lifecycle identity of one stored log, in the shape the
 * `session_projcache` record declares. Absent `formatVersion`/`cwd` stay absent
 * (the schema accepts that), and the inherited cut is written because a later
 * read open checks it before seeding a fold.
 * @param header - stored Session header.
 * @param inheritedEventCount - the log's fork-inherited prefix length.
 * @returns `{ formatVersion?, createdAt, cwd?, isSeeded, inheritedEventCount }`.
 * @throws a coded `cache-write-unconfirmed` when the header cannot witness an
 *   identity (no `createdAt`, or a cut an unseeded log cannot hold).
 */
function recordIdentityOf(header, inheritedEventCount) {
  const cut = Number.isSafeInteger(inheritedEventCount) ? inheritedEventCount : 0
  if (!Number.isSafeInteger(header?.createdAt)) {
    throw unconfirmed('the stored header carries no createdAt, so no cache identity can be derived')
  }
  const seeded = header?.isSeeded === true
  if (!seeded && cut !== 0) {
    throw unconfirmed('an unseeded Session cannot carry a non-zero inherited event count')
  }
  return {
    ...(Number.isSafeInteger(header?.version) ? { formatVersion: header.version } : {}),
    createdAt: header.createdAt,
    ...(typeof header?.cwd === 'string' ? { cwd: header.cwd } : {}),
    isSeeded: seeded,
    inheritedEventCount: cut,
  }
}

/**
 * Store one folded source as the projection-cache record of its Session and
 * confirm the durable row.
 *
 * The write is the record `sessionProjectionCache.write` would store for a
 * live Session at the same cut: the rows the State Map folded, wrapped in the
 * lifecycle identity of the log they came from. It goes through the domain's
 * own `sessions` table, so it is ordered on that domain's write chain, and it
 * is verified by the cache's own identity-checked read — the answer the list
 * itself gets — before the caller may report the Session rebuilt.
 * @param ctx - Host plugin context.
 * @param cache - the `sessionProjectionCache` service.
 * @param source - an {@link openListCacheSource} result.
 * @param options - `{ attempts, wait }` seams for tests.
 * @returns the confirmed rows.
 * @throws a coded `cache-write-unconfirmed` when the record cannot be written
 *   or the read-back never served it.
 */
export async function saveColdCacheRecord(ctx, cache, source, options = {}) {
  const table = projectionTableOf(ctx)
  if (table === undefined || typeof table.put !== 'function') {
    throw unconfirmed('the projection-cache domain is not open in this process')
  }
  if (Object.keys(source?.rows ?? {}).length === 0) {
    throw unconfirmed('the fold produced no persisted state row')
  }
  const identity = recordIdentityOf(source.header, source.inheritedEventCount)
  try {
    await table.put(source.id, { identity, rows: source.rows })
  } catch (error) {
    throw unconfirmed('the projection-cache record could not be written', error)
  }
  const attempts = Number.isSafeInteger(options.attempts) && options.attempts > 0 ? options.attempts : CONFIRM_ATTEMPTS
  const wait = typeof options.wait === 'function'
    ? options.wait
    : () => new Promise((resolve) => { setTimeout(resolve, CONFIRM_WAIT_MS) })
  let readBackError
  for (let attempt = 0; attempt < attempts; attempt += 1) {
    let observed
    try {
      observed = cache.checkpointRowsForHeader(source.header)
      readBackError = undefined
    } catch (error) {
      /* A throwing read-back is not a confirmation. Retry like a mismatch; if
       * it never recovers, the write stays unconfirmed with the cause attached. */
      readBackError = error
    }
    if (readBackError === undefined && isDeepStrictEqual(observed, source.rows)) return source.rows
    await wait()
  }
  throw unconfirmed('the official cache write could not be confirmed by read-back', readBackError)
}

/**
 * Confirmed-missing sources, keyed by the persistence service INSTANCE.
 *
 * A WeakMap on the original service (not a module-global id set) is what keeps
 * the suppression honest across a remount: a new persistence instance starts
 * with no notes, and a garbage-collected one takes its notes with it. The note
 * stores the identity the source was missing under, so a recreated lifecycle
 * (new createdAt) is never suppressed by an old note.
 */
const missingCacheSources = new WeakMap()

/** Remember that one id's source log is physically gone under one identity. */
export function noteMissingSource(service, id, identity) {
  if (service === null || service === undefined || typeof service !== 'object') return
  let notes = missingCacheSources.get(service)
  if (notes === undefined) {
    notes = new Map()
    missingCacheSources.set(service, notes)
  }
  notes.set(id, identity)
}

/** The identity one id was confirmed missing under, or undefined. */
export function missingSourceNote(service, id) {
  if (service === null || service === undefined || typeof service !== 'object') return undefined
  return missingCacheSources.get(service)?.get(id)
}

/** Lift one suppression (the source came back, or the probe could not confirm). */
export function clearMissingSource(service, id) {
  if (service === null || service === undefined || typeof service !== 'object') return
  missingCacheSources.get(service)?.delete(id)
}
