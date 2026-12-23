/**
 * One Session's on-disk footprint: the single source of truth for "what belongs
 * to this Session".
 *
 * A logical Session owns more than its current log generation. rc3 keeps a
 * POSIX write lease beside the log, older format generations, publish/migration
 * temp files, a projection-cache record in its own storage domain, child
 * Sessions that name it as their parent, and content-addressed attachment
 * objects shared by every Session. Attachments are deliberately not surveyed:
 * the store has no per-Session reference index, so any number would be the
 * store's total rather than this Session's.
 *
 * Planning and deletion both read this module, so the filter that decides what
 * is deletable cannot drift from the filter that decides what a delete shows.
 * Two Host rules are mirrored here, each citing the line it mirrors, because a
 * Host change must become a change in exactly one file:
 *
 * - the generation rule mirrors `parseGenerationLogFilename`
 *   (dsh-session-persistence-jsonl/src/format.ts): `session.jsonl` /
 *   `session.vN.jsonl`, each optionally `.zstd` compressed, with no leading
 *   zeros and no `.v0`. `session.lock` is deliberately NOT a generation:
 *   removing a live Session's lock file forfeits cross-process exclusion on POSIX.
 * - the directory rule mirrors `encodeSegment` (same file, `:199-214`): a
 *   Session directory is named after its escaped id, so an id the Host has to
 *   escape (a `:`, a space, a non-ASCII code unit) is only recognizable after
 *   the same escaping. `sessionDirOf` accepts both spellings, which is what
 *   keeps such a Session out of the `unexpected-layout` verdict.
 *
 * Publish and migration temp files (`session.migration.<token>.tmp`,
 * `session.v4.jsonl.zstd.<hex>.tmp`) are commits in flight: they die with the
 * Session, so they are reported separately (`derived`) and counted in `bytes`,
 * which lets a preview state how much an interrupted publish costs.
 *
 * The mirrored rules can be wrong about the next Host release. Every place that
 * meets a name outside them reports the drift once per name through the
 * caller's warn sink, so an operator sees the gap without a log flood.
 *
 * @module dsh-session-archive/footprint
 */
import { createHash } from 'node:crypto'
import { basename, dirname, join, resolve } from 'node:path'
import { messageOf, serviceOf } from './util.js'

/** Base name of the POSIX write-lease file inside a Session directory. */
export const LOCK_FILENAME = 'session.lock'

/**
 * The plain-id whitelist every Session id has to pass before it may become a
 * part of a path, a storage key or a name in the pending-deletion queue.
 *
 * Host `SessionId`s are opaque strings, but a directory or a projection key is
 * built from the id; a value with a separator, a drive prefix, a leading dot
 * (`.`/`..`) or a NUL can escape the directory it belongs to. This pattern is
 * the single definition every boundary in the server shares.
 */
export const SESSION_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/u

/**
 * Whether one value is a plain Session id the server may turn into a path or a
 * storage key. Mirrors the request-level id gate (`normalizeIds`).
 * @param id - candidate value.
 * @returns true for a string that passes {@link SESSION_ID_PATTERN}.
 */
export function isValidSessionId(id) {
  return typeof id === 'string' && SESSION_ID_PATTERN.test(id)
}

/** Canonical generation log names, with or without the zstd suffix. */
const GENERATION_NAME = /^session(?:\.v([1-9][0-9]*))?\.jsonl(?:\.zstd)?$/u

/** Bounds on the rewind snapshot walk so a preview cannot stall on a huge store. */
const REWIND_MAX_FILES = 4000
const REWIND_MAX_DEPTH = 4

/** One code unit the Host keeps literal inside a Session directory name. */
const SAFE_CODE_UNIT = /^[A-Za-z0-9._-]$/u

/** Suffix of one projection-cache record document. */
const RECORD_SUFFIX = '.json'

/** A projection-cache record the domain layer moved aside as invalid. */
const BACKUP_NAME = /^(.+)\.json\.bak\..*$/u

/** Storage domain and table that hold one projection-cache record per Session id. */
export const PROJECTION_DOMAIN = 'session_projcache'
export const PROJECTION_TABLE = 'sessions'

/** Directory (under the Harness home) that holds the storage domains. */
const STORAGES_DIR = 'storages'

/** Names already reported as rule drift, so one name warns once per process. */
const driftWarned = new Set()

/**
 * Encode an arbitrary string as one filesystem-safe path segment, mirroring the
 * Host's `encodeSegment` unit for unit: `[A-Za-z0-9._-]` stays literal, every
 * other UTF-16 code unit (including `~`) becomes `~` plus four uppercase hex
 * digits, and the two traversal spellings are escaped whole before the loop.
 *
 * Working on code units keeps lone surrogates recoverable, which is why the
 * Host can accept an unvalidated Session id as a directory name at all.
 * @param raw - the string to encode; must be non-empty.
 * @returns the escaped single path segment.
 * @throws {TypeError} when `raw` is not a string.
 * @throws {Error} when `raw` is empty, as in the Host (`.` and `..` are segments).
 */
