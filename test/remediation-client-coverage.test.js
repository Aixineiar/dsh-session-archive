// TK-48 / D12-#1: browser-side coverage, measured separately from the Node host.
//
// The browser half never runs as a normal module graph: test/client.test.js
// compiles the generated bundle with `vm.Script({ filename: 'client.js' })` and
// runs it in a sandbox. Node's built-in V8 coverage can see that script only
// when NODE_V8_COVERAGE is set BEFORE the process starts, and node --test runs
// each test file in its own child process. This test therefore spawns one child
// `node --test` over the two browser-half suites with a private
// NODE_V8_COVERAGE directory, then aggregates the JSON coverage into two tables:
// the vm-executed browser bundle (`client.js`) and the Node-side modules those
// tests loaded (build script, protocol, dictionaries...). No dependency is
// added; the report is printed, and optionally written when
// DSH_CLIENT_COVERAGE_OUT is set.
//
//   node --test test/remediation-client-coverage.test.js
//   DSH_CLIENT_COVERAGE_OUT=tmp/client-coverage.md node --test test/remediation-client-coverage.test.js
import test from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const here = dirname(fileURLToPath(import.meta.url))
const ROOT = resolve(here, '..')
const ROOT_URL = pathToFileURL(ROOT).href + '/'

/** Split source into line records with absolute offsets (LF line endings). */
function lineModel(source) {
  const lines = []
  let offset = 0
  for (const text of source.split('\n')) {
    lines.push({ start: offset, end: offset + text.length, text })
    offset += text.length + 1
  }
  return lines
}

/** Is this line worth counting as executable source (not blank / a comment)? */
function isCodeLine(text) {
  const trimmed = text.trim()
  if (trimmed === '') return false
  if (trimmed.startsWith('//') || trimmed.startsWith('/*') || trimmed.startsWith('*') || trimmed.startsWith('*/')) return false
  return true
}

/** Non-blank code lines whose first code character falls in an executed V8 range. */
function coveredLineSet(source, functions) {
  const lines = lineModel(source)
  const ranges = []
  for (const fn of functions) for (const range of fn.ranges ?? []) ranges.push(range)
  const covered = new Set()
  let total = 0
  for (let index = 0; index < lines.length; index += 1) {
    const line = lines[index]
    if (!isCodeLine(line.text)) continue
    total += 1
    const offset = line.start + (line.text.length - line.text.trimStart().length)
    /* The innermost range containing the line's first code character decides
     * whether that line executed (V8 block coverage nests uncovered branches
     * inside covered functions). */
    let best = null
    for (const range of ranges) {
      if (range.startOffset <= offset && offset < range.endOffset) {
        if (best === null || (range.endOffset - range.startOffset) < (best.endOffset - best.startOffset)) best = range
      }
    }
    if (best !== null && best.count > 0) covered.add(index + 1)
  }
  return { covered, total }
}

const percent = (covered, total) => (total === 0 ? '0.0' : ((covered / total) * 100).toFixed(1))

