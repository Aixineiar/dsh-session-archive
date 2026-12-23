/**
 * Real DSH 0.4.0-alpha.1 host smoke (TK-49 / TK-2 reuse).
 *
 * Opt-in only. Without `DSH_REAL_HOST_SMOKE=1` this test is skipped: CI images
 * do not ship a DeepSeek Harness runtime, and a skip is reported as a skip, not
 * as a pass. With the env below it boots the real CLI against a throwaway
 * `DSH_HOME`, installs the plugin there, seeds one real JSONL Session with the
 * installed 0.4.0-alpha.1 persistence provider, authenticates through the real
 * Web session cookie, confirms the bundle is part of the boot page, and drives
 * the real Host route through archive -> list -> unarchive -> list -> archive
 * (workspace batch) -> openDir -> footprint -> delete dry-run -> delete. The
 * seeded workspace uses the 0.4.0-alpha.1 domain v3 shape (a default environment
 * owns the directory; the Workspace record has no path) so openDir proves the
 * environment-based resolution against the real registry. A completed delete
 * must remove the seeded real session file through the Host's deletion
 * reservation (`via: 'seam'`) and release the workspace accounting.
 *
 * Never point `DSH_HOME` at a real profile: this test always creates its own
 * `mkdtemp` home and ignores any inherited `DSH_HOME`. It does not edit the
 * repository, install packages globally, or reuse the caller's login.
 *
 * Environment:
 *   DSH_REAL_HOST_SMOKE=1   enable the smoke
 *   DSH_REAL_NODE           executable that runs the CLI (Electron executable
 *                           with ELECTRON_RUN_AS_NODE=1; defaults to node)
 *   DSH_REAL_CLI            path to `@deepseek-ai/dsh/lib/bin.js` (may be inside
 *                           an installed app.asar when DSH_REAL_NODE is Electron)
 *   DSH_REAL_PLUGIN         optional plugin directory or packed tarball to install;
 *                           defaults to this repository (a link install)
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { spawn, spawnSync, execFileSync } from 'node:child_process'
import { mkdir, mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'

import { PACKAGE_NAME, ROUTE_PATH, TOKEN_HEADER } from '../lib/protocol.js'

const ROOT = fileURLToPath(new URL('..', import.meta.url))
const ENABLED = process.env.DSH_REAL_HOST_SMOKE === '1'
const RUNTIME = process.env.DSH_REAL_NODE || process.execPath
const CLI = process.env.DSH_REAL_CLI || ''
const PLUGIN = process.env.DSH_REAL_PLUGIN || ROOT

/** Seed one real JSONL Session through the installed 0.4.0-alpha.1 persistence provider. */
const SEED_SCRIPT = [
  "import { dirname, join, resolve } from 'node:path'",
  "import { pathToFileURL } from 'node:url'",
  "const cli = process.env.DSH_REAL_CLI",
  "const home = process.env.DSH_REAL_HOME",
  "const workspace = process.env.DSH_REAL_WORKSPACE",
  "const modules = resolve(dirname(cli), '../../..')",
  "const cordis = await import(pathToFileURL(join(modules, '@deepseek-ai/cordis/lib/index.js')).href)",
  "const jsonl = await import(pathToFileURL(join(modules, '@deepseek-ai/dsh-session-persistence-jsonl/lib/index.js')).href)",
  "const cctx = new cordis.Context()",
  "const fiber = cctx.plugin(jsonl, { root: join(home, 'sessions') })",
  "await fiber.await()",
  "const persistence = cctx.get('sessionPersistence')",
  "const id = 'real-session'",
  "const handle = await persistence.create({ version: 4, id, createdAt: Date.now(), cwd: workspace, isSeeded: false })",
  "if (typeof handle.flush === 'function') await handle.flush()",
  "if (typeof handle.close === 'function') await handle.close()",
  "if (typeof persistence.flush === 'function') await persistence.flush()",
  "const snapshot = await persistence.stat(id)",
  "console.log('SEEDED ' + JSON.stringify({ id, file: snapshot?.location?.path ?? null, eventCount: snapshot?.eventCount ?? null }))",
  "process.exit(0)",
  '',
].join('\n')

