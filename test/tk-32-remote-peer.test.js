// TK-32 (absorb A5): the remote-peer opt-in relaxes the loopback-peer check alone,
// and only on a deployment that declares a non-loopback authority. Host/Origin/
// token rules are unchanged; the default behaviour is byte-for-byte the old one.
import test from 'node:test'
import assert from 'node:assert/strict'

import { admits, admissionFailure, ROUTE_PATH } from '../lib/route.js'
import { apply, Config } from '../index.js'
import * as fx from './helpers.js'

function req(remote, host, origin) {
  return { socket: { remoteAddress: remote }, headers: { host, ...(origin === undefined ? {} : { origin }) }, method: 'GET', url: ROUTE_PATH }
}

const REMOTE = { bindHost: '0.0.0.0', protocol: 'http:', trustedHosts: ['app.example'], allowRemote: true }

test('TK-32: default refuses a non-loopback peer even with a trusted host', () => {
  const allowed = { bindHost: '0.0.0.0', protocol: 'http:', trustedHosts: ['app.example'] }
  const r = req('203.0.113.5', 'app.example', 'http://app.example')
  assert.equal(admits(r, allowed), false)
  assert.equal(admissionFailure(r, allowed), 'peer-not-loopback')
})

test('TK-32: opt-in admits a remote peer on a declared authority with matching Origin', () => {
  const r = req('203.0.113.5', 'app.example', 'http://app.example')
  assert.equal(admits(r, REMOTE), true)
  assert.equal(admissionFailure(r, REMOTE), null)
})

test('TK-32: opt-in still refuses an undeclared Host and a crossed Origin', () => {
  assert.equal(admissionFailure(req('203.0.113.5', 'evil.example', 'http://evil.example'), REMOTE), 'host-not-local')
  assert.equal(admissionFailure(req('203.0.113.5', 'app.example', 'http://evil.example'), REMOTE), 'origin-not-local')
  assert.equal(admissionFailure(req('203.0.113.5', 'app.example', 'null'), REMOTE), 'origin-not-local')
})

test('TK-32: opt-in keeps the loopback path working', () => {
  assert.equal(admits(req('127.0.0.1', 'localhost:8080', 'http://localhost:8080'), REMOTE), true)
})

test('TK-32: Config validates both boolean knobs and drops unknown keys', () => {
  const validate = (value) => Config['~standard'].validate(value)
  assert.deepEqual(validate(undefined), { value: {} })
  assert.deepEqual(validate(null), { value: {} })
  assert.deepEqual(validate({ allowRemotePeers: true }), { value: { allowRemotePeers: true } })
  assert.deepEqual(validate({ allowRemotePeers: false }), { value: { allowRemotePeers: false } })
  assert.deepEqual(validate({ captureAgentHandles: true }), { value: { captureAgentHandles: true } })
  assert.deepEqual(validate({ allowRemotePeers: true, captureAgentHandles: false }),
    { value: { allowRemotePeers: true, captureAgentHandles: false } })
  assert.deepEqual(validate({ allowRemotePeers: true, ignored: 1 }), { value: { allowRemotePeers: true } })
  assert.ok(Array.isArray(validate({ allowRemotePeers: 'yes' }).issues))
  assert.ok(Array.isArray(validate({ captureAgentHandles: 1 }).issues))
  assert.ok(Array.isArray(validate([]).issues))
  assert.ok(Array.isArray(validate('on').issues))
  /* The schema is deliberately a hand-written Standard Schema, not a native
   * Schemastery object; the native collector reports it unsupported. */
  assert.equal(Config[Symbol.for('schemastery')], undefined)
})

/** Mount with a webServer/webStartup the policy resolver can read, plus config. */
function mountRemote(state, { host, trustedHosts, config }) {
  const effects = []
  const registrations = []
  const base = fx.contextOf(state)
  const webServer = { host, protocol: 'http:', register: (options) => { registrations.push(options); return () => {} } }
  const webStartup = { trustedHosts }
  const ctx = {
    ...base,
    webServer,
    webStartup,
    get(name) {
      if (name === 'webServer') return webServer
      if (name === 'webStartup') return webStartup
      return base.get(name)
    },
    on: () => () => {},
    effect(callback) { effects.push(callback()) },
  }
  apply(ctx, config)
  return { ctx, registrations, effects }
}

function fakeRes() {
  return {
    headersSent: false,
    writeHead(status) { this.status = status },
    end(body) { this.body = body },
  }
}

test('TK-32: opt-in mount admits a remote handshake; default mount refuses it', async () => {
  const state = await fx.createFixture()
  let optIn
  let strict
  try {
    optIn = mountRemote(state, { host: '0.0.0.0', trustedHosts: ['app.example'], config: { allowRemotePeers: true } })
    strict = mountRemote(state, { host: '0.0.0.0', trustedHosts: ['app.example'], config: {} })

    const remoteReq = req('203.0.113.5', 'app.example', 'http://app.example')
    const okRes = fakeRes()
    await optIn.registrations[0].handler(remoteReq, okRes)
    assert.equal(okRes.status, 200)
    assert.ok(JSON.parse(okRes.body).token)

    const noRes = fakeRes()
    await strict.registrations[0].handler(remoteReq, noRes)
    assert.equal(noRes.status, 403)
    assert.equal(JSON.parse(noRes.body).rule, 'peer-not-loopback')

    /* An opt-in on a loopback-only deployment grants nothing. */
    const loopbackOnly = mountRemote(state, { host: '127.0.0.1', trustedHosts: [], config: { allowRemotePeers: true } })
    const loopRes = fakeRes()
    await loopbackOnly.registrations[0].handler(remoteReq, loopRes)
    assert.equal(loopRes.status, 403)
    for (const effect of loopbackOnly.effects) effect()
  } finally {
    for (const effect of [...(optIn?.effects ?? []), ...(strict?.effects ?? [])]) effect()
    await fx.destroyFixture(state)
  }
})
