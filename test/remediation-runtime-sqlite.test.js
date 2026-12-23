/**
 * Real SQLite provider verification (TK-14 / T-Plugin-#2).
 *
 * Opt-in only, using the same environment switch as the real-host smoke:
 * `DSH_REAL_HOST_SMOKE=1`, `DSH_REAL_NODE` (Electron exe) and `DSH_REAL_CLI`
 * (the installed DSH 0.4.0-alpha.1 `.../dsh/lib/bin.js`). The installed provider
 * and Cordis are loaded from the DSH runtime, never from this repository.
 *
 * A throwaway Cordis context starts the real `dsh-session-persistence-sqlite`
 * provider under a fresh temp root, creates and flushes one real Session, then
 * runs the plugin's own `createService` against that provider using the normal
 * test fixture for the Host's workspace/registry/session objects. It asserts
 * the installed provider's stat shape really has no `location`, and that
 * footprint and both delete modes refuse it as `unsupported-backend` without
 * removing the row. No real profile, DSH_HOME, or database is touched.
 *
 * Cleanup is owned by this parent test: it creates the root/home before
 * spawning the helper, waits for the child to exit, then removes every temp
 * directory with a short retry loop for Windows handle release. A cleanup
 * failure is surfaced as a test failure, never swallowed. The helper reports
 * its own fixture-cleanup result in the RESULT payload for the same reason.
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { mkdtemp, stat, writeFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'

const ROOT = fileURLToPath(new URL('..', import.meta.url))
const ENABLED = process.env.DSH_REAL_HOST_SMOKE === '1'
const RUNTIME = process.env.DSH_REAL_NODE || process.execPath
const CLI = process.env.DSH_REAL_CLI || ''

const HELPER = [
  "import { join, dirname, resolve } from 'node:path'",
  "import { pathToFileURL } from 'node:url'",
  "const cli = process.env.DSH_REAL_CLI",
  "const repo = process.env.DSH_REAL_REPO_ROOT",
  "const modules = resolve(dirname(cli), '../../..')",
  "const cordis = await import(pathToFileURL(join(modules, '@deepseek-ai/cordis/lib/index.js')).href)",
  "const sqlite = await import(pathToFileURL(join(modules, '@deepseek-ai/dsh-session-persistence-sqlite/lib/index.js')).href)",
  "const { createService } = await import(pathToFileURL(join(repo, 'lib/archive-service.js')).href)",
  "const fx = await import(pathToFileURL(join(repo, 'test/helpers.js')).href)",
  "const root = process.env.DSH_SQLITE_ROOT",
  "const home = process.env.DSH_SQLITE_HOME",
  "const cctx = new cordis.Context()",
  "const fiber = cctx.plugin(sqlite, { root, compression: 'zstd', listConcurrency: 1, recovery: 'replace', coldAfterDays: 30 })",
  "await fiber.await()",
  "const persistence = cctx.get('sessionPersistence')",
  "const capabilities = typeof persistence.capabilities === 'function' ? persistence.capabilities() : null",
  "const id = 'sqlite-session'",
  "const state = await fx.createFixture()",
  "let result = null",
  "let failure = null",
  "let fixtureCleanupError = null",
  "try {",
  "  await persistence.create({ version: 4, id, createdAt: Date.now(), cwd: root, isSeeded: false })",
  "  await persistence.flush()",
  "  const stat = await persistence.stat(id)",
  "  fx.addWorkspace(state, 'W1', [id])",
  "  state.archived.add(id)",
  "  const ctx = fx.contextOf(state)",
  "  ctx.sessionPersistence = persistence",
  "  const service = createService({ homeDir: home, logger: ctx.logger })",
  "  const footprint = await service.footprint(ctx, [id])",
  "  const dryRun = await service.deleteMany(ctx, [id], { dryRun: true, cascade: true })",
  "  const unforced = await service.deleteMany(ctx, [id], { cascade: true })",
  "  const forced = await service.deleteMany(ctx, [id], { force: true, cascade: true })",
  "  const stillThere = await persistence.stat(id) !== undefined",
  "  const listed = await persistence.list()",
  "  result = {",
  "    capabilities,",
  "    statKeys: Object.keys(stat),",
  "    hasLocation: Object.hasOwn(stat, 'location') || stat.location !== undefined,",
  "    eventCount: stat.eventCount,",
  "    footprint, dryRun, unforced, forced, stillThere, listCount: listed.length,",
  "    fixtureHome: state.home,",
  "  }",
  "} catch (error) {",
  "  failure = error && error.stack ? error.stack : String(error)",
  "} finally {",
  "  try { await fx.destroyFixture(state) } catch (error) { fixtureCleanupError = error && error.stack ? error.stack : String(error) }",
  "}",
  "if (failure !== null) console.log('FAILURE ' + failure)",
  "else console.log('RESULT ' + JSON.stringify({ ...result, fixtureCleanupError }))",
  "process.exit(0)",
  '',
].join('\n')

/**
 * Remove one directory after the child has exited, retrying briefly so a
 * transient Windows handle release cannot leave SQLite files behind. The final
 * error is thrown; callers record it as a test failure.
 */
