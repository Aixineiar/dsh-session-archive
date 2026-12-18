// TK-30 (absorb A2): orphan-subagent diagnose + clean, the safety net under a
// cascade. Two hard gates: only `origin:'subagent'`, and the parent confirmed
// physically absent — a corrupt-header or read-fault parent is never an orphan.
import test from 'node:test'
import assert from 'node:assert/strict'
import * as fs from 'node:fs/promises'

import { createService } from '../lib/archive-service.js'
import * as fx from './helpers.js'

async function exists(path) {
  try {
    await fs.stat(path)
    return true
  } catch {
    return false
  }
}

/** Parent + subagent child; the parent is then removed (or corrupted) out of band. */
async function orphanFixture(state, mode = 'gone') {
  fx.addWorkspace(state, 'W1', ['p'])
  await fx.addSession(state, 'p', { archived: true })
  await fx.addSession(state, 'c', { origin: 'subagent', parent: 'p' })
  if (mode === 'gone') {
    await fs.rm(fx.sessionDir(state, 'p'), { recursive: true, force: true })
    state.snapshots.delete('p')
    state.records.delete('p')
    state.accounts.get('W1').delete('p')
    state.archived.delete('p')
  } else if (mode === 'corrupt') {
    fx.makeCorruptHeader(state, 'p')
    state.accounts.get('W1').delete('p')
    state.archived.delete('p')
    fx.installFindLog(state, fx.physicalFindLog(state))
  }
}

test('TK-30: diagnose finds a subagent whose parent is physically gone', async () => {
  const state = await fx.createFixture()
  try {
    await orphanFixture(state, 'gone')
    const service = createService({ homeDir: state.home })
    const payload = await service.diagnoseOrphans(fx.contextOf(state))
    assert.equal(payload.ok, true)
    assert.equal(payload.count, 1)
    assert.equal(payload.items[0].id, 'c')
    assert.equal(payload.items[0].parent, 'p')
  } finally {
    await fx.destroyFixture(state)
  }
})

test('TK-30: clean removes the orphan through the normal pipeline', async () => {
  const state = await fx.createFixture()
  try {
    await orphanFixture(state, 'gone')
    const log = fx.logPath(state, 'c')
    const service = createService({ homeDir: state.home })
    const outcome = await service.cleanOrphans(fx.contextOf(state), [])
    assert.equal(outcome.deleted.length, 1)
    assert.equal(outcome.deleted[0].id, 'c')
    assert.equal(outcome.deleted[0].complete, true)
    assert.equal(await exists(log), false)
  } finally {
    await fx.destroyFixture(state)
  }
})

test('TK-30: a live parent means no orphan, and an explicit id is skipped', async () => {
  const state = await fx.createFixture()
  try {
    await orphanFixture(state, 'present')
    const service = createService({ homeDir: state.home })
    const ctx = fx.contextOf(state)
    const diagnosed = await service.diagnoseOrphans(ctx)
    assert.equal(diagnosed.count, 0)
    const outcome = await service.cleanOrphans(ctx, ['c'])
    assert.equal(outcome.deleted.length, 0)
    assert.equal(outcome.skipped.some((item) => item.id === 'c' && item.reason === 'parent-present'), true)
  } finally {
    await fx.destroyFixture(state)
  }
})

test('TK-30: a corrupt-header parent is physically present, so the child is not an orphan', async () => {
  const state = await fx.createFixture()
  try {
    await orphanFixture(state, 'corrupt')
    const service = createService({ homeDir: state.home })
    const ctx = fx.contextOf(state)
    assert.equal((await service.diagnoseOrphans(ctx)).count, 0)
    const outcome = await service.cleanOrphans(ctx, ['c'])
    assert.equal(outcome.deleted.length, 0)
    assert.equal(outcome.skipped.some((item) => item.id === 'c' && item.reason === 'parent-present'), true)
    assert.equal(await exists(fx.logPath(state, 'c')), true)
  } finally {
    await fx.destroyFixture(state)
  }
})

test('TK-30: a running orphan is refused and a resident one is not force-deleted', async () => {
  const state = await fx.createFixture()
  try {
    await orphanFixture(state, 'gone')
    state.running.add('c')
    state.live.add('c')
    const service = createService({ homeDir: state.home })
    const outcome = await service.cleanOrphans(fx.contextOf(state), ['c'])
    assert.equal(outcome.deleted.length, 0)
    assert.equal(outcome.skipped.some((item) => item.id === 'c' && item.reason === 'running'), true)
    assert.equal(await exists(fx.logPath(state, 'c')), true)
  } finally {
    await fx.destroyFixture(state)
  }
})

test('TK-30: an explicit non-subagent id is skipped, never deleted', async () => {
  const state = await fx.createFixture()
  try {
    fx.addWorkspace(state, 'W1', ['plain'])
    await fx.addSession(state, 'plain', { archived: true })
    const service = createService({ homeDir: state.home })
    const outcome = await service.cleanOrphans(fx.contextOf(state), ['plain'])
    assert.equal(outcome.deleted.length, 0)
    assert.equal(outcome.skipped.some((item) => item.id === 'plain' && item.reason === 'not-subagent'), true)
    assert.equal(await exists(fx.logPath(state, 'plain')), true)
  } finally {
    await fx.destroyFixture(state)
  }
})

test('TK-30: a dry run plans the orphan and changes nothing', async () => {
  const state = await fx.createFixture()
  try {
    await orphanFixture(state, 'gone')
    const service = createService({ homeDir: state.home })
    const outcome = await service.cleanOrphans(fx.contextOf(state), [], { dryRun: true })
    assert.deepEqual(outcome.planned, ['c'])
    assert.equal(outcome.deleted.length, 0)
    assert.equal(await exists(fx.logPath(state, 'c')), true)
  } finally {
    await fx.destroyFixture(state)
  }
})