/** Strip temporary credentials from a line before putting it in an error. */
function redact(text) {
  return String(text).replace(/token=[A-Za-z0-9_-]+/g, 'token=<redacted>')
}

/**
 * Kill the host process and any child it left behind.
 * @param child - the spawned CLI process, if still known.
 * @param port - the ephemeral listener port, used to find an orphaned child.
 */
function stopHost(child, port) {
  const kill = (pid) => {
    if (!Number.isInteger(pid) || pid <= 0) return
    if (process.platform === 'win32') {
      try {
        execFileSync('taskkill', ['/pid', String(pid), '/T', '/F'], { stdio: 'ignore', windowsHide: true })
      } catch {
        /* already gone */
      }
      return
    }
    try {
      process.kill(-pid, 'SIGTERM')
    } catch {
      try {
        process.kill(pid, 'SIGTERM')
      } catch {
        /* already gone */
      }
    }
  }
  if (child?.pid !== undefined) kill(child.pid)
  if (port !== undefined && process.platform === 'win32') {
    try {
      const out = execFileSync('powershell.exe', [
        '-NoProfile',
        '-Command',
        `(Get-NetTCPConnection -LocalPort ${Number(port)} -State Listen -ErrorAction SilentlyContinue).OwningProcess`,
      ], { encoding: 'utf8', windowsHide: true, timeout: 5000 })
      for (const value of out.split(/\s+/u)) {
        const pid = Number(value)
        if (Number.isInteger(pid) && pid > 4) kill(pid)
      }
    } catch {
      /* best-effort cleanup */
    }
  }
}

/** Wait until the server process has really closed its listening socket. */
async function waitPortClosed(port, timeoutMs = 4000) {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    try {
      await fetch(`http://127.0.0.1:${port}/`, { redirect: 'manual' })
      await new Promise((done) => setTimeout(done, 100))
    } catch {
      return
    }
  }
}

