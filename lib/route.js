/**
 * The settings page's one HTTP route.
 *
 * A third-party bundle cannot extend the generated `ctx.remote` namespace set,
 * so the browser half speaks to this exact route instead. Three layers guard it:
 *
 * - Host gate: `index.js` registers the route with `auth: 'required'`, so the
 *   Host's `webserver/authorize` listener runs before this handler. On DSH
 *   0.3.0-rc.4 that is `client-connection`'s `isTrustedApiRequest` plus an
 *   authenticated Peer (session cookie for Web/Desktop, token provider for the
 *   standalone server). Requests from Desktop's `dsh-app://app` renderer never
 *   reach the Host with that Origin: the main process forwards them through
 *   `forwardWebRequest`, which deletes `origin` and `sec-fetch-site` and injects
 *   the Desktop session cookie, so they arrive as a plain local request.
 * - Admission (mirrored from the Host fence, defence in depth): only a loopback
 *   peer (unless the operator opted into remote peers on a declared authority),
 *   addressing an authority this deployment answers for — a loopback name, the
 *   listener's own bind address, or one the operator declared with
 *   `--trusted-host` (`allowed`, see `DEFAULT_ALLOWED`). A `sec-fetch-site:
 *   cross-site` marker is refused; when an `Origin` is present it must be
 *   exactly this `http:`/`https:` authority. `Origin: null` (sandboxed/file
 *   documents) and non-http(s) schemes such as `app:`/`dsh-app:` are refused
 *   here, exactly as the Host's `isTrustedApiRequest` refuses them. An absent
 *   Origin is fine — the peer/Host fence above already bound the request.
 * - Authorization: `POST` must present a token this Host minted and that token
 *   must not have expired. The page learns one from a same-origin `GET`, which a
 *   foreign page cannot read (no CORS grant), so a crossed request cannot delete
 *   anything even when it guesses the body shape. The token is also what makes
 *   the JSON content-type gate defence-in-depth rather than the only gate.
 *
 * Why this rule can be strict again. DSH 0.3.0-rc.4's Desktop shell loads the
 * frontend from `dsh-app://app`, but its main process proxies every Host call
 * through `forwardWebRequest`: the main-process `fetch` drops `origin` and
 * `sec-fetch-site`, injects the `dsh-desktop-session` cookie, and therefore hits
 * this route as an ordinary loopback request with no Origin. The browser Web UI
 * is served from the same `http(s)` authority and sends a matching Origin. A
 * non-browser local client may omit Origin. There is no longer a legitimate
 * caller that needs `Origin: null` or a non-http(s) Origin, so the plugin's
 * admission mirrors the Host's `isTrustedApiRequest` rather than inventing a
 * second, weaker rule. The Host gate is still the primary fence; this mirror is
 * defence in depth for a handler that is reached without it.
 *
 * Both `GET` branches — the token handshake and the event stream — are admitted
 * by `admits()`. A successful handshake token expires and a page may hold more
 * than one; the stream is bounded by the realtime hub (subscriber cap, lifetime,
 * backpressure).
 *
 * Which `GET` is which. The page names the live channel in its own URL
 * (`?stream=1`); `accept: text/event-stream` is honoured too, because it is the
 * convention the Host's own events route uses. A request with neither is the
 * token handshake. The query exists because a rewritten or dropped `accept` used
 * to turn the stream into a handshake answer, and `EventSource` treats a
 * non-stream reply as final — the page lost its live channel silently instead of
 * surfacing an error.
 *
 * Errors never travel to the page: a thrown failure becomes a fixed
 * `internal-error` code with details in the Host log, so absolute paths and
 * storage internals do not reach the browser. A refusal the route itself makes
 * does reach the page as a short code, and one `warn` per reason (with a request
 * snapshot) goes to the Host log, so the next incident is readable in seconds
 * instead of being a bare `403`.
 *
 * @module dsh-session-archive/route
 */
import { randomUUID } from 'node:crypto'

