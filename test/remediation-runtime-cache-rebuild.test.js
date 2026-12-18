/**
 * Failure and cleanup branches of the cache-rebuild module (TK-51 / D12-#4).
 *
 * The Host services are small fakes: a projection view that throws, a State Map
 * open that produces non-JSON or lossy state, a table whose write fails, and a
 * read-back that never confirms. Each case asserts a refused/unconfirmed answer,
 * never a false success.
 */
import test from 'node:test'
import assert from 'node:assert/strict'

import {
  CONFIRM_ATTEMPTS,
  CONFIRM_WAIT_MS,
  cacheIdentityOf,
  clearMissingSource,
  closeListCacheSource,
  listCacheReadFace,
  listCacheWriteFace,
  missingSourceNote,
  noteMissingSource,
  openListCacheSource,
  saveColdCacheRecord,
  usableListCache,
} from '../lib/cache-rebuild.js'

const HEADER = Object.freeze({ version: 4, createdAt: 1_700_000_000_000, cwd: '/tmp/project', isSeeded: false })

/** A context whose optional services are the given objects. */
function ctxOf(services = {}) {
  return {
    get(name) {
      return services[name]
    },
  }
}

/** A storage-domain facility exposing one projection-cache table. */
function facilityOf(table) {
  return {
    get(domain) {
      if (domain !== 'session_projcache') return undefined
      return { table: (name) => (name === 'sessions' ? table : undefined) }
    },
  }
}

/** A table whose put can be observed or refused. */
function tableOf({ fail = false } = {}) {
  const puts = []
  return {
    puts,
    async put(key, value) {
      if (fail) throw new Error('EACCES: projection cache write refused')
      puts.push({ key, value })
    },
  }
}

/** A read face exposing working view + cache stubs; tests override pieces. */
function servicesOf(overrides = {}) {
  return {
    sessionProjections: { getProjectionsFromCache: () => ({ values: { title: 'T' } }) },
    sessionProjectionCache: { checkpointRowsForHeader: () => undefined },
    sessionData: { open: async () => ({ getStates: () => ({ states: {}, meta: {} }) }) },
    storageDomain: facilityOf(tableOf()),
    ...overrides,
  }
}

test('cacheIdentityOf is stable over immutable header fields and tolerates a missing header', () => {
  assert.equal(cacheIdentityOf(HEADER), '[4,1700000000000,"/tmp/project",false]')
  assert.equal(cacheIdentityOf({ version: 1, createdAt: 10 }), '[1,10,null,null]')
  assert.equal(cacheIdentityOf(undefined), '[null,null,null,null]')
})

test('usableListCache is false when either service is absent or the view throws', () => {
  const probe = { values: { title: 'T' } }
  assert.equal(usableListCache({ get: () => { throw new Error('service lookup failed') } }, HEADER), false)
  assert.equal(usableListCache(ctxOf({}), HEADER), false)
  assert.equal(usableListCache(ctxOf({ sessionProjections: { getProjectionsFromCache: () => probe } }), HEADER), false)
  assert.equal(usableListCache(ctxOf({
    sessionProjections: { getProjectionsFromCache: () => probe },
    sessionProjectionCache: {},
  }), HEADER), false)
  assert.equal(usableListCache(ctxOf(servicesOf({
    sessionProjections: { getProjectionsFromCache: () => { throw new Error('decode failed') } },
  })), HEADER), false)
})

test('usableListCache requires an object snapshot carrying a title', () => {
  const usable = (snapshot) => usableListCache(ctxOf(servicesOf({
    sessionProjections: { getProjectionsFromCache: () => snapshot },
  })), HEADER)
  assert.equal(usable(undefined), false)
  assert.equal(usable(null), false)
  assert.equal(usable({}), false)
  assert.equal(usable({ values: null }), false)
  assert.equal(usable({ values: 'title' }), false)
  assert.equal(usable({ values: {} }), false)
  assert.equal(usable({ values: { titleSnapshot: 'T' } }), false)
  assert.equal(usable({ values: { title: 'T' } }), true)
})

test('listCacheReadFace and listCacheWriteFace probe each seam without throwing', () => {
  assert.equal(listCacheReadFace(ctxOf({})), null)
  assert.equal(listCacheReadFace({ get: () => { throw new Error('boom') } }), null)
  assert.equal(listCacheWriteFace(ctxOf(servicesOf({ sessionData: {} }))), null)
  assert.equal(listCacheWriteFace(ctxOf(servicesOf({ sessionData: { open: 'not a function' } }))), null)
  assert.equal(listCacheWriteFace(ctxOf(servicesOf({ storageDomain: undefined }))), null)
  assert.equal(listCacheWriteFace(ctxOf(servicesOf({ storageDomain: facilityOf({}) }))), null)

  const read = servicesOf()
  const readFace = listCacheReadFace(ctxOf(read))
  assert.equal(readFace.projections, read.sessionProjections)
  assert.equal(readFace.cache, read.sessionProjectionCache)
  const writeFace = listCacheWriteFace(ctxOf(read))
  assert.equal(writeFace.data, read.sessionData)
  assert.equal(typeof writeFace.table.put, 'function')
})