test('real DSH 0.4.0-alpha.1 host boots the plugin and serves its route', {
  timeout: 180_000,
  skip: ENABLED && CLI !== ''
    ? false
    : 'real DSH host smoke disabled: set DSH_REAL_HOST_SMOKE=1, DSH_REAL_NODE (Electron exe) and DSH_REAL_CLI (app.asar .../dsh/lib/bin.js)',
}, async () => {
  const home = await mkdtemp(join(tmpdir(), 'dsh-archive-realhost-'))
  const workspace = join(home, 'workspace')
  const workspaceEnv = join(home, 'workspace-env')
  const env = {
    ...process.env,
    DSH_HOME: home,
    ELECTRON_RUN_AS_NODE: '1',
  }
  let child = null
  let scriptDir = null
  let sessionFile = null
  let port
  let output = ''
  try {
    await mkdir(workspace, { recursive: true })
    await mkdir(workspaceEnv, { recursive: true })
    /* 1. Install the local package into the throwaway profile. */
    const install = spawnSync(RUNTIME, [CLI, 'plugin', '--profile', 'web', 'add', PLUGIN], {
      cwd: home,
      env,
      encoding: 'utf8',
      timeout: 120_000,
      windowsHide: true,
    })
    assert.equal(install.status, 0, `plugin install failed:\n${redact(install.stdout)}\n${redact(install.stderr)}`)
    const profile = JSON.parse(await readFile(join(home, 'profiles', 'web', 'package.json'), 'utf8'))
    assert.equal(profile.dependencies?.[PACKAGE_NAME] !== undefined, true, 'the profile did not record the plugin dependency')
    assert.equal(profile.dsh?.profile?.bundles?.includes(PACKAGE_NAME), true, 'the plugin was not added to the profile bundles')

    /* 1b. Create one real cold JSONL Session through the installed rc.4
     * persistence provider (not a fixture file): the rest of this smoke drives
     * the plugin's real footprint / dry-run / delete against it. */
    scriptDir = await mkdtemp(join(tmpdir(), 'dsh-archive-realhost-script-'))
    const seedFile = join(scriptDir, 'seed-session.mjs')
    await writeFile(seedFile, SEED_SCRIPT, 'utf8')
    const seed = spawnSync(RUNTIME, [seedFile], {
      cwd: scriptDir,
      env: {
        ...env,
        DSH_REAL_CLI: CLI,
        DSH_REAL_HOME: home,
        DSH_REAL_WORKSPACE: workspace,
      },
      encoding: 'utf8',
      timeout: 60_000,
      windowsHide: true,
    })
    const seedLine = (seed.stdout ?? '').split(/\r?\n/u).find((entry) => entry.startsWith('SEEDED '))
    assert.notEqual(
      seedLine,
      undefined,
      `real JSONL session seeding failed (status ${String(seed.status)}):\n${redact(seed.stdout)}\n${redact(seed.stderr)}`,
    )
    const seeded = JSON.parse(seedLine.slice('SEEDED '.length))
    assert.equal(typeof seeded.file, 'string', 'the provider did not report a session file')
    sessionFile = seeded.file
    assert.equal((await stat(sessionFile)).isFile(), true, 'the seeded real session file is missing before boot')

    /* 1c. Seed the workspace domain in its real v3 shape: the directory belongs
     * to the default environment, not to the Workspace record. The Host's
     * registry migrates nothing here; it opens this v3 file directly. */
    await mkdir(join(home, 'storages'), { recursive: true })
    await writeFile(join(home, 'storages', 'workspace.json'), JSON.stringify({
      unit: { name: 'workspace', version: 3 },
      global: {
        initialized: true,
        workspaceIds: ['ws-real'],
        archivedSessionIds: [],
        pinnedSessionIds: [],
      },
      tables: {
        workspaces: {
          'ws-real': {
            title: 'Real workspace',
            defaultEnvironmentId: 'env-real',
            sessionIds: ['real-session'],
            createdAt: '2026-01-01T00:00:00.000Z',
            updatedAt: '2026-01-01T00:00:00.000Z',
          },
        },
        environments: {
          'env-real': {
            resources: [{ kind: 'dir', path: workspaceEnv }],
            createdAt: '2026-01-01T00:00:00.000Z',
            updatedAt: '2026-01-01T00:00:00.000Z',
          },
        },
      },
    }, null, 2), 'utf8')

    /* 2. Boot the real web host on an ephemeral loopback port. */
    child = spawn(RUNTIME, [CLI, 'web', '--no-open', '--host', '127.0.0.1', '--port', '0'], {
      cwd: workspace,
      env,
      stdio: ['ignore', 'pipe', 'pipe'],
      windowsHide: true,
      detached: process.platform !== 'win32',
    })
    let resolveUrl
    let rejectUrl
    const ready = new Promise((resolve, reject) => {
      resolveUrl = resolve
      rejectUrl = reject
    })
    const consume = (chunk) => {
      output += chunk.toString('utf8')
      const match = /(http:\/\/127\.0\.0\.1:(\d+)\/\?token=[A-Za-z0-9_-]+)/u.exec(output)
      if (match !== null) {
        port = Number(match[2])
        resolveUrl(match[1])
      }
    }
    child.stdout.on('data', consume)
    child.stderr.on('data', consume)
    child.once('exit', (code) => {
      /* The CLI may hand off to a detached server; only an exit before the URL
       * is a startup failure. */
      rejectUrl(new Error(`DSH web exited before printing its URL (code ${String(code)}):\n${redact(output.slice(-4000))}`))
    })
    const timer = setTimeout(() => rejectUrl(new Error(`timed out waiting for the DSH URL:\n${redact(output.slice(-4000))}`)), 45_000)
    let startUrl
    try {
      startUrl = await ready
    } finally {
      clearTimeout(timer)
    }
    const origin = new URL(startUrl).origin
    const tokenUrl = new URL(startUrl)

    /* 3. Log in through the real session cookie handshake, as a browser does. */
    let response = await fetch(tokenUrl, { redirect: 'manual' })
    let cookies = response.headers.getSetCookie?.() ?? []
    if (cookies.length === 0 && response.headers.get('location')) {
      const next = new URL(response.headers.get('location'), tokenUrl)
      response = await fetch(next, { redirect: 'manual' })
      cookies = response.headers.getSetCookie?.() ?? []
    }
    const cookie = cookies.map((entry) => entry.split(';')[0]).join('; ')
    assert.equal(cookie !== '', true, `no session cookie from the real host (status ${response.status})`)
    assert.equal(response.status < 400, true, `login handshake failed with ${response.status}`)

    /* 4. The boot page lists the installed plugin as a client module. */
    const page = await fetch(new URL('/', origin), { headers: { cookie } })
    assert.equal(page.status, 200)
    const html = await page.text()
    assert.equal(html.includes(`${PACKAGE_NAME}/client.js`), true, 'the boot page does not list the plugin client module')

    /* 5. The real Host admits the route and the handler issues a route token. */
    const apiUrl = new URL(ROUTE_PATH, origin)
    const handshake = await fetch(apiUrl, { headers: { cookie } })
    const handshakeText = await handshake.text()
    assert.equal(handshake.status, 200, redact(handshakeText))
    const issued = JSON.parse(handshakeText)
    assert.equal(issued.ok, true)
    assert.equal(issued.route, ROUTE_PATH)
    assert.equal(typeof issued.token, 'string')
    assert.equal(issued.token.length > 0, true)

    /* 6. A real state-reading POST succeeds through the Host gate and token. */
    const listed = await fetch(apiUrl, {
      method: 'POST',
      headers: { 'content-type': 'application/json', cookie, [TOKEN_HEADER]: issued.token },
      body: JSON.stringify({ op: 'list' }),
    })
    const listedText = await listed.text()
    assert.equal(listed.status, 200, redact(listedText))
    const payload = JSON.parse(listedText)
    assert.equal(payload.ok, true)
    assert.equal(Array.isArray(payload.active), true)
    assert.equal(Array.isArray(payload.archived), true)

    /* 6b. A browser-shaped call (same-origin Origin + sec-fetch-site) also passes
     * the real Host gate and the plugin's mirrored admission. */
    const browserLike = await fetch(apiUrl, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        cookie,
        origin,
        'sec-fetch-site': 'same-origin',
        [TOKEN_HEADER]: issued.token,
      },
      body: JSON.stringify({ op: 'list' }),
    })
    const browserText = await browserLike.text()
    assert.equal(browserLike.status, 200, redact(browserText))
    assert.equal(JSON.parse(browserText).ok, true)

    /* 7. A POST without the route token is refused by the plugin's own gate. */
    const anonymous = await fetch(apiUrl, {
      method: 'POST',
      headers: { 'content-type': 'application/json', cookie },
      body: JSON.stringify({ op: 'list' }),
    })
    assert.equal(anonymous.status, 403)
    assert.equal((await anonymous.json()).error, 'unauthorized')

    /* 8. Real Session lifecycle through the actual Host and real JSONL files:
     * archive (so the plugin's list shows the row) -> footprint -> dry-run ->
     * delete. A successful delete must remove the actual seeded session file. */
    const post = async (body, headers = {}) => {
      const result = await fetch(apiUrl, {
        method: 'POST',
        headers: { 'content-type': 'application/json', cookie, [TOKEN_HEADER]: issued.token, ...headers },
        body: JSON.stringify(body),
      })
      const text = await result.text()
      let payload
      try {
        payload = JSON.parse(text)
      } catch {
        payload = null
      }
      return { status: result.status, payload, text }
    }
    const okPost = async (body, label) => {
      const result = await post(body)
      assert.equal(result.status, 200, `${label}: ${redact(result.text)}`)
      assert.equal(result.payload?.ok, true, `${label}: ${redact(result.text)}`)
      return result.payload
    }
    const archived = await okPost({ op: 'archive', ids: ['real-session'] }, 'archive real session')
    assert.equal(Array.isArray(archived.done), true, redact(JSON.stringify(archived)))
    assert.equal(archived.done.includes('real-session'), true, redact(JSON.stringify(archived)))

    const listedAfterArchive = await okPost({ op: 'list' }, 'list archived real session')
    const archiveRow = (listedAfterArchive.archived ?? []).find((row) => row.id === 'real-session')
    assert.notEqual(archiveRow, undefined, redact(JSON.stringify(listedAfterArchive)))
    assert.equal(archiveRow.archived, true)
    assert.equal(archiveRow.workspace, 'Real workspace', redact(JSON.stringify(archiveRow)))

    /* Unarchive restores the Session to the active list, then archive it again
     * so the deletion pipeline runs against the archived state. */
    const restored = await okPost({ op: 'unarchive', ids: ['real-session'] }, 'unarchive real session')
    assert.equal((restored.done ?? []).includes('real-session'), true, redact(JSON.stringify(restored)))
    const listedAfterUnarchive = await okPost({ op: 'list' }, 'list unarchived real session')
    assert.equal((listedAfterUnarchive.archived ?? []).some((row) => row.id === 'real-session'), false)
    assert.equal((listedAfterUnarchive.active ?? []).some((row) => row.id === 'real-session'), true)
    const archivedAgain = await okPost({ op: 'archiveWorkspace', workspaceId: 'ws-real' }, 'archive real workspace again')
    assert.equal((archivedAgain.done ?? []).includes('real-session'), true, redact(JSON.stringify(archivedAgain)))

    /* The folder opener resolves the workspace's default-environment main
     * directory through the real v3 registry (the header cwd is `workspace`,
     * so only the environment path can produce `workspaceEnv`). */
    const opened = await okPost({ op: 'openDir', ids: ['real-session'] }, 'open real session directory')
    assert.equal(opened.ok, true)
    assert.equal(opened.path, workspaceEnv)

    const footprint = await okPost({ op: 'footprint', ids: ['real-session'] }, 'footprint real session')
    const footRow = (footprint.items ?? []).find((row) => row.id === 'real-session')
    assert.notEqual(footRow, undefined, redact(JSON.stringify(footprint)))
    assert.equal(footRow.kind, 'stored', JSON.stringify(footRow))
    assert.equal(footRow.bytes > 0, true, `footprint bytes must name the real JSONL log: ${JSON.stringify(footRow)}`)
    assert.equal((footRow.files ?? []).length >= 1, true, JSON.stringify(footRow))

    const dryRun = await okPost({ op: 'delete', ids: ['real-session'], dryRun: true, cascade: true }, 'dry-run real delete')
    assert.equal((dryRun.deleted ?? []).length, 0, redact(JSON.stringify(dryRun)))
    assert.equal((dryRun.planned ?? []).some((row) => row.id === 'real-session'), true, redact(JSON.stringify(dryRun)))
    assert.equal((await stat(sessionFile)).isFile(), true, 'dry run must not remove the real session file')

    const deleted = await okPost({ op: 'delete', ids: ['real-session'], cascade: true }, 'delete real session')
    assert.equal((deleted.failed ?? []).length, 0, redact(JSON.stringify(deleted)))
    const deletedRow = (deleted.deleted ?? []).find((row) => row.id === 'real-session')
    assert.notEqual(deletedRow, undefined, redact(JSON.stringify(deleted)))
    assert.equal(deletedRow.complete, true, redact(JSON.stringify(deleted)))
    assert.equal(deletedRow.via, 'seam', redact(JSON.stringify(deleted)))
    await assert.rejects(
      () => stat(sessionFile),
      (error) => error?.code === 'ENOENT',
      'the real session file must be gone after a completed delete',
    )
    const listedAfterDelete = await okPost({ op: 'list' }, 'list after real delete')
    assert.equal((listedAfterDelete.archived ?? []).some((row) => row.id === 'real-session'), false, redact(JSON.stringify(listedAfterDelete)))

    /* The real registry released the v3 workspace accounting and archive entry. */
    const workspaceDoc = JSON.parse(await readFile(join(home, 'storages', 'workspace.json'), 'utf8'))
    assert.equal(workspaceDoc.tables.workspaces['ws-real'].sessionIds.includes('real-session'), false)
    assert.equal(workspaceDoc.global.archivedSessionIds.includes('real-session'), false)
  } finally {
    stopHost(child, port)
    if (port !== undefined) await waitPortClosed(port)
    if (scriptDir !== null) await rm(scriptDir, { recursive: true, force: true })
    await rm(home, { recursive: true, force: true })
  }
})