import { ROUTE_PATH, TOKEN_HEADER } from './protocol.js'
export { ROUTE_PATH, TOKEN_HEADER }

/** Request bodies are small JSON documents; anything larger is refused. */
const MAX_BODY_BYTES = 64 * 1024

/**
 * How long a handed-out token stays usable.
 *
 * Ten minutes outlives any plausible burst of page work and still bounds what a
 * token copied out of a page is worth. It is deliberately longer than a single
 * page load: a token that dies mid-action would surface as a failed write.
 */
export const DEFAULT_TOKEN_TTL_MS = 10 * 60 * 1000

/**
 * Upper bound on live tokens.
 *
 * A page retries a failed handshake, so a reload storm must not grow this map
 * without end. Eviction is oldest-first and is a memory ceiling, not a security
 * control: an evicted token is refused exactly like an expired one.
 */
const MAX_TOKENS = 1024

/** Operations that mutate Host state, so every open page must be woken. */
const WRITE_OPS = new Set([
  'archive', 'unarchive', 'delete', 'purgeResidue', 'cleanOrphans', 'retry',
  'rebuildCaches', 'idleArchive', 'archiveWorkspace',
])

function sendJson(res, status, value, headers = {}) {
  const body = JSON.stringify(value)
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'cache-control': 'no-store',
    'x-content-type-options': 'nosniff',
    'content-length': Buffer.byteLength(body),
    ...headers,
  })
  res.end(body)
}

/**
 * Read the whole request body, refusing one that exceeds the cap.
 * @param req - incoming request.
 * @returns the body text.
 */
function readBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = []
    let size = 0
    let settled = false
    const settle = (operation, value) => {
      if (settled) return
      settled = true
      operation(value)
    }
    req.on('data', (chunk) => {
      if (settled) return
      size += chunk.length
      if (size > MAX_BODY_BYTES) {
        const error = new Error('request body too large')
        error.code = 'request-too-large'
        settle(reject, error)
        /* Do not destroy the request: the handler still has to write the 413
         * answer, and destroying first is what turned the client's response into
         * ECONNRESET. This listener stays attached and keeps draining chunks
         * (they are dropped because `settled` is true) until the peer finishes. */
        chunks.length = 0
        return
      }
      chunks.push(chunk)
    })
    req.on('end', () => settle(resolve, Buffer.concat(chunks).toString('utf8')))
    req.on('error', (error) => settle(reject, error))
  })
}

/**
 * IPv4 loopback as the Host defines it: the whole `127/8` block, not just
 * `127.0.0.1`. `dsh-host-webserver` treats every address whose range is
 * `loopback` as local (`isLoopbackHost`), and `--host 127.0.0.2` is a supported
 * bind, so a narrower test here would refuse the page on a Host that is still
 * local-only.
 */
const LOOPBACK_V4 = /^127\.\d{1,3}\.\d{1,3}\.\d{1,3}$/u

/** Hostnames that always mean "this machine". */
const LOOPBACK_NAMES = new Set(['localhost', '::1', '0:0:0:0:0:0:0:1'])

/**
 * Whether a socket peer is this machine.
 * @param remote - `req.socket.remoteAddress`.
 * @returns true for `127/8`, `::1`, and an IPv4-mapped loopback address.
 */
export function isLoopbackPeer(remote) {
  if (typeof remote !== 'string' || remote === '') return false
  const address = remote.startsWith('::ffff:') ? remote.slice('::ffff:'.length) : remote
  if (LOOPBACK_V4.test(address)) return true
  return address === '::1' || address === '0:0:0:0:0:0:0:1'
}

/**
 * Whether a `Host` header names this machine.
 *
 * The port is kept out of the comparison: only the authority check in the
 * `Origin` rule below compares ports, and it has to — a page served by another
 * loopback port is a different origin, and letting it read the token would hand
 * every local dev server the archive API.
 * @param host - the `Host` header.
 * @returns true for a loopback name with an optional port.
 */
