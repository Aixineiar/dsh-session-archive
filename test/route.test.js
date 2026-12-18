import test from 'node:test'
import assert from 'node:assert/strict'
import { createServer, request as httpRequest } from 'node:http'

import {
  admits,
  admissionFailure,
  createArchiveHandler,
  createTokenStore,
  DEFAULT_ALLOWED,
  DEFAULT_TOKEN_TTL_MS,
  requestSnapshot,
  ROUTE_PATH,
  TOKEN_HEADER,
} from '../lib/route.js'
import { createRealtimeHub } from '../lib/realtime.js'
import { createService } from '../lib/archive-service.js'
import * as fx from './helpers.js'

/** Serve one handler on an ephemeral loopback port. */
function listen(handler) {
  return new Promise((resolve) => {
    const server = createServer(handler)
    server.listen(0, '127.0.0.1', () => {
      const { port } = server.address()
      resolve({
        url: `http://127.0.0.1:${port}${ROUTE_PATH}`,
        close: () => new Promise((done) => {
          server.closeAllConnections?.()
          server.close(done)
        }),
      })
    })
  })
}

/**
 * One plain HTTP request with exact headers, so a test can withhold fetch
 * metadata that a browser would send.
 * @param url - absolute URL.
 * @param options - `{ method, headers, body }`.
 * @returns `{ status, headers, text }`.
 */
function request(url, options = {}) {
  return new Promise((resolve, reject) => {
    const req = httpRequest(url, {
      method: options.method ?? 'GET',
      headers: options.headers ?? {},
      agent: false,
    }, (res) => {
      const chunks = []
      res.on('data', (chunk) => chunks.push(chunk))
      res.on('end', () => {
        resolve({
          status: res.statusCode,
          headers: res.headers,
          text: Buffer.concat(chunks).toString('utf8'),
        })
      })
      res.on('error', reject)
    })
    req.on('error', reject)
    if (options.body !== undefined) req.write(options.body)
    req.end()
  })
}

/** Post one operation with an explicit token, the way the page does. */
function postOp(url, token, body, extraHeaders = {}) {
  const headers = { 'content-type': 'application/json', ...extraHeaders }
  if (token !== null) headers[TOKEN_HEADER] = token
  return request(url, { method: 'POST', headers, body: JSON.stringify(body) })
}

/** Read one token the way the page does: a bare local GET, no fetch metadata. */
async function handshake(url, headers = {}) {
  const response = await request(url, { headers })
  assert.equal(response.status, 200, `handshake failed: ${response.status} ${response.text}`)
  return JSON.parse(response.text).token
}

/**
 * Open a stream and let a test wait for a frame without ending the response.
 * @param url - absolute URL.
 * @param headers - request headers.
 * @returns `{ req, res, waitFor, text }`.
 */
function openStream(url, headers = {}) {
  return new Promise((resolve, reject) => {
    const req = httpRequest(url, { method: 'GET', headers, agent: false }, (res) => {
      let buffer = ''
      const waiters = new Set()
      const settle = (waiter) => {
        waiters.delete(waiter)
        clearTimeout(waiter.timer)
        waiter.resolve(buffer)
      }
      res.setEncoding('utf8')
      res.on('data', (chunk) => {
        buffer += chunk
        for (const waiter of [...waiters]) {
          if (buffer.includes(waiter.until)) settle(waiter)
        }
      })
      const waitFor = (until, timeoutMs = 3000) => {
        if (buffer.includes(until)) return Promise.resolve(buffer)
        return new Promise((resolveWait, rejectWait) => {
          const waiter = {
            until,
            resolve: resolveWait,
            timer: setTimeout(() => {
              waiters.delete(waiter)
              rejectWait(new Error(`timed out waiting for ${until}; saw ${JSON.stringify(buffer)}`))
            }, timeoutMs),
          }
          waiters.add(waiter)
        })
      }
      resolve({ req, res, waitFor, text: () => buffer })
    })
    req.on('error', reject)
    req.end()
  })
}

/**
 * Poll a predicate until it holds.
 * @param predicate - condition to wait for.
 * @param timeoutMs - upper bound.
 */
async function waitUntil(predicate, timeoutMs = 2000) {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if (predicate()) return
    await new Promise((done) => setTimeout(done, 10))
  }
  throw new Error('condition never became true')
}