test('openListCacheSource refuses a missing read open and propagates an open rejection', async () => {
  await assert.rejects(
    () => openListCacheSource(ctxOf({ sessionData: {} }), 'session-a'),
    (error) => error.code === 'read-failed' && /no read-mode sessionData open/.test(error.message),
  )
  const failure = new Error('open refused')
  await assert.rejects(
    () => openListCacheSource(ctxOf({ sessionData: { open: async () => { throw failure } } }), 'session-a'),
    (error) => error === failure,
  )
})

test('openListCacheSource tolerates a source without getStates or meta', async () => {
  const bare = await openListCacheSource(ctxOf({
    sessionData: { open: async () => ({ header: HEADER }) },
  }), 'session-a')
  assert.deepEqual(bare.rows, {})
  assert.equal(bare.header, HEADER)
  assert.equal(bare.inheritedEventCount, undefined)

  const noMeta = await openListCacheSource(ctxOf({
    sessionData: { open: async () => ({ getStates: () => ({ states: {} }) }) },
  }), 'session-b')
  assert.deepEqual(noMeta.rows, {})
})

test('openListCacheSource skips states without a persisted form and defaults an absent seq to -1', async () => {
  const source = await openListCacheSource(ctxOf({
    sessionData: {
      open: async () => ({
        header: HEADER,
        inheritedEventCount: 2,
        getStates: () => ({
          states: {
            title: { title: 'T' },
            neverPersisted: { x: 1 },
            badVersion: { x: 2 },
            noSeq: { x: 3 },
          },
          meta: {
            title: { stateVersion: 1, seq: 4 },
            missingValue: { stateVersion: 1, seq: 0 },
            neverPersisted: { seq: 1 }, // no stateVersion -> skipped
            badVersion: { stateVersion: 1.5, seq: 1 }, // not a safe integer -> skipped
            noSeq: { stateVersion: 2 },
          },
        }),
      }),
    },
  }), 'session-a')
  assert.deepEqual(source.rows.title, { ver: 1, seq: 4, val: { title: 'T' } })
  assert.deepEqual(source.rows.noSeq, { ver: 2, seq: -1, val: { x: 3 } })
  assert.deepEqual(Object.keys(source.rows).sort(), ['noSeq', 'title'])
  assert.equal(source.id, 'session-a')
  assert.equal(source.inheritedEventCount, 2)
  assert.equal(typeof source.data.close, 'undefined')
})

/** Run one open over a single state value and return the rejection. */
async function openWithValue(value) {
  return openListCacheSource(ctxOf({
    sessionData: {
      open: async () => ({
        header: HEADER,
        getStates: () => ({
          states: { title: value },
          meta: { title: { stateVersion: 1, seq: 0 } },
        }),
      }),
    },
  }), 'session-a')
}

test('openListCacheSource refuses states that are not JSON-serializable', async () => {
  const circular = {}
  circular.self = circular
  for (const value of [1n, circular, undefined, Symbol('s')]) {
    await assert.rejects(
      () => openWithValue(value),
      (error) => !('code' in error && error.code === 'read-failed') && /not JSON-serializable/.test(error.message),
      String(value),
    )
  }
})

test('openListCacheSource refuses a lossy JSON round trip', async () => {
  for (const value of [new Date(0), Number.NaN, Number.POSITIVE_INFINITY, { drop: undefined }, new Map([['a', 1]])]) {
    await assert.rejects(
      () => openWithValue(value),
      (error) => /not lossless plain JSON/.test(error.message),
      String(value),
    )
  }
  /* Lossless plain values are accepted and detached from the source object. */
  const source = await openWithValue({ title: 'T', list: [1, 'two', null] })
  assert.deepEqual(source.rows.title.val, { title: 'T', list: [1, 'two', null] })
})

test('closeListCacheSource runs the Host close when present and propagates its failure', async () => {
  let calls = 0
  const source = { data: { close: async function close() { calls += 1; assert.equal(this, source.data) } } }
  await closeListCacheSource(source)
  assert.equal(calls, 1)
  await assert.doesNotReject(() => closeListCacheSource({ data: {} }))
  await assert.doesNotReject(() => closeListCacheSource(null))
  await assert.doesNotReject(() => closeListCacheSource({}))
  const failure = new Error('close failed')
  await assert.rejects(
    () => closeListCacheSource({ data: { close: async () => { throw failure } } }),
    (error) => error === failure,
  )
})

