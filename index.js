/**
 * Host half of the Session-archive bundle.
 *
 * The settings page cannot reach a third-party Host service through `ctx.remote`
 * (that namespace set is fixed at build time), so this half serves one exact
 * HTTP route on the composed web server and the browser half calls it
 * same-origin. Every operation is a Host-state change:
 *
 * - archive / unarchive go through `ctx.workspaceRegistry`, the durable owner of
 *   the registry-global archive set, so the sidebar's follow stream updates.
 * - delete uses the Host's `sessionPersistence.reserveDeletion` seam when the
 *   backend reports `capabilities().delete` and the Session is not write-owned,
 *   and otherwise removes the footprint itself — log generations, the
 *   projection-cache record, workspace accounting and the archive entry — only
 *   reporting success after re-reading the persistence layer. A Session that is
 *   still resident in this process cannot be released by the Host seam (the
 *   disposer belongs to the fiber that created it), so a forced request removes
 *   what exists, keeps the request as a sweep, and the compensation pass removes
 *   a log the resident writer brings back; an unforced one is queued until the
 *   Session is released.
 *
 * Two change sources feed the live channel: this plugin's own writes (the route
 * publishes after each one) and the durable storage domain, whose
 * `domain/changed` event is bridged here. The second one is what a second
 * window, another plugin, or the sidebar sees — the page should not care which
 * of them moved the archive set.
 *
 * The mount is guarded: a Host missing one of the seams this plugin depends on
 * is reported once, with the exact missing name, instead of running half-alive.
 *
 * @module dsh-session-archive
 */
import { createService } from './lib/archive-service.js'
import { installLifecycle } from './lib/lifecycle.js'
import { createRealtimeHub } from './lib/realtime.js'
import { createArchiveHandler, DEFAULT_ALLOWED, DEFAULT_TOKEN_TTL_MS, hostIsLocal, ROUTE_PATH } from './lib/route.js'
import { serviceOf } from './lib/util.js'

/** Cordis plugin name used by the bundle patch row. */
export const name = 'dsh-session-archive'

/** Host services the route needs; a profile without them keeps this row pending. */
export const inject = [
  'webServer',
  'workspaceRegistry',
  'sessionQuery',
  'sessionPersistence',
  'sessions',
]

/** Route path the browser half posts to. */
export { ROUTE_PATH }

/** First compensation pass after mount: late enough for the session store to settle. */
const STARTUP_DELAY_MS = 3_000

/** How often queued deletions are retried while this plugin stays loaded. */
const COMPENSATION_INTERVAL_MS = 60_000

/**
 * Which Host seams this plugin needs, and whether each one is present.
 * @param ctx - Host plugin context.
 * @returns the labels that are missing.
 */
function missingSeams(ctx) {
  const checks = [
    ['webServer.register', () => typeof ctx.webServer?.register === 'function'],
    ['workspaceRegistry.list', () => typeof ctx.workspaceRegistry?.list === 'function'],
    ['workspaceRegistry.archiveSession', () => typeof ctx.workspaceRegistry?.archiveSession === 'function'],
    ['workspaceRegistry.unarchiveSession', () => typeof ctx.workspaceRegistry?.unarchiveSession === 'function'],
    ['workspaceRegistry.archivedSessionIds', () => ctx.workspaceRegistry !== undefined && ctx.workspaceRegistry !== null && 'archivedSessionIds' in ctx.workspaceRegistry],
    ['sessionQuery.listSessions', () => typeof ctx.sessionQuery?.listSessions === 'function'],
    ['sessionQuery.readTitleSnapshots', () => typeof ctx.sessionQuery?.readTitleSnapshots === 'function'],
    ['sessionPersistence.stat', () => typeof ctx.sessionPersistence?.stat === 'function'],
    ['sessionPersistence.list', () => typeof ctx.sessionPersistence?.list === 'function'],
    ['sessions.list', () => typeof ctx.sessions?.list === 'function'],
    ['sessions.get', () => typeof ctx.sessions?.get === 'function'],
  ]
  const missing = []
  for (const [label, check] of checks) {
    let present = false
    try {
      present = check() === true
    } catch {
      present = false
    }
    if (!present) missing.push(label)
  }
  return missing
}