test('a bare local GET gets a token: no fetch metadata is required', async () => {
  const state = await fx.createFixture()
  const service = createService({ homeDir: state.home })
  const handler = createArchiveHandler({ ctx: fx.contextOf(state), service, routePath: ROUTE_PATH })
  const server = await listen(handler)
  try {
    /* The regression baseline. This is what a request from outside a browser
     * looks like — no `sec-fetch-site`, no `origin` — and what the 0.3.0 page gate
     * turned into a 403 that made the whole panel unusable. */
    const plain = await request(server.url)
    assert.equal(plain.status, 200)
    const body = JSON.parse(plain.text)
    assert.equal(body.ok, true)
    assert.equal(typeof body.token, 'string')
    assert.equal(body.token.length > 0, true)
    assert.equal(body.route, ROUTE_PATH)

    /* DSH 0.3.0-rc.4's Desktop main process forwards its renderer's calls
     * through `forwardWebRequest`, which strips `origin` and `sec-fetch-site`
     * and injects the Desktop cookie: what reaches the route has neither
     * browser marker. The browser Web UI is served from the same authority and
     * sends matching `Origin` + `sec-fetch-site: same-origin`. */
    const desktopProxy = await request(server.url, { headers: { cookie: 'dsh-desktop-session=opaque' } })
    assert.equal(desktopProxy.status, 200, desktopProxy.text)
    const webPage = await request(server.url, {
      headers: { origin: new URL(server.url).origin, 'sec-fetch-site': 'same-origin' },
    })
    assert.equal(webPage.status, 200, webPage.text)
    const noMeta = await request(server.url, { headers: { 'sec-fetch-site': 'none' } })
    assert.equal(noMeta.status, 200)
    const notAPage = await request(server.url, { headers: { 'sec-fetch-mode': 'no-cors' } })
    assert.equal(notAPage.status, 200)

    /* A HEAD cannot carry a body, so it is not a way to learn a token. */
    const head = await request(server.url, { method: 'HEAD' })
    assert.equal(head.status, 200)
    assert.equal(head.text, '', 'a HEAD has no body to hand a token out in')
  } finally {
    await server.close()
    await fx.destroyFixture(state)
  }
})

test('every handshake mints its own token and all live tokens are accepted', async () => {
  const state = await fx.createFixture()
  try {
    await fx.addSession(state, 'session-a', { bytes: 32 })
    const service = createService({ homeDir: state.home })
    const tokens = createTokenStore()
    const handler = createArchiveHandler({ ctx: fx.contextOf(state), service, tokens, routePath: ROUTE_PATH })
    const server = await listen(handler)
    try {
      /* Two tabs each handshake once. A single rotating token would make them
       * refetch in a loop; a set of live tokens keeps both usable. */
      const first = await handshake(server.url)
      const second = await handshake(server.url)
      assert.notEqual(first, second)

      for (const token of [first, second]) {
        const listed = await postOp(server.url, token, { op: 'list' })
        assert.equal(listed.status, 200, listed.text)
        assert.equal(JSON.parse(listed.text).ok, true)
        assert.equal(Array.isArray(JSON.parse(listed.text).active), true)
      }
    } finally {
      await server.close()
    }
  } finally {
    await fx.destroyFixture(state)
  }
})

test('an expired token is refused with unauthorized and a fresh handshake recovers', async () => {
  const state = await fx.createFixture()
  try {
    await fx.addSession(state, 'session-a', { bytes: 32 })
    const service = createService({ homeDir: state.home })
    let clock = 1_000_000
    const tokens = createTokenStore({ ttlMs: 30_000, now: () => clock })
    const handler = createArchiveHandler({ ctx: fx.contextOf(state), service, tokens, routePath: ROUTE_PATH })
    const server = await listen(handler)
    try {
      const stale = await handshake(server.url)
      clock += 29_000
      const stillGood = await postOp(server.url, stale, { op: 'list' })
      assert.equal(stillGood.status, 200)

      clock += 2_000
      const expired = await postOp(server.url, stale, { op: 'list' })
      assert.equal(expired.status, 403)
      assert.equal(JSON.parse(expired.text).error, 'unauthorized')

      const fresh = await handshake(server.url)
      assert.notEqual(fresh, stale)
      const listed = await postOp(server.url, fresh, { op: 'list' })
      assert.equal(listed.status, 200)
    } finally {
      await server.close()
    }
  } finally {
    await fx.destroyFixture(state)
  }
})

