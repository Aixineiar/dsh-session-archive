// Regression tests: parallel read-only delete previews must not collide on the
// write in-flight lock; side conversations are labelled and side orphans with a
// physically absent parent can be diagnosed and cleaned through the ticketed
// orphan pipeline (without weakening the three-way parent-absence proof).
import test from 'node:test'
import assert from 'node:assert/strict'
import * as fs from 'node:fs/promises'

import { createService } from '../lib/archive-service.js'
import * as fx from './helpers.js'

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

async function exists(path) {
  try {
    await fs.stat(path)
    return true
  } catch {
    return false
  }
}

async function sideParentRemoved(state) {
  fx.addWorkspace(state, 'W1', ['p', 'sc'])
  await fx.addSession(state, 'p', { archived: true })
  await fx.addSession(state, 'sc', { origin: 'side', parent: 'p', bytes: 256 })
  await fs.rm(fx.sessionDir(state, 'p'), { recursive: true, force: true })
  state.snapshots.delete('p')
  state.records.delete('p')
  state.accounts.get('W1').delete('p')
  state.archived.delete('p')
}

test('parallel dry-run previews of the same id never answer busy', async () => {
  const state = await fx.createFixture()
  try {
    fx.addWorkspace(state, 'W1', ['s'])
    await fx.addSession(state, 's', { bytes: 321 })
    const ctx = fx.contextOf(state)
    const baseWaterfall = ctx.waterfall
    /* Slow every activity read so all previews overlap inside admission. */
    ctx.waterfall = async (name, payload, fallback) => {
      await sleep(15)
      return baseWaterfall(name, payload, fallback)
    }
    const service = createService({ homeDir: state.home })
    const results = await Promise.all(Array.from({ length: 12 }, (_, index) =>
      service.deleteMany(ctx, ['s'], { dryRun: true, cascade: index % 2 === 0, force: true })))
    for (const outcome of results) {
      assert.equal(outcome.ok, true)
      assert.deepEqual(outcome.failed, [])
      assert.equal(outcome.planned.length, 1)
      assert.equal(outcome.planned[0].id, 's')
    }
  } finally {
    await fx.destroyFixture(state)
  }
})

test('a dry-run preview is not blocked by a real delete and never clears its in-flight mark', async () => {
  const state = await fx.createFixture()
  try {
    fx.addWorkspace(state, 'W1', ['real'])
    await fx.addSession(state, 'real', { archived: true })
    const ctx = fx.contextOf(state)
    const baseWaterfall = ctx.waterfall
    let released = false
    let releaseGate
    let markEntered
    const gatePromise = new Promise((resolve) => { releaseGate = resolve })
    const enteredPromise = new Promise((resolve) => { markEntered = resolve })
    ctx.waterfall = async (name, payload, fallback) => {
      if (name === 'workspace/session-activity' && payload?.sessionId === 'real' && !released) {
        released = true
        markEntered()
        await gatePromise
      }
      return baseWaterfall(name, payload, fallback)
    }
    const service = createService({ homeDir: state.home })
    const firstReal = service.deleteMany(ctx, ['real'], { dryRun: false, force: true })
    await enteredPromise

    /* Read-only preview runs alongside the in-flight delete and finishes. */
    const preview = await service.deleteMany(ctx, ['real'], { dryRun: true, force: true })
    assert.equal(preview.planned.length, 1)
    assert.deepEqual(preview.failed, [])

    /* The preview finishing must not have dropped the real delete's lock. */
    const secondReal = await service.deleteMany(ctx, ['real'], { dryRun: false, force: true })
    assert.deepEqual(secondReal.failed, [{ id: 'real', error: 'busy' }])

    released = true
    releaseGate()
    const completed = await firstReal
    assert.equal(completed.deleted.length, 1)
    assert.equal(completed.failed.length, 0)
    assert.equal(await exists(fx.logPath(state, 'real')), false)
  } finally {
    await fx.destroyFixture(state)
  }
})

test('an unarchived side conversation with a physically gone parent is diagnosed and cleaned', async () => {
  const state = await fx.createFixture()
  try {
    await sideParentRemoved(state)
    const service = createService({ homeDir: state.home })
    const ctx = fx.contextOf(state)

    const listed = await service.listSessions(ctx)
    const sideRow = listed.active.find((row) => row.id === 'sc')
    assert.equal(sideRow.origin, 'side')
    assert.equal(sideRow.parentMissing, true)
    assert.equal(sideRow.archived, false)

    const diagnosed = await service.diagnoseOrphans(ctx)
    assert.equal(diagnosed.ok, true)
    assert.equal(diagnosed.count, 1)
    assert.equal(diagnosed.items[0].id, 'sc')
    assert.equal(diagnosed.items[0].origin, 'side')

    const outcome = await service.cleanOrphans(ctx, ['sc'])
    assert.equal(outcome.deleted.length, 1)
    assert.equal(outcome.deleted[0].complete, true)
    assert.equal(outcome.failed.length, 0)
    assert.equal(await exists(fx.logPath(state, 'sc')), false)
    assert.equal(state.accounts.get('W1').has('sc'), false)
  } finally {
    await fx.destroyFixture(state)
  }
})

test('a side child whose parent is only corrupt-header on disk is never an orphan', async () => {
  const state = await fx.createFixture()
  try {
    fx.addWorkspace(state, 'W1', ['p', 'sc'])
    await fx.addSession(state, 'p', { archived: true })
    await fx.addSession(state, 'sc', { origin: 'side', parent: 'p' })
    fx.makeCorruptHeader(state, 'p')
    state.accounts.get('W1').delete('p')
    state.archived.delete('p')
    fx.installFindLog(state, fx.physicalFindLog(state))
    const service = createService({ homeDir: state.home })
    const ctx = fx.contextOf(state)

    assert.equal((await service.diagnoseOrphans(ctx)).count, 0)
    const outcome = await service.cleanOrphans(ctx, ['sc'])
    assert.equal(outcome.deleted.length, 0)
    assert.equal(outcome.skipped.some((item) => item.id === 'sc' && item.reason === 'parent-present'), true)
    assert.equal(await exists(fx.logPath(state, 'sc')), true)
    assert.equal((await service.listSessions(ctx)).active.find((row) => row.id === 'sc').parentMissing, false)
  } finally {
    await fx.destroyFixture(state)
  }
})

test('list marks live and cached blank sessions using sessionListMetadata', async () => {
  const state = await fx.createFixture()
  try {
    fx.addWorkspace(state, 'W1', ['live-blank', 'cold-blank', 'normal'])
    await fx.addSession(state, 'live-blank', { live: true })
    await fx.addSession(state, 'cold-blank')
    await fx.addSession(state, 'normal')
    fx.installProjectionCache(state)
    state.projection.set('cold-blank', {
      identity: fx.cacheRecordIdentity(state.snapshots.get('cold-blank').header),
      rows: { sessionListMetadata: { ver: 1, seq: 2, val: { blank: true, lastPromptAt: null } } },
    })
    const ctx = fx.contextOf(state)
    ctx.sessionQuery.getListMetadata = (session) => ({ blank: session.id === 'live-blank', lastPromptAt: null })
    const listed = await createService({ homeDir: state.home }).listSessions(ctx)
    const byId = new Map(listed.active.map((row) => [row.id, row]))
    assert.equal(byId.get('live-blank').blank, true)
    assert.equal(byId.get('cold-blank').blank, true)
    assert.equal(byId.get('normal').blank, false)
    assert.equal(byId.get('normal').origin, null)
  } finally {
    await fx.destroyFixture(state)
  }
})