export function encodeSegment(raw) {
  if (typeof raw !== 'string') throw new TypeError('cannot encode a non-string path segment')
  if (raw.length === 0) throw new Error('cannot encode an empty path segment')
  if (raw === '.') return '~002E'
  if (raw === '..') return '~002E~002E'
  let out = ''
  for (let index = 0; index < raw.length; index += 1) {
    const unit = raw[index]
    if (unit !== '~' && SAFE_CODE_UNIT.test(unit)) {
      out += unit
    } else {
      out += `~${raw.charCodeAt(index).toString(16).toUpperCase().padStart(4, '0')}`
    }
  }
  return out
}

/** `encodeSegment` for callers that treat an unusable id as "no directory". */
function encodeSegmentOf(raw) {
  try {
    return encodeSegment(raw)
  } catch {
    return undefined
  }
}

/**
 * Whether a directory entry name is one committed format generation.
 * @param name - directory entry base name.
 * @returns true for `session.jsonl[.zstd]` and `session.vN.jsonl[.zstd]`.
 */
export function isGenerationName(name) {
  return typeof name === 'string' && GENERATION_NAME.test(name)
}

/**
 * Whether a directory entry name is the cross-process write lease.
 * @param name - directory entry base name.
 * @returns true for the lease file only.
 */
export function isLockName(name) {
  return name === LOCK_FILENAME
}

/**
 * Whether a directory entry name is a publish or migration temp file.
 *
 * The Host writes `<generation>.<hex>.tmp` while publishing and
 * `session.migration.<token>.tmp` while migrating, so the stable shape is
 * "starts with `session`, ends with `.tmp`" --narrower regexes miss one of the
 * two and would leave the temp file counted as unknown, which keeps the whole
 * directory alive after a delete.
 * @param name - directory entry base name.
 * @returns true for a temp file the Host owns.
 */
export function isDerivedName(name) {
  if (typeof name !== 'string' || name === '') return false
  const lower = name.toLowerCase()
  return lower.startsWith('session') && lower.endsWith('.tmp')
}

/** Whether a name has the shape of a Session log but no mirrored rule. */
function looksLikeDriftedGeneration(name) {
  const lower = name.toLowerCase()
  return lower.startsWith('session') && lower.includes('.jsonl')
}

/**
 * Report one unmirrored name through the caller's warn sink, once per name.
 * @param warn - the caller's logger, or undefined when nobody is listening.
 * @param name - the entry name the rules do not cover.
 * @param message - what the operator has to do about it.
 */
function noteDrift(warn, name, message) {
  if (typeof warn !== 'function') return
  if (driftWarned.has(name)) return
  driftWarned.add(name)
  warn(message)
}

/**
 * Classify one directory entry against the mirrored rules.
 *
 * Order matters and is part of the contract: the lease is never a generation,
 * the snapshot's own generation is deletable even when the mirrored regex has
 * fallen behind the Host, and a temp file is deletable but never counted as a
 * generation (so it cannot satisfy a "the log is gone" check by itself).
 * @param name - directory entry base name.
 * @param observedName - base name of the snapshot's current log, when known.
 * @param warn - optional sink for rule drift; called at most once per name.
 * @returns `'lock' | 'generation' | 'derived' | 'unknown'`.
 */
export function classifyEntry(name, observedName, warn) {
  if (typeof name !== 'string' || name === '') return 'unknown'
  if (isLockName(name)) return 'lock'
  if (isGenerationName(name)) return 'generation'
  if (typeof observedName === 'string' && observedName !== '' && name === observedName) {
    noteDrift(warn, name, `'${name}' is the snapshot's own generation but outside the mirrored generation rule; it is deleted by observation`)
    return 'generation'
  }
  if (isDerivedName(name)) return 'derived'
  if (looksLikeDriftedGeneration(name)) {
    noteDrift(warn, name, `'${name}' looks like a Session log but is outside the mirrored generation rule; it is kept as unknown`)
  }
  return 'unknown'
}

/** An empty scan result for a directory that is not there. */
function absentScan() {
  return { state: 'absent', generations: [], derived: [], lock: false, unknown: [], bytes: 0 }
}

/**
 * Size of one directory entry, or undefined when it vanished mid-scan.
 * @param effects - filesystem surface (`stat`).
 * @param path - absolute entry path.
 * @returns the byte size, or undefined for a name that is already gone.
 * @throws whatever the filesystem threw, except `ENOENT`.
 */
async function entrySize(effects, path) {
  try {
    const info = await effects.stat(path)
    const size = Number(info.size)
    return Number.isFinite(size) && size >= 0 ? size : 0
  } catch (error) {
    if (error?.code === 'ENOENT') return undefined
    throw error
  }
}

/**
 * Read one Session directory and classify every entry.
 * @param effects - filesystem surface (`readdir`, `stat`).
 * @param dir - absolute Session directory.
 * @param options - `{ observedName, warn }`; `observedName` is the base name of
 *   the snapshot's current log, `warn` receives rule-drift reports.
 * @returns `{ state, generations, derived, lock, unknown, bytes }`; `bytes` is
 *   the sum over generations and derived files, i.e. what an unlink frees.
 * @throws on a readdir failure other than `ENOENT`, which reports `state: 'absent'`.
 */