test('the token store expires, prunes, and evicts in issue order', () => {
  let clock = 0
  const store = createTokenStore({ ttlMs: 1_000, now: () => clock, limit: 3 })
  assert.equal(store.ttlMs, 1_000)

  const a = store.issue()
  clock = 500
  const b = store.issue()
  assert.equal(store.accepts(a), true)
  assert.equal(store.accepts(b), true)
  assert.equal(store.accepts('not-a-token'), false)
  assert.equal(store.accepts(''), false)
  assert.equal(store.accepts(undefined), false)

  clock = 1_000
  assert.equal(store.accepts(a), false, 'expiry is exclusive of the boundary')
  assert.equal(store.accepts(b), true)
  assert.equal(store.size, 1, 'a refused token is dropped on the spot')

  /* The ceiling is a memory bound, oldest first. */
  clock = 1_100
  const c = store.issue()
  const d = store.issue()
  const e = store.issue()
  assert.equal(store.size, 3)
  assert.equal(store.accepts(b), false, 'the oldest live token was evicted')
  for (const token of [c, d, e]) assert.equal(store.accepts(token), true)

  assert.equal(DEFAULT_TOKEN_TTL_MS, 600_000)
})

test('a foreign http(s) origin is still refused, on both GET and POST', async () => {
  const state = await fx.createFixture()
  const service = createService({ homeDir: state.home })
  const handler = createArchiveHandler({ ctx: fx.contextOf(state), service, routePath: ROUTE_PATH })
  const server = await listen(handler)
  try {
    for (const origin of ['https://evil.test', 'http://evil.test']) {
      const read = await request(server.url, { headers: { origin } })
      assert.equal(read.status, 403)
      assert.equal(JSON.parse(read.text).error, 'cross-origin request rejected')
      assert.equal(read.text.includes('token'), false, 'no token in a refusal')
    }
    /* A page on this Host keeps working. A cross-scheme or opaque Origin is
     * refused even from loopback: rc.4's Desktop proxy sends no Origin, so no
     * legitimate caller needs `app:`, `dsh-app:` or `null` here. */
    const pageOrigin = new URL(server.url).origin
    const token = await handshake(server.url, { origin: pageOrigin })
    const sameHost = await postOp(server.url, token, { op: 'list' }, { origin: pageOrigin })
    assert.equal(sameHost.status, 200)
    for (const origin of ['app://dsh', 'dsh-app://app', 'null']) {
      const refused = await postOp(server.url, token, { op: 'list' }, { origin })
      assert.equal(refused.status, 403, `${origin} must be refused`)
      assert.equal(JSON.parse(refused.text).error, 'cross-origin request rejected')
      assert.equal(JSON.parse(refused.text).rule, 'origin-not-local')
      assert.equal(refused.text.includes(token), false, 'a refusal never echoes the token')
    }
  } finally {
    await server.close()
    await fx.destroyFixture(state)
  }
})

test('a refused request logs one warn per reason, with a request snapshot', async () => {
  const state = await fx.createFixture()
  const service = createService({ homeDir: state.home })
  const handler = createArchiveHandler({ ctx: fx.contextOf(state), service, routePath: ROUTE_PATH })
  const server = await listen(handler)
  try {
    /* Two bad tokens, two foreign origins: one line each, not one per retry. */
    await postOp(server.url, 'bogus-token', { op: 'list' })
    await postOp(server.url, 'bogus-token', { op: 'list' })
    await request(server.url, { headers: { origin: 'https://evil.test' } })
    await request(server.url, { headers: { origin: 'https://evil.test' } })
    await postOp(server.url, null, { op: 'list' })

    const tokenWarns = state.logs.filter(([, message]) => message.includes('stale route token'))
    const admissionWarns = state.logs.filter(([, message]) => message.includes('did not satisfy admission'))
    assert.equal(tokenWarns.length, 1, JSON.stringify(state.logs, null, 2))
    assert.equal(admissionWarns.length, 1, JSON.stringify(state.logs, null, 2))

    /* The snapshot is what makes the next outage readable without a debugger. */
    for (const [, message] of [...tokenWarns, ...admissionWarns]) {
      assert.match(message, /sec-fetch-site=/)
      assert.match(message, /origin=/)
      assert.match(message, /host=/)
      assert.match(message, /peer=127\.0\.0\.1/)
    }
    assert.match(admissionWarns[0][1], /origin-not-local/)
  } finally {
    await server.close()
    await fx.destroyFixture(state)
  }
})

test('the route rejects the wrong method and a non-JSON content type', async () => {
  const state = await fx.createFixture()
  const service = createService({ homeDir: state.home })
  const handler = createArchiveHandler({ ctx: fx.contextOf(state), service, routePath: ROUTE_PATH })
  const server = await listen(handler)
  try {
    const wrongMethod = await request(server.url, { method: 'PUT' })
    assert.equal(wrongMethod.status, 405)
    /* The content type is checked before the token, so a wrong type is 415 even
     * with no token at hand. */
    const wrongType = await request(server.url, {
      method: 'POST',
      headers: { 'content-type': 'text/plain' },
      body: '{}',
    })
    assert.equal(wrongType.status, 415)
  } finally {
    await server.close()
    await fx.destroyFixture(state)
  }
})

