/**
 * Failure and cleanup branches of the realtime hub (TK-51 / D12-#4).
 *
 * A fake response stands in for a socket so every branch is deterministic:
 * write/writeHead/on/off failures, heartbeat, backpressure, lifetime expiry,
 * the subscriber ceiling, and idempotent cleanup.
 */
import test from 'node:test'
import assert from 'node:assert/strict'

import {
  createRealtimeHub,
  frameOf,
  REALTIME_DEFAULTS,
} from '../lib/realtime.js'

/** Wait until a predicate holds, or fail with context. */
async function waitUntil(predicate, timeoutMs = 1500, label = 'condition') {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if (predicate()) return
    await new Promise((done) => setTimeout(done, 5))
  }
  throw new Error(`timed out waiting for ${label}`)
}

/** Let queued timers and promise jobs run. */
function tick(ms = 15) {
  return new Promise((done) => setTimeout(done, ms))
}

/**
 * A minimal ServerResponse stand-in. Writes succeed unless a test flips a
 * switch; listeners are real enough for `close`/`drain`/`error` delivery.
 */
function fakeResponse(options = {}) {
  const listeners = new Map()
  const state = {
    status: null,
    headers: null,
    writes: [],
    ended: false,
    destroyed: false,
    writeResult: options.writeResult ?? true,
    throwOnWrite: options.throwOnWrite === true,
    headError: options.headError,
    onError: options.onError,
    offError: options.offError,
    writeHead(status, headers) {
      if (state.headError !== undefined) throw state.headError
      state.status = status
      state.headers = headers
      return state
    },
    write(chunk) {
      if (state.throwOnWrite) throw new Error('socket write failed')
      state.writes.push(String(chunk))
      return state.writeResult
    },
    end(chunk) {
      state.ended = true
      if (chunk !== undefined) state.writes.push(String(chunk))
      return state
    },
    destroy() {
      if (state.destroyed) return
      state.destroyed = true
      state.emit('close')
    },
    on(event, fn) {
      if (state.onError !== undefined) throw state.onError
      const list = listeners.get(event) ?? []
      list.push(fn)
      listeners.set(event, list)
      return state
    },
    off(event, fn) {
      if (state.offError !== undefined) throw state.offError
      const list = listeners.get(event) ?? []
      const at = list.indexOf(fn)
      if (at !== -1) list.splice(at, 1)
      return state
    },
    emit(event, ...args) {
      for (const fn of [...(listeners.get(event) ?? [])]) fn(...args)
    },
    listenerCount(event) {
      return (listeners.get(event) ?? []).length
    },
    text() {
      return state.writes.join('')
    },
    count(needle) {
      return state.text().split(needle).length - 1
    },
  }
  return state
}

/** A logger that records warnings, and optionally throws. */
function loggerOf({ throwing = false } = {}) {
  const logs = []
  return {
    logs,
    warn(message) {
      logs.push(String(message))
      if (throwing) throw new Error('logger failed')
    },
  }
}

test('frameOf refuses values JSON cannot encode and encodes ordinary frames', () => {
  assert.equal(frameOf({ type: 'ready' }), 'data: {"type":"ready"}\n\n')
  assert.equal(frameOf(undefined), undefined)
  assert.equal(frameOf(1n), undefined)
  const circular = {}
  circular.self = circular
  assert.equal(frameOf(circular), undefined)
  assert.equal(frameOf(Symbol('x')), undefined)
})

test('REALTIME_DEFAULTS publishes the bounded defaults', () => {
  assert.equal(REALTIME_DEFAULTS.heartbeatMs > 0, true)
  assert.equal(REALTIME_DEFAULTS.debounceMs > 0, true)
  assert.equal(REALTIME_DEFAULTS.maxSubscribers > 0, true)
  assert.equal(REALTIME_DEFAULTS.subscriptionTtlMs > 0, true)
  assert.equal(REALTIME_DEFAULTS.backpressureMs > 0, true)
})

test('subscribing to a closed hub answers a coded 503 and close stays idempotent', () => {
  const hub = createRealtimeHub()
  hub.close()
  hub.close()
  const res = fakeResponse()
  const unsubscribe = hub.subscribe(res)
  assert.equal(res.status, 503)
  assert.deepEqual(JSON.parse(res.text()), { ok: false, error: 'realtime-unavailable' })
  assert.equal(hub.size, 0)
  assert.equal(typeof unsubscribe, 'function')
  unsubscribe()
  /* Publishing to a closed hub does nothing and does not throw. */
  hub.publish('changed')
})

test('a throwing writeHead is logged and leaves no subscriber behind', () => {
  const logger = loggerOf()
  const hub = createRealtimeHub({ logger })
  const res = fakeResponse({ headError: new Error('head failed') })
  const unsubscribe = hub.subscribe(res)
  assert.equal(hub.size, 0)
  assert.equal(logger.logs.some((line) => line.includes('could not open an event stream')), true)
  assert.equal(logger.logs.some((line) => line.includes('head failed')), true)
  unsubscribe()
})

