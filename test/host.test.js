import test from 'node:test'
import assert from 'node:assert/strict'
import { createServer, request as httpRequest } from 'node:http'

import { apply, inject, name, ROUTE_PATH } from '../index.js'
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
 * Open an event stream and let a test wait for a frame without ending it.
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

/** Count non-overlapping occurrences of a frame in a captured stream. */
function countOf(text, needle) {
  return text.split(needle).length - 1
}

/** Wait long enough for a debounced frame that should never arrive. */
function settle(ms = 300) {
  return new Promise((done) => setTimeout(done, ms))
}

/**
 * Mount the Host half on a fake context.
 * @returns `{ ctx, registrations, effects, listeners }`.
 */
function mount(state) {
  const registrations = []
  const effects = []
  const listeners = new Map()
  const base = fx.contextOf(state)
  const ctx = {
    ...base,
    on(event, handler) {
      listeners.set(event, handler)
      return () => listeners.delete(event)
    },
    off(event) {
      listeners.delete(event)
    },
    webServer: {
      register(options) {
        registrations.push(options)
        return () => {
          registrations.length = 0
        }
      },
    },
    effect(callback, label) {
      effects.push({ label, disposer: callback() })
    },
  }
  apply(ctx)
  return { ctx, registrations, effects, listeners }
}

test('the Host half mounts one exact route, a change bridge, and a compensation timer', async () => {
  const state = await fx.createFixture()
  let mounted
  try {
    mounted = mount(state)
    const { registrations, effects, listeners } = mounted
    assert.equal(name, 'dsh-session-archive')
    assert.deepEqual(inject, ['webServer', 'workspaceRegistry', 'sessionQuery', 'sessionPersistence', 'sessions'])
    assert.equal(registrations.length, 1)
    assert.equal(registrations[0].kind, 'exact')
    assert.equal(registrations[0].path, ROUTE_PATH)
    assert.equal(registrations[0].auth, 'required', 'the route must sit behind the Host authenticated-peer fence')
    assert.equal(typeof registrations[0].handler, 'function')
    assert.equal(typeof listeners.get('domain/changed'), 'function')
    /* Route, change bridge, compensation timer, and the plugin-state close. */
    assert.equal(effects.length, 4)
    for (const effect of effects) {
      assert.equal(typeof effect.label, 'string')
      assert.equal(typeof effect.disposer, 'function')
    }
    assert.equal(effects.some((effect) => effect.label === 'session-archive: plugin state close'), true)
    /* The layout self-check names whether log removal can use the 0.4.0-alpha.1
     * deletion reservation. */
    const logs = state.logs.filter(([level]) => level === 'info').map(([, message]) => message)
    const layout = logs.find((message) => message.includes('sessionPersistence.reserveDeletion'))
    assert.equal(typeof layout, 'string')
    const hasDeleteSeam = typeof mounted.ctx.sessionPersistence?.reserveDeletion === 'function'
    assert.equal(layout.includes(hasDeleteSeam ? 'present' : 'absent'), true)
  } finally {
    for (const effect of mounted?.effects ?? []) effect.disposer()
    await fx.destroyFixture(state)
  }
})

test('a workspace domain change reaches the route hub; another domain is ignored', async () => {
  const state = await fx.createFixture()
  let mounted
  let server
  let stream
  try {
    mounted = mount(state)
    const onChange = mounted.listeners.get('domain/changed')
    assert.equal(typeof onChange, 'function')
    assert.equal(mounted.registrations.length, 1)

    server = await listen(mounted.registrations[0].handler)
    stream = await openStream(server.url, { accept: 'text/event-stream' })
    await stream.waitFor('data: {"type":"ready"}')

    onChange({ domain: 'workspace', table: '', key: '', operation: 'put', value: { archived: ['a'] } })
    await stream.waitFor('data: {"type":"changed"}')
    assert.equal(countOf(stream.text(), 'data: {"type":"changed"}'), 1)

    onChange({ domain: 'schedule', table: 'tasks', key: 'task-1', operation: 'put', value: {} })
    await settle()
    assert.equal(countOf(stream.text(), 'data: {"type":"changed"}'), 1)
  } finally {
    try {
      stream?.res.destroy()
    } catch {
      /* the stream may already be gone */
    }
    if (server !== undefined) await server.close()
    for (const effect of mounted?.effects ?? []) effect.disposer()
    await fx.destroyFixture(state)
  }
})