export function hostIsLocal(host) {
  if (typeof host !== 'string' || host === '') return false
  let name = host
  const bracket = /^\[([^\]]+)\](?::\d+)?$/u.exec(host)
  if (bracket !== null) {
    name = bracket[1]
  } else {
    const colon = host.lastIndexOf(':')
    if (colon !== -1 && /^\d+$/u.test(host.slice(colon + 1))) name = host.slice(0, colon)
  }
  const lower = name.toLowerCase()
  if (LOOPBACK_NAMES.has(lower)) return true
  return LOOPBACK_V4.test(lower)
}

/**
 * The authorities this route may accept beyond loopback, as much as a Host can
 * tell it.
 *
 * `bindHost` is the listener's own bind literal (`ctx.webServer.host`) and
 * `trustedHosts` are the authorities the operator declared with `--trusted-host`
 * (`ctx.webStartup.trustedHosts`); `protocol` is the listener's scheme, which
 * decides whether a written `:443` is the default port or an explicit one.
 *
 * The default is frozen and empty on purpose: a profile that cannot be asked (no
 * `webStartup` service, a service that is not up yet) keeps exactly the 0.3.1
 * behaviour instead of turning a missing answer into a refusal.
 */
export const DEFAULT_ALLOWED = Object.freeze({
  bindHost: undefined,
  protocol: 'http:',
  trustedHosts: Object.freeze([]),
})

/**
 * A bare authority as a URL, or `undefined` when it does not parse.
 *
 * Everything in this block mirrors
 * `HOST/dsh-client-connection/src/api-request-trust.ts` — `parseAuthority`
 * (`:30-37`), `canonicalAuthority` (`:66-69`), `isTrustedAuthority` (`:77-85`) and
 * `isBindAddressAuthority` (`:105-111`). The Host already decides which
 * authorities belong to this deployment; this route has to accept exactly those
 * and nothing else. Nothing is imported from the Host: a package import would
 * turn an internal module into a hard requirement.
 * @param authority - `host`, `host:port`, or a bracketed IPv6 literal.
 * @param scheme - special scheme to parse under; its default port is the one stripped.
 */
function parseAuthority(authority, scheme = 'http:') {
  if (typeof authority !== 'string' || authority === '') return undefined
  try {
    return new URL(`${scheme}//${authority}`)
  } catch {
    return undefined
  }
}

/**
 * Canonical `hostname[:port]` of one configured authority.
 *
 * The port is read off both special schemes, because their default ports differ:
 * `app.example:443` is explicit even though `https://app.example:443` drops the
 * port from `.port` (`api-request-trust.ts:66-69`).
 * @param entry - the configured value, verbatim.
 * @param entryUrl - `entry` parsed under the listener's scheme.
 * @returns the canonical text; compare it with `entryUrl.hostname` to tell a
 *   port-less entry from one that named a port.
 */
function canonicalAuthority(entry, entryUrl) {
  const other = entryUrl.protocol === 'http:' ? 'https:' : 'http:'
  const crossScheme = parseAuthority(entry, other)
  const port = entryUrl.port !== '' ? entryUrl.port : (crossScheme?.port ?? '')
  return port === '' ? entryUrl.hostname : `${entryUrl.hostname}:${port}`
}

/**
 * Whether the `Host` names one of the operator's declared authorities.
 *
 * Same semantics as the Host's own fence: an entry with a port matches that exact
 * authority, a port-less entry matches the hostname on any port.
 * @param hostUrl - the `Host` header parsed under the listener's scheme.
 * @param allowed - the authority set.
 * @returns true when one entry matches.
 */
function matchesTrustedHost(hostUrl, allowed) {
  const trusted = allowed?.trustedHosts
  if (!Array.isArray(trusted) || trusted.length === 0 || hostUrl === undefined) return false
  return trusted.some((entry) => {
    const entryUrl = parseAuthority(entry, allowed.protocol === 'https:' ? 'https:' : 'http:')
    if (entryUrl === undefined) return false
    return canonicalAuthority(entry, entryUrl) === entryUrl.hostname
      ? entryUrl.hostname === hostUrl.hostname
      : entryUrl.host === hostUrl.host
  })
}

