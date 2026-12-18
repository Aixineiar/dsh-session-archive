// TK-28 (absorb A3): physical-absence triple confirmation + stat-failure evidence.
// The jsonl backend answers `undefined` from stat/list for a corrupt-header log
// that is still on disk; a single blind answer must never decide "gone".
import test from 'node:test'
import assert from 'node:assert/strict'
import * as fs from 'node:fs/promises'

import { createService } from '../lib/archive-service.js'
import { physicalAbsence } from '../lib/footprint.js'
import * as fx from './helpers.js'

async function exists(path) {
  try {
    await fs.stat(path)
    return true
  } catch {
    return false
  }
}

test('TK-28: a corrupt-header Session is planned from physical evidence, not called a ghost', async () => {
  const state = await fx.createFixture()
  try {
    fx.addWorkspace(state, 'W1', ['session-a'])
    await fx.addSession(state, 'session-a', { archived: true })
    const log = fx.logPath(state, 'session-a')
    fx.makeCorruptHeader(state, 'session-a')
    fx.installFindLog(state, fx.physicalFindLog(state))
    const service = createService({ homeDir: state.home })
    const ctx = fx.contextOf(state)

    const footprint = await service.footprint(ctx, ['session-a'])
    assert.equal(footprint.items[0].kind, 'stored')

    const outcome = await service.deleteMany(ctx, ['session-a'], { force: true })
    assert.equal(outcome.failed.length, 0)
    assert.equal(outcome.deleted.length, 1)
    assert.equal(outcome.deleted[0].complete, true)
    assert.equal(await exists(log), false)
  } finally {
    await fx.destroyFixture(state)
  }
})

test('TK-28: physicalAbsence confirms a corrupt-header artifact is present three ways', async () => {
  const state = await fx.createFixture()
  try {
    await fx.addSession(state, 'session-a')
    fx.makeCorruptHeader(state, 'session-a')
    fx.installFindLog(state, fx.physicalFindLog(state))
    const ctx = fx.contextOf(state)
    const absence = await physicalAbsence(ctx, 'session-a', { effects: fs, home: state.home })
    assert.equal(absence.missing, false)
    assert.equal(absence.present, true)
    assert.equal(typeof absence.dir, 'string')
  } finally {
    await fx.destroyFixture(state)
  }
})

test('TK-28: a genuinely absent Session is confirmed missing', async () => {
  const state = await fx.createFixture()
  try {
    fx.installFindLog(state, fx.physicalFindLog(state))
    const ctx = fx.contextOf(state)
    const absence = await physicalAbsence(ctx, 'session-gone', { effects: fs, home: state.home })
    assert.equal(absence.missing, true)
    assert.equal(absence.present, false)
  } finally {
    await fx.destroyFixture(state)
  }
})

test('TK-28: stat throwing is accepted only with physical evidence the log is gone', async () => {
  const state = await fx.createFixture()
  try {
    fx.addWorkspace(state, 'W1', ['session-a'])
    await fx.addSession(state, 'session-a', { archived: true })
    const log = fx.logPath(state, 'session-a')
    /* stat fails after the delete; the directory scan is the only proof left. */
    state.statFailures.add('session-a')
    const service = createService({ homeDir: state.home })
    const outcome = await service.deleteMany(fx.contextOf(state), ['session-a'])
    assert.equal(outcome.deleted.length, 1)
    assert.equal(outcome.deleted[0].complete, true)
    assert.equal(await exists(log), false)
    assert.equal(state.logs.some(([level, message]) => level === 'warn' && message.includes('accepting physical evidence')), true)
  } finally {
    await fx.destroyFixture(state)
  }
})

test('TK-28: stat throwing while the log physically survives is refused, not claimed gone', async () => {
  const state = await fx.createFixture()
  try {
    fx.addWorkspace(state, 'W1', ['session-a'])
    await fx.addSession(state, 'session-a', { archived: true })
    const log = fx.logPath(state, 'session-a')
    state.statFailures.add('session-a')
    /* unlink resolves without removing: the file survives every "removal". */
    const service = createService({ homeDir: state.home, effects: { unlink: async () => {} } })
    const outcome = await service.deleteMany(fx.contextOf(state), ['session-a'])
    assert.equal(outcome.deleted.length, 0)
    assert.equal(outcome.failed.length, 1)
    assert.equal(outcome.failed[0].error, 'verify-failed')
    assert.equal(await exists(log), true)
  } finally {
    await fx.destroyFixture(state)
  }
})

test('TK-28: a read fault is never a ghost — the delete refuses and the file survives', async () => {
  const state = await fx.createFixture()
  try {
    fx.addWorkspace(state, 'W1', ['session-a'])
    await fx.addSession(state, 'session-a', { archived: true })
    const log = fx.logPath(state, 'session-a')
    fx.makeCorruptHeader(state, 'session-a')
    fx.installFindLog(state, async () => {
      throw new Error('locate failed')
    })
    const service = createService({ homeDir: state.home })
    const outcome = await service.deleteMany(fx.contextOf(state), ['session-a'], { force: true })
    assert.equal(outcome.deleted.length, 0)
    assert.equal(outcome.failed.length, 1)
    assert.equal(outcome.failed[0].error, 'read-failed')
    assert.equal(await exists(log), true)
  } finally {
    await fx.destroyFixture(state)
  }
})

test('TK-28: residue purge keeps the cache of a physically-present corrupt-header Session', async () => {
  const state = await fx.createFixture()
  try {
    await fx.addSession(state, 'session-a')
    fx.makeCorruptHeader(state, 'session-a')
    fx.installFindLog(state, fx.physicalFindLog(state))
    fx.installProjectionDomain(state)
    state.projection.set('session-a', { title: 'first prompt' })
    const service = createService({ homeDir: state.home })
    const ctx = fx.contextOf(state)

    const dry = await service.purgeResidue(ctx, { dryRun: true })
    assert.equal(dry.planned, 0)
    assert.equal(dry.skipped.some((item) => item.id === 'session-a' && item.reason === 'session-present'), true)

    const outcome = await service.purgeResidue(ctx)
    assert.equal(outcome.removed, 0)
    assert.equal(state.projection.has('session-a'), true)
  } finally {
    await fx.destroyFixture(state)
  }
})