export async function scanSessionDir(effects, dir, options) {
  const settings = options ?? {}
  let entries
  try {
    entries = await effects.readdir(dir, { withFileTypes: true })
  } catch (error) {
    if (error?.code === 'ENOENT') return absentScan()
    throw error
  }
  const generations = []
  const derived = []
  const unknown = []
  let lock = false
  let bytes = 0
  for (const entry of entries) {
    const name = typeof entry === 'string' ? entry : String(entry.name)
    const isFile = typeof entry === 'string' ? undefined : entry.isFile()
    const kind = classifyEntry(name, settings.observedName, settings.warn)
    if (kind === 'lock') {
      lock = true
      continue
    }
    /* A directory that merely shares a generation's name is not that
     * generation: only a file can be unlinked as one. */
    if (kind === 'unknown' || isFile === false) {
      unknown.push(name)
      continue
    }
    const size = await entrySize(effects, join(dir, name))
    if (size === undefined) continue
    if (kind === 'generation') generations.push({ name, bytes: size })
    else derived.push({ name, bytes: size })
    bytes += size
  }
  generations.sort((left, right) => left.name.localeCompare(right.name))
  derived.sort((left, right) => left.name.localeCompare(right.name))
  unknown.sort()
  return { state: 'ok', generations, derived, lock, unknown, bytes }
}

/**
 * Resolve the directory that holds one Session's artifacts, refusing layouts
 * that name neither the id nor its escaped spelling.
 *
 * The Host names a Session directory `encodeSegment(id)`, so an id containing a
 * `:`, a space or a non-ASCII code unit lands in a directory that does not
 * contain the raw id. Accepting both spellings is what keeps those Sessions
 * out of the `unexpected-layout` verdict while still refusing any other name.
 * @param snapshot - `ctx.sessionPersistence.stat()` result.
 * @param id - Session id.
 * @returns the absolute directory, or undefined when the snapshot has no usable
 *   location or the directory belongs to some other id.
 */
export function sessionDirOf(snapshot, id) {
  const path = snapshot?.location?.path
  if (typeof path !== 'string' || path === '') return undefined
  const dir = dirname(path)
  const name = basename(dir)
  const wanted = typeof id === 'string' ? id : ''
  if (wanted === '') return undefined
  if (name === wanted) return dir
  return name === encodeSegmentOf(wanted) ? dir : undefined
}

/**
 * Own a Harness home directory from a Session directory layout, as a fallback
 * for processes started without `DSH_HOME`.
 * @param dir - `<home>/sessions/<project>/<id>`.
 * @returns the home directory, or undefined when the layout does not match.
 */
export function homeDirOf(dir) {
  if (typeof dir !== 'string' || dir === '') return undefined
  const sessionsRoot = dirname(dirname(dir))
  if (basename(sessionsRoot) !== 'sessions') return undefined
  return dirname(sessionsRoot)
}

/**
 * Resolve the Harness home used for storage domains and this plugin's own state.
 * @param override - explicit home from the caller's options.
 * @param snapshots - stored Session snapshots, whose locations reveal the layout.
 * @returns the home directory, or undefined when it cannot be proven.
 */
export function resolveHomeDir(override, snapshots) {
  if (typeof override === 'string' && override !== '') return override
  const fromEnv = typeof process.env.DSH_HOME === 'string' ? process.env.DSH_HOME : ''
  if (fromEnv !== '') return fromEnv
  for (const snapshot of snapshots.values()) {
    const home = homeDirOf(sessionDirOf(snapshot, String(snapshot?.header?.id ?? '')))
    if (home !== undefined) return home
  }
  return undefined
}

/**
 * The projection-cache table of the live domain, when that domain is open.
 *
 * The handle is the domain's own face, not a private peek: DSH 0.4.0-alpha.1
 * keeps the per-record layout, one document per Session
 * (`storages/session_projcache/sessions/<id>.json`, domain version 7), and
 * `sessionProjectionCache` reads and writes through this same table, so a
 * delete here is the delete the cache service would perform, and a put lands
 * on the domain's write chain.
 * @param ctx - Host plugin context.
 * @returns the `sessions` table, or undefined when the domain is not open.
 */
export function projectionTableOf(ctx) {
  const facility = serviceOf(ctx, 'storageDomain')
  if (facility === undefined || facility === null || typeof facility.get !== 'function') return undefined
  let domain
  try {
    domain = facility.get(PROJECTION_DOMAIN)
  } catch {
    return undefined
  }
  if (domain === undefined || domain === null || typeof domain.table !== 'function') return undefined
  try {
    return domain.table(PROJECTION_TABLE)
  } catch {
    return undefined
  }
}

/** Directory that holds the projection-cache documents of one home. */
function projectionDirPath(home) {
  return join(home, STORAGES_DIR, PROJECTION_DOMAIN, PROJECTION_TABLE)
}

/**
 * Whether the projection-cache domain holds a record for one id (read-only).
 * @param ctx - Host plugin context.
 * @param id - Session id.
 * @returns true, false, or undefined when the domain is not open in this process.
 */