/**
 * Host seams that are useful but not required to mount: each has a documented
 * fallback inside this plugin, yet the fallback is slower or narrower. They are
 * probed so a host log names exactly which capability is absent instead of
 * leaving a later failure to be guessed at. Nothing here is a version check: the
 * callable seam itself is the evidence.
 * @param ctx - Host plugin context.
 * @returns labels of the optional seams this Host does not expose.
 */
function missingOptionalSeams(ctx) {
  const checks = [
    /* Private workspace method: without it the artifact span runs inline under
     * the per-id guard instead of inside the registry's write queue. */
    ['workspaceRegistry.enqueueOperation', () => typeof serviceOf(ctx, 'workspaceRegistry')?.enqueueOperation === 'function'],
    /* Private JSONL method: without it physical absence falls back to scanning
     * the known project directories under the home. */
    ['sessionPersistence.findLog', () => typeof serviceOf(ctx, 'sessionPersistence')?.findLog === 'function'],
    /* Deletion reservation: without it (or when the backend reports
     * capabilities().delete === false) the self-built removal pipeline runs. */
    ['sessionPersistence.reserveDeletion', () => typeof ctx.sessionPersistence?.reserveDeletion === 'function'],
    /* Default-environment directory: without it the folder opener falls back to
     * the Session header's cwd. */
    ['workspaceRegistry.environments.mainDirectory', () => typeof ctx.workspaceRegistry?.environments?.mainDirectory === 'function'],
    /* Projection-cache rebuild reads/writes through these two services; without
     * them diagnosis still works but a rebuild is reported unavailable. */
    ['sessionProjectionCache.checkpointRowsForHeader', () => typeof serviceOf(ctx, 'sessionProjectionCache')?.checkpointRowsForHeader === 'function'],
    ['sessionData.open', () => typeof serviceOf(ctx, 'sessionData')?.open === 'function'],
    /* Experimental handle capture only applies when the opt-in is on, but the
     * capability is reported regardless so the log answers whether it can work
     * on this build before the switch is flipped. */
    ['agents.create', () => typeof serviceOf(ctx, 'agents')?.create === 'function'],
    ['agents.resume', () => typeof serviceOf(ctx, 'agents')?.resume === 'function'],
  ]
  const missing = []
  for (const [label, check] of checks) {
    let present = false
    try {
      present = check() === true
    } catch {
      present = false
    }
    if (!present) missing.push(label)
  }
  return missing
}

/**
 * Report the one layout fact this release branches on, so a Host log shows
 * whether log removal can use a shipping seam or has to stay self-built.
 * @param ctx - Host plugin context.
 */
function reportLayout(ctx) {
  let present = false
  let supported = false
  try {
    present = typeof ctx.sessionPersistence?.reserveDeletion === 'function'
    if (present) {
      const capabilities = typeof ctx.sessionPersistence.capabilities === 'function'
        ? ctx.sessionPersistence.capabilities()
        : undefined
      supported = capabilities === undefined || capabilities?.delete === true
    }
  } catch {
    supported = false
  }
  try {
    ctx.logger?.info?.(
      'session-archive: layout check — '
      + `sessionPersistence.reserveDeletion ${present ? 'present' : 'absent'}`
      + (present ? ` (capabilities.delete ${supported ? 'true' : 'false'})` : '')
      + '; '
      + (present && supported
        ? 'log removal uses the Host deletion reservation and falls back to the self-built flow on failure.'
        : 'log removal is self-built (the Host offers no supported delete reservation).'),
    )
  } catch {
    /* logging is best-effort */
  }
}

