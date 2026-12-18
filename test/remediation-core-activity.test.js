/**
 * ST-12 regressions: the list and delete admission read the Host activity
 * waterfall through a bounded concurrent pool instead of one serial await per
 * row, while the per-id answer (including a throwing provider → fail-closed)
 * stays exactly the deletion admission's tri-state gate.
 *
 * Temporary fixture homes only; no real profile or session data is touched.
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import * as fs from 'node:fs/promises'
import { performance } from 'node:perf_hooks'

import { createService } from '../lib/archive-service.js'
import * as fx from './helpers.js'

/**
 * Install a faithful multi-provider waterfall: every listener runs in order
 * until one reports activity (like the Host's composed `workspace/session-activity`
 * providers for turn/job/subagent/schedule), each listener is async, and the
 * counters show how many queries are in flight at once.
 */
function installProviders(ctx, { activeId = null, errorId = null } = {}) {
  const stats = { calls: 0, current: 0, max: 0 }
  const providers = [
    async ({ sessionId }) => {
      await Promise.resolve()
      if (sessionId === errorId) throw new Error('activity provider failed')
      return []
    },
    async ({ sessionId }) => {
      await Promise.resolve()
      return sessionId === activeId ? [{ kind: 'job', items: [{ id: 'job-1' }] }] : []
    },
    async () => {
      await Promise.resolve()
      return []
    },
    async () => {
      await Promise.resolve()
      return []
    },
  ]
  ctx.waterfall = async (name, payload, fallback) => {
    if (name !== 'workspace/session-activity') return typeof fallback === 'function' ? fallback() : []
    stats.calls += 1
    stats.current += 1
    stats.max = Math.max(stats.max, stats.current)
    try {
      for (const provider of providers) {
        const result = await provider(payload)
        if (Array.isArray(result) && result.length > 0) return result
      }
      return []
    } finally {
      stats.current -= 1
    }
  }
  return stats
}

async function cachedTitlesFixture(count) {
  const state = await fx.createFixture()
  const ids = Array.from({ length: count }, (_, index) => `session-${String(index).padStart(4, '0')}`)
  fx.addWorkspace(state, 'W1', ids)
  for (const id of ids) await fx.addSession(state, id)
  /* Cached titles isolate this benchmark/assertion from log folding. */
  fx.installProjectionCache(state)
  for (const id of ids) {
    state.projection.set(id, {
      identity: fx.cacheRecordIdentity(state.snapshots.get(id).header),
      rows: { title: { ver: 1, seq: 1, val: `T ${id}` } },
    })
  }
  return { state, ids }
}

test('ST-12: 300 Sessions with four async activity providers are queried by a bounded pool, not 300 serial awaits', async () => {
  const { state, ids } = await cachedTitlesFixture(300)
  try {
    const ctx = fx.contextOf(state)
    const stats = installProviders(ctx, { activeId: ids[1], errorId: ids[2] })
    const service = createService({ homeDir: state.home })

    const first = await service.listSessions(ctx)
    assert.equal(first.ok, true)
    assert.equal(first.active.length, 300)
    assert.equal(stats.calls, 300, 'every listed Session is checked exactly once per list')
    assert.equal(stats.max > 1, true, 'independent queries overlap')
    assert.equal(stats.max <= 16, true, `activity queries stay bounded (saw ${stats.max} at once)`)
    const row = (id) => first.active.find((entry) => entry.id === id)
    /* An Agent-idle Session with an active job is not deletable. */
    assert.equal(row(ids[1]).running, true)
    assert.equal(row(ids[1]).canDelete, false)
    /* A provider that throws is fail-closed: shown blocked and warned, never idle. */
    assert.equal(row(ids[2]).running, true)
    assert.equal(row(ids[2]).canDelete, false)
    assert.equal(state.logs.some(([level, message]) => level === 'warn' && message.includes(`reading the activity of '${ids[2]}' failed`)), true)
    /* An idle Session remains deletable. */
    assert.equal(row(ids[0]).running, false)
    assert.equal(row(ids[0]).canDelete, true)

    /* Warm lists: titles and advisory counts are cached, so only the activity
     * queries happen — still one per Session and still bounded. */
    const times = []
    for (let index = 0; index < 3; index += 1) {
      stats.calls = 0
      stats.max = 0
      const started = performance.now()
      const again = await service.listSessions(ctx)
      times.push(performance.now() - started)
      assert.equal(again.active.length, 300)
      assert.equal(stats.calls, 300, 'the advisory missing-cache walk reuses the same answer and asks no second time')
      assert.equal(stats.max > 1 && stats.max <= 16, true)
    }
    times.sort((left, right) => left - right)
    /* Call counts and the concurrency bound above are the deterministic budget;
     * the wall-clock guard is deliberately generous (the measured median is a
     * few milliseconds) so a loaded CI machine cannot make it flaky. */
    assert.equal(times[1] < 250, true, `300 rows with four providers took ${Math.round(times[1])}ms`)
  } finally {
    await fx.destroyFixture(state)
  }
})

test('ST-12: the pooled reader keeps delete admission fail-closed for active and throwing providers', async () => {
  const state = await fx.createFixture()
  try {
    const ids = ['session-idle', 'session-job', 'session-error']
    fx.addWorkspace(state, 'W1', ids)
    for (const id of ids) await fx.addSession(state, id, { archived: true })
    const ctx = fx.contextOf(state)
    installProviders(ctx, { activeId: 'session-job', errorId: 'session-error' })
    const service = createService({ homeDir: state.home })
    const outcome = await service.deleteMany(ctx, ids, { force: true })
    assert.deepEqual(outcome.deleted.map((item) => item.id), ['session-idle'])
    assert.deepEqual(outcome.failed, [
      { id: 'session-job', error: 'active' },
      { id: 'session-error', error: 'active' },
    ])
    const exists = async (path) => fs.stat(path).then(() => true, () => false)
    assert.equal(await exists(fx.logPath(state, 'session-job')), true)
    assert.equal(await exists(fx.logPath(state, 'session-error')), true)
    assert.equal(await exists(fx.logPath(state, 'session-idle')), false)
    assert.equal(state.logs.some(([level, message]) => level === 'warn' && message.includes('activity waterfall could not be read')), true)
  } finally {
    await fx.destroyFixture(state)
  }
})