export function hasProjectionRecord(ctx, id) {
  const table = projectionTableOf(ctx)
  if (table === undefined) return undefined
  try {
    if (typeof table.has === 'function') return table.has(id) === true
    if (typeof table.get === 'function') {
      const value = table.get(id)
      return value !== undefined && value !== null
    }
  } catch {
    return undefined
  }
  return undefined
}

/** Size of one store document; any failure means "unknown size", never a throw. */
async function documentSize(effects, path) {
  try {
    const info = await effects.stat(path)
    const size = Number(info.size)
    return Number.isFinite(size) && size >= 0 ? size : 0
  } catch {
    return undefined
  }
}

/**
 * Remove one projection-cache backup document the domain layer left behind.
 * @param effects - filesystem surface (`stat`, `unlink`).
 * @param home - Harness home, or undefined when it cannot be proven.
 * @param name - backup document base name, as returned by `scanProjectionStore`.
 * @param dryRun - report what would happen without touching the file.
 * @returns `{ via: 'backup', existed, bytes?, error? }`.
 */
async function dropProjectionBackup(effects, home, name, dryRun) {
  if (name === '.' || name === '..' || name.includes('/') || name.includes('\\')) {
    return { via: 'backup', existed: false, error: 'invalid-name' }
  }
  if (typeof home !== 'string' || home === '') return { via: 'backup', existed: false, error: 'home-unknown' }
  const path = join(projectionDirPath(home), name)
  try {
    const info = await effects.stat(path)
    if (dryRun !== true) await effects.unlink(path)
    return { via: 'backup', existed: true, bytes: Number(info?.size) || 0 }
  } catch (error) {
    if (error?.code === 'ENOENT') return { via: 'backup', existed: false }
    return { via: 'backup', existed: false, error: messageOf(error) }
  }
}

/**
 * Drop one Session's projection-cache record, or one named backup of it.
 *
 * The record is not a disposable cache: it carries the first prompt text, usage
 * counters and the tool-context summary. When the owning domain is open in this
 * process the in-memory table is authoritative, so the record is removed through
 * it. When it is not open (the plugin may run without the projection cache) the
 * per-record document is removed from disk, which is safe because nothing in
 * this process holds that domain.
 *
 * A `backupName` selects the third case: the domain layer moves an invalid
 * record aside as `<key>.json.bak.<stamp>` instead of deleting it, so a residue
 * sweep has to remove that document by name --its key is no longer a table row.
 * @param ctx - Host plugin context.
 * @param id - Session id.
 * @param options - `{ effects, home, dryRun, backupName }`.
 * @returns `{ via, existed, bytes?, error? }`; `via` is `'domain' | 'file' | 'backup' | 'none'`.
 */
export async function purgeProjectionRecord(ctx, id, options) {
  const settings = options ?? {}
  if (typeof settings.backupName === 'string' && settings.backupName !== '') {
    return dropProjectionBackup(settings.effects, settings.home, settings.backupName, settings.dryRun === true)
  }
  /* The record path is built from the id: refuse anything that is not a plain
   * segment before touching either the table or the directory. */
  if (!isValidSessionId(id)) return { via: 'none', existed: false, error: 'invalid-id' }
  const effects = settings.effects
  const table = projectionTableOf(ctx)
  if (table !== undefined) {
    if (settings.dryRun === true) {
      const existed = hasProjectionRecord(ctx, id)
      return { via: 'domain', existed: existed === true }
    }
    try {
      const existed = await table.delete(id)
      return { via: 'domain', existed: existed === true }
    } catch (error) {
      return { via: 'domain', existed: false, error: messageOf(error) }
    }
  }
  const home = settings.home
  if (typeof home !== 'string' || home === '') return { via: 'none', existed: false }
  const path = join(projectionDirPath(home), `${id}${RECORD_SUFFIX}`)
  try {
    const info = await effects.stat(path)
    if (settings.dryRun !== true) await effects.unlink(path)
    return { via: 'file', existed: true, bytes: Number(info?.size) || 0 }
  } catch (error) {
    if (error?.code === 'ENOENT') return { via: 'file', existed: false }
    return { via: 'file', existed: false, error: messageOf(error) }
  }
}

/**
 * The backup names that belong to exactly one Session id.
 *
 * The Host's `backup-and-skip` repair renames an invalid record to
 * `<id>.json.bak.<stamp>` (one `basename`, never a separator), so a name
 * belongs to this Session only when it starts with the exact prefix
 * `<id>.json.bak.` and carries a non-empty stamp. That strict prefix is what
 * keeps `session-a` from ever touching a backup of `session-a-2`.
 * @param effects - `{ readdir, stat }` seam.
 * @param home - DSH home.
 * @param id - validated Session id.
 * @param measureBytes - stat each backup for its size.
 * @returns `[{ name, bytes? }]`, sorted by name.
 */