/**
 * Whether the `Host` names the listener's own bind address.
 *
 * A browser dialing the bind literal sends it as `Host`, and accepting it grants
 * nothing further: the literal is no rebinding target and stays outside
 * `trustedHosts`. Matching ignores the port and any `%zone` selector, and an IPv6
 * literal is bracketed before it is parsed (`api-request-trust.ts:105-111`).
 * @param hostUrl - the `Host` header parsed under the listener's scheme.
 * @param allowed - the authority set.
 * @returns true when the hostname is the bind address.
 */
function matchesBindAddress(hostUrl, allowed) {
  const bind = allowed?.bindHost
  if (typeof bind !== 'string' || bind === '' || hostUrl === undefined) return false
  const zoneAt = bind.indexOf('%')
  const address = zoneAt === -1 ? bind : bind.slice(0, zoneAt)
  const bindUrl = parseAuthority(address.includes(':') ? `[${address}]` : address)
  return bindUrl !== undefined && bindUrl.hostname === hostUrl.hostname
}

/**
 * Whether the `Host` is one this route answers for: a loopback name, the bind
 * address, or a declared trusted authority.
 * @param host - the `Host` header.
 * @param allowed - the authority set.
 * @returns true when any of the three holds.
 */
function hostAdmitted(host, allowed) {
  if (hostIsLocal(host)) return true
  const protocol = allowed?.protocol === 'https:' ? 'https:' : 'http:'
  const hostUrl = parseAuthority(host, protocol)
  if (hostUrl === undefined) return false
  return matchesBindAddress(hostUrl, allowed) || matchesTrustedHost(hostUrl, allowed)
}

/**
 * Whether the browser labelled the request as coming from another site.
 *
 * Mirrors the Host fence's first browser check
 * (`dsh-client-connection/src/api-request-trust.ts`): a `cross-site` marker is
 * refused regardless of Origin. An absent header (a non-browser client, or the
 * Desktop main-process proxy) is not cross-site.
 * @param req - incoming request.
 * @returns true when `sec-fetch-site` is exactly `cross-site`.
 */
function isCrossSite(req) {
  const site = req.headers?.['sec-fetch-site']
  return typeof site === 'string' && site.toLowerCase() === 'cross-site'
}

/**
 * Whether an `Origin` names exactly the request's `Host` under an HTTP(S) scheme.
 *
 * Only `http:` and `https:` can name this listener: `null`, `app:`, `dsh-app:`,
 * `file:` and every other scheme are opaque or not this authority and fail here.
 * The Host is re-parsed under the Origin's scheme so an explicit default port
 * (`:80` under http, `:443` under https) normalizes on both sides.
 * @param origin - the `Origin` header.
 * @param host - the already-admitted `Host` header.
 * @returns true only for the same `http(s)` authority.
 */
function isSameAuthorityOrigin(origin, host) {
  if (typeof origin !== 'string' || typeof host !== 'string') return false
  let originUrl
  try {
    originUrl = new URL(origin)
  } catch {
    return false
  }
  const scheme = originUrl.protocol === 'https:' ? 'https:'
    : originUrl.protocol === 'http:' ? 'http:'
      : undefined
  if (scheme === undefined) return false
  const hostUrl = parseAuthority(host, scheme)
  return hostUrl !== undefined && originUrl.host === hostUrl.host
}