test('a thrown failure becomes a fixed code without paths or stack text', async () => {
  const state = await fx.createFixture()
  const exploding = {
    normalizeIds: () => [],
    async listSessions() {
      throw new Error('ENOENT: open D:\\secret\\sessions\\session-a\\session.v4.jsonl.zstd')
    },
  }
  const handler = createArchiveHandler({ ctx: fx.contextOf(state), service: exploding, routePath: ROUTE_PATH })
  const server = await listen(handler)
  try {
    const token = await handshake(server.url)
    const response = await postOp(server.url, token, { op: 'list' })
    assert.equal(response.status, 500)
    assert.equal(JSON.parse(response.text).error, 'internal-error')
    assert.equal(response.text.includes('secret'), false)
    assert.equal(state.logs.some(([, message]) => message.includes('secret')), true)
  } finally {
    await server.close()
    await fx.destroyFixture(state)
  }
})

test('an event-stream request receives the stream headers, a ready frame, and published frames', async () => {
  const state = await fx.createFixture()
  const ctx = fx.contextOf(state)
  const service = createService({ homeDir: state.home })
  const hub = createRealtimeHub({ logger: ctx.logger, heartbeatMs: 60_000, debounceMs: 5 })
  const handler = createArchiveHandler({ ctx, service, routePath: ROUTE_PATH, hub })
  const server = await listen(handler)
  let stream
  try {
    /* The stream and the token share one admission rule: `admits()` alone. */
    stream = await openStream(server.url, { accept: 'text/event-stream' })
    assert.equal(stream.res.statusCode, 200)
    assert.match(stream.res.headers['content-type'], /^text\/event-stream/)
    assert.equal(stream.res.headers['cache-control'], 'no-store')

    await stream.waitFor('retry: 2000')
    await stream.waitFor('data: {"type":"ready"}')
    assert.equal(hub.size, 1)

    hub.publish('changed')
    await stream.waitFor('data: {"type":"changed"}')

    stream.res.destroy()
    await waitUntil(() => hub.size === 0)
  } finally {
    try {
      stream?.res.destroy()
    } catch {
      /* the stream may already be gone */
    }
    hub.close()
    await server.close()
    await fx.destroyFixture(state)
  }
})

test('an event-stream request without a hub is refused with a short code', async () => {
  const state = await fx.createFixture()
  const service = createService({ homeDir: state.home })
  const handler = createArchiveHandler({ ctx: fx.contextOf(state), service, routePath: ROUTE_PATH })
  const server = await listen(handler)
  try {
    const response = await request(server.url, { headers: { accept: 'text/event-stream' } })
    assert.equal(response.status, 503)
    assert.equal(JSON.parse(response.text).error, 'realtime-unavailable')
  } finally {
    await server.close()
    await fx.destroyFixture(state)
  }
})

test('a query-marked stream is served even when accept is missing', async () => {
  const state = await fx.createFixture()
  const service = createService({ homeDir: state.home })
  const tokens = createTokenStore()
  /* A hub that answers and ends, so the request settles: what matters here is
   * that the stream branch was taken at all. */
  const hub = {
    hits: 0,
    subscribe(res) {
      this.hits += 1
      res.writeHead(200, { 'content-type': 'text/event-stream; charset=utf-8' })
      res.end('retry: 2000\n\n')
    },
  }
  const handler = createArchiveHandler({ ctx: fx.contextOf(state), service, tokens, routePath: ROUTE_PATH, hub })
  const server = await listen(handler)
  try {
    /* No `accept` anywhere: 0.3.1 would have answered the handshake and the
     * `EventSource` would have given up for good. */
    const response = await request(`${server.url}?stream=1`)
    assert.equal(response.status, 200)
    assert.match(response.headers['content-type'], /^text\/event-stream/u)
    assert.equal(hub.hits, 1)
    assert.equal(tokens.size, 0, 'a stream is not a handshake and mints no token')
  } finally {
    await server.close()
    await fx.destroyFixture(state)
  }
})

test('a plain GET with no accept still hands out exactly one token', async () => {
  const state = await fx.createFixture()
  const service = createService({ homeDir: state.home })
  const tokens = createTokenStore()
  const handler = createArchiveHandler({ ctx: fx.contextOf(state), service, tokens, routePath: ROUTE_PATH })
  const server = await listen(handler)
  try {
    const first = await request(server.url)
    assert.equal(first.status, 200)
    assert.equal(tokens.size, 1)
    const second = await request(server.url)
    assert.equal(second.status, 200)
    assert.equal(tokens.size, 2)
    for (const response of [first, second]) {
      const body = JSON.parse(response.text)
      assert.equal(body.ok, true)
      assert.equal(typeof body.token, 'string')
      assert.equal(body.route, ROUTE_PATH)
    }
  } finally {
    await server.close()
    await fx.destroyFixture(state)
  }
})

