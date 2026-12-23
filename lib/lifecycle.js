/**
 * Experimental AgentHandle capture: the disposer the Host does not hand out.
 *
 * `ctx.agents.create/resume` return an `AgentHandle` whose `dispose()` is a
 * CAPABILITY (`dsh-agent/src/index.ts` `AgentHandle` in DSH 0.4.0-alpha.1; the
 * factory itself now implements `start`): it stops the loop, unregisters the
 * agent, and removes its Session from the store. The Host then drops the
 * handle — `ctx.agents.get(id)` returns only the bare Agent — so a third-party
 * plugin normally cannot release a resident Session (see docs/HOST-DELETE-SEAM.md).
 * `resume` takes an options object (`{ resumeSessionId }`), which this wrapper
 * forwards unchanged along with the returned handle.
 *
 * This module intercepts the handle BEFORE the Host drops it, for Sessions
 * created or resumed while the capture is installed. With a captured, idle
 * handle a delete can truly release the Session first: no force sweep entry, no
 * written-back log, `sessions.get(id)` empty afterwards. Sessions created before
 * the install (or while the capture is off) are untouched and keep the existing
 * force path — the default behaviour is unchanged.
 *
 * The capture is a monkey-patch of a Host service, which is why it is an
 * opt-in experimental switch (`captureAgentHandles`, default false) and why
 * every patch is reversible: uninstall restores the original methods and the
 * original action functions, and refuses to clobber a patch someone else layered
 * on top. The raw service is reached through cordis's global-registry symbol
 * `Symbol.for('cordis.original')` (`cordis/src/utils.ts:55`), so no Host import
 * is needed and the module stays loadable in a bare test process.
 *
 * Design mirrors `dsh-archive-manager/src/session-lifecycle.ts`, minus the
 * cross-workspace migration guards (A11 is not absorbed): the action guards here
 * only refuse to drive an agent that is no longer the registry's current one,
 * which is what stops a stale reference from resurrecting a deleted log.
 *
 * @module dsh-session-archive/lifecycle
 */

/** cordis's original-object symbol, from the global registry (no import needed). */
const ORIGINAL = Symbol.for('cordis.original')

/** One captured handle plus the undo list for its action guards. */
/** @typedef {{ handle: object, agent: object, guards: Array<() => void> }} LifecycleEntry */

/** Per-raw-agents runtime; a WeakMap so a replaced service takes nothing with it. */
const runtimes = new WeakMap()

/** Unwrap a cordis proxy to the object the patches must land on. */
function getRaw(value) {
  if (value !== null && typeof value === 'object') {
    const original = Reflect.get(value, ORIGINAL)
    if (original !== null && typeof original === 'object') return original
  }
  return value
}

/** The agents service one context exposes, raw. */
function rawAgentsOf(ctx) {
  let service
  try {
    service = typeof ctx?.get === 'function' ? ctx.get('agents') : ctx?.agents
  } catch {
    return undefined
  }
  const raw = getRaw(service)
  return raw !== null && typeof raw === 'object' ? raw : undefined
}

/** The error a guarded action throws once its agent is no longer current. */
function releasedError() {
  const error = new Error('this agent has been released; the session no longer exists')
  error.code = 'agent-released'
  return error
}

/**
 * Install the capture on one context's agents service.
 *
 * Idempotent per raw service: a second install is a no-op disposer. Every
 * wrapped method delegates through `Reflect.apply`, so the Host's own `this`
 * and argument shapes are preserved.
 * @param ctx - Host plugin context.
 * @returns the uninstall function (restores methods, guards, and the listener).
 */
export function installLifecycle(ctx) {
  const raw = rawAgentsOf(ctx)
  if (raw === undefined) return () => {}
  if (runtimes.has(raw)) return () => {}

  const runtime = { handles: new Map() }
  runtimes.set(raw, runtime)
  const restore = []

  for (const method of ['create', 'resume']) {
    const original = raw[method]
    if (typeof original !== 'function') continue
    const wrapped = async function wrappedAgentMethod(options, ...rest) {
      const handle = await Reflect.apply(original, this, [options, ...rest])
      const agent = getRaw(handle?.agent)
      const id = agent?.id
      if (typeof id === 'string' && id !== '' && typeof handle?.dispose === 'function') {
        const guards = []
        runtime.handles.set(id, { handle, agent, guards })
        for (const actionName of ['send', 'followup', 'runMaintenance', 'steer', 'inject']) {
          const action = agent[actionName]
          if (typeof action !== 'function') continue
          const guarded = function guardedAction(...params) {
            /* The registry's current agent is the authority: once dispose (or a
             * replacement) took this id, a stale reference must not drive it. */
            if (getRaw(raw.get?.(id)) !== agent) throw releasedError()
            return Reflect.apply(action, this, params)
          }
          agent[actionName] = guarded
          guards.push(() => {
            if (agent[actionName] === guarded) agent[actionName] = action
          })
        }
      }
      return handle
    }
    raw[method] = wrapped
    restore.push(() => {
      if (raw[method] === wrapped) raw[method] = original
    })
  }

  /* The Host announces every disposal; drop the entry only when it names the
   * exact agent we captured (a recreated id is a different lifecycle). */
  let off = null
  if (typeof ctx?.on === 'function') {
    const onDisposed = (payload) => {
      const agent = getRaw(payload?.agent)
      const id = agent?.id
      if (typeof id !== 'string') return
      const entry = runtime.handles.get(id)
      if (entry !== undefined && getRaw(entry.agent) === agent) runtime.handles.delete(id)
    }
    try {
      off = ctx.on('agent/disposed', onDisposed)
    } catch {
      off = null
    }
  }

  return () => {
    for (const entry of runtime.handles.values()) {
      for (const undo of entry.guards) undo()
    }
    runtime.handles.clear()
    for (const undo of restore.reverse()) undo()
    if (typeof off === 'function') {
      try {
        off()
      } catch {
        /* listener disposal is best-effort */
      }
    }
    runtimes.delete(raw)
  }
}

/**
 * The captured entry for one id, only while it is still the current agent.
 * @param ctx - Host plugin context.
 * @param id - Session id.
 * @returns `{ handle, agent, runtime }` or null (not captured / replaced / off).
 */
export function lifecycleFor(ctx, id) {
  const raw = rawAgentsOf(ctx)
  if (raw === undefined) return null
  const runtime = runtimes.get(raw)
  if (runtime === undefined) return null
  const entry = runtime.handles.get(id)
  if (entry === undefined) return null
  const current = raw.get?.(id)
  if (current === undefined || getRaw(current) !== getRaw(entry.agent)) return null
  return { ...entry, runtime }
}

/**
 * Release one captured, idle resident Session through its official disposer.
 *
 * Refuses a running agent (the delete's admission already does; this is the
 * second gate at the moment of disposal). A failed dispose keeps the entry so a
 * retry can use it, and the caller falls back to the existing force path.
 * @param ctx - Host plugin context.
 * @param id - Session id.
 * @returns `{ released, reason?, error? }`; `released: true` means dispose resolved.
 */
export async function releaseResident(ctx, id) {
  const owned = lifecycleFor(ctx, id)
  if (owned === null) return { released: false, reason: 'not-captured' }
  const { handle, agent, runtime } = owned
  const session = agent.session
  const executing = agent.busy === true || agent.status === 'running'
    || session?.running === true || session?.status === 'running' || session?.status === 'ongoing'
  if (executing) return { released: false, reason: 'running' }
  try {
    await handle.dispose()
  } catch (error) {
    return { released: false, reason: 'dispose-failed', error }
  }
  runtime.handles.delete(id)
  return { released: true }
}