/**
 * Decide whether a request may use this route.
 *
 * The page is a local settings panel, so the peer itself must be on this
 * machine. A forwarded or spoofed `Host` header is not proof of locality: only
 * the socket address is, and a non-loopback peer is refused before any header is
 * consulted. Among loopback peers the `Host` must name an authority this
 * deployment answers for — a loopback name, the listener's bind address, or a
 * `--trusted-host` authority — which is what makes the page work behind a
 * same-machine reverse proxy without widening who may reach the route. The
 * browser markers then follow the Host fence: `sec-fetch-site: cross-site` is
 * refused, and an `Origin` that is present must be exactly this `http:`/`https:`
 * authority. An absent Origin is admitted (the Host/peer check above already
 * bound the request, and that is the shape the Desktop main-process proxy
 * sends); `Origin: null` and non-http(s) schemes are not.
 *
 * Passing `null` — or any object without those three fields — is an **empty**
 * authority set, which is the stricter reading: it is never replaced by
 * `DEFAULT_ALLOWED`, only an omitted argument falls back to the default.
 * @param req - incoming request.
 * @param allowed - `{ bindHost, protocol, trustedHosts }`; defaults to loopback only.
 * @returns true for a loopback peer addressing an accepted authority.
 */
export function admits(req, allowed = DEFAULT_ALLOWED) {
  const remote = typeof req.socket?.remoteAddress === 'string' ? req.socket.remoteAddress : ''
  /* `allowRemote` is the operator's opt-in (see index.js Config), and resolveAllowed
   * only sets it when the deployment itself declares a non-loopback authority. It
   * relaxes the peer check alone: the Host/Origin/token rules below are unchanged. */
  if (!isLoopbackPeer(remote) && allowed?.allowRemote !== true) return false
  const host = typeof req.headers.host === 'string' ? req.headers.host : ''
  if (!hostAdmitted(host, allowed)) return false
  if (isCrossSite(req)) return false
  const origin = req.headers.origin
  if (origin === undefined || origin === '') return true
  return isSameAuthorityOrigin(origin, host)
}

/**
 * Name the admission rule a request failed, for the Host log only.
 *
 * This is a diagnostic mirror of `admits()` and never decides anything: the
 * handler refuses on `admits()` alone, so a disagreement here can only mislabel
 * a log line, never admit a request. Both functions take the same `allowed`
 * object — the handler resolves it once per request — and `test/route.test.js`
 * pins them together over a matrix that includes every authority shape.
 * @param req - incoming request.
 * @param allowed - `{ bindHost, protocol, trustedHosts }`; defaults to loopback only.
 * @returns the failing rule, or null when `admits()` would accept.
 */
export function admissionFailure(req, allowed = DEFAULT_ALLOWED) {
  const remote = typeof req.socket?.remoteAddress === 'string' ? req.socket.remoteAddress : ''
  if (!isLoopbackPeer(remote) && allowed?.allowRemote !== true) return 'peer-not-loopback'
  const host = typeof req.headers.host === 'string' ? req.headers.host : ''
  if (!hostAdmitted(host, allowed)) return 'host-not-local'
  if (isCrossSite(req)) return 'cross-site'
  const origin = req.headers.origin
  if (origin === undefined || origin === '') return null
  if (isSameAuthorityOrigin(origin, host)) return null
  if (origin === 'null') return 'origin-not-local'
  if (typeof origin !== 'string') return 'origin-unparsable'
  try {
    new URL(origin)
  } catch {
    return 'origin-unparsable'
  }
  return 'origin-not-local'
}

/**
 * One line of request facts, for a refusal log.
 *
 * Nothing here is trusted or compared; it exists so the next "why is this 403"
 * question is answered by the log instead of by a debugging session.
 * @param req - incoming request.
 * @returns `key=value` pairs, `-` for an absent header.
 */
export function requestSnapshot(req) {
  const headers = req.headers ?? {}
  const pick = (name) => (typeof headers[name] === 'string' && headers[name] !== '' ? headers[name] : '-')
  const peer = typeof req.socket?.remoteAddress === 'string' ? req.socket.remoteAddress : '-'
  return `sec-fetch-site=${pick('sec-fetch-site')} sec-fetch-mode=${pick('sec-fetch-mode')}`
    + ` origin=${pick('origin')} referer=${pick('referer')} host=${pick('host')} peer=${peer}`
}