test('TK-48: browser-half coverage is collected from vm execution with NODE_V8_COVERAGE and reported separately from host modules', { timeout: 180000 }, async () => {
  const coverageDir = await mkdtemp(join(tmpdir(), 'dsh-archive-client-cov-'))
  try {
    for (const suite of ['test/client.test.js', 'test/remediation-client-fallback.test.js']) {
      /* A nested `node --test` that inherits NODE_TEST_CONTEXT runs as a
       * grandchild of the outer test runner and writes no coverage file. Strip
       * it so each suite is a standalone process whose V8 coverage is flushed
       * into our private directory. */
      const env = { ...process.env, NODE_V8_COVERAGE: coverageDir, DSH_CLIENT_COVERAGE_CHILD: '1' }
      delete env.NODE_TEST_CONTEXT
      const child = spawnSync(process.execPath, ['--test', suite], {
        cwd: ROOT,
        env,
        encoding: 'utf8',
        timeout: 150000,
      })
      assert.equal(child.status, 0, `browser-half test child ${suite} failed (status ${child.status})\n${child.stdout ?? ''}\n${child.stderr ?? ''}`)
    }

    /* url -> { functions: Map(key -> executed), coveredLines: Set<number>, total: number, source?: string } */
    const scripts = new Map()
    const files = (await readdir(coverageDir)).filter((name) => name.endsWith('.json'))
    assert.equal(files.length > 0, true, 'NODE_V8_COVERAGE produced no JSON files')
    const sourceCache = new Map()
    const sourceOf = async (url) => {
      if (sourceCache.has(url)) return sourceCache.get(url)
      let text = null
      if (url === 'client.js' || url.endsWith('/client.js')) text = await readFile(join(ROOT, 'client.js'), 'utf8')
      else if (url.startsWith(ROOT_URL) && !url.includes('/test/')) text = await readFile(fileURLToPath(url), 'utf8')
      sourceCache.set(url, text)
      return text
    }
    for (const name of files) {
      const data = JSON.parse(await readFile(join(coverageDir, name), 'utf8'))
      for (const script of data.result ?? []) {
        const url = String(script.url ?? '')
        const source = await sourceOf(url)
        if (source === null) continue
        const entry = scripts.get(url) ?? {
          covered: new Set(), total: coveredLineSet(source, []).total, functions: new Map(), source,
        }
        entry.total = coveredLineSet(source, []).total
        const lines = coveredLineSet(source, script.functions ?? [])
        for (const line of lines.covered) entry.covered.add(line)
        for (const fn of script.functions ?? []) {
          const first = (fn.ranges ?? [])[0]
          const key = `${fn.functionName || '<anonymous>'}@${first?.startOffset ?? -1}`
          const executed = (first?.count ?? 0) > 0
          entry.functions.set(key, entry.functions.get(key) === true || executed)
        }
        scripts.set(url, entry)
      }
    }

    const browser = scripts.get('client.js') ?? [...scripts.entries()].find(([url]) => url.endsWith('/client.js'))?.[1]
    assert.ok(browser !== undefined, 'the vm-executed client.js script must appear in V8 coverage; check vm.Script filename mapping')
    assert.equal(browser.total > 1500, true, `client.js code-line count looks wrong: ${browser.total}`)
    const browserFunctions = [...browser.functions.values()]
    const browserExecuted = browserFunctions.filter(Boolean).length
    assert.equal(browser.covered.size > 300, true, `browser-half coverage suspiciously low: ${browser.covered.size}/${browser.total}`)

    const host = [...scripts.entries()]
      .filter(([url]) => url !== 'client.js' && !url.endsWith('/client.js') && url.startsWith(ROOT_URL))
      .map(([url, entry]) => ({
        path: fileURLToPath(url).slice(ROOT.length + 1).replace(/\\/g, '/'),
        covered: entry.covered.size,
        total: entry.total,
        functions: entry.functions.size === 0 ? 0 : [...entry.functions.values()].filter(Boolean).length / entry.functions.size,
      }))
      .filter((entry) => entry.total > 0)
      .sort((a, b) => a.path.localeCompare(b.path))

    const lines = [
      '# Client coverage report (TK-48)',
      '',
      'Command: `node --test test/remediation-client-coverage.test.js` (spawns `node --test test/client.test.js test/remediation-client-fallback.test.js` with `NODE_V8_COVERAGE`; no dependency added).',
      'Metric: non-blank, non-comment source lines; a line is covered when the innermost V8 range containing its first code character has `count > 0`. Browser rows and host rows are collected from the same run and reported separately.',
      '',
      '## 浏览器端（vm 内执行 client.js）',
      '',
      '| Bundle | Code lines | Covered | Line coverage | Executed functions |',
      '|---|---:|---:|---:|---:|',
      `| client.js | ${browser.total} | ${browser.covered.size} | ${percent(browser.covered.size, browser.total)}% | ${browserExecuted}/${browserFunctions.length} |`,
      '',
      '## Node 主机侧（本次运行加载的仓内模块，不含 test/）',
      '',
      '| Module | Code lines | Covered | Line coverage | Executed functions |',
      '|---|---:|---:|---:|---:|',
      ...host.map((entry) => `| ${entry.path} | ${entry.total} | ${entry.covered} | ${percent(entry.covered, entry.total)}% | ${(entry.functions * 100).toFixed(1)}% |`),
      '',
    ]
    const report = lines.join('\n')
    console.log(report)
    if (typeof process.env.DSH_CLIENT_COVERAGE_OUT === 'string' && process.env.DSH_CLIENT_COVERAGE_OUT !== '') {
      const target = resolve(ROOT, process.env.DSH_CLIENT_COVERAGE_OUT)
      await mkdir(dirname(target), { recursive: true })
      await writeFile(target, report, 'utf8')
    }
    assert.equal(host.some((entry) => entry.path === 'scripts/build-client.mjs'), true, 'host-side table includes the build script')
    assert.equal(host.some((entry) => entry.path === 'lib/protocol.js'), true, 'host-side table includes the shared protocol module')
  } finally {
    await rm(coverageDir, { recursive: true, force: true })
  }
})