/**
 * The authorities this route may answer for, read from the Host's own state.
 *
 * `webServer.host` is the listener's bind literal and `webServer.protocol` its
 * scheme; `webStartup.trustedHosts` is what `--trusted-host` declared. Those are
 * the same inputs the Host's own `/api` fence uses
 * (`HOST/dsh-client-connection/src/api-request-trust.ts`), so reading them widens
 * this route to exactly the authorities the deployment already serves and adds no
 * new knob.
 *
 * Any missing or throwing step answers `DEFAULT_ALLOWED`, which is the 0.3.1
 * rule set: a route that cannot read the deployment must not invent one.
 * @param ctx - Host plugin context.
 * @returns `{ bindHost, protocol, trustedHosts }`.
 */
function resolveAllowed(ctx, options = {}) {
  const webServer = serviceOf(ctx, 'webServer')
  const startup = serviceOf(ctx, 'webStartup')
  const bindHost = typeof webServer?.host === 'string' && webServer.host !== '' ? webServer.host : undefined
  const protocol = webServer?.protocol === 'https:' ? 'https:' : 'http:'
  const declared = startup?.trustedHosts
  const trustedHosts = Array.isArray(declared)
    ? declared.filter((entry) => typeof entry === 'string' && entry !== '')
    : []
  const allowed = bindHost === undefined && trustedHosts.length === 0
    ? { ...DEFAULT_ALLOWED }
    : { bindHost, protocol, trustedHosts }
  /* The remote-peer opt-in only takes effect when the deployment itself declares a
   * non-loopback authority (a non-loopback bind, or a `--trusted-host` name). An
   * opt-in on a loopback-only deployment grants nothing, so the default behaviour
   * is unchanged unless the operator both asks for it and serves a remote authority. */
  if (options.allowRemote === true) {
    const nonLoopbackBind = bindHost !== undefined && !hostIsLocal(bindHost)
    const nonLoopbackTrusted = trustedHosts.some((entry) => !hostIsLocal(entry))
    if (nonLoopbackBind || nonLoopbackTrusted) allowed.allowRemote = true
  }
  return allowed
}

/**
 * Report the route policy once at mount, so a Host log answers "what may reach
 * this route" without reading the code. The authority set is printed as it
 * actually resolved: a fixed sentence would be a lie on a Host that declares a
 * bind address or a trusted host.
 * @param ctx - Host plugin context.
 */
function reportRoutePolicy(ctx, policy) {
  try {
    const ttlMinutes = Math.round(DEFAULT_TOKEN_TTL_MS / 60_000)
    const allowed = resolveAllowed(ctx, policy)
    const bind = allowed.bindHost === undefined ? 'not reported' : allowed.bindHost
    const trusted = allowed.trustedHosts.length === 0 ? 'none' : allowed.trustedHosts.join(', ')
    const peer = allowed.allowRemote === true
      ? 'a peer addressing a declared authority (remote-peer opt-in active)'
      : 'a loopback peer'
    ctx.logger?.info?.(
      `session-archive: route ${ROUTE_PATH} ready — GET admitted by ${peer} addressing a loopback name, `
      + `the bind address (${bind}) or a trusted host (${trusted}); an Origin, when present, must be that same `
      + 'http(s) authority, cross-site fetch markers are refused, and an absent Origin (Desktop proxy / local client) is admitted; '
      + `POST additionally needs a route token, which expires after ${ttlMinutes} min (one per page, several may be live).`,
    )
  } catch {
    /* logging is best-effort */
  }
}

