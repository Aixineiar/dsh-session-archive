/**
 * Generated browser transport -> real loopback HTTP -> real archive handler
 * (D2-#1 / ST-08 integration).
 *
 * The actual `client.js` produced by the build is evaluated in a VM. Its
 * internal transport functions are exposed to this test only by rewriting the
 * factory's return object **in memory**; the generated file and client source
 * are not modified. Every request then goes through Node's real fetch and a
 * real HTTP server running createArchiveHandler.
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import { createServer } from 'node:http'
import vm from 'node:vm'

import { createArchiveHandler, createTokenStore } from '../lib/route.js'
import { ERROR_CODES, ERROR_REASONS, ROUTE_PATH, ADMISSION_REASONS, ADMISSION_RULES } from '../lib/protocol.js'
import { createService } from '../lib/archive-service.js'
import dictionaries from '../src/client/dictionaries.js'
import * as fx from './helpers.js'

const clientSource = await readFile(new URL('../client.js', import.meta.url), 'utf8')
const zh = dictionaries.zh

/** Translate one dictionary key the way the page does. */
function zhReader(key, params) {
  const template = zh[key] === undefined ? key : zh[key]
  return template.replace(/\{(\w+)\}/g, (match, name) => (params?.[name] === undefined ? match : String(params[name])))
}

/** Put the generated bundle in a VM and expose its real transport closures. */
function loadTransport(fetchImpl, baseURI) {
  const registrations = []
  const instrumented = (() => {
    const pattern = /\nreturn \{\n  inject: \['slots', 'locale', 'contextMenus'\],\n  apply,\n\}/
    const match = pattern.exec(clientSource)
    assert.notEqual(match, null, 'generated client return block not found')
    const at = match.index
    const replacement = '\nreturn {\n  inject: [\'slots\', \'locale\', \'contextMenus\'],\n  apply,\n'
      + '  __transport: { callApi, fetchToken, postJson, reasonText, failureText, REASONS, ADMISSION_RULES, API_URL, TOKEN_HEADER, PLUGIN_ID, CHUNK },\n}'
    return clientSource.slice(0, at) + replacement + clientSource.slice(at + match[0].length)
  })()
  const sandbox = {
    console,
    URL,
    setTimeout,
    clearTimeout,
    fetch: fetchImpl,
    window: {
      __ModuleLoader__: { load: (registration) => registrations.push(registration) },
      location: { href: baseURI },
      addEventListener: () => {},
      removeEventListener: () => {},
    },
    document: {
      baseURI,
      currentScript: null,
      addEventListener: () => {},
      removeEventListener: () => {},
    },
  }
  vm.createContext(sandbox)
  new vm.Script(instrumented, { filename: 'client.js' }).runInContext(sandbox)
  assert.equal(registrations.length, 1)
  const exports = registrations[0].factory((name) => {
    if (name === 'react') return { createElement: () => null, Fragment: null }
    throw new Error(`unexpected require('${name}')`)
  })
  assert.equal(typeof exports.__transport.callApi, 'function')
  return exports.__transport
}

/** Serve one real handler on an ephemeral loopback port. */
function listen(handler) {
  return new Promise((resolve) => {
    const server = createServer(handler)
    server.listen(0, '127.0.0.1', () => {
      const { port } = server.address()
      const origin = `http://127.0.0.1:${port}`
      resolve({
        origin,
        route: `${origin}${ROUTE_PATH}`,
        close: () => new Promise((done) => {
          server.closeAllConnections?.()
          server.close(done)
        }),
      })
    })
  })
}

test('generated client transport lists and archives through a real HTTP handler', async () => {
  const state = await fx.createFixture()
  const service = createService({ homeDir: state.home })
  const handler = createArchiveHandler({ ctx: fx.contextOf(state), service, routePath: ROUTE_PATH })
  const server = await listen(handler)
  try {
    fx.addWorkspace(state, 'W1', ['session-a'])
    await fx.addSession(state, 'session-a', { bytes: 32 })
    const transport = loadTransport(fetch, `${server.origin}/`)

    const listed = await transport.callApi({ op: 'list' })
    assert.equal(listed.ok, true)
    assert.equal(listed.active.some((row) => row.id === 'session-a'), true, JSON.stringify(listed.active))

    const archived = await transport.callApi({ op: 'archive', ids: ['session-a'] })
    assert.equal(archived.ok, true)
    assert.equal(state.archived.has('session-a'), true, 'the real write reached the handler')
    assert.equal(state.archiveCalls.includes('session-a'), true)

    /* A real handler refusal with a vocabulary code reaches the page and is
     * explained by the generated bundle's own failureText. */
    let failure
    try {
      await transport.callApi({ op: 'not-an-operation' })
    } catch (error) {
      failure = error
    }
    assert.notEqual(failure, undefined)
    assert.equal(failure.code, 'invalid-id')
    assert.equal(failure.status, 400)
    assert.equal(transport.failureText(zhReader, failure), zh[ERROR_REASONS['invalid-id']])
  } finally {
    await server.close()
    await fx.destroyFixture(state)
  }
})

