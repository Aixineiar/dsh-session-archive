// TK-39 (absorb A13): the directory opener resolves the Session's WORKSPACE
// directory from the Host's own facts (registry path, then header cwd), the
// workspace menu archives by registry id, and the new ops travel the one guarded
// route with the right write/read classification.
import test from 'node:test'
import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'

import { createService } from '../lib/archive-service.js'
import { createArchiveHandler, createTokenStore, TOKEN_HEADER } from '../lib/route.js'
import * as fx from './helpers.js'

/** Drive one request through the real handler with a captured response. */
async function request(handler, body, token) {
  const req = new EventEmitter()
  req.method = 'POST'
  req.url = '/dsh-session-archive/api'
  req.headers = {
    host: '127.0.0.1:9',
    'content-type': 'application/json',
    ...(token === undefined ? {} : { [TOKEN_HEADER]: token }),
  }
  req.socket = { remoteAddress: '127.0.0.1' }
  const res = {
    statusCode: 0,
    headers: {},
    body: '',
    writeHead(status, headers) {
      this.statusCode = status
      Object.assign(this.headers, headers)
    },
    end(chunk) {
      this.body = chunk ?? ''
    },
  }
  const done = handler(req, res).then(() => ({ status: res.statusCode, payload: JSON.parse(res.body) }))
  req.emit('data', Buffer.from(JSON.stringify(body)))
  req.emit('end')
  return done
}

test('TK-39: openDir resolves the workspace directory from the Host facts alone', async () => {
  const state = await fx.createFixture()
  try {
    const { mkdir } = await import('node:fs/promises')
    const { join } = await import('node:path')
    const wsDir = join(state.home, 'workspace')
    await mkdir(wsDir, { recursive: true })
    /* The workspace's default environment main directory wins over the header
     * cwd, exactly as the shell's own workspace accounting names the folder.
     * Workspace domain v3 removed `Workspace.path`; the directory lives on the
     * environment the workspace names. */
    fx.addWorkspace(state, 'W1', ['session-a'], wsDir)
    await fx.addSession(state, 'session-a', { archived: true, cwd: join(state.home, 'not-the-workspace') })
    const service = createService({ homeDir: state.home })
    const ctx = fx.contextOf(state)
    const listed = ctx.workspaceRegistry.list()
    assert.equal('path' in listed[0], false, 'the v3 Workspace entity no longer exposes path')
    assert.equal(listed[0].defaultEnvironmentId, 'env:W1')
    assert.deepEqual(await service.openDir(ctx, 'session-a'), { ok: true, path: wsDir })
    /* No owning workspace: the Session header's cwd is the fallback, and it must
     * be a real directory — the same fact the native open-in-app menu launches. */
    const cwdDir = join(state.home, 'cwd')
    await mkdir(cwdDir, { recursive: true })
    await fx.addSession(state, 'session-b', { archived: true, cwd: cwdDir })
    assert.deepEqual(await service.openDir(ctx, 'session-b'), { ok: true, path: cwdDir })
    /* An owner whose environment cannot be read falls back to the header cwd
     * instead of failing the whole lookup. */
    fx.addWorkspace(state, 'W2', ['session-env-missing'])
    await fx.addSession(state, 'session-env-missing', { archived: true, cwd: cwdDir })
    assert.deepEqual(await service.openDir(ctx, 'session-env-missing'), { ok: true, path: cwdDir })
    /* A ghost has no workspace directory to open. */
    assert.deepEqual(await service.openDir(ctx, 'ghost'), { ok: false, error: 'no-workspace' })
  } finally {
    await fx.destroyFixture(state)
  }
})

