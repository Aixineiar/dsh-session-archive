/**
 * The `schedule` storage domain as a delete needs to see it.
 *
 * A Schedule task names a Session twice: `target.sessionId` is where deliveries
 * go, and `involvedSessionIds` lists every Session the task has touched. Both
 * keep a deleted id visible in the scheduler — a target that no longer exists is
 * undeliverable, an involved id is a dangling reference — so the footprint has to
 * report them, and a delete may drop the ones it is allowed to drop.
 *
 * Three facts about the shape, read off the Host's own schema
 * (`dsh-schedule/src/storage.ts`, `defineDomain` v3 in DSH 0.4.0-alpha.1):
 *
 * - `target` is a discriminated union. Only `kind: 'session'` carries a
 *   `sessionId`; `new_once` gets one at creation and is rewritten to `'session'`
 *   after its first delivery, and `new` never has one (each delivery creates a
 *   Session). A task with a `new` target therefore cannot be bound to a Session.
 * - The domain decodes a row with a `transform`, and that transform *drops* the
 *   legacy top-level `sessionId`. Whatever this module reads from the table is
 *   the decoded value, so a top-level `sessionId` branch would be dead code.
 * - A row can name a Session that is not committed yet: `pendingDelivery`
 *   (`{ targetSessionId }`) is written before the target Session exists.
 *
 * Version 3 moved a creating target's destination into `create.destination`
 * (`{ kind: 'workspace', workspaceId }` or a directory/default) and replaced
 * `create.cwd` as the workspace selector. Those fields decide where a new
 * Session starts; they do not change the Session bindings this module reads:
 * `target.sessionId` (`session`, and `new_once` after normalization),
 * `involvedSessionIds` and `pendingDelivery.targetSessionId` keep their names
 * and meanings. `schedule.edit({ id, action: 'delete' })` through the
 * scheduler service is still the only write path.
 *
 * Everything here is best effort by contract, in one direction only: a Host without
 * the schedule plugin, a domain that is not open in this process, or a table that
 * throws all collapse to an empty answer plus one log line, so a scheduling binding
 * can never fail a delete. The write side is stricter — it goes through the
 * scheduler's own service or not at all (see `forgetScheduleTask`), because the page
 * has already told the reader which tasks will go.
 *
 * @module dsh-session-archive/schedule
 */
import { messageOf, serviceOf } from './util.js'

/** Storage domain and table the Host's scheduler keeps its tasks in. */
export const SCHEDULE_DOMAIN = 'schedule'
export const SCHEDULE_TABLE = 'tasks'

/** Conditions already reported, so one unreadable domain does not flood the log. */
const warned = new Set()

/**
 * Whether the Host's own schedule service is reachable, so a task can be removed
 * the way the scheduler expects.
 *
 * Not cached: the service can appear or disappear with the surrounding profile, and
 * a stale answer would either delete through a table the scheduler is not watching
 * or refuse a removal that is perfectly safe now.
 * @param ctx - Host plugin context.
 * @returns true when `schedule.edit` is callable.
 */
function canEdit(ctx) {
  const service = serviceOf(ctx, SCHEDULE_DOMAIN)
  return service !== undefined && service !== null && typeof service.edit === 'function'
}

/** The schedule task table of the live domain, when that domain is open. */
function scheduleTable(ctx) {
  const facility = serviceOf(ctx, 'storageDomain')
  if (facility === undefined || facility === null || typeof facility.get !== 'function') return undefined
  let domain
  try {
    domain = facility.get(SCHEDULE_DOMAIN)
  } catch {
    return undefined
  }
  if (domain === undefined || domain === null || typeof domain.table !== 'function') return undefined
  try {
    return domain.table(SCHEDULE_TABLE)
  } catch {
    return undefined
  }
}

/** Report one condition once per process, through a logger that may be missing. */
function warnOnce(ctx, key, message) {
  if (warned.has(key)) return
  warned.add(key)
  try {
    if (typeof ctx?.logger?.warn === 'function') ctx.logger.warn(message)
  } catch {
    /* a logger must not be the reason a delete fails */
  }
}

/**
 * One stored task, as far as the decoded value can be trusted.
 * @param taskId - task id.
 * @param task - decoded row.
 * @param role - how this Session is named by the task.
 * @param editable - whether the scheduler's own service is reachable.
 * @returns `{ taskId, title, kind, status, role, removable }`.
 */
function entryOf(taskId, task, role, editable) {
  const record = task?.record !== null && typeof task?.record === 'object' ? task.record : {}
  const cadence = typeof record.kind === 'string' ? record.kind : undefined
  const targetKind = typeof task?.target?.kind === 'string' ? task.target.kind : undefined
  /* `active` is what the Host itself stops when it archives a Session; anything
   * else (`paused`, `ended`, an unknown older status) keeps its delivery history
   * and is not this plugin's to throw away. */
  const status = typeof task?.status === 'string' ? task.status : 'unknown'
  return {
    taskId: String(taskId),
    title: typeof record.title === 'string' ? record.title : null,
    kind: cadence ?? targetKind ?? null,
    status,
    role,
    /* What the delete is allowed to do about this binding. A removable binding needs
     * both the right role/status *and* the scheduler's own service: a raw table
     * delete bypasses its queue, so an in-flight delivery can write the row back
     * after the page has already been told it was removed. */
    removable: role === 'target' && status === 'active' && editable === true,
  }
}