test('a throwing logger never escapes the hub', () => {
  const hub = createRealtimeHub({ logger: loggerOf({ throwing: true }) })
  const res = fakeResponse({ headError: new Error('head failed') })
  assert.doesNotThrow(() => hub.subscribe(res))
  assert.equal(hub.size, 0)
})

test('a failed initial write does not register the subscriber', () => {
  const logger = loggerOf()
  const hub = createRealtimeHub({ logger })
  const res = fakeResponse({ throwOnWrite: true })
  const unsubscribe = hub.subscribe(res)
  assert.equal(hub.size, 0)
  assert.equal(res.status, 200)
  assert.equal(logger.logs.some((line) => line.includes('dropped an event-stream subscriber')), true)
  unsubscribe()
})

test('a response whose on/off methods throw is still cleaned up by dispose', () => {
  const hub = createRealtimeHub()
  const onFails = fakeResponse({ onError: new Error('on failed') })
  const first = hub.subscribe(onFails)
  assert.equal(hub.size, 1, 'the subscription is kept even when listeners cannot attach')
  assert.doesNotThrow(() => first())
  assert.equal(hub.size, 0)

  const offFails = fakeResponse({ offError: new Error('off failed') })
  const second = hub.subscribe(offFails)
  assert.equal(hub.size, 1)
  assert.doesNotThrow(() => second())
  assert.equal(hub.size, 0)
  /* Dispose is idempotent. */
  assert.doesNotThrow(() => second())
})

test('a subscriber whose write throws is dropped on publish and warned once', () => {
  const logger = loggerOf()
  const hub = createRealtimeHub({ logger, debounceMs: 2 })
  const res = fakeResponse()
  hub.subscribe(res)
  assert.equal(hub.size, 1)
  res.throwOnWrite = true
  hub.publish('changed')
  return waitUntil(() => hub.size === 0, 1000, 'the throwing subscriber to be dropped').then(() => {
    assert.equal(logger.logs.filter((line) => line.includes('dropped an event-stream subscriber')).length, 1)
    hub.close()
  })
})

test('backpressure pauses a subscriber, coalesces frames, and drain resumes with the latest', async () => {
  const hub = createRealtimeHub({ debounceMs: 2 })
  const res = fakeResponse()
  const unsubscribe = hub.subscribe(res)
  try {
    assert.equal(res.count('"type":"ready"'), 1)
    /* The next write is accepted into the buffer but reports a full socket. */
    res.writeResult = false
    hub.publish('changed')
    await waitUntil(() => res.count('"type":"changed"') === 1, 1000, 'first changed frame')
    assert.equal(hub.size, 1, 'backpressure alone does not drop the subscriber')

    /* While paused, later publishes coalesce and are not written yet. */
    hub.publish('first-during-pause')
    await tick(15)
    hub.publish('second-during-pause')
    await tick(15)
    assert.equal(res.count('first-during-pause'), 0)
    assert.equal(res.count('second-during-pause'), 0)

    /* Draining writes only the newest queued frame. */
    res.writeResult = true
    res.emit('drain')
    assert.equal(res.count('second-during-pause'), 1)
    assert.equal(res.count('first-during-pause'), 0)
    assert.equal(hub.size, 1)
  } finally {
    unsubscribe()
    hub.close()
  }
})

test('a subscriber that never drains is destroyed after the backpressure deadline', async () => {
  const logger = loggerOf()
  const hub = createRealtimeHub({ logger, debounceMs: 2, backpressureMs: 20 })
  const res = fakeResponse()
  const unsubscribe = hub.subscribe(res)
  assert.equal(hub.size, 1)
  res.writeResult = false
  hub.publish('changed')
  await waitUntil(() => hub.size === 0, 1500, 'the slow subscriber to be dropped')
  assert.equal(res.destroyed, true)
  assert.equal(logger.logs.some((line) => line.includes('dropped a slow event-stream subscriber')), true)
  unsubscribe()
  hub.close()
})

test('drain without a queued frame only clears the pause', async () => {
  const hub = createRealtimeHub({ debounceMs: 2 })
  const res = fakeResponse({ writeResult: false })
  const unsubscribe = hub.subscribe(res)
  try {
    assert.equal(hub.size, 1)
    const before = res.writes.length
    res.writeResult = true
    res.emit('drain')
    assert.equal(res.writes.length, before, 'nothing was queued, so nothing is written')
    hub.publish('changed')
    await waitUntil(() => res.count('"type":"changed"') === 1, 1000, 'a frame after drain')
    assert.equal(hub.size, 1)
  } finally {
    unsubscribe()
    hub.close()
  }
})

test('heartbeat writes pings, skips paused subscribers, and drops a throwing writer', async () => {
  const logger = loggerOf()
  const hub = createRealtimeHub({ logger, heartbeatMs: 8 })
  const res = fakeResponse()
  const unsubscribe = hub.subscribe(res)
  await waitUntil(() => res.text().includes(': ping'), 1000, 'a heartbeat ping')
  /* Paused subscribers are skipped rather than piling more bytes onto the socket. */
  res.writeResult = false
  res.emit('error', new Error('transient')) // onError drops immediately
  assert.equal(hub.size, 0)
  unsubscribe()

  const second = fakeResponse()
  hub.subscribe(second)
  await waitUntil(() => second.count(': ping') >= 2, 1000, 'a second heartbeat ping')
  second.throwOnWrite = true
  await waitUntil(() => hub.size === 0, 1000, 'heartbeat to drop the throwing writer')
  assert.equal(logger.logs.filter((line) => line.includes('dropped an event-stream subscriber')).length >= 1, true)
  hub.close()
})