/**
 * Plugin config. A hand-written Standard Schema (no schemastery dependency, so
 * the Host half stays importable in a bare test process). Two knobs:
 * - `allowRemotePeers` opts the route into admitting non-loopback peers, and only
 *   when the deployment itself declares a non-loopback authority (see resolveAllowed).
 * - `captureAgentHandles` (experimental, default false) intercepts the AgentHandle
 *   the Host drops after create/resume, so a delete can truly release a resident
 *   Session it captured. It monkey-patches a Host service; every patch is restored
 *   on unload, and Sessions created before the install keep the force path.
 *
 * Compatibility note (DSH 0.4.0-alpha.1 `dsh-app-boot/src/config-schema/native.ts`):
 * the native config-schema collector only inspects Schemastery objects (it
 * checks for the `Symbol.for('schemastery')` marker). This hand-written
 * `~standard` schema is accepted by Cordis for runtime validation but is
 * reported as `unsupported` there, so these two keys do not appear in the
 * generated config UI/export and must be set by hand in the profile patch.
 * Keeping the Host half dependency-free is deliberate; see README.
 */
export const Config = {
  '~standard': {
    version: 1,
    vendor: 'dsh-session-archive',
    validate(value) {
      if (value === undefined || value === null) return { value: {} }
      if (typeof value !== 'object' || Array.isArray(value)) {
        return { issues: [{ message: 'config must be an object' }] }
      }
      const out = {}
      for (const key of ['allowRemotePeers', 'captureAgentHandles']) {
        if (value[key] !== undefined) {
          if (typeof value[key] !== 'boolean') {
            return { issues: [{ message: `${key} must be a boolean` }] }
          }
          out[key] = value[key]
        }
      }
      return { value: out }
    },
  },
}

/**
 * Mount the archive API while this plugin is loaded.
 * @param ctx - Host plugin context.
 * @param config - validated plugin config (`{ allowRemotePeers? }`).
 */
