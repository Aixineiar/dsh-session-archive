// TK-29 (absorb A1): a Session's spill directory (oversized tool output) is user
// content and leaves with it; a survivor keeps the delete incomplete, not "done".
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

test('TK-29: the preview counts spill files and bytes', async () => {
  const state = await fx.createFixture()
  try {
    fx.addWorkspace(state, 'W1', ['session-a'])
    await fx.addSession(state, 'session-a', { archived: true, bytes: 100 })
    fx.installSpillStore(state)
    await fx.addSpillFile(state, 'session-a', 'aaaa-output', 'x'.repeat(40))
    const service = createService({ homeDir: state.home })
    const outcome = await service.deleteMany(fx.contextOf(state), ['session-a'], { dryRun: true, force: true })
    const row = outcome.planned[0]
    assert.equal(row.spill.files, 1)
    assert.equal(row.spill.bytes, 40)
    assert.equal(row.bytes, 140)
  } finally {
    await fx.destroyFixture(state)
  }
})

test('TK-29: a delete removes the spill directory and reports its bytes', async () => {
  const state = await fx.createFixture()
  try {
    fx.addWorkspace(state, 'W1', ['session-a'])
    await fx.addSession(state, 'session-a', { archived: true })
    fx.installSpillStore(state)
    const dir = fx.spillDir(state, 'session-a')
    await fx.addSpillFile(state, 'session-a')
    const service = createService({ homeDir: state.home })
    const outcome = await service.deleteMany(fx.contextOf(state), ['session-a'])
    assert.equal(outcome.deleted.length, 1)
    assert.equal(outcome.deleted[0].complete, true)
    assert.equal(outcome.deleted[0].spill.files, 1)
    assert.equal(await exists(dir), false)
  } finally {
    await fx.destroyFixture(state)
  }
})

test('TK-29: a spill removal failure keeps the delete incomplete and converges on retry', async () => {
  const state = await fx.createFixture()
  try {
    fx.addWorkspace(state, 'W1', ['session-a'])
    await fx.addSession(state, 'session-a', { archived: true })
    fx.installSpillStore(state)
    const dir = fx.spillDir(state, 'session-a')
    await fx.addSpillFile(state, 'session-a')
    let refuse = true
    const effects = {
      rm: async (path, options) => {
        if (refuse && path === dir) {
          const error = new Error('EPERM: operation not permitted')
          error.code = 'EPERM'
          throw error
        }
        return fs.rm(path, options)
      },
    }
    const service = createService({ homeDir: state.home, effects })
    const ctx = fx.contextOf(state)

    const first = await service.deleteMany(ctx, ['session-a'])
    assert.equal(first.partial.length, 1)
    assert.equal(first.partial[0].detail, 'spill-failed')
    assert.equal(first.deleted[0].complete, false)
    /* The archive entry is the retry handle: it must survive the partial. */
    assert.equal(state.archived.has('session-a'), true)
    assert.equal(await exists(dir), true)

    refuse = false
    const second = await service.deleteMany(ctx, ['session-a'])
    assert.equal(second.deleted.length, 1)
    assert.equal(second.deleted[0].complete, true)
    assert.equal(await exists(dir), false)
  } finally {
    await fx.destroyFixture(state)
  }
})

test('TK-29: no spill backend means no spill footprint, disclosed as zero', async () => {
  const state = await fx.createFixture()
  try {
    fx.addWorkspace(state, 'W1', ['session-a'])
    await fx.addSession(state, 'session-a', { archived: true })
    const service = createService({ homeDir: state.home })
    const outcome = await service.deleteMany(fx.contextOf(state), ['session-a'])
    assert.equal(outcome.deleted.length, 1)
    assert.equal(outcome.deleted[0].complete, true)
    assert.deepEqual(outcome.deleted[0].spill, { files: 0, bytes: 0 })
  } finally {
    await fx.destroyFixture(state)
  }
})