test('generated client transport recovers an expired real route token once', async () => {
  const state = await fx.createFixture()
  let clock = 1_000_000
  const tokens = createTokenStore({ ttlMs: 1_000, now: () => clock })
  const service = createService({ homeDir: state.home })
  const handler = createArchiveHandler({ ctx: fx.contextOf(state), service, routePath: ROUTE_PATH, tokens })
  const server = await listen(handler)
  try {
    fx.addWorkspace(state, 'W1', ['session-a'])
    await fx.addSession(state, 'session-a', { bytes: 8 })
    const transport = loadTransport(fetch, `${server.origin}/`)

    const first = await transport.callApi({ op: 'list' })
    assert.equal(first.ok, true)
    const firstToken = (await (await fetch(server.route)).json()).token
    assert.notEqual(firstToken, undefined)

    /* Expire the token the page holds. The transport must get `unauthorized`,
     * mint a new real token, and retry the POST exactly once successfully. */
    clock += 2_000
    const healed = await transport.callApi({ op: 'list' })
    assert.equal(healed.ok, true)
    assert.equal(healed.active.some((row) => row.id === 'session-a'), true)

    /* The old token is dead at the handler; the new one is live. */
    const stale = await fetch(server.route, {
      method: 'POST',
      headers: { 'content-type': 'application/json', [transport.TOKEN_HEADER]: firstToken },
      body: JSON.stringify({ op: 'list' }),
    })
    assert.equal(stale.status, 403)
    assert.equal((await stale.json()).error, 'unauthorized')
  } finally {
    await server.close()
    await fx.destroyFixture(state)
  }
})

test('generated client transport surfaces a persistent unauthorized after one retry', async () => {
  const state = await fx.createFixture()
  let issued = 0
  let accepted = 0
  const tokens = {
    issue() {
      issued += 1
      return `never-valid-${issued}`
    },
    accepts() {
      accepted += 1
      return false
    },
  }
  const service = createService({ homeDir: state.home })
  const handler = createArchiveHandler({ ctx: fx.contextOf(state), service, routePath: ROUTE_PATH, tokens })
  const server = await listen(handler)
  try {
    const transport = loadTransport(fetch, `${server.origin}/`)
    let failure
    try {
      await transport.callApi({ op: 'list' })
    } catch (error) {
      failure = error
    }
    assert.notEqual(failure, undefined)
    assert.equal(failure.code, 'unauthorized')
    assert.equal(failure.status, 403)
    assert.equal(issued, 2, 'one token from the first handshake and one from the single retry')
    assert.equal(accepted, 2)
    assert.equal(transport.failureText(zhReader, failure), zh[ERROR_REASONS.unauthorized])
  } finally {
    await server.close()
    await fx.destroyFixture(state)
  }
})

test('generated client transport surfaces the real 413 request-too-large refusal', async () => {
  const state = await fx.createFixture()
  const service = createService({ homeDir: state.home })
  const handler = createArchiveHandler({ ctx: fx.contextOf(state), service, routePath: ROUTE_PATH })
  const server = await listen(handler)
  try {
    const transport = loadTransport(fetch, `${server.origin}/`)
    let failure
    try {
      await transport.callApi({ op: 'list', pad: 'x'.repeat(70 * 1024) })
    } catch (error) {
      failure = error
    }
    assert.notEqual(failure, undefined)
    assert.equal(failure.code, 'request-too-large')
    assert.equal(failure.status, 413)
    assert.equal(transport.failureText(zhReader, failure), zh[ERROR_REASONS['request-too-large']])

    /* The failed oversized call did not wedge the transport or the route. */
    const after = await transport.callApi({ op: 'list' })
    assert.equal(after.ok, true)
  } finally {
    await server.close()
    await fx.destroyFixture(state)
  }
})

test('the generated bundle maps every server error/detail code and admission rule', () => {
  const transport = loadTransport(async () => { throw new Error('not used') }, 'http://127.0.0.1:9/')
  for (const code of ERROR_CODES) {
    const expected = zh[ERROR_REASONS[code]]
    assert.equal(typeof expected, 'string', `missing dictionary key for ${code}`)
    const fromCode = transport.reasonText(zhReader, code, undefined, {})
    assert.equal(fromCode, expected, `reasonText(code) for ${code}`)
    /* The same vocabulary applies when the code arrives as the secondary detail. */
    const fromDetail = transport.reasonText(zhReader, 'unknown top-level code', code, {})
    assert.equal(fromDetail, expected, `reasonText(detail) for ${code}`)
    const error = Object.assign(new Error(code), { code, status: 400 })
    assert.equal(
      transport.failureText(zhReader, error),
      zhReader(ERROR_REASONS[code], { status: '400' }),
      `failureText for ${code}`,
    )
  }
  for (const rule of ADMISSION_RULES) {
    const expected = zh[ADMISSION_REASONS[rule]]
    assert.equal(typeof expected, 'string', `missing dictionary key for admission rule ${rule}`)
    assert.equal(
      transport.reasonText(zhReader, 'cross-origin request rejected', rule, {}),
      expected,
      `admission reason for ${rule}`,
    )
    const error = Object.assign(new Error('cross-origin request rejected'), {
      code: 'cross-origin request rejected',
      detail: rule,
      status: 403,
    })
    assert.equal(transport.failureText(zhReader, error), expected, `failureText admission ${rule}`)
  }
  /* An entirely unknown code still degrades to the translated unknown sentence. */
  assert.equal(transport.reasonText(zhReader, 'not-in-the-vocabulary', undefined, {}), zh.reasonUnknown)
})