test('TK-39: a workspace directory that is not a live directory is refused, not launched', async () => {
  const state = await fx.createFixture()
  try {
    const { writeFile } = await import('node:fs/promises')
    const { join } = await import('node:path')
    /* A registry path whose folder was removed since the header was written. */
    fx.addWorkspace(state, 'W1', ['session-a'], join(state.home, 'gone'))
    await fx.addSession(state, 'session-a', { archived: true })
    const service = createService({ homeDir: state.home })
    const ctx = fx.contextOf(state)
    assert.deepEqual(await service.openDir(ctx, 'session-a'), { ok: false, error: 'workspace-missing' })
    /* A relative cwd is not a launchable path. */
    await fx.addSession(state, 'session-rel', { cwd: 'relative/path' })
    assert.deepEqual(await service.openDir(ctx, 'session-rel'), { ok: false, error: 'no-workspace' })
    /* A file is not a folder. */
    const filePath = join(state.home, 'file.txt')
    await writeFile(filePath, 'x')
    await fx.addSession(state, 'session-file', { cwd: filePath })
    assert.deepEqual(await service.openDir(ctx, 'session-file'), { ok: false, error: 'workspace-missing' })
    /* The client never supplies a path: an unknown id resolves nothing. */
    assert.deepEqual(await service.openDir(ctx, 'no-such-session'), { ok: false, error: 'no-workspace' })
  } finally {
    await fx.destroyFixture(state)
  }
})

test('TK-39: archiveWorkspace archives the registry membership by id', async () => {
  const state = await fx.createFixture()
  try {
    fx.addWorkspace(state, 'W1', ['session-a', 'session-b'])
    fx.addWorkspace(state, 'W2', ['session-c'])
    await fx.addSession(state, 'session-a')
    await fx.addSession(state, 'session-b')
    await fx.addSession(state, 'session-c')
    const service = createService({ homeDir: state.home })
    const ctx = fx.contextOf(state)
    const outcome = await service.archiveWorkspace(ctx, 'W1')
    assert.deepEqual(outcome.done.sort(), ['session-a', 'session-b'])
    assert.equal(state.archived.has('session-c'), false)
    assert.deepEqual(await service.archiveWorkspace(ctx, 'nope'), { ok: false, error: 'unknown-workspace' })
    assert.deepEqual(await service.archiveWorkspace(ctx, ''), { ok: false, error: 'invalid-id' })
  } finally {
    await fx.destroyFixture(state)
  }
})

test('TK-39: the new ops dispatch over the guarded route; reads do not wake pages', async () => {
  const state = await fx.createFixture()
  try {
    const { mkdir } = await import('node:fs/promises')
    const { join } = await import('node:path')
    const wsDir = join(state.home, 'ws')
    await mkdir(wsDir, { recursive: true })
    fx.addWorkspace(state, 'W1', ['session-a'], wsDir)
    await fx.addSession(state, 'session-a', { archived: true })
    fx.installSessionEvents(state, 'session-a', [
      { type: 'user/message', seq: 0, data: { message: { role: 'user', content: 'hello route' } } },
    ])
    fx.installProjectionCache(state)
    const service = createService({ homeDir: state.home })
    const ctx = fx.contextOf(state)
    const tokens = createTokenStore()
    const published = []
    const handler = createArchiveHandler({ ctx, service, tokens, hub: { publish: (kind) => published.push(kind) } })
    const token = tokens.issue()

    const dir = await request(handler, { op: 'openDir', ids: ['session-a'] }, token)
    assert.equal(dir.payload.ok, true)
    const diagnosis = await request(handler, { op: 'diagnoseCaches' }, token)
    assert.equal(diagnosis.payload.count, 1)
    /* None of the reads published a change frame. */
    assert.deepEqual(published, [])

    const idle = await request(handler, { op: 'idleArchive', days: 30, dryRun: true }, token)
    assert.equal(idle.payload.ok, true)
    const rebuild = await request(handler, { op: 'rebuildCaches', items: diagnosis.payload.items }, token)
    assert.deepEqual(rebuild.payload.rebuilt, ['session-a'])
    const workspace = await request(handler, { op: 'archiveWorkspace', workspaceId: 'W1' }, token)
    assert.deepEqual(workspace.payload.done, [])
    /* Every accepted write woke the pages; the dry run did not. */
    assert.deepEqual(published, ['changed', 'changed'])

    /* Validation refusals travel as short codes. */
    const badDays = await request(handler, { op: 'idleArchive', days: 0 }, token)
    assert.equal(badDays.payload.error, 'invalid-days')
    /* A write without a token is still refused. */
    const noToken = await request(handler, { op: 'idleArchive', days: 30 })
    assert.equal(noToken.status, 403)
  } finally {
    await fx.destroyFixture(state)
  }
})