test('response error events drop the subscriber and destroy it', () => {
  const logger = loggerOf()
  const hub = createRealtimeHub({ logger })
  const res = fakeResponse()
  hub.subscribe(res)
  assert.equal(hub.size, 1)
  res.emit('error', new Error('socket reset'))
  assert.equal(hub.size, 0)
  assert.equal(res.destroyed, true)
  assert.equal(logger.logs.some((line) => line.includes('socket reset')), true)
  hub.close()
})

test('close event from the socket unregisters the subscriber', () => {
  const hub = createRealtimeHub()
  const res = fakeResponse()
  hub.subscribe(res)
  res.emit('close')
  assert.equal(hub.size, 0)
  hub.close()
})

test('the subscriber ceiling answers 503 for extra streams and frees capacity again', () => {
  const hub = createRealtimeHub({ maxSubscribers: 1 })
  const first = fakeResponse()
  const second = fakeResponse()
  const one = hub.subscribe(first)
  assert.equal(hub.size, 1)
  const two = hub.subscribe(second)
  assert.equal(hub.size, 1)
  assert.equal(second.status, 503)
  assert.deepEqual(JSON.parse(second.text()), { ok: false, error: 'realtime-unavailable', reason: 'too-many-subscribers' })
  assert.equal(first.ended, false)
  two()
  /* Capacity comes back after the first one is disposed. */
  one()
  assert.equal(hub.size, 0)
  const third = fakeResponse()
  hub.subscribe(third)
  assert.equal(third.status, 200)
  assert.equal(hub.size, 1)
  hub.close()
})

test('the default hub bounds 64 subscribers, rejects the 65th, and fans one coalesced frame out once per subscriber', async () => {
  const hub = createRealtimeHub({ debounceMs: 3 })
  const responses = []
  try {
    for (let index = 0; index < REALTIME_DEFAULTS.maxSubscribers; index += 1) {
      const res = fakeResponse()
      hub.subscribe(res)
      responses.push(res)
    }
    assert.equal(REALTIME_DEFAULTS.maxSubscribers, 64)
    assert.equal(hub.size, 64)
    const overflow = fakeResponse()
    hub.subscribe(overflow)
    assert.equal(hub.size, 64)
    assert.equal(overflow.status, 503)
    assert.deepEqual(JSON.parse(overflow.text()), {
      ok: false,
      error: 'realtime-unavailable',
      reason: 'too-many-subscribers',
    })

    /* A burst is one frame per live subscriber, never one write per publish. */
    hub.publish('first')
    hub.publish('second')
    await waitUntil(() => responses.every((res) => res.count('"type":"second"') === 1), 1500, 'the fan-out frame')
    for (const res of responses) {
      assert.equal(res.count('"type":"second"'), 1)
      assert.equal(res.count('"type":"first"'), 0)
      assert.equal(res.writes.length, 3, 'retry + ready + one coalesced publish')
    }
  } finally {
    hub.close()
  }
})

test('a subscription expires after its TTL, ending the response for EventSource to reconnect', async () => {
  const hub = createRealtimeHub({ subscriptionTtlMs: 15 })
  const res = fakeResponse()
  hub.subscribe(res)
  assert.equal(hub.size, 1)
  await waitUntil(() => res.ended && hub.size === 0, 1500, 'the subscription TTL to expire')
  /* The expired subscriber no longer receives frames. */
  hub.publish('changed')
  await tick(25)
  assert.equal(res.count('"type":"changed"'), 0)
  hub.close()
})

test('close ends every stream, cancels a pending publish, and is idempotent', async () => {
  const hub = createRealtimeHub({ debounceMs: 10 })
  const first = fakeResponse()
  const second = fakeResponse()
  hub.subscribe(first)
  hub.subscribe(second)
  hub.publish('changed')
  hub.close()
  assert.equal(hub.size, 0)
  assert.equal(first.ended, true)
  assert.equal(second.ended, true)
  assert.doesNotThrow(() => hub.close())
  await tick(30)
  assert.equal(first.count('"type":"changed"'), 0, 'the pending flush was cancelled')
  assert.equal(second.count('"type":"changed"'), 0)
})

test('publish ignores non-string and empty frame types and coalesces bursts', async () => {
  const hub = createRealtimeHub({ debounceMs: 5 })
  const res = fakeResponse()
  hub.subscribe(res)
  hub.publish('')
  hub.publish(42)
  hub.publish('custom')
  await waitUntil(() => res.count('"type":"custom"') === 1, 1000, 'the coalesced custom frame')
  assert.equal(res.count('"type":"changed"'), 0, 'only the newest type is sent')
  hub.close()
})
