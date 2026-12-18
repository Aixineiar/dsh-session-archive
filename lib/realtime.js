/**
 * Live change channel for the settings page.
 *
 * The browser half cannot subscribe to Host events directly, so this hub fans a
 * minimal server-sent-events stream out to every open settings document. Two
 * inputs wake it: a durable `domain/changed` event bridged by `index.js`, and
 * the route calling `publish()` after a successful write. Publishes inside the
 * debounce window coalesce into one frame, because archiving a hundred Sessions
 * is one user-visible change, not a hundred.
 *
 * Everything here is best-effort. A Host change must never fail because one
 * page went away, so subscriber writes, heartbeats, and timers swallow their
 * failures and leave at most one warning in the Host log.
 *
 * The hub is also bounded so an anonymous or half-dead peer cannot pin sockets
 * or memory forever: at most `maxSubscribers` streams are live (further opens
 * get a coded 503), every stream ends after `subscriptionTtlMs` (the browser's
 * EventSource reconnects by itself), and a subscriber that stops draining its
 * socket (`res.write()` returning false) is paused until `drain`, then dropped
 * if it does not drain within `backpressureMs`.
 *
 * @module dsh-session-archive/realtime
 */

/** Default comment-frame interval; keeps idle proxies from closing a stream. */
const DEFAULT_HEARTBEAT_MS = 25_000

/** Default coalescing window for a burst of Host-side changes. */
const DEFAULT_DEBOUNCE_MS = 120

/** Default ceiling on simultaneously open streams. */
const DEFAULT_MAX_SUBSCRIBERS = 64

/** Default lifetime of one stream before the client has to reconnect. */
const DEFAULT_SUBSCRIPTION_TTL_MS = 30 * 60 * 1000

/** How long a backpressured subscriber may stay undrained before it is dropped. */
const DEFAULT_BACKPRESSURE_MS = 15 * 1000

/** The defaults, exported so tests and documentation can assert the bounds. */
export const REALTIME_DEFAULTS = Object.freeze({
  heartbeatMs: DEFAULT_HEARTBEAT_MS,
  debounceMs: DEFAULT_DEBOUNCE_MS,
  maxSubscribers: DEFAULT_MAX_SUBSCRIBERS,
  subscriptionTtlMs: DEFAULT_SUBSCRIPTION_TTL_MS,
  backpressureMs: DEFAULT_BACKPRESSURE_MS,
})

/**
 * Keep a numeric option only when it is usable.
 * @param value - candidate value.
 * @param fallback - value used when the candidate is not a positive number.
 * @returns the candidate or the fallback.
 */
function positive(value, fallback) {
  return typeof value === 'number' && Number.isFinite(value) && value > 0 ? value : fallback
}

/**
 * Encode one frame payload, dropping anything JSON cannot carry.
 * @param value - frame body.
 * @returns the `data:` line, or undefined when the body cannot be encoded.
 */
export function frameOf(value) {
  try {
    const text = JSON.stringify(value)
    return text === undefined ? undefined : `data: ${text}\n\n`
  } catch {
    return undefined
  }
}

/**
 * Create the change hub shared by the route and the Host event bridge.
 * @param options - `{ logger, heartbeatMs, debounceMs, maxSubscribers, subscriptionTtlMs, backpressureMs }`.
 * @returns `{ subscribe, publish, size, close }`.
 */