/**
 * Which Schedule tasks name one of these Session ids, and how.
 *
 * Reads only. Each task contributes at most one entry per id. A task that both
 * targets and lists the id reports `role: 'target'` — the strongest binding,
 * since that is the one that makes the task undeliverable — and a task whose
 * delivery is still being created reports `role: 'pending'`.
 * @param ctx - Host plugin context.
 * @param ids - Session ids to look for; anything else is ignored.
 * @returns map of id → `[{ taskId, title, kind, status, role, removable }]`, `role`
 *   being `'target' | 'pending' | 'involved'`; `removable` says whether a delete may
 *   drop the task (an active target, and only while the scheduler's service is
 *   reachable); only ids with a binding appear.
 */
export function scheduleBindingsOf(ctx, ids) {
  const bindings = new Map()
  const wanted = new Set()
  for (const id of Array.isArray(ids) ? ids : [ids]) {
    if (typeof id === 'string' && id !== '') wanted.add(id)
  }
  if (wanted.size === 0) return bindings
  const table = scheduleTable(ctx)
  if (table === undefined) {
    warnOnce(ctx, 'closed', `the '${SCHEDULE_DOMAIN}' domain is not open in this process; Schedule bindings are not surveyed`)
    return bindings
  }
  const editable = canEdit(ctx)
  let taskIds
  try {
    if (typeof table.keys !== 'function') throw new Error('the task table cannot be enumerated')
    taskIds = [...table.keys()]
  } catch (error) {
    warnOnce(ctx, `read:${messageOf(error)}`, `reading the '${SCHEDULE_DOMAIN}/${SCHEDULE_TABLE}' table failed: ${messageOf(error)}`)
    return bindings
  }
  for (const taskId of taskIds) {
    let task
    try {
      task = table.get(taskId)
    } catch {
      continue
    }
    if (task === null || typeof task !== 'object') continue
    const targetSessionId = typeof task.target?.sessionId === 'string' ? task.target.sessionId : undefined
    const pending = typeof task.pendingDelivery?.targetSessionId === 'string' ? task.pendingDelivery.targetSessionId : undefined
    const involved = new Set()
    for (const id of Array.isArray(task.involvedSessionIds) ? task.involvedSessionIds : []) {
      if (typeof id === 'string') involved.add(id)
    }
    for (const id of wanted) {
      const role = targetSessionId === id
        ? 'target'
        : pending === id ? 'pending' : involved.has(id) ? 'involved' : undefined
      if (role === undefined) continue
      const list = bindings.get(id)
      const entry = entryOf(taskId, task, role, editable)
      if (list === undefined) bindings.set(id, [entry])
      else list.push(entry)
    }
  }
  for (const list of bindings.values()) {
    list.sort((left, right) => left.taskId.localeCompare(right.taskId))
  }
  return bindings
}

/**
 * Remove one Schedule task, through the Host's own service, or not at all.
 *
 * `scheduleService.edit({ id, action: 'delete' })` runs inside the scheduler's
 * serialized queue, emits `schedule/changed` (the Schedule panel refreshes),
 * re-drives the timers and notifies the participant Sessions; a raw `table.delete`
 * does none of that and a delivery that commits afterwards can write the row back.
 * So there is no table fallback: without the service the task is **kept** and the
 * answer says so. The page discloses this up front (`removable: false` means it is
 * counted as kept, not promised for removal), because a delete is not a queue that
 * can be retried later — the Session it belonged to is already gone.
 *
 * Exactly one row is removed and nothing else is touched. A failure is reported,
 * never thrown, and the caller's delete keeps its verdict.
 * @param ctx - Host plugin context.
 * @param taskId - Schedule task id.
 * @returns `{ removed, via }`: whether the row is gone, and through which path
 *   (`'service'`, or `'none'` when the scheduler's service is not reachable).
 */
export async function forgetScheduleTask(ctx, taskId) {
  const id = String(taskId ?? '')
  if (id === '') return { removed: false, via: 'none' }
  if (canEdit(ctx) !== true) {
    warnOnce(ctx, 'no-service', `the '${SCHEDULE_DOMAIN}' service is not reachable; Schedule tasks are kept`)
    return { removed: false, via: 'none' }
  }
  const service = serviceOf(ctx, SCHEDULE_DOMAIN)
  try {
    const result = await service.edit({ id, action: 'delete' })
    /* `schedule_not_found` is the desired end state, not a failure: the row is
     * gone, which is all this call promises. */
    if (result?.deleted === true || result?.code === 'schedule_not_found') return { removed: true, via: 'service' }
    const answer = typeof result?.code === 'string' && result.code !== '' ? result.code : 'no-answer'
    warnOnce(ctx, `edit:${answer}`, `the schedule service refused to remove task '${id}' (${answer}); the task is kept`)
    return { removed: false, via: 'service' }
  } catch (error) {
    warnOnce(ctx, `edit:${messageOf(error)}`, `removing Schedule task '${id}' through the schedule service failed: ${messageOf(error)}`)
    return { removed: false, via: 'service' }
  }
}