async function ownProjectionBackups(effects, home, id, measureBytes) {
  const { dir, entries } = await readProjectionDir(effects, home)
  if (entries === null) return []
  const prefix = `${id}${RECORD_SUFFIX}.bak.`
  const found = []
  for (const entry of entries) {
    const name = typeof entry === 'string' ? entry : String(entry.name)
    if (typeof entry !== 'string' && entry.isFile() !== true) continue
    if (!name.startsWith(prefix)) continue
    const stamp = name.slice(prefix.length)
    if (stamp === '' || stamp === '.' || stamp === '..' || stamp.includes('/') || stamp.includes('\\')) continue
    if (measureBytes === false) {
      found.push({ name })
      continue
    }
    const bytes = await documentSize(effects, join(dir, name))
    found.push(bytes === undefined ? { name } : { name, bytes })
  }
  found.sort((left, right) => left.name.localeCompare(right.name))
  return found
}

/**
 * Purge one Session's whole projection-cache footprint: its live record and
 * every `<id>.json.bak.*` document the Host moved aside for it.
 *
 * A delete is not complete while a backup holding the Session's first prompt
 * and usage labels survives, so the delete pipeline and both previews use this
 * one projection. `backupCount`/`backupBytes` disclose the backups separately
 * from the log bytes; `bytes` covers whatever could be measured (the live
 * record in file mode plus the backups).
 * @param ctx - Host plugin context.
 * @param id - Session id.
 * @param options - `{ effects, home, dryRun }`.
 * @returns `{ via, existed, recordExisted, backups, backupCount, backupBytes,
 *   bytes, error? }`; every failure code stays a short value and the exception
 *   text is never part of the wire answer.
 */
export async function purgeSessionProjection(ctx, id, options) {
  const settings = options ?? {}
  if (!isValidSessionId(id)) {
    return {
      via: 'none', existed: false, recordExisted: false, backups: [],
      backupCount: 0, backupBytes: 0, bytes: 0, error: 'invalid-id',
    }
  }
  const effects = settings.effects
  const home = settings.home
  const dryRun = settings.dryRun === true
  const backups = await ownProjectionBackups(effects, home, id, true)
  const backupBytes = backups.reduce((sum, item) => sum + (typeof item.bytes === 'number' ? item.bytes : 0), 0)
  const names = backups.map((item) => item.name)
  const record = await purgeProjectionRecord(ctx, id, { effects, home, dryRun })
  if (record.error !== undefined) {
    return {
      via: record.via, existed: record.existed === true, recordExisted: record.existed === true,
      backups: names, backupCount: names.length, backupBytes, bytes: 0, error: record.error,
    }
  }
  const recordBytes = typeof record.bytes === 'number' ? record.bytes : 0
  if (dryRun) {
    return {
      via: record.via,
      existed: record.existed === true || names.length > 0,
      recordExisted: record.existed === true,
      backups: names,
      backupCount: names.length,
      backupBytes,
      bytes: recordBytes + backupBytes,
    }
  }
  const failed = []
  let removed = 0
  for (const name of names) {
    const dropped = await purgeProjectionRecord(ctx, id, { effects, home, backupName: name })
    if (dropped.error !== undefined) failed.push(name)
    else if (dropped.existed === true) removed += 1
  }
  if (failed.length > 0) {
    return {
      via: record.via,
      existed: true,
      recordExisted: record.existed === true,
      backups: names,
      backupCount: names.length,
      backupBytes,
      bytes: recordBytes,
      error: 'backup-delete-failed',
      failedBackups: failed,
    }
  }
  return {
    via: record.via,
    existed: record.existed === true || removed > 0,
    recordExisted: record.existed === true,
    backups: names,
    backupCount: names.length,
    backupBytes,
    bytes: recordBytes + backupBytes,
  }
}

/**
 * Index every stored Session by the parent it names.
 *
 * Only plain ids enter the index: a child id is later handed to the delete
 * pipeline (it is never addressable from the sidebar for a subagent), and a
 * tampered header such as `id: '../decoy'` must never reach a path or a storage
 * key through a cascade. The parent link is filtered by the same rule: no
 * plain id can name it.
 * @param snapshots - map of id ->stored snapshot.
 * @returns parent id ->sorted child ids.
 */
export function childrenMap(snapshots) {
  const index = new Map()
  for (const [childId, snapshot] of snapshots) {
    const child = String(childId)
    if (!isValidSessionId(child)) continue
    const parent = snapshot?.header?.parentSession
    if (!isValidSessionId(parent)) continue
    const children = index.get(parent)
    if (children === undefined) index.set(parent, [child])
    else children.push(child)
  }
  for (const children of index.values()) children.sort()
  return index
}

/**
 * Lineage facts a delete needs: who spawned a Session and whether it is one.
 *
 * A subagent Session is never a workspace member, so it can never be archived;
 * that is why the archive set cannot be what decides its fate when its parent is
 * deleted. `origin` is the Host's own marker and `delegationDepth` is a required
 * header field, so either one is evidence.
 * @param snapshot - stored snapshot (`sessionPersistence.stat`/`list` entry).
 * @returns `{ parent, depth, subagent }`.
 */
export function sessionLineage(snapshot) {
  const header = snapshot?.header
  const parent = typeof header?.parentSession === 'string' && header.parentSession !== ''
    ? header.parentSession
    : null
  const depth = typeof header?.delegationDepth === 'number' && Number.isFinite(header.delegationDepth)
    ? header.delegationDepth
    : 0
  return { parent, depth, subagent: header?.origin === 'subagent' || depth > 0 }
}