test('HEAD with stream=1 is not a stream', async () => {
  const state = await fx.createFixture()
  const service = createService({ homeDir: state.home })
  const hub = {
    hits: 0,
    subscribe() {
      this.hits += 1
    },
  }
  const handler = createArchiveHandler({ ctx: fx.contextOf(state), service, routePath: ROUTE_PATH, hub })
  const server = await listen(handler)
  try {
    /* A HEAD has no body to stream into: reaching the hub would leave a stream
     * attached to a response that is supposed to end. */
    const response = await request(`${server.url}?stream=1`, { method: 'HEAD' })
    assert.equal(response.status, 200)
    assert.match(response.headers['content-type'], /^application\/json/u)
    assert.equal(hub.hits, 0)
    assert.equal(response.text, '')
  } finally {
    await server.close()
    await fx.destroyFixture(state)
  }
})

test('a successful write publishes one change and a failed one publishes none', async () => {
  const state = await fx.createFixture()
  try {
    await fx.addSession(state, 'session-a', { bytes: 32 })
    const published = []
    const hub = {
      subscribe: () => () => {},
      publish(type) {
        published.push(type)
      },
    }
    const service = createService({ homeDir: state.home })
    const handler = createArchiveHandler({
      ctx: fx.contextOf(state),
      service,
      routePath: ROUTE_PATH,
      hub,
    })
    const server = await listen(handler)
    try {
      const token = await handshake(server.url)
      const archived = await postOp(server.url, token, { op: 'archive', ids: ['session-a'] })
      assert.equal(archived.status, 200)
      assert.equal(JSON.parse(archived.text).ok, true)
      assert.deepEqual(published, ['changed'])

      const rejected = await postOp(server.url, token, { op: 'archive', ids: [] })
      assert.equal(rejected.status, 400)
      assert.equal(JSON.parse(rejected.text).ok, false)
      /* The vocabulary's own code, so the page can explain it instead of showing a
       * sentence it does not own. */
      assert.equal(JSON.parse(rejected.text).error, 'invalid-id')
      assert.deepEqual(published, ['changed'])
    } finally {
      await server.close()
    }
  } finally {
    await fx.destroyFixture(state)
  }
})

test('a trusted authority admits the handshake while a foreign origin still does not', async () => {
  const state = await fx.createFixture()
  const service = createService({ homeDir: state.home })
  const handler = createArchiveHandler({
    ctx: fx.contextOf(state),
    service,
    routePath: ROUTE_PATH,
    allowed: () => ({ bindHost: undefined, protocol: 'http:', trustedHosts: ['app.example'] }),
  })
  const server = await listen(handler)
  try {
    /* A same-machine reverse proxy forwards the page's own `Host`: loopback peer,
     * declared authority, so the page works where 0.3.1 refused it. */
    const proxied = await request(server.url, { headers: { host: 'app.example' } })
    assert.equal(proxied.status, 200, proxied.text)
    assert.equal(typeof JSON.parse(proxied.text).token, 'string')

    /* The Origin rule is untouched: another document on that authority may not
     * read this route's body. */
    const foreign = await request(server.url, { headers: { host: 'app.example', origin: 'https://evil.example' } })
    assert.equal(foreign.status, 403)
    assert.equal(JSON.parse(foreign.text).error, 'cross-origin request rejected')
    assert.equal(JSON.parse(foreign.text).rule, 'origin-not-local')
  } finally {
    await server.close()
    await fx.destroyFixture(state)
  }
})

