// TK-33 (absorb A6): a hard install-time version gate (engines.dsh, enforced by
// dsh-app-boot/plugin-compatibility) plus the runtime seam gate that refuses mount.
import test from 'node:test'
import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import { fileURLToPath } from 'node:url'

import { apply } from '../index.js'
import * as fx from './helpers.js'

const manifest = JSON.parse(await readFile(fileURLToPath(new URL('../package.json', import.meta.url)), 'utf8'))

test('TK-33: engines.dsh pins the tested 0.3.0-rc.4 range', () => {
  assert.equal(typeof manifest.engines?.dsh, 'string')
  assert.equal(manifest.engines.dsh, '>=0.3.0-rc.4 <0.4.0-0')
  /* The dsh peer is still declared for hosts that read peers instead of engines. */
  for (const name of [
    '@deepseek-ai/dsh',
    '@deepseek-ai/dsh-session-projection-cache',
    '@deepseek-ai/dsh-storage-domain',
  ]) {
    assert.equal(manifest.peerDependencies[name], manifest.engines.dsh, `${name} must track the engine range`)
  }
})

test('TK-33: a Host missing a required seam is refused, not run half-alive', async () => {
  const state = await fx.createFixture()
  try {
    const ctx = fx.contextOf(state)
    delete ctx.sessionPersistence.stat
    let registered = false
    ctx.webServer = { register: () => { registered = true; return () => {} } }
    ctx.effect = () => {}
    apply(ctx)
    assert.equal(registered, false)
    assert.equal(state.logs.some(([level, message]) => level === 'error' && message.includes('not mounted')), true)
  } finally {
    await fx.destroyFixture(state)
  }
})