test('saveColdCacheRecord refuses a missing table, empty rows, and an invalid identity', async () => {
  const noTable = ctxOf(servicesOf({ storageDomain: undefined }))
  const source = { id: 'session-a', header: HEADER, inheritedEventCount: 0, rows: { title: { ver: 1, seq: 0, val: 'T' } } }
  await assert.rejects(
    () => saveColdCacheRecord(noTable, { checkpointRowsForHeader: () => undefined }, source),
    (error) => error.code === 'cache-write-unconfirmed' && /domain is not open/.test(error.message),
  )

  const ctx = ctxOf(servicesOf())
  await assert.rejects(
    () => saveColdCacheRecord(ctx, {}, { ...source, rows: {} }),
    (error) => error.code === 'cache-write-unconfirmed' && /no persisted state row/.test(error.message),
  )
  await assert.rejects(
    () => saveColdCacheRecord(ctx, {}, { ...source, header: { version: 4 } }),
    (error) => error.code === 'cache-write-unconfirmed' && /no createdAt/.test(error.message),
  )
  await assert.rejects(
    () => saveColdCacheRecord(ctx, {}, { ...source, inheritedEventCount: 2 }),
    (error) => error.code === 'cache-write-unconfirmed' && /unseeded Session/.test(error.message),
  )
})

test('saveColdCacheRecord wraps a refused domain write and keeps the cause', async () => {
  const table = tableOf({ fail: true })
  const ctx = ctxOf(servicesOf({ storageDomain: facilityOf(table) }))
  const source = { id: 'session-a', header: HEADER, inheritedEventCount: 0, rows: { title: { ver: 1, seq: 0, val: 'x' } } }
  await assert.rejects(
    () => saveColdCacheRecord(ctx, { checkpointRowsForHeader: () => undefined }, source),
    (error) => error.code === 'cache-write-unconfirmed'
      && /could not be written/.test(error.message)
      && error.cause?.message.includes('write refused') === true,
  )
})

test('saveColdCacheRecord writes the identity, waits for read-back, and confirms the rows', async () => {
  const table = tableOf()
  const ctx = ctxOf(servicesOf({ storageDomain: facilityOf(table) }))
  const header = { version: 4, createdAt: 123, cwd: '/tmp/p', isSeeded: true }
  const source = { id: 'session-a', header, inheritedEventCount: 2, rows: { title: { ver: 1, seq: 0, val: 'T' } } }
  let checks = 0
  let waits = 0
  const cache = {
    checkpointRowsForHeader(given) {
      assert.equal(given, header)
      checks += 1
      return checks >= 2 ? source.rows : undefined
    },
  }
  const confirmed = await saveColdCacheRecord(ctx, cache, source, {
    attempts: 3,
    wait: async () => { waits += 1 },
  })
  assert.equal(confirmed, source.rows)
  assert.equal(checks, 2)
  assert.equal(waits, 1)
  assert.equal(table.puts.length, 1)
  assert.equal(table.puts[0].key, 'session-a')
  assert.deepEqual(table.puts[0].value, {
    identity: { formatVersion: 4, createdAt: 123, cwd: '/tmp/p', isSeeded: true, inheritedEventCount: 2 },
    rows: source.rows,
  })
})

test('saveColdCacheRecord omits absent optional identity fields and defaults the cut to zero', async () => {
  const table = tableOf()
  const ctx = ctxOf(servicesOf({ storageDomain: facilityOf(table) }))
  const source = { id: 'session-b', header: { createdAt: 9, isSeeded: true }, rows: { title: { ver: 1, seq: 0, val: 'T' } } }
  const cache = { checkpointRowsForHeader: () => source.rows }
  await saveColdCacheRecord(ctx, cache, { ...source, inheritedEventCount: undefined })
  assert.deepEqual(table.puts[0].value.identity, { createdAt: 9, isSeeded: true, inheritedEventCount: 0 })
})