test('the Host half refuses to mount on a Host that is missing a seam', async () => {
  const state = await fx.createFixture()
  try {
    const cases = [
      ['sessionPersistence.list', (ctx) => { delete ctx.sessionPersistence.list }],
      ['workspaceRegistry.archiveSession', (ctx) => { delete ctx.workspaceRegistry.archiveSession }],
      ['workspaceRegistry.unarchiveSession', (ctx) => { delete ctx.workspaceRegistry.unarchiveSession }],
    ]
    for (const [label, breakSeam] of cases) {
      const base = fx.contextOf(state)
      breakSeam(base)
      const registrations = []
      const ctx = {
        ...base,
        webServer: { register: (options) => { registrations.push(options); return () => {} } },
        effect: () => {},
      }
      const before = state.logs.filter(([level]) => level === 'error').length
      apply(ctx)
      assert.equal(registrations.length, 0, `${label}: mounted anyway`)
      const errors = state.logs.filter(([level]) => level === 'error')
      assert.equal(errors.length, before + 1, `${label}: no diagnostic`)
      const message = errors[errors.length - 1][1]
      assert.equal(message.includes(label), true, `${label}: diagnostic names the wrong seam`)
      assert.equal(message.includes('not mounted'), true)
    }
  } finally {
    await fx.destroyFixture(state)
  }
})

test('the layout self-check reports the deletion reservation capability of the backend', async () => {
  const state = await fx.createFixture()
  const effects = []
  try {
    const base = fx.contextOf(state)
    base.sessionPersistence.capabilities = () => ({ delete: true })
    base.sessionPersistence.reserveDeletion = async () => ({ delete: async () => {}, release: async () => {} })
    const ctx = {
      ...base,
      webServer: { register: () => () => {} },
      effect: (callback) => { effects.push(callback()) },
    }
    apply(ctx)
    const info = state.logs.filter(([level]) => level === 'info').map(([, message]) => message)
    const layout = info.find((message) => message.includes('sessionPersistence.reserveDeletion'))
    assert.equal(typeof layout, 'string')
    assert.match(layout, /reserveDeletion present \(capabilities\.delete true\)/u)
    assert.match(layout, /Host deletion reservation/u)
  } finally {
    for (const effect of effects) {
      if (typeof effect === 'function') effect()
    }
    await fx.destroyFixture(state)
  }
})

test('missing optional/private seams are reported by name without blocking the mount', async () => {
  const state = await fx.createFixture()
  const effects = []
  const registrations = []
  try {
    const base = fx.contextOf(state)
    delete base.workspaceRegistry.enqueueOperation
    delete base.sessionPersistence.findLog
    const ctx = {
      ...base,
      webServer: { register: (options) => { registrations.push(options); return () => {} } },
      effect: (callback) => { effects.push(callback()) },
    }
    apply(ctx)
    assert.equal(registrations.length, 1, 'a missing optional seam must not stop the mount')
    const warnings = state.logs.filter(([level]) => level === 'warn').map(([, message]) => message)
    const report = warnings.find((message) => message.includes('optional Host seams unavailable'))
    assert.equal(typeof report, 'string', JSON.stringify(state.logs, null, 2))
    assert.equal(report.includes('workspaceRegistry.enqueueOperation'), true)
    assert.equal(report.includes('sessionPersistence.findLog'), true)
    assert.equal(report.includes('fallbacks'), true)
  } finally {
    for (const effect of effects) {
      if (typeof effect === 'function') effect()
    }
    await fx.destroyFixture(state)
  }
})
