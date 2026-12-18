/**
 * Cross-half contract for the wire protocol (TK-32 / D2-#1, ST-08).
 *
 * The server and the generated browser bundle must agree on one route path, one
 * token header, and one error vocabulary. The generated client is checked as the
 * artifact (not only its source fragments), and every server `error`/`detail`
 * outlet we can enumerate statically must be covered by the shared table.
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'

import {
  ADMISSION_REASONS,
  ADMISSION_RULES,
  CLIENT_ERROR_CODES,
  ERROR_CODES,
  ERROR_REASONS,
  PACKAGE_NAME,
  PLUGIN_ID,
  ROUTE_PATH,
  TOKEN_HEADER,
} from '../lib/protocol.js'
import * as route from '../lib/route.js'
import dictionaries from '../src/client/dictionaries.js'
import * as util from '../lib/util.js'

const clientSource = await readFile(new URL('../client.js', import.meta.url), 'utf8')
const packageJson = JSON.parse(await readFile(new URL('../package.json', import.meta.url), 'utf8'))
const serverFiles = [
  'lib/route.js',
  'lib/realtime.js',
  'lib/archive-core.js',
  'lib/archive-listing.js',
  'lib/archive-maintenance.js',
  'lib/archive-delete.js',
  'lib/archive-compensation.js',
  'lib/archive-service.js',
  'lib/footprint.js',
  'lib/cache-rebuild.js',
  'lib/tombstones.js',
  'lib/schedule.js',
]
const sources = Object.fromEntries(await Promise.all(serverFiles.map(async (file) => [
  file,
  await readFile(new URL(`../${file}`, import.meta.url), 'utf8'),
])))

/** Parse one JSON literal injected into the generated bundle. */
function injected(name) {
  const match = new RegExp(`^const ${name} = (\\{[^\\n]+\\})$`, 'mu').exec(clientSource)
  assert.notEqual(match, null, `the generated client has no ${name} literal`)
  return JSON.parse(match[1])
}

test('protocol.js is the single source for the package, route and token header', () => {
  assert.equal(packageJson.name, PACKAGE_NAME)
  assert.equal(PLUGIN_ID, 'dsh-session-archive')
  assert.equal(PLUGIN_ID, PACKAGE_NAME.slice(PACKAGE_NAME.lastIndexOf('/') + 1))
  assert.equal(ROUTE_PATH, `/${PLUGIN_ID}/api`)
  assert.equal(TOKEN_HEADER, 'x-dsh-session-archive-token')
  /* route.js re-exports the protocol values for existing importers. */
  assert.equal(route.ROUTE_PATH, ROUTE_PATH)
  assert.equal(route.TOKEN_HEADER, TOKEN_HEADER)
})

test('the generated client bundle injects exactly the shared protocol, reasons, and admission rules', () => {
  assert.deepEqual(injected('PROTOCOL'), {
    packageName: PACKAGE_NAME,
    pluginId: PLUGIN_ID,
    routePath: ROUTE_PATH,
    tokenHeader: TOKEN_HEADER,
  })
  assert.deepEqual(injected('REASONS'), ERROR_REASONS)
  assert.deepEqual(injected('ADMISSION_RULES'), ADMISSION_REASONS)
  /* PLUGIN_ID is injected as a literal too (slot ids derive from it); it must
   * be the same value as PROTOCOL.pluginId. The route/header/path and the
   * tables have no second hand-written copy in the generated bundle. */
  const injectedPluginId = /^const PLUGIN_ID = '([^']+)'$/mu.exec(clientSource)?.[1]
  assert.equal(injectedPluginId, PLUGIN_ID)
  assert.equal(clientSource.includes('const TOKEN_HEADER = \''), false)
  assert.equal(clientSource.includes('const API_PATH = \''), false)
  assert.equal(clientSource.includes('const REASONS = {\n'), false)
})

test('ERROR_CODES and CLIENT_ERROR_CODES partition the keys of ERROR_REASONS', () => {
  const server = new Set(ERROR_CODES)
  const client = new Set(CLIENT_ERROR_CODES)
  assert.equal(server.size, ERROR_CODES.length, 'ERROR_CODES must not repeat a code')
  assert.equal(client.size, CLIENT_ERROR_CODES.length, 'CLIENT_ERROR_CODES must not repeat a code')
  for (const code of server) {
    assert.equal(client.has(code), false, `${code} is both a server and a client-only code`)
    assert.equal(typeof ERROR_REASONS[code], 'string', `${code} has no dictionary key`)
  }
  for (const code of client) assert.equal(typeof ERROR_REASONS[code], 'string', `${code} has no dictionary key`)
  assert.deepEqual(
    [...Object.keys(ERROR_REASONS)].sort(),
    [...new Set([...ERROR_CODES, ...CLIENT_ERROR_CODES])].sort(),
    'every REASONS key is part of one of the two declared lists',
  )
  assert.deepEqual(Object.keys(ADMISSION_REASONS).sort(), [...ADMISSION_RULES].sort())
})