/**
 * Build the token store one handler mints from and checks against.
 *
 * A set of live tokens, not one rotating token: several tabs of the settings page
 * each hold their own, and one token per document is what keeps a second tab from
 * knocking the first one out (a single rotating token makes two tabs refetch each
 * other in a loop). Every token expires, so the token a page holds stops being
 * useful without anyone having to invalidate it.
 * @param options - `{ ttlMs, now, limit }`; `now` is a clock seam for tests.
 * @returns `{ issue, accepts, prune, size, ttlMs }`.
 */
export function createTokenStore(options = {}) {
  const ttlMs = Number.isFinite(options.ttlMs) && options.ttlMs > 0 ? options.ttlMs : DEFAULT_TOKEN_TTL_MS
  const now = typeof options.now === 'function' ? options.now : Date.now
  const limit = Number.isFinite(options.limit) && options.limit > 0 ? options.limit : MAX_TOKENS
  const issued = new Map()

  const prune = (at) => {
    for (const [value, expiresAt] of issued) {
      if (expiresAt <= at) issued.delete(value)
    }
  }

  return {
    /** Mint one token, dropping everything already expired first. */
    issue() {
      const at = now()
      prune(at)
      const value = randomUUID()
      issued.set(value, at + ttlMs)
      while (issued.size > limit) {
        const oldest = issued.keys().next().value
        issued.delete(oldest)
      }
      return value
    },
    /** Whether `value` is a token this store minted and has not expired. */
    accepts(value) {
      if (typeof value !== 'string' || value === '') return false
      const expiresAt = issued.get(value)
      if (expiresAt === undefined) return false
      if (expiresAt <= now()) {
        issued.delete(value)
        return false
      }
      return true
    },
    /** Drop every expired token. */
    prune() {
      prune(now())
    },
    /** How many tokens are currently live. */
    get size() {
      return issued.size
    },
    /** The lifetime every token gets, in milliseconds. */
    get ttlMs() {
      return ttlMs
    },
  }
}

/**
 * Whether the request asks for the live change channel.
 * @param req - incoming request.
 * @returns true when `accept` names `text/event-stream`.
 */
function wantsEventStream(req) {
  const accept = req.headers.accept
  return typeof accept === 'string' && accept.toLowerCase().includes('text/event-stream')
}

/**
 * Two signals, and the query is the one that matters: the page names the stream
 * in its own URL, so an intermediary that rewrites or drops `accept` can no
 * longer cost the page its live channel (it used to answer the handshake, which
 * `EventSource` treats as a permanent failure rather than a retry). `accept`
 * stays because it is the convention the Host itself uses for its own events
 * route, and because a request that carries it is unambiguously a stream.
 *
 * Never true for `HEAD`: the caller keeps the method check, and a HEAD that
 * reached the hub would leave a stream nobody can read attached to a response
 * that is supposed to end.
 * @param req - incoming request.
 * @returns true when the URL says `?stream=1`, or `accept` names `text/event-stream`.
 */
function asksForStream(req) {
  if (wantsEventStream(req)) return true
  try {
    const target = typeof req.url === 'string' ? req.url : ''
    return new URL(target, 'http://route.invalid').searchParams.get('stream') === '1'
  } catch {
    return false
  }
}

/**
 * Dispatch one validated request body to the archive service.
 * @param ctx - Host plugin context.
 * @param service - archive service instance.
 * @param payload - parsed request body.
 * @returns the response value.
 */