async function removeWithRetry(path) {
  let lastError
  for (let attempt = 0; attempt < 25; attempt += 1) {
    try {
      await rm(path, { recursive: true, force: true, maxRetries: 0 })
      return
    } catch (error) {
      lastError = error
      if (error?.code === 'ENOENT') return
      await new Promise((done) => setTimeout(done, 80))
    }
  }
  throw new Error(`could not remove temporary path '${path}': ${lastError?.message ?? String(lastError)}`)
}

test('the real installed SQLite provider is refused as unsupported-backend without deleting its row', {
  timeout: 120_000,
  skip: ENABLED && CLI !== ''
    ? false
    : 'real SQLite provider smoke disabled: set DSH_REAL_HOST_SMOKE=1, DSH_REAL_NODE (Electron exe) and DSH_REAL_CLI (app.asar .../dsh/lib/bin.js)',
}, async () => {
  let scratch = null
  let root = null
  let home = null
  let fixtureHome = null
  try {
    scratch = await mkdtemp(join(tmpdir(), 'dsh-archive-sqlite-smoke-'))
    /* The parent owns these directories from before the child starts. */
    root = await mkdtemp(join(tmpdir(), 'dsh-sqlite-root-'))
    home = await mkdtemp(join(tmpdir(), 'dsh-sqlite-home-'))
    const helper = join(scratch, 'provider-smoke.mjs')
    await writeFile(helper, HELPER, 'utf8')
    const run = spawnSync(RUNTIME, [helper], {
      cwd: scratch,
      env: {
        ...process.env,
        ELECTRON_RUN_AS_NODE: '1',
        DSH_HOME: home,
        DSH_REAL_CLI: CLI,
        DSH_REAL_REPO_ROOT: ROOT,
        DSH_SQLITE_ROOT: root,
        DSH_SQLITE_HOME: home,
      },
      encoding: 'utf8',
      timeout: 90_000,
      windowsHide: true,
    })
    const stdout = run.stdout ?? ''
    const stderr = run.stderr ?? ''
    const line = stdout.split(/\r?\n/u).find((entry) => entry.startsWith('RESULT '))
    assert.notEqual(line, undefined, `no RESULT from the provider smoke (status ${String(run.status)}):\n${stdout.slice(-3000)}\n${stderr.slice(-2000)}`)
    const result = JSON.parse(line.slice('RESULT '.length))
    if (typeof result.fixtureHome === 'string' && result.fixtureHome !== '') fixtureHome = result.fixtureHome

    /* The helper must report its own fixture cleanup, and the parent confirms
     * the fixture home is really gone before it starts asserting behavior. */
    assert.equal(result.fixtureCleanupError, null, `fixture cleanup failed inside the helper: ${result.fixtureCleanupError}`)
    await assert.rejects(
      () => stat(result.fixtureHome),
      (error) => error?.code === 'ENOENT',
      'the fixture home must be removed by the helper before the test continues',
    )

    /* 1. The installed 0.4.0-alpha.1 provider itself reports no JSONL location
     * and reports the deletion capability as unsupported, so the plugin's
     * reservation seam is never attempted. */
    assert.deepEqual(result.statKeys.sort(), ['eventCount', 'formatStatus', 'header', 'revision'])
    assert.equal(result.hasLocation, false)
    assert.equal(typeof result.eventCount, 'number')
    assert.deepEqual(result.capabilities, { delete: false })

    /* 2. Footprint refuses the unsupported backend: no bytes field, never a
     * misleading 0-byte/no-artifact footprint. */
    assert.deepEqual(result.footprint, { ok: false, error: 'unsupported-backend' })
    assert.equal(JSON.stringify(result.footprint).includes('bytes'), false, 'no 0-byte footprint for an unsupported backend')

    /* 3. Dry-run, unforced delete and forced delete all refuse with the same code. */
    for (const [label, outcome] of [['dryRun', result.dryRun], ['unforced', result.unforced], ['forced', result.forced]]) {
      assert.equal(outcome.ok, true, `${label}: ${JSON.stringify(outcome)}`)
      assert.deepEqual(outcome.planned ?? [], [], label)
      assert.deepEqual(outcome.deleted ?? [], [], label)
      assert.equal(outcome.failed.length, 1, label)
      assert.equal(outcome.failed[0].id, 'sqlite-session', label)
      assert.equal(outcome.failed[0].error, 'unsupported-backend', label)
    }
    /* 4. The real SQLite row is still there: refusal is not a fake success. */
    assert.equal(result.stillThere, true)
    assert.equal(result.listCount, 1)
  } finally {
    /* The child has exited (spawnSync). Now remove the SQLite root/home and
     * scratch, collecting every cleanup failure and failing the test if any
     * path could not be removed. */
    const cleanupErrors = []
    for (const [label, path] of [
      ['fixture home', fixtureHome],
      ['helper scratch', scratch],
      ['sqlite root', root],
      ['sqlite home', home],
    ]) {
      if (path === null) continue
      try {
        await removeWithRetry(path)
      } catch (error) {
        cleanupErrors.push(new Error(`${label}: ${error.message}`, { cause: error }))
      }
    }
    if (cleanupErrors.length > 0) {
      throw new AggregateError(
        cleanupErrors,
        `SQLite smoke cleanup failed; leftover temp paths may remain: ${cleanupErrors.map((error) => error.message).join('; ')}`,
      )
    }
  }
})