/** Directory the rewind plugin keeps its per-Session snapshots under. */
export const REWIND_DIR = 'rewind-snapshots'

/**
 * Where the rewind plugin (`dsh-rewind-plugin`) keeps one Session's snapshots.
 *
 * It is keyed by the Session id alone: `<home>/rewind-snapshots/<id>/` holding
 * `meta.json`, `checkpoints/*.json` (one file manifest per message) and
 * `versions/*` (the file contents, content-addressed inside that directory). The
 * snapshots are the file restore side of "rewind to this message", so they are
 * user content of this Session and nobody else's.
 * @param home - Harness home.
 * @param id - Session id.
 * @returns the directory path, or undefined when either input is unusable.
 */
export function rewindDirOf(home, id) {
  if (typeof home !== 'string' || home === '') return undefined
  /* The rewind store is keyed by the raw Session id, so only a plain id may name
   * a child of `<home>/rewind-snapshots`. `join` keeps a colon literal (instead
   * of letting `resolve` read it as a drive on Windows); the dirname check then
   * proves the result is a DIRECT child of the store root. Nothing equal to the
   * root, a sibling or an outside directory can be returned. */
  if (!isValidSessionId(id)) return undefined
  const root = resolve(home, REWIND_DIR)
  const dir = join(root, id)
  return dirname(dir) === root ? dir : undefined
}

/**
 * Measure one bounded content directory (rewind snapshots or spill files).
 *
 * The walk is depth- and file-bounded so a runaway directory cannot stall a
 * preview, and every read error is contained: an unreadable directory reports
 * `present` with zero counts rather than failing the whole list.
 * @param effects - filesystem surface (`stat`, `readdir`).
 * @param dir - absolute directory, or undefined when it cannot be resolved.
 * @returns `{ present, files, bytes }`.
 */
async function scanBoundedDir(effects, dir) {
  if (dir === undefined) return { present: false, files: 0, bytes: 0 }
  try {
    const info = await effects.stat(dir)
    if (info === undefined || info === null) return { present: false, files: 0, bytes: 0 }
  } catch (error) {
    if (error?.code === 'ENOENT') return { present: false, files: 0, bytes: 0 }
    return { present: true, files: 0, bytes: 0 }
  }
  const counter = { files: 0, bytes: 0 }
  const walk = async (current, depth) => {
    if (depth > REWIND_MAX_DEPTH || counter.files >= REWIND_MAX_FILES) return
    let entries
    try {
      entries = await effects.readdir(current, { withFileTypes: true })
    } catch {
      return
    }
    for (const entry of entries) {
      const path = join(current, entry.name)
      if (counter.files >= REWIND_MAX_FILES) return
      if (entry.isDirectory()) {
        await walk(path, depth + 1)
        continue
      }
      if (entry.isFile() !== true) continue
      try {
        const stat = await effects.stat(path)
        counter.files += 1
        const size = Number(stat?.size)
        if (Number.isFinite(size) && size > 0) counter.bytes += size
      } catch {
        /* an entry that vanished mid-walk is simply not counted */
      }
    }
  }
  await walk(dir, 0)
  return { present: true, files: counter.files, bytes: counter.bytes }
}

/**
 * Measure one rewind snapshot directory.
 * @param effects - filesystem surface (`stat`, `readdir`).
 * @param dir - absolute directory, or undefined when the home is unknown.
 * @returns `{ present, files, bytes }`.
 */
export async function scanRewindDir(effects, dir) {
  return scanBoundedDir(effects, dir)
}

/**
 * Measure one spill directory (oversized tool output the Session owns).
 * @param effects - filesystem surface (`stat`, `readdir`).
 * @param dir - absolute directory, or undefined when no spill backend is loaded.
 * @returns `{ present, files, bytes }`.
 */
export async function scanSpillDir(effects, dir) {
  return scanBoundedDir(effects, dir)
}

/**
 * Where the local spill backend keeps one Session's oversized tool output.
 *
 * Mirrors `sessionDir` (`dsh-spill-local/src/store.ts:78-81`): the directory is
 * `<root>/session-<sha256(id) hex, first 12>`, and `root` is the public readonly
 * property the local backend exposes. The abstract `spillStore` seam does not
 * promise a `root`, so a backend without one (or no backend at all) answers
 * undefined and the delete simply has no spill footprint to take along.
 * @param ctx - Host plugin context.
 * @param id - Session id.
 * @returns the absolute directory, or undefined when it cannot be resolved.
 */
export function spillDirOf(ctx, id) {
  if (!isValidSessionId(id)) return undefined
  const root = serviceOf(ctx, 'spillStore')?.root
  if (typeof root !== 'string' || root === '') return undefined
  const hash = createHash('sha256').update(id).digest('hex').slice(0, 12)
  return join(root, `session-${hash}`)
}

/**
 * The project directory names under one Harness home's `sessions` root.
 *
 * Prefetched once per operation so a batch physical-absence probe does not
 * re-read the root for every id. A root that cannot be read answers undefined,
 * which the probe treats as "no scan evidence" rather than "absent".
 * @param effects - filesystem surface (`readdir`).
 * @param home - Harness home, or undefined when it cannot be proven.
 * @returns sorted directory names, or undefined when the root is unreadable.
 */