async function dispatch(ctx, service, payload) {
  const op = typeof payload.op === 'string' ? payload.op : ''
  if (op === 'list') return service.listSessions(ctx)
  if (op === 'retry') return service.compensate(ctx)
  if (op === 'residue') return service.residue(ctx)
  if (op === 'purgeResidue') return service.purgeResidue(ctx, { dryRun: payload.dryRun === true })
  if (op === 'orphans') return service.diagnoseOrphans(ctx)
  /* An empty id list is meaningful here: it means "every diagnosed orphan", so
   * this op is dispatched before the shared `invalid-id` gate. */
  if (op === 'cleanOrphans') return service.cleanOrphans(ctx, service.normalizeIds(payload.ids), { dryRun: payload.dryRun === true })
  /* Cache diagnose/rebuild and idle organization carry their own payload
   * shapes (items / days), not the shared id list. */
  if (op === 'diagnoseCaches') return service.diagnoseCaches(ctx)
  if (op === 'rebuildCaches') return service.rebuildCaches(ctx, Array.isArray(payload.items) ? payload.items : [])
  if (op === 'idleArchive') {
    return service.archiveIdle(ctx, {
      days: payload.days,
      protect: payload.protect,
      currentId: payload.currentId,
      dryRun: payload.dryRun === true,
    })
  }
  if (op === 'archiveWorkspace') return service.archiveWorkspace(ctx, payload.workspaceId)
  const ids = service.normalizeIds(payload.ids)
  /* `invalid-id` is the vocabulary's own code for "the ids you sent are not ids
   * this API accepts"; a bare sentence here used to reach the page as an unknown
   * failure it could not explain. */
  if (ids.length === 0) return { ok: false, error: 'invalid-id' }
  if (op === 'archive') return service.archiveMany(ctx, ids)
  if (op === 'unarchive') return service.unarchiveMany(ctx, ids)
  if (op === 'footprint') return service.footprint(ctx, ids)
  /* Directory resolution is read-only and changes no Host state. */
  if (op === 'openDir') return service.openDir(ctx, ids[0])
  if (op === 'delete') {
    return service.deleteMany(ctx, ids, {
      dryRun: payload.dryRun === true,
      cascade: payload.cascade === true,
      /* `force` is the surface's own statement that it offered a delete without
       * archiving first, and that a resident Session may be removed now. Only a
       * literal `true` counts: a truthy string is not a capability. */
      force: payload.force === true,
    })
  }
  return { ok: false, error: 'unknown operation' }
}

/**
 * Build the route handler bound to one Host context.
 * @param options - `{ ctx, service, tokens, tokenTtlMs, now, routePath, logger, hub, allowed }`;
 *   `allowed` is a function answering `{ bindHost, protocol, trustedHosts }`.
 * @returns the node request handler.
 */