test('a null origin is refused even on a loopback Host; an absent origin is admitted', async () => {
  const state = await fx.createFixture()
  const service = createService({ homeDir: state.home })
  const handler = createArchiveHandler({
    ctx: fx.contextOf(state),
    service,
    routePath: ROUTE_PATH,
    allowed: () => ({ bindHost: undefined, protocol: 'http:', trustedHosts: ['app.example'] }),
  })
  const server = await listen(handler)
  try {
    /* A sandboxed frame reports `null`. On a declared authority that is some
     * foreign document, and it must not read this route's body. */
    const proxied = await request(server.url, { headers: { host: 'app.example', origin: 'null' } })
    assert.equal(proxied.status, 403)
    assert.equal(JSON.parse(proxied.text).rule, 'origin-not-local')
    assert.equal(JSON.parse(proxied.text).token, undefined)

    /* rc.4's Desktop shell does not send `Origin: null`: its main process
     * proxies the call without an Origin. A sandboxed frame still reports null,
     * and that is not this authority. */
    const shell = await request(server.url, { headers: { host: '127.0.0.1:3080', origin: 'null' } })
    assert.equal(shell.status, 403)
    assert.equal(JSON.parse(shell.text).rule, 'origin-not-local')
    assert.equal(JSON.parse(shell.text).token, undefined)

    /* The proxy-shaped request (no Origin) is still admitted on loopback. */
    const proxy = await request(server.url, { headers: { host: '127.0.0.1:3080' } })
    assert.equal(proxy.status, 200, proxy.text)
    assert.equal(typeof JSON.parse(proxy.text).token, 'string')
  } finally {
    await server.close()
    await fx.destroyFixture(state)
  }
})

test('the bind address is admitted on any port without a trusted-host entry', async () => {
  const state = await fx.createFixture()
  const service = createService({ homeDir: state.home })
  const handler = createArchiveHandler({
    ctx: fx.contextOf(state),
    service,
    routePath: ROUTE_PATH,
    allowed: () => ({ bindHost: '192.0.2.5', protocol: 'http:', trustedHosts: [] }),
  })
  const server = await listen(handler)
  try {
    const bound = await request(server.url, { headers: { host: '192.0.2.5:3080' } })
    assert.equal(bound.status, 200, bound.text)
    assert.equal(typeof JSON.parse(bound.text).token, 'string')

    /* The bind address is one authority, not "any address on this network". */
    const neighbour = await request(server.url, { headers: { host: '192.0.2.6:3080' } })
    assert.equal(neighbour.status, 403)
    assert.equal(JSON.parse(neighbour.text).rule, 'host-not-local')
  } finally {
    await server.close()
    await fx.destroyFixture(state)
  }
})

test('an https trusted entry with the default port matches a port-less Host', () => {
  const req = { socket: { remoteAddress: '127.0.0.1' }, headers: { host: 'app.example' } }
  /* Under https, `:443` is the default port and `app.example:443` names the same
   * authority as a port-less Host. */
  assert.equal(admits(req, { bindHost: undefined, protocol: 'https:', trustedHosts: ['app.example:443'] }), true)

  /* Under plain http the same entry names port 443 explicitly, so a port-less
   * Host is a different authority. This is the whole reason the protocol is part
   * of the authority set. */
  const plain = { bindHost: undefined, protocol: 'http:', trustedHosts: ['app.example:443'] }
  assert.equal(admits(req, plain), false)
  assert.equal(admissionFailure(req, plain), 'host-not-local')

  /* Written on both sides it matches again, which is the exact-port grant. */
  assert.equal(admits({ ...req, headers: { host: 'app.example:443' } }, plain), true)
})

test('an IPv6 bind address is admitted through the bracketed Host', () => {
  const req = (host) => ({ socket: { remoteAddress: '127.0.0.1' }, headers: { host } })
  const allowed = { bindHost: 'fd00::5', protocol: 'http:', trustedHosts: [] }
  assert.equal(admits(req('[fd00::5]:3080'), allowed), true)
  assert.equal(admits(req('[fd00::6]:3080'), allowed), false)
  /* A zone id selects an interface and is never part of the address text. */
  assert.equal(admits(req('[fd00::5]:3080'), { bindHost: 'fd00::5%eth0', protocol: 'http:', trustedHosts: [] }), true)
})

test('a refusal body names the failing rule without changing the error code', async () => {
  const state = await fx.createFixture()
  const service = createService({ homeDir: state.home })
  const handler = createArchiveHandler({ ctx: fx.contextOf(state), service, routePath: ROUTE_PATH })
  const res = {
    status: 0,
    text: '',
    writeHead(status) {
      this.status = status
      return this
    },
    end(body) {
      this.text = String(body ?? '')
    },
  }
  try {
    /* A synthetic peer: a real socket in this test would always be loopback. */
    await handler(
      { method: 'GET', url: ROUTE_PATH, headers: { host: '127.0.0.1:3080' }, socket: { remoteAddress: '192.0.2.9' } },
      res,
    )
    assert.equal(res.status, 403)
    const body = JSON.parse(res.text)
    /* Old pages map on `error`; the rule is additive. */
    assert.equal(body.error, 'cross-origin request rejected')
    assert.equal(body.rule, 'peer-not-loopback')
    assert.equal(body.token, undefined)
  } finally {
    await fx.destroyFixture(state)
  }
})