test('saveColdCacheRecord reports unconfirmed after the read-back attempts are exhausted', async () => {
  const table = tableOf()
  const ctx = ctxOf(servicesOf({ storageDomain: facilityOf(table) }))
  const source = { id: 'session-a', header: HEADER, inheritedEventCount: 0, rows: { title: { ver: 1, seq: 0, val: 'T' } } }
  let checks = 0
  let waits = 0
  const cache = { checkpointRowsForHeader: () => { checks += 1; return { title: { ver: 1, seq: 9, val: 'stale' } } } }
  await assert.rejects(
    () => saveColdCacheRecord(ctx, cache, source, { attempts: 3, wait: async () => { waits += 1 } }),
    (error) => error.code === 'cache-write-unconfirmed' && /could not be confirmed by read-back/.test(error.message),
  )
  assert.equal(checks, 3)
  assert.equal(waits, 3)
  assert.equal(table.puts.length, 1, 'the write happened; only its confirmation timed out')

  /* An invalid attempts value falls back to the implementation default, and a
   * source that is confirmed immediately succeeds without waiting. */
  let immediateChecks = 0
  const immediate = { checkpointRowsForHeader: () => { immediateChecks += 1; return source.rows } }
  await saveColdCacheRecord(ctx, immediate, source, { attempts: 0, wait: async () => {} })
  assert.equal(immediateChecks, 1)
  assert.equal(CONFIRM_ATTEMPTS, 100)
})

test('saveColdCacheRecord treats a throwing read-back as unconfirmed and retries it', async () => {
  const table = tableOf()
  const ctx = ctxOf(servicesOf({ storageDomain: facilityOf(table) }))
  const source = { id: 'session-a', header: HEADER, inheritedEventCount: 0, rows: { title: { ver: 1, seq: 0, val: 'T' } } }
  /* One transient read-back failure is retried, then the same call confirms. */
  let calls = 0
  const transient = {
    checkpointRowsForHeader: () => {
      calls += 1
      if (calls === 1) throw new Error('cache view temporarily unavailable')
      return source.rows
    },
  }
  const confirmed = await saveColdCacheRecord(ctx, transient, source, { attempts: 2, wait: async () => {} })
  assert.equal(confirmed, source.rows)
  assert.equal(calls, 2)

  /* A read-back that keeps throwing never reports success; the last error is the cause. */
  const failure = new Error('cache view still unavailable')
  const broken = { checkpointRowsForHeader: () => { throw failure } }
  await assert.rejects(
    () => saveColdCacheRecord(ctx, broken, source, { attempts: 2, wait: async () => {} }),
    (error) => error.code === 'cache-write-unconfirmed'
      && /could not be confirmed by read-back/.test(error.message)
      && error.cause === failure,
  )
})

test('the read-back budget is bounded by CONFIRM_ATTEMPTS and never retries forever', async () => {
  const table = tableOf()
  const ctx = ctxOf(servicesOf({ storageDomain: facilityOf(table) }))
  const source = { id: 'session-a', header: HEADER, inheritedEventCount: 0, rows: { title: { ver: 1, seq: 0, val: 'T' } } }
  let checks = 0
  let waits = 0
  const never = {
    checkpointRowsForHeader: () => {
      checks += 1
      return undefined
    },
  }
  await assert.rejects(
    () => saveColdCacheRecord(ctx, never, source, { wait: async () => { waits += 1 } }),
    (error) => error.code === 'cache-write-unconfirmed',
  )
  assert.equal(checks, CONFIRM_ATTEMPTS)
  assert.equal(waits, CONFIRM_ATTEMPTS, 'the wait seam is called once per exhausted attempt, not in an unbounded loop')
  assert.equal(CONFIRM_ATTEMPTS, 100)
  assert.equal(CONFIRM_WAIT_MS, 20)
  assert.equal(table.puts.length, 1)
})

test('missing-source notes are per service instance and tolerate non-object services', () => {
  assert.doesNotThrow(() => noteMissingSource(null, 'a', 'x'))
  assert.doesNotThrow(() => noteMissingSource('not-a-service', 'a', 'x'))
  assert.equal(missingSourceNote(null, 'a'), undefined)
  assert.equal(missingSourceNote('not-a-service', 'a'), undefined)
  assert.doesNotThrow(() => clearMissingSource(null, 'a'))
  assert.doesNotThrow(() => clearMissingSource('not-a-service', 'a'))

  const one = {}
  const two = {}
  noteMissingSource(one, 'session-a', '[1,2,null,false]')
  assert.equal(missingSourceNote(one, 'session-a'), '[1,2,null,false]')
  assert.equal(missingSourceNote(one, 'session-b'), undefined)
  assert.equal(missingSourceNote(two, 'session-a'), undefined, 'a second persistence instance starts clean')
  noteMissingSource(one, 'session-a', '[2,3,null,false]')
  assert.equal(missingSourceNote(one, 'session-a'), '[2,3,null,false]')
  clearMissingSource(one, 'session-a')
  assert.equal(missingSourceNote(one, 'session-a'), undefined)
  clearMissingSource(one, 'missing')
})