export async function projectDirsOf(effects, home) {
  if (typeof home !== 'string' || home === '') return undefined
  try {
    const entries = await effects.readdir(join(home, 'sessions'), { withFileTypes: true })
    return entries
      .filter((entry) => (typeof entry === 'string' ? true : entry.isDirectory()))
      .map((entry) => (typeof entry === 'string' ? entry : String(entry.name)))
      .sort()
  } catch {
    return undefined
  }
}

/**
 * Whether one Session's log is physically absent, confirmed three ways.
 *
 * The shipped jsonl `stat()` reads the generation header after locating the
 * file, so a corrupt or empty first line makes it answer `undefined` while the
 * artifact is still on disk (`dsh-session-persistence-jsonl/src/index.ts:494-497`).
 * Treating that single answer as "gone" is what misclassifies a corrupt-header
 * Session as a ghost and cleans its bookkeeping out from under it. Three
 * independent probes decide instead, and any one of them seeing the artifact —
 * or failing to read — means "not proven absent":
 *
 * 1. `sessionPersistence.findLog` when the build exposes it: a pure physical
 *    locate that never reads the header (runtime-accessible even though the
 *    shipped class marks it private).
 * 2. a scan of `<home>/sessions/<project>/<encodeSegment(id)>` for a generation
 *    file, mirroring the Host's own directory rule.
 * 3. `sessionPersistence.stat` as the last authority.
 *
 * A read fault anywhere answers `missing: false` (conservative): a Session the
 * plugin cannot read is never declared gone. `dir` is returned when a probe
 * locates the artifact, so a caller can plan a delete from physical evidence
 * even when no snapshot could be read.
 * @param ctx - Host plugin context.
 * @param id - Session id.
 * @param options - `{ effects, home, projects }`; `projects` is a prefetched
 *   `projectDirsOf` result, read here when omitted.
 * @returns `{ missing, present, via, dir?, error? }`.
 */
export async function physicalAbsence(ctx, id, options) {
  const settings = options ?? {}
  const effects = settings.effects
  const probes = []
  if (typeof id !== 'string' || id === '') return { missing: false, present: false, via: 'invalid-id' }

  let findLog
  try {
    findLog = ctx.sessionPersistence?.findLog
  } catch {
    findLog = undefined
  }
  if (typeof findLog === 'function') {
    try {
      const resolved = await findLog.call(ctx.sessionPersistence, id)
      if (resolved !== undefined && resolved !== null) {
        const dir = typeof resolved.sourcePath === 'string' ? dirname(resolved.sourcePath) : undefined
        return { missing: false, present: true, via: 'findLog', dir }
      }
      probes.push('findLog')
    } catch (error) {
      return { missing: false, present: false, via: 'findLog-failed', error: messageOf(error) }
    }
  }

  const segment = encodeSegmentOf(id)
  if (segment !== undefined && typeof settings.home === 'string' && settings.home !== '') {
    let projects = settings.projects
    if (projects === undefined) projects = await projectDirsOf(effects, settings.home)
    if (projects === undefined) {
      /* The root could not be read: no scan evidence, and not a clean absence. */
      return { missing: false, present: false, via: 'scan-failed' }
    }
    const root = join(settings.home, 'sessions')
    for (const project of projects) {
      const dir = join(root, project, segment)
      let entries
      try {
        entries = await effects.readdir(dir, { withFileTypes: true })
      } catch (error) {
        if (error?.code === 'ENOENT') continue
        return { missing: false, present: false, via: 'scan-failed', error: messageOf(error) }
      }
      for (const entry of entries) {
        const name = typeof entry === 'string' ? entry : String(entry.name)
        const isFile = typeof entry === 'string' ? true : entry.isFile()
        if (isFile && isGenerationName(name)) return { missing: false, present: true, via: 'scan', dir }
      }
    }
    probes.push('scan')
  }

  try {
    const snapshot = await ctx.sessionPersistence.stat(id)
    if (snapshot !== undefined && snapshot !== null && snapshot.location !== undefined) {
      return { missing: false, present: true, via: 'stat', dir: sessionDirOf(snapshot, id) }
    }
    probes.push('stat')
  } catch (error) {
    return { missing: false, present: false, via: 'stat-failed', error: messageOf(error) }
  }
  return { missing: probes.length > 0, present: false, via: probes.join('+') || 'none' }
}

/**
 * Backup documents among a directory listing.
 *
 * A `backup-and-skip` repair renames an invalid record aside as
 * `<key>.json.bak.<YYYYMMDDHHmm>` (`dsh-storage-json/src/per-record-unit.ts`), so
 * the suffix is the only thing that identifies one.
 * @param entries - `readdir` result.
 * @param dir - directory the entries belong to.
 * @param effects - `{ stat }` seam.
 * @param measureBytes - stat each document for its size; false keeps the survey
 *   count-only (the list hot path needs names and counts, not sizes).
 * @returns `[{ name, key, bytes }]`, sorted by name.
 */