export function apply(ctx, config = {}) {
  const missing = missingSeams(ctx)
  if (missing.length > 0) {
    ctx.logger?.error?.(
      `session-archive: not mounted — this dsh build is missing ${missing.join(', ')}. `
      + 'This release is verified against DSH 0.4.0-alpha.1; check the Host version before enabling it.',
    )
    return
  }

  const policy = { allowRemote: config?.allowRemotePeers === true }
  const optionalMissing = missingOptionalSeams(ctx)
  if (optionalMissing.length > 0) {
    try {
      ctx.logger?.warn?.(
        `session-archive: optional Host seams unavailable (${optionalMissing.join(', ')}); `
        + 'the affected features keep their documented fallbacks: inline artifact cleanup, directory-scan absence proof, '
        + 'unavailable cache rebuild, or no experimental agent-handle capture.',
      )
    } catch {
      /* logging is best-effort */
    }
  }
  reportLayout(ctx)
  reportRoutePolicy(ctx, policy)

  const warn = (message) => {
    try {
      ctx.logger?.warn?.(`session-archive: ${message}`)
    } catch {
      /* logging is best-effort */
    }
  }

  /* A non-loopback bind is a supported Host configuration. By default the peer
   * check still refuses another machine; the operator's remote-peer opt-in lifts
   * exactly that check on a declared authority. Say which is in force once at
   * mount instead of leaving the next reader to infer it from a 403. */
  const mounted = resolveAllowed(ctx, policy)
  if (mounted.bindHost !== undefined && !hostIsLocal(mounted.bindHost)) {
    if (mounted.allowRemote === true) {
      ctx.logger?.info?.(
        `session-archive: the webserver binds ${mounted.bindHost} and the remote-peer opt-in is active; `
        + 'the settings page is admitted from a peer addressing a declared authority, with the route token still required.',
      )
    } else {
      warn(
        `the webserver binds ${mounted.bindHost}, which is not a loopback address; this route only admits a loopback peer, `
        + 'so the settings page is refused when it is opened from another machine. Open it on the Host machine, '
        + 'or set allowRemotePeers with a declared trusted host (see README 限制).',
      )
    }
  }

  const hub = createRealtimeHub({ logger: ctx.logger })
  const notify = () => hub.publish('changed')
  /* The logger is passed through so the service's own warnings — including a
   * pending-deletion queue that could not be persisted — reach the Host log. */
  const service = createService({ notify, logger: ctx.logger })

  /* Experimental true-release seam, OFF by default. When the operator opts in,
   * the capture wraps agents.create/resume for the plugin's lifetime and is fully
   * restored on unload; a delete then releases a captured idle Session through
   * the Host's own disposer instead of leaving a force sweep. Say it is on, once,
   * so the next reader of a delete row knows which path produced it. */
  if (config?.captureAgentHandles === true) {
    ctx.effect(() => installLifecycle(ctx), 'session-archive: agent handle capture (experimental)')
    ctx.logger?.info?.(
      'session-archive: experimental agent-handle capture is ON — deletes of Sessions created or resumed '
      + 'while this plugin is loaded can release the resident Session through its captured handle; '
      + 'earlier Sessions keep the force-sweep path. Set captureAgentHandles=false to restore the default.',
    )
  }

  /* The unload seam: this plugin currently owns no durable handles of its own.
   * `service.dispose()` is kept as the future per-load resource hook; today it
   * only closes the service state, and a failure there is logged and ignored. */
  ctx.effect(() => () => {
    service.dispose().catch((error) => {
      warn(`closing plugin state failed: ${String(error)}`)
    })
  }, 'session-archive: plugin state close')

  ctx.effect(() => {
    const dispose = ctx.webServer.register({
      kind: 'exact',
      path: ROUTE_PATH,
      /* Explicit in addition to the Host's default: this route must only be
       * reachable behind the Host's authenticated-peer fence. The plugin's own
       * token still guards every POST. DSH 0.4.0-alpha.1 accepts this field
       * (`dsh-host-webserver/src/index.ts` WebRoute.auth). */
      auth: 'required',
      handler: createArchiveHandler({
        ctx,
        service,
        routePath: ROUTE_PATH,
        hub,
        /* Per request, so a Host that mounts or reloads its web server later is
         * read as it is then, not as it was at mount time. */
        allowed: () => resolveAllowed(ctx, policy),
      }),
    })
    return () => {
      try {
        if (typeof dispose === 'function') dispose()
      } catch (error) {
        warn(`route disposal failed: ${String(error)}`)
      }
      hub.close()
    }
  }, 'session-archive: settings page API')

  /* The archive set lives in the workspace storage domain, so every durable
   * write to it — ours or another plugin's — announces the same change here.
   * The handler is deliberately narrow: an unrecognised shape is ignored, and a
   * throwing listener never reaches the Host's emit loop. */
  ctx.effect(() => {
    if (typeof ctx.on !== 'function') return () => {}
    const onChange = (change) => {
      try {
        if (change !== null && typeof change === 'object' && change.domain === 'workspace') notify('workspace')
      } catch (error) {
        warn(`workspace change listener failed: ${String(error)}`)
      }
    }
    /* `ctx.on` answers with its own disposer; cordis has no `ctx.off`, so the old
     * `ctx.off?.(...)` cleanup was a no-op. */
    const off = ctx.on('domain/changed', onChange)
    return () => {
      try {
        if (typeof off === 'function') off()
      } catch (error) {
        warn(`workspace change listener disposal failed: ${String(error)}`)
      }
    }
  }, 'session-archive: workspace change bridge')

  /* Queued deletions are retried on a timer: the Session store releases a
   * Session when the tab owning it closes, and nothing in the Host announces
   * that to a third-party plugin. The same pass re-deletes a log that a forced
   * (still resident) delete had removed before it came back. */
  ctx.effect(() => {
    let disposed = false
    const run = () => {
      if (disposed) return
      Promise.resolve(service.compensate(ctx)).catch((error) => {
        warn(`pending-deletion pass failed: ${String(error)}`)
      })
    }
    const startup = setTimeout(run, STARTUP_DELAY_MS)
    const interval = setInterval(run, COMPENSATION_INTERVAL_MS)
    startup.unref?.()
    interval.unref?.()
    return () => {
      disposed = true
      clearTimeout(startup)
      clearInterval(interval)
    }
  }, 'session-archive: pending-deletion compensation')
}