test('admits requires a loopback peer and a local Host', () => {
  assert.equal(admits({ socket: { remoteAddress: '192.0.2.9' }, headers: { host: '127.0.0.1:1', origin: 'null' } }), false)
  /* A spoofed local Host header cannot make a remote peer local. */
  assert.equal(admits({ socket: { remoteAddress: '192.0.2.9' }, headers: { host: '127.0.0.1:1' } }), false)
  /* A plain local request (no Origin) is the Desktop proxy / non-browser shape. */
  assert.equal(admits({ socket: { remoteAddress: '127.0.0.1' }, headers: { host: '127.0.0.1:1' } }), true)
  assert.equal(admits({ socket: { remoteAddress: '127.0.0.1' }, headers: { host: '127.0.0.1:1', origin: 'http://127.0.0.1:1' } }), true)
  /* rc.4's Host fence refuses opaque and non-http(s) origins; this mirror does too. */
  for (const origin of ['null', 'app://dsh', 'dsh-app://app', 'file:///tmp/page.html']) {
    assert.equal(admits({ socket: { remoteAddress: '127.0.0.1' }, headers: { host: '127.0.0.1:1', origin } }), false, origin)
  }
  /* A browser cross-site marker is refused even when the Origin text matches. */
  assert.equal(admits({
    socket: { remoteAddress: '127.0.0.1' },
    headers: { host: '127.0.0.1:1', origin: 'http://127.0.0.1:1', 'sec-fetch-site': 'cross-site' },
  }), false)
  assert.equal(admissionFailure({
    socket: { remoteAddress: '127.0.0.1' },
    headers: { host: '127.0.0.1:1', origin: 'http://127.0.0.1:1', 'sec-fetch-site': 'cross-site' },
  }), 'cross-site')
  assert.equal(admits({ socket: { remoteAddress: '127.0.0.1' }, headers: { host: 'evil.test' } }), false)
  assert.equal(admits({ socket: { remoteAddress: '::1' }, headers: { host: '[::1]:3000', origin: 'http://[::1]:3000' } }), true)
  assert.equal(admits({ socket: { remoteAddress: '127.0.0.1' }, headers: { host: 'localhost:3000', origin: 'https://evil.test' } }), false)
})

test('the admission diagnostic agrees with admits on every shape', () => {
  const peers = ['127.0.0.1', '::1', '::ffff:127.0.0.1', '192.0.2.9', undefined]
  const hosts = ['127.0.0.1:8080', '192.0.2.5:3080', '[::1]:2', 'app.example', undefined]
  const originList = [undefined, '', 'null', 'app://dsh', 'dsh-app://app', 'http://127.0.0.1:8080', 'https://evil.test', 'nonsense', 'app://other']
  const siteList = [undefined, 'same-origin', 'cross-site']
  /* The authority set is a second dimension: the decision and the mirror must keep
   * agreeing once the route answers for more than a loopback name. */
  const allowedList = [
    DEFAULT_ALLOWED,
    { bindHost: '192.0.2.5', protocol: 'http:', trustedHosts: [] },
    { bindHost: undefined, protocol: 'http:', trustedHosts: ['app.example'] },
    { bindHost: '192.0.2.5', protocol: 'https:', trustedHosts: ['app.example:443'] },
  ]
  let checked = 0
  let admitted = 0
  for (const remoteAddress of peers) {
    for (const host of hosts) {
      for (const origin of originList) {
        for (const site of siteList) {
          for (const allowed of allowedList) {
            const req = {
              socket: { remoteAddress },
              headers: { host, origin, ...(site === undefined ? {} : { 'sec-fetch-site': site }) },
            }
            const verdict = admits(req, allowed)
            const reason = admissionFailure(req, allowed)
            assert.equal(verdict, reason === null, JSON.stringify({ remoteAddress, host, origin, site, allowed, reason }))
            if (verdict) admitted += 1
            checked += 1
          }
        }
      }
    }
  }
  assert.equal(checked, peers.length * hosts.length * originList.length * siteList.length * allowedList.length)
  /* A matrix where nothing is ever admitted would agree trivially. */
  assert.equal(admitted > 0, true)
})

test('the request snapshot names the headers a refusal turns on', () => {
  const line = requestSnapshot({
    socket: { remoteAddress: '127.0.0.1' },
    headers: { 'sec-fetch-site': 'cross-site', origin: 'app://dsh', host: '127.0.0.1:1' },
  })
  assert.match(line, /sec-fetch-site=cross-site/)
  assert.match(line, /origin=app:\/\/dsh/)
  assert.match(line, /host=127\.0\.0\.1:1/)
  assert.match(line, /peer=127\.0\.0\.1/)
  /* An absent header reads as `-`, never as the string "undefined". */
  assert.match(requestSnapshot({ socket: {}, headers: {} }), /origin=- referer=-/)
})

