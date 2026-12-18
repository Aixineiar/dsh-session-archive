import test from 'node:test'
import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import { createServer } from 'node:http'

import { createArchiveHandler, ROUTE_PATH, TOKEN_HEADER } from '../lib/route.js'
import { createRealtimeHub } from '../lib/realtime.js'
import { createService } from '../lib/archive-service.js'
import * as fx from './helpers.js'

/* These cases use the runtime's own `fetch` and a real loopback socket instead of
 * a stubbed route: the page runs on `fetch`, so the handshake, the JSON bodies and
 * the event stream are exercised through the same HTTP stack the browser half
 * uses. A stub can be wrong in the same way the client is; a socket cannot. */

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

const clientSource = await readFile(new URL('../client.js', import.meta.url), 'utf8')

test('the shipped page and the Host route agree on one path', () => {
  const id = /const PLUGIN_ID = '([^']+)'/.exec(clientSource)?.[1]
  assert.equal(typeof id, 'string')
  /* The page builds its URL as `/<PLUGIN_ID>/api`; the route is registered by
   * literal. A rename on either side would otherwise be a 404 nobody tests. */
  assert.equal('/' + id + '/api', ROUTE_PATH)
})

test('a plain fetch with no request headers gets a token and can list', async () => {
  const state = await fx.createFixture()
  try {
    fx.addWorkspace(state, 'W1', ['session-a'])
    await fx.addSession(state, 'session-a', { bytes: 32, live: true })
    const service = createService({ homeDir: state.home })
    const handler = createArchiveHandler({ ctx: fx.contextOf(state), service, routePath: ROUTE_PATH })
    const server = await listen(handler)
    try {
      /* `fetch` sends no `sec-fetch-*` and no `origin` for this request — the
       * exact shape the 0.3.0 page gate refused. */
      const handshake = await fetch(server.url, { cache: 'no-store' })
      assert.equal(handshake.status, 200)
      const issued = await handshake.json()
      assert.equal(issued.ok, true)
      assert.equal(issued.route, ROUTE_PATH)

      const listed = await fetch(server.url, {
        method: 'POST',
        headers: { 'content-type': 'application/json', [TOKEN_HEADER]: issued.token },
        body: JSON.stringify({ op: 'list' }),
      })
      assert.equal(listed.status, 200)
      const payload = await listed.json()
      assert.equal(payload.ok, true)
      assert.equal(payload.active.length, 1)
      assert.equal(payload.active[0].id, 'session-a')

      /* A second document (another tab) handshakes on its own token. */
      const second = await (await fetch(server.url)).json()
      assert.notEqual(second.token, issued.token)
      const secondList = await fetch(server.url, {
        method: 'POST',
        headers: { 'content-type': 'application/json', [TOKEN_HEADER]: second.token },
        body: JSON.stringify({ op: 'list' }),
      })
      assert.equal(secondList.status, 200)

      /* No token at all is still refused, and the refusal is readable. */
      const anonymous = await fetch(server.url, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ op: 'list' }),
      })
      assert.equal(anonymous.status, 403)
      assert.equal((await anonymous.json()).error, 'unauthorized')
    } finally {
      await server.close()
    }
  } finally {
    await fx.destroyFixture(state)
  }
})

test('the event stream reaches a real fetch reader', async () => {
  const state = await fx.createFixture()
  const ctx = fx.contextOf(state)
  const hub = createRealtimeHub({ logger: ctx.logger, heartbeatMs: 60_000, debounceMs: 5 })
  const handler = createArchiveHandler({
    ctx,
    service: createService({ homeDir: state.home }),
    routePath: ROUTE_PATH,
    hub,
  })
  const server = await listen(handler)
  const controller = new AbortController()
  try {
    const response = await fetch(server.url, {
      headers: { accept: 'text/event-stream' },
      signal: controller.signal,
    })
    assert.equal(response.status, 200)
    assert.match(response.headers.get('content-type') ?? '', /^text\/event-stream/)
    const reader = response.body.getReader()
    const decoder = new TextDecoder()
    let seen = ''
    while (seen.includes('data: {"type":"ready"}') === false) {
      const { value, done } = await reader.read()
      if (done) break
      seen += decoder.decode(value, { stream: true })
    }
    assert.match(seen, /retry: 2000/)
    assert.match(seen, /data: \{"type":"ready"\}/)
    controller.abort()
  } finally {
    try {
      controller.abort()
    } catch {
      /* already aborted */
    }
    hub.close()
    await server.close()
    await fx.destroyFixture(state)
  }
})