export function createRealtimeHub(options = {}) {
  const logger = options.logger ?? null
  const heartbeatMs = positive(options.heartbeatMs, DEFAULT_HEARTBEAT_MS)
  const debounceMs = positive(options.debounceMs, DEFAULT_DEBOUNCE_MS)
  const maxSubscribers = positive(options.maxSubscribers, DEFAULT_MAX_SUBSCRIBERS)
  const subscriptionTtlMs = positive(options.subscriptionTtlMs, DEFAULT_SUBSCRIPTION_TTL_MS)
  const backpressureMs = positive(options.backpressureMs, DEFAULT_BACKPRESSURE_MS)

  /** Live responses; a Set keeps subscribe/dispose O(1). */
  const subscribers = new Set()
  /** Subscribers whose socket asked us to wait for `drain`. */
  const paused = new Set()
  /** Latest frame deferred for one paused subscriber (older frames coalesce). */
  const queuedFrames = new Map()
  /** Per-subscriber expiry timer; the response ends and EventSource reconnects. */
  const ttlTimers = new Map()
  /** Per-subscriber backpressure deadline; a stuck socket is destroyed. */
  const backpressureTimers = new Map()
  let heartbeat = null
  let flushTimer = null
  let pendingType = 'changed'
  let closed = false

  const warn = (message) => {
    try {
      logger?.warn?.(`session-archive: ${message}`)
    } catch {
      /* logging is best-effort */
    }
  }

  const detailOf = (error) => {
    try {
      if (error !== null && error !== undefined && typeof error.message === 'string') return error.message
      return String(error)
    } catch {
      return 'unknown error'
    }
  }

  const stopHeartbeat = () => {
    if (heartbeat === null) return
    clearInterval(heartbeat)
    heartbeat = null
  }

  /**
   * Forget one subscriber and every timer attached to it, without touching its
   * socket. Idempotent.
   * @param res - subscriber response.
   * @returns whether it was still registered.
   */
  const drop = (res) => {
    const had = subscribers.delete(res)
    paused.delete(res)
    queuedFrames.delete(res)
    const expiry = ttlTimers.get(res)
    if (expiry !== undefined) {
      clearTimeout(expiry)
      ttlTimers.delete(res)
    }
    const deadline = backpressureTimers.get(res)
    if (deadline !== undefined) {
      clearTimeout(deadline)
      backpressureTimers.delete(res)
    }
    if (subscribers.size === 0) stopHeartbeat()
    return had
  }

  /** Cancel the backpressure deadline and clear the waiting flag. */
  const releaseBackpressure = (res) => {
    const deadline = backpressureTimers.get(res)
    if (deadline !== undefined) {
      clearTimeout(deadline)
      backpressureTimers.delete(res)
    }
    paused.delete(res)
  }

  /**
   * Remember that one subscriber's socket is full and start its drain deadline.
   * @param res - a live subscriber response.
   */
  const armBackpressure = (res) => {
    if (backpressureTimers.has(res)) return
    const timer = setTimeout(() => {
      backpressureTimers.delete(res)
      if (!subscribers.has(res)) return
      warn(`dropped a slow event-stream subscriber: it did not drain within ${backpressureMs} ms`)
      drop(res)
      try {
        res.destroy?.()
      } catch {
        /* the socket may already be gone */
      }
    }, backpressureMs)
    timer.unref?.()
    backpressureTimers.set(res, timer)
  }

  /**
   * Write one chunk, reporting whether the subscriber is still usable.
   *
   * `res.write()` returning false is normal backpressure, not a failure: the
   * chunk was accepted into the socket's buffer, so the subscriber is marked
   * paused and `drain` releases it. A thrown write means the response is gone.
   * @param res - subscriber response.
   * @param chunk - bytes to write.
   * @returns true while the subscriber remains usable.
   */
  const writeTo = (res, chunk) => {
    try {
      const accepted = res.write(chunk)
      if (accepted === false) {
        paused.add(res)
        armBackpressure(res)
      }
      return true
    } catch (error) {
      warn(`dropped an event-stream subscriber: ${detailOf(error)}`)
      releaseBackpressure(res)
      return false
    }
  }

  const startHeartbeat = () => {
    if (heartbeat !== null || closed || subscribers.size === 0) return
    heartbeat = setInterval(() => {
      for (const res of [...subscribers]) {
        /* A paused socket already has bytes waiting; piling pings onto it only
         * makes the backlog worse. Its drain deadline keeps it bounded. */
        if (paused.has(res)) continue
        if (!writeTo(res, ': ping\n\n')) drop(res)
      }
    }, heartbeatMs)
    heartbeat.unref?.()
  }

  const flush = () => {
    flushTimer = null
    if (closed) return
    const type = pendingType
    pendingType = 'changed'
    const frame = frameOf({ type })
    if (frame === undefined) {
      warn('dropped an unencodable change frame')
      return
    }
    for (const res of [...subscribers]) {
      if (paused.has(res)) {
        /* Keep only the newest frame: a change notification is level-triggered
         * (the page re-reads the list), so superseded frames add nothing. */
        queuedFrames.set(res, frame)
        continue
      }
      if (!writeTo(res, frame)) drop(res)
    }
  }

  /**
   * Open one event stream and keep it registered until it closes.
   * @param res - node response owned by this subscriber.
   * @returns an idempotent dispose function.
   */
  const subscribe = (res) => {
    if (closed) {
      try {
        res.writeHead(503, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' })
        res.end(JSON.stringify({ ok: false, error: 'realtime-unavailable' }))
      } catch {
        /* the peer may already be gone */
      }
      return () => {}
    }
    if (subscribers.size >= maxSubscribers) {
      try {
        res.writeHead(503, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' })
        res.end(JSON.stringify({ ok: false, error: 'realtime-unavailable', reason: 'too-many-subscribers' }))
      } catch {
        /* the peer may already be gone */
      }
      return () => {}
    }
    try {
      res.writeHead(200, {
        'content-type': 'text/event-stream; charset=utf-8',
        'cache-control': 'no-store',
        connection: 'keep-alive',
        'x-accel-buffering': 'no',
      })
    } catch (error) {
      warn(`could not open an event stream: ${detailOf(error)}`)
      return () => {}
    }
    /* A retry hint and one ready frame: the page uses the latter to know the
     * stream is live before it trusts anything else on this connection. */
    if (!writeTo(res, 'retry: 2000\n\n')) return () => {}
    const ready = frameOf({ type: 'ready' })
    if (ready === undefined || !writeTo(res, ready)) return () => {}

    let disposed = false
    const onClose = () => {
      unsubscribe()
    }
    const onDrain = () => {
      if (!subscribers.has(res)) return
      releaseBackpressure(res)
      const frame = queuedFrames.get(res)
      queuedFrames.delete(res)
      if (frame === undefined) return
      if (!writeTo(res, frame)) {
        drop(res)
        try {
          res.destroy?.()
        } catch {
          /* the socket may already be gone */
        }
      }
    }
    const onError = (error) => {
      warn(`dropped an event-stream subscriber: ${detailOf(error)}`)
      unsubscribe()
      try {
        res.destroy?.()
      } catch {
        /* the socket may already be gone */
      }
    }
    const unsubscribe = () => {
      if (disposed) return
      disposed = true
      try {
        res.off?.('close', onClose)
        res.off?.('drain', onDrain)
        res.off?.('error', onError)
      } catch {
        /* a dead socket cannot be listened to again */
      }
      drop(res)
    }

    subscribers.add(res)
    try {
      res.on?.('close', onClose)
      res.on?.('drain', onDrain)
      res.on?.('error', onError)
    } catch {
      /* the response is already gone; the dispose call still cleans up */
    }
    const expiry = setTimeout(() => {
      ttlTimers.delete(res)
      if (!subscribers.has(res)) return
      /* End the response, not the subscription's usefulness: EventSource
       * reconnects with a fresh stream and the same route admission. */
      drop(res)
      try {
        res.end()
      } catch {
        /* the peer may already be gone */
      }
    }, subscriptionTtlMs)
    expiry.unref?.()
    ttlTimers.set(res, expiry)
    startHeartbeat()
    return unsubscribe
  }

  /**
   * Announce a change after the debounce window; repeated calls coalesce.
   * @param type - frame type carried to the page.
   */
  const publish = (type = 'changed') => {
    if (closed) return
    pendingType = typeof type === 'string' && type !== '' ? type : 'changed'
    if (flushTimer !== null) clearTimeout(flushTimer)
    flushTimer = setTimeout(flush, debounceMs)
    flushTimer.unref?.()
  }

  /** End every stream and stop the timers. Idempotent. */
  const close = () => {
    if (closed) return
    closed = true
    stopHeartbeat()
    if (flushTimer !== null) {
      clearTimeout(flushTimer)
      flushTimer = null
    }
    const live = [...subscribers]
    subscribers.clear()
    for (const res of live) {
      paused.delete(res)
      queuedFrames.delete(res)
      const expiry = ttlTimers.get(res)
      if (expiry !== undefined) clearTimeout(expiry)
      const deadline = backpressureTimers.get(res)
      if (deadline !== undefined) clearTimeout(deadline)
      try {
        res.end()
      } catch {
        /* the peer may already be gone */
      }
    }
    ttlTimers.clear()
    backpressureTimers.clear()
  }

  return {
    subscribe,
    publish,
    get size() {
      return subscribers.size
    },
    close,
  }
}