test('the delete operation forwards force only as a literal true', async () => {
  const state = await fx.createFixture()
  const calls = []
  const service = {
    normalizeIds: (ids) => (Array.isArray(ids) ? ids : []),
    async deleteMany(_ctx, ids, options) {
      calls.push({ ids, options })
      return { ok: true, deleted: [], deferred: [], failed: [], partial: [] }
    },
  }
  const handler = createArchiveHandler({ ctx: fx.contextOf(state), service, routePath: ROUTE_PATH })
  const server = await listen(handler)
  try {
    const token = await handshake(server.url)
    assert.equal((await postOp(server.url, token, { op: 'delete', ids: ['session-a'], force: true })).status, 200)
    assert.equal((await postOp(server.url, token, { op: 'delete', ids: ['session-a'], force: 'yes' })).status, 200)
    assert.equal((await postOp(server.url, token, { op: 'delete', ids: ['session-a'] })).status, 200)
    /* A truthy string is not a capability: only the literal boolean forces a delete. */
    assert.deepEqual(calls.map((call) => call.options.force), [true, false, false])
    assert.deepEqual(calls[0].options, { dryRun: false, cascade: false, force: true })
  } finally {
    await server.close()
    await fx.destroyFixture(state)
  }
})

test('the 64 KiB body cap returns a JSON 413 and leaves the route usable', async () => {
  const state = await fx.createFixture()
  const service = createService({ homeDir: state.home })
  const handler = createArchiveHandler({ ctx: fx.contextOf(state), service, routePath: ROUTE_PATH })
  const server = await listen(handler)
  try {
    const token = await handshake(server.url)

    /* Exactly at the cap is still accepted: the limit is "larger than". */
    const empty = JSON.stringify({ op: 'list', pad: '' })
    const atCap = JSON.stringify({ op: 'list', pad: 'x'.repeat(64 * 1024 - Buffer.byteLength(empty)) })
    assert.equal(Buffer.byteLength(atCap), 64 * 1024)
    const accepted = await postOp(server.url, token, JSON.parse(atCap))
    assert.equal(accepted.status, 200, accepted.text)

    /* One byte over must be answered with 413 JSON, not ECONNRESET. */
    const over = JSON.stringify({ op: 'list', pad: 'x'.repeat(64 * 1024 + 1 - Buffer.byteLength(empty)) })
    assert.equal(Buffer.byteLength(over), 64 * 1024 + 1)
    const refused = await request(server.url, {
      method: 'POST',
      headers: { 'content-type': 'application/json', [TOKEN_HEADER]: token },
      body: over,
    })
    assert.equal(refused.status, 413, refused.text)
    assert.equal(JSON.parse(refused.text).ok, false)
    assert.equal(JSON.parse(refused.text).error, 'request-too-large')

    /* The failed oversized request must not poison the next call (a fresh
     * socket may be used, but the handler's token store and service stay live). */
    const again = await postOp(server.url, token, { op: 'list' })
    assert.equal(again.status, 200, again.text)
    assert.equal(JSON.parse(again.text).ok, true)
  } finally {
    await server.close()
    await fx.destroyFixture(state)
  }
})

test('malformed and non-object JSON bodies are refused with 400 and a short code', async () => {
  const state = await fx.createFixture()
  const service = createService({ homeDir: state.home })
  const handler = createArchiveHandler({ ctx: fx.contextOf(state), service, routePath: ROUTE_PATH })
  const server = await listen(handler)
  try {
    const token = await handshake(server.url)
    for (const body of ['{not json', '[]', '"text"', 'null']) {
      const response = await request(server.url, {
        method: 'POST',
        headers: { 'content-type': 'application/json', [TOKEN_HEADER]: token },
        body,
      })
      assert.equal(response.status, 400, `${body}: ${response.text}`)
      assert.equal(JSON.parse(response.text).error, 'invalid request body')
      assert.equal(response.text.includes('secret'), false)
    }
    /* An empty body is an empty operation object; dispatch's shared id gate
     * refuses it with the vocabulary's own `invalid-id` code. */
    const empty = await request(server.url, {
      method: 'POST',
      headers: { 'content-type': 'application/json', [TOKEN_HEADER]: token },
      body: '',
    })
    assert.equal(empty.status, 400)
    assert.equal(JSON.parse(empty.text).error, 'invalid-id')
  } finally {
    await server.close()
    await fx.destroyFixture(state)
  }
})