async function backupsOf(entries, dir, effects, measureBytes = true) {
  const backups = []
  for (const entry of entries) {
    const name = typeof entry === 'string' ? entry : String(entry.name)
    if (typeof entry !== 'string' && entry.isFile() !== true) continue
    const backup = BACKUP_NAME.exec(name)
    if (backup === null) continue
    if (measureBytes === false) {
      backups.push({ name, key: backup[1] })
      continue
    }
    const bytes = await documentSize(effects, join(dir, name))
    backups.push({ name, key: backup[1], bytes: bytes ?? 0 })
  }
  backups.sort((left, right) => left.name.localeCompare(right.name))
  return backups
}

/**
 * The projection-cache document directory, and its listing when it can be read.
 *
 * One place decides "is there a directory to look at", so the record question and
 * the backup question cannot drift apart. `entries === null` means the directory is
 * unusable — no home, no `readdir` seam, or a throwing `readdir` — which every
 * caller treats as "nothing to see here", never as an error.
 * @param effects - `{ readdir }` seam.
 * @param home - DSH home.
 * @returns `{ dir, entries }`; `dir` is null when no home was given.
 */
async function readProjectionDir(effects, home) {
  if (typeof home !== 'string' || home === '') return { dir: null, entries: null }
  const dir = projectionDirPath(home)
  if (typeof effects?.readdir !== 'function') return { dir, entries: null }
  try {
    return { dir, entries: await effects.readdir(dir, { withFileTypes: true }) }
  } catch {
    return { dir, entries: null }
  }
}

/**
 * Records and backups of an open projection-cache domain.
 *
 * Records come from memory, because that is what the domain will act on. Backups
 * cannot: a `backup-and-skip` repair *renames a file*, so the only place a backup
 * exists is the directory. The two answers are independent on purpose — a table
 * that cannot be enumerated still has a directory worth reading, and an unreadable
 * directory says nothing about the rows.
 * @param table - the open domain's `sessions` table.
 * @param effects - `{ stat, readdir }` seam.
 * @param home - DSH home, for the document directory.
 * @param measureBytes - stat the backup documents for their sizes.
 * @returns `{ records, backups, via }`.
 */
async function scanProjectionTable(table, effects, home, measureBytes) {
  const records = []
  let keys = []
  try {
    if (typeof table.keys === 'function') keys = [...table.keys()]
  } catch {
    /* A broken key iterator costs the record list, not the survey. */
    keys = []
  }
  const canRead = typeof table.get === 'function'
  for (const key of keys) {
    if (canRead) {
      let value
      try {
        value = table.get(key)
      } catch {
        continue
      }
      /* A key iterator can outlive the row it named; only a key the table still
       * answers for is a record this process could delete. */
      if (value === undefined || value === null) continue
    }
    records.push({ key: String(key) })
  }
  records.sort((left, right) => left.key.localeCompare(right.key))
  const { dir, entries } = await readProjectionDir(effects, home)
  return {
    records,
    backups: entries === null ? [] : await backupsOf(entries, dir, effects, measureBytes),
    via: entries === null ? 'domain' : 'domain+files',
  }
}

/** Records and backups of the file layout behind a closed domain. */
async function scanProjectionFiles(effects, home, measureBytes) {
  const records = []
  const { dir, entries } = await readProjectionDir(effects, home)
  if (entries === null) return { records, backups: [], via: 'file' }
  for (const entry of entries) {
    const name = typeof entry === 'string' ? entry : String(entry.name)
    if (typeof entry !== 'string' && entry.isFile() !== true) continue
    if (BACKUP_NAME.test(name)) continue
    if (!name.endsWith(RECORD_SUFFIX)) continue
    const key = name.slice(0, -RECORD_SUFFIX.length)
    const bytes = measureBytes === false ? undefined : await documentSize(effects, join(dir, name))
    records.push(bytes === undefined ? { key } : { key, bytes })
  }
  records.sort((left, right) => left.key.localeCompare(right.key))
  return { records, backups: await backupsOf(entries, dir, effects, measureBytes), via: 'file' }
}

/**
 * Survey the whole projection-cache store, records and invalid-record backups.
 *
 * Two layouts exist because the same domain can be open or closed in this
 * process: the shipped composition stores one document per Session under
 * `<home>/storages/session_projcache/sessions/`, while an open domain answers
 * records from memory. Backups only exist on disk --the domain layer moves an
 * invalid document aside, so those names are never keys-- and are therefore read
 * from the directory in both layouts; `via` says which sources answered
 * (`'domain'`, `'domain+files'`, `'file'`, `'none'`).
 * @param ctx - Host plugin context.
 * @param options - `{ effects, home, measureBytes }`; `measureBytes: false` skips
 *   every per-document stat and returns counts/names only (no `bytes` fields).
 * @returns `{ records: [{ key, bytes? }], backups: [{ name, key, bytes }], via }`;
 *   the survey never throws, an unreadable store is an empty one.
 */
export async function scanProjectionStore(ctx, options) {
  const settings = options ?? {}
  const measureBytes = settings.measureBytes !== false
  const table = projectionTableOf(ctx)
  if (table !== undefined) return scanProjectionTable(table, settings.effects, settings.home, measureBytes)
  return scanProjectionFiles(settings.effects, settings.home, measureBytes)
}