export function createArchiveHandler(options) {
  const ctx = options.ctx
  const service = options.service
  const tokens = options.tokens ?? createTokenStore({ ttlMs: options.tokenTtlMs, now: options.now })
  const routePath = typeof options.routePath === 'string' ? options.routePath : ROUTE_PATH
  const logger = options.logger ?? ctx?.logger
  const hub = options.hub ?? null

  /* Resolved once per request, and both admission functions get this same object:
   * a mirror that built its own would be free to disagree with the decision. */
  const allowedOf = () => {
    if (typeof options.allowed !== 'function') return DEFAULT_ALLOWED
    try {
      return options.allowed() ?? DEFAULT_ALLOWED
    } catch {
      return DEFAULT_ALLOWED
    }
  }

  const warn = (message) => {
    try {
      logger?.warn?.(`session-archive: ${message}`)
    } catch {
      /* logging is best-effort */
    }
  }

  /* One line per distinct refusal reason per mount. A broken page retries the
   * handshake on every action and every stream frame, so an undeduplicated warn
   * would bury the one line that matters. */
  const warned = new Set()
  const warnOnce = (reason, message, req) => {
    if (warned.has(reason)) return
    warned.add(reason)
    warn(`${message} [${requestSnapshot(req)}]`)
  }

  return async function handleArchiveRequest(req, res) {
    const allowed = allowedOf()
    if (!admits(req, allowed)) {
      const rule = admissionFailure(req, allowed) ?? 'unknown'
      warnOnce(
        `admission-${rule}`,
        `refused a request that did not satisfy admission (${rule})`,
        req,
      )
      /* `error` stays the same string every earlier page already understands; the
       * rule is additive, and it is what tells the reader whether a reload can
       * help at all (a non-loopback peer cannot be fixed by reloading). */
      sendJson(res, 403, { ok: false, error: 'cross-origin request rejected', rule })
      return
    }
    if (req.method === 'GET' || req.method === 'HEAD') {
      if (req.method === 'GET' && asksForStream(req)) {
        if (hub === null || typeof hub.subscribe !== 'function') {
          sendJson(res, 503, { ok: false, error: 'realtime-unavailable' })
          return
        }
        try {
          hub.subscribe(res)
        } catch (error) {
          warn(`could not open the change stream: ${
            error !== null && error !== undefined && typeof error.message === 'string' ? error.message : String(error)
          }`)
          if (res.headersSent !== true) sendJson(res, 503, { ok: false, error: 'realtime-unavailable' })
        }
        return
      }
      if (req.method === 'HEAD') {
        /* A HEAD cannot read a body, so it is not a way to learn a token. */
        sendJson(res, 200, { ok: true, route: routePath })
        return
      }
      /* The page fetches this once per document to learn a route token. A foreign
       * origin cannot read the body (no CORS grant), so this is not a token leak;
       * the token expires, so a copy of it is not useful forever. */
      sendJson(res, 200, { ok: true, token: tokens.issue(), route: routePath })
      return
    }
    if (req.method !== 'POST') {
      sendJson(res, 405, { ok: false, error: 'POST only' }, { allow: 'GET, POST' })
      return
    }
    const contentType = typeof req.headers['content-type'] === 'string' ? req.headers['content-type'].toLowerCase() : ''
    if (!contentType.startsWith('application/json')) {
      sendJson(res, 415, { ok: false, error: 'application/json required' })
      return
    }
    const supplied = req.headers[TOKEN_HEADER]
    if (!tokens.accepts(supplied)) {
      /* The page self-heals on `unauthorized`: it mints a new token and retries
       * once. When this line appears twice in a row, that path also failed. */
      const reason = typeof supplied === 'string' && supplied !== '' ? 'token-stale' : 'token-missing'
      warnOnce(reason, `rejected a state change with a ${reason === 'token-stale' ? 'stale' : 'missing'} route token`, req)
      sendJson(res, 403, { ok: false, error: 'unauthorized' })
      return
    }
    let payload
    try {
      const body = await readBody(req)
      payload = body.trim() === '' ? {} : JSON.parse(body)
    } catch (error) {
      if (error?.code === 'request-too-large') {
        /* A body over the cap is refused with 413 after the request has been
         * read to completion (or is being drained), so the client receives this
         * JSON answer rather than a reset connection. */
        sendJson(res, 413, { ok: false, error: 'request-too-large' })
        return
      }
      sendJson(res, 400, { ok: false, error: 'invalid request body' })
      return
    }
    if (payload === null || typeof payload !== 'object' || Array.isArray(payload)) {
      sendJson(res, 400, { ok: false, error: 'invalid request body' })
      return
    }
    try {
      const result = await dispatch(ctx, service, payload)
      /* Every successful write wakes the open pages; a dry run changes nothing
       * and would only make them refresh for no reason. */
      if (result.ok === true && WRITE_OPS.has(payload.op) && payload.dryRun !== true) {
        try {
          hub?.publish?.('changed')
        } catch (error) {
          warn(`could not publish a change: ${
            error !== null && error !== undefined && typeof error.message === 'string' ? error.message : String(error)
          }`)
        }
      }
      sendJson(res, result.ok === true ? 200 : 400, result)
    } catch (error) {
      /* Details stay in the Host log: the page gets a fixed code. */
      warn(`request '${typeof payload.op === 'string' ? payload.op : '?'}' failed: ${
        error !== null && error !== undefined && typeof error.message === 'string' ? error.message : String(error)
      }`)
      sendJson(res, 500, { ok: false, error: 'internal-error' })
    }
  }
}