test('every dictionary key named by the protocol exists in all eight languages', () => {
  const languages = Object.keys(dictionaries)
  assert.equal(languages.length, 8)
  const keys = new Set([
    ...Object.values(ERROR_REASONS),
    ...Object.values(ADMISSION_REASONS),
  ])
  for (const language of languages) {
    for (const key of keys) {
      assert.equal(typeof dictionaries[language][key], 'string', `${language} is missing ${key}`)
      assert.notEqual(dictionaries[language][key], '', `${language}.${key} is empty`)
    }
  }
})

/**
 * Literal wire codes emitted by the server sources.
 *
 * The scan covers the shapes that actually reach the page: `error: 'code'`,
 * ternaries inside `error:`, `detail: 'code'`, `kind: 'code'` only where a plan
 * kind is forwarded as a refusal (checked separately below), `refuse(...,
 * 'code')`, and the detail argument of `markPartial`. Human-readable sentences
 * in non-route files are ignored: they are log/internal messages, never a code
 * the page translates (for example the rewind "directory is still there" text).
 */
function serverWireCodes() {
  const found = new Map()
  const add = (file, code) => {
    if (file !== 'lib/route.js' && /\s/u.test(code)) return
    if (!found.has(code)) found.set(code, file)
  }
  for (const [file, source] of Object.entries(sources)) {
    for (const match of source.matchAll(/\berror:\s*'([^']+)'/gu)) add(file, match[1])
    for (const match of source.matchAll(/\berror:\s*[^,\n]*?\?\s*'([^']+)'\s*:\s*'([^']+)'/gu)) {
      add(file, match[1])
      add(file, match[2])
    }
    for (const match of source.matchAll(/\bdetail:\s*'([^']+)'/gu)) add(file, match[1])
    for (const match of source.matchAll(/\brefuse\(\s*outcome,\s*id,\s*'([^']+)'/gu)) add(file, match[1])
    for (const match of source.matchAll(/outcome,\s*'[^']+',\s*'([^']+)'/gu)) add(file, match[1])
  }
  return found
}

test('every statically emitted server error/detail code is in the shared vocabulary and REASONS', () => {
  const found = serverWireCodes()
  /* A scanner that finds nothing would pass vacuously. */
  assert.equal(found.size >= 30, true, `only found ${found.size} codes`)
  const vocabulary = new Set(ERROR_CODES)
  const missing = [...found.entries()].filter(([code]) => !vocabulary.has(code))
  assert.deepEqual(missing, [], `server codes missing from lib/protocol.js: ${JSON.stringify(missing)}`)
  for (const code of found.keys()) {
    assert.equal(Object.hasOwn(ERROR_REASONS, code), true, `${code} has no REASONS mapping`)
  }
  /* The dynamic plan kinds forwarded by `refuse(outcome, id, plan.kind, ...)`
   * are part of the same vocabulary; the unsupported backend is a named refusal
   * as well. */
  for (const code of ['no-artifact', 'unexpected-layout', 'read-failed', 'unsupported-backend']) {
    assert.equal(vocabulary.has(code), true, `${code} must stay in ERROR_CODES`)
  }
  for (const code of ['still-resident', 'still-archived', 'still-pinned', 'still-accounted', 'log-still-present', 'stat-failed']) {
    assert.equal(vocabulary.has(code), true, `${code} is returned through verdict.error`)
  }
})

test('the route refusal vocabulary is a subset of the shared table', async () => {
  const routeSource = sources['lib/route.js']
  for (const match of routeSource.matchAll(/sendJson\(res,\s*\d+,\s*\{[^}]*?error:\s*'([^']+)'/gu)) {
    assert.equal(ERROR_CODES.includes(match[1]), true, `${match[1]} is sent by the route but not declared`)
  }
  for (const rule of ADMISSION_RULES) {
    assert.equal(typeof ADMISSION_REASONS[rule], 'string')
  }
  /* The admission rules the diagnostic can produce are all in the shared map. */
  const failureSource = routeSource.slice(routeSource.indexOf('export function admissionFailure'))
  const reported = [...failureSource.matchAll(/return\s+'([a-z][a-z-]+)'/gu)].map((match) => match[1])
  for (const rule of reported) {
    assert.equal(Object.hasOwn(ADMISSION_REASONS, rule), true, `admission rule ${rule} has no client mapping`)
  }
})

test('shared util helpers keep their documented behavior', () => {
  assert.equal(util.serviceOf({ get: (name) => `service:${name}` }, 'sessions'), 'service:sessions')
  assert.equal(util.serviceOf({ get: () => { throw new Error('lookup failed') } }, 'x'), undefined)
  assert.equal(util.serviceOf({ sessions: 'direct' }, 'sessions'), 'direct')
  assert.equal(util.serviceOf(null, 'sessions'), undefined)
  assert.equal(util.messageOf(null), 'unknown failure')
  assert.equal(util.messageOf(undefined), 'unknown failure')
  assert.equal(util.messageOf('read-failed'), 'read-failed')
  assert.equal(util.messageOf(new Error('read failed')), 'read failed')
  assert.equal(util.messageOf({ message: '' }), '[object Object]')
  assert.equal(util.messageOf(42), '42')
})
