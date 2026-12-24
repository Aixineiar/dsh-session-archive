/**
 * The browser half cannot be rendered without the shell, but it can be loaded and
 * driven: these tests evaluate the generated file in a sandbox with a fake module
 * loader and a hand-written React stand-in, then check the plugin face, the
 * dictionaries, the failure vocabulary and the observable page behaviour.
 *
 * Two stand-ins exist on purpose. The seeded one (cheap, no effects) paints a given
 * state and answers "what does the page look like when…". The live one keeps state
 * and effects, so an action, a live frame or a race can be watched instead of
 * assumed.
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import vm from 'node:vm'
import { buildClient } from '../scripts/build-client.mjs'
import dictionaries from '../src/client/dictionaries.js'
import * as protocol from '../lib/protocol.js'

const { name: packageName } = JSON.parse(await readFile(new URL('../package.json', import.meta.url), 'utf8'))

/* Every code the route can put in `error`; the page must never show one raw. */
const SHORT_CODES = [
  'no-artifact', 'unexpected-layout', 'read-failed', 'unlink-failed', 'verify-failed',
  'cache-failed', 'rewind-failed', 'busy', 'not-archived', 'running', 'internal-error', 'active', 'unknown',
  'invalid-id', 'archive-state-unavailable', 'storage-unreadable', 'nothing-to-delete',
  'cache-unavailable', 'cache-write-unconfirmed', 'invalid-days',
  'unknown-workspace', 'header-unreadable',
  'no-workspace', 'workspace-missing',
]

/* Dictionary keys this release adds; every table must carry all of them. */
const NEW_KEYS = [
  'filterLabel', 'reasonNoArtifact', 'reasonUnexpectedLayout', 'reasonReadFailed',
  'reasonUnlinkFailed', 'reasonVerifyFailed', 'reasonCacheFailed', 'reasonBusy',
  'reasonNotArchived', 'reasonRunning', 'reasonInternal', 'reasonUnknown',
  'reasonNothingToDelete', 'deleteChildren', 'accountingBadge', 'accountingLine',
  'progress', 'exportManifest', 'manifestName', 'retentionHint', 'retentionAction',
  'menuDelete', 'deleteForced',
]

/** A React stand-in good enough to build elements and seed hook state eagerly. */
const React = (() => {
  let seeds = []
  let cursor = 0
  return {
    createElement: (type, props, ...children) => ({ type, props, children }),
    Fragment: 'fragment',
    useRef: (value) => ({ current: value }),
    useState: (value) => {
      const index = cursor
      cursor += 1
      const seeded = index < seeds.length ? seeds[index] : value
      return [seeded, () => {}]
    },
    useEffect: () => {},
    useCallback: (fn) => fn,
    useMemo: (fn) => fn(),
    __begin(next) {
      seeds = next ?? []
      cursor = 0
    },
  }
})()

/** Render a provider-less tree by calling function components eagerly. */
function mount(node) {
  if (node === null || node === undefined || typeof node === 'boolean') return null
  if (typeof node === 'string' || typeof node === 'number') return node
  if (Array.isArray(node)) return node.map(mount)
  if (typeof node.type === 'function') {
    const children = node.children.length <= 1 ? node.children[0] : node.children
    return mount(node.type({ ...node.props, children }))
  }
  return { type: node.type, props: node.props, children: node.children.map(mount) }
}

/** A document stub wide enough for the stylesheet install and the dialog focus trap. */
function documentStub(created) {
  return {
    currentScript: { src: 'http://127.0.0.1:9/dsh-session-archive/client.js' },
    querySelector: () => null,
    createElement: () => {
      const node = { dataset: {}, textContent: '' }
      created.push(node)
      return node
    },
    head: { appendChild: () => {} },
    addEventListener: () => {},
    removeEventListener: () => {},
    activeElement: null,
    visibilityState: 'visible',
  }
}

function loadClient(options = {}) {
  const registrations = []
  const created = []
  const sandbox = {
    console,
    URL,
    setTimeout,
    clearTimeout,
    fetch: options.fetch ?? (async () => {
      throw new Error('no network in this test')
    }),
    window: {
      __ModuleLoader__: { load: (registration) => registrations.push(registration) },
      location: { href: 'http://127.0.0.1:9/' },
      addEventListener: () => {},
      removeEventListener: () => {},
      /* Whatever surface a case needs the shell to expose. */
      ...(options.windowExtra ?? {}),
    },
    document: options.document ?? documentStub(created),
    /* Extra globals one case needs: a real `Blob`, a throwing view, and so on. */
    ...(options.globals ?? {}),
  }
  if (options.EventSource !== undefined) sandbox.EventSource = options.EventSource
  vm.createContext(sandbox)
  /* A real filename on the compiled script is what lets NODE_V8_COVERAGE report
   * this sandboxed browser half under `client.js` (see the client coverage
   * report test) instead of as an anonymous vm evaluation. */
  new vm.Script(options.source ?? clientSource, { filename: 'client.js' }).runInContext(sandbox)
  return { registrations, created, sandbox }
}

const clientSource = await readFile(new URL('../client.js', import.meta.url), 'utf8')

/** The plugin face, bound to one module registration and one React stand-in. */
function loadExports(react, options = {}) {
  const { registrations } = loadClient(options)
  const modules = options.modules ?? {}
  return registrations[0].factory((name) => {
    if (name === 'react') return react
    /* A case may inject the Host module table (the primitives, say) to prove the
     * page renders through the shipped controls rather than the fallbacks. */
    if (Object.prototype.hasOwnProperty.call(modules, name)) return modules[name]
    throw new Error(`unexpected require('${name}')`)
  })
}

/** A context that records slot and menu registrations and runs the locale effect. */
function applyWith(ctxExtra = {}) {
  const slots = []
  const menus = []
  const ctx = {
    locale: {
      bind: () => (key) => key,
      register: () => {},
      getSnapshot: () => ({ locale: 'en' }),
      subscribe: () => () => {},
    },
    slots: {
      inject: (name, callback) => callback(),
      register: (spec, component) => {
        slots.push({ spec, component })
        return () => {}
      },
    },
    contextMenus: {
      active: { getSnapshot: () => null, subscribe: () => () => {} },
      register: (contribution) => {
        menus.push(contribution)
        return () => {}
      },
    },
    effect: (callback) => callback(),
    ...ctxExtra,
  }
  return { ctx, slots, menus }
}

/* ------------------------------------------------------------------ build */

test('client.js is exactly what the fragments build', async () => {
  const generated = await buildClient()
  assert.equal(generated, clientSource, 'run node scripts/build-client.mjs and commit the result')
  assert.equal(clientSource.startsWith('/* generated by scripts/build-client.mjs'), true)
})

test('the browser half can be evaluated again in the same realm for a bundle replacement', () => {
  const { sandbox, registrations } = loadClient()
  vm.runInContext(clientSource, sandbox)
  assert.equal(registrations.length, 2)
  assert.equal(registrations[1].id, packageName)
})

/* ----------------------------------------------------------------- plugin */

test('the browser half registers one module and exposes the plugin face', () => {
  const { created, registrations } = loadClient()
  assert.equal(registrations.length, 1)
  assert.equal(registrations[0].id, packageName)
  const exports = loadExports(React)
  assert.deepEqual([...exports.inject], ['slots', 'locale', 'contextMenus'])
  assert.equal(typeof exports.apply, 'function')
  assert.equal(created.length, 0, 'styles are installed by apply, not at import')
})

test('the dictionaries cover every shipped language with the same keys', () => {
  const exports = loadExports(React)
  const registered = []
  const { ctx } = applyWith({
    locale: {
      bind: () => (key) => key,
      register: (namespace, tables) => {
        registered.push({ namespace, tables })
      },
    },
  })
  exports.apply(ctx)
  assert.equal(registered.length, 1)
  assert.equal(registered[0].namespace, 'settings.sessionArchive')
  const tables = registered[0].tables
  assert.deepEqual(Object.keys(tables).sort(), ['de', 'en', 'es', 'fr', 'ja', 'pt', 'ru', 'zh'])
  const base = Object.keys(tables.en).sort()
  assert.equal(base.length > 40, true)
  for (const key of NEW_KEYS) assert.equal(base.includes(key), true, `en is missing ${key}`)
  for (const [language, table] of Object.entries(tables)) {
    assert.deepEqual(Object.keys(table).sort(), base, `${language} has a different key set`)
    for (const [key, value] of Object.entries(table)) {
      assert.equal(typeof value, 'string', `${language}.${key} is not a string`)
      assert.equal(value.trim() === '', false, `${language}.${key} is empty`)
    }
  }
  /* The page ships the same text it builds with: the module is the single source.
   * The tables come back from another realm, so compare them as data. */
  const plain = JSON.parse(JSON.stringify(tables))
  for (const language of Object.keys(dictionaries)) {
    assert.deepEqual(plain[language], dictionaries[language], `${language} drifted from dictionaries.js`)
  }
})

test('apply registers the page, both overlays and the row action', () => {
  const exports = loadExports(React)
  const { ctx, slots, menus } = applyWith()
  exports.apply(ctx)
  assert.deepEqual(slots.map((entry) => entry.spec.name), [
    'settings.section',
    'shell.overlay',
    'settings.section.icon',
    'contextMenu.icon',
    'contextMenu.icon',
    'shell.overlay',
  ])
  assert.equal(slots[0].spec.id, 'session-archive')
  assert.equal(typeof slots[0].spec.label(), 'string')
  assert.equal(slots[2].spec.id, 'session-archive')
  /* Without a Host primitives module in this sandbox, the registrars return the
   * page's fallback inline SVG; the native icon path is covered separately. */
  const archiveGlyph = mount(slots[2].component({ size: 16, active: true }))
  assert.equal(archiveGlyph.type, 'svg')
  assert.equal(archiveGlyph.props['aria-hidden'], 'true')
  assert.equal(archiveGlyph.props.width, 16)
  assert.equal(slots[3].spec.key, 'session-archive.delete')
  assert.equal(slots[4].spec.key, 'session-archive.open-dir')
  const folderGlyph = mount(slots[4].component({ size: 14 }))
  assert.equal(folderGlyph.type, 'svg')
  assert.equal(folderGlyph.props.width, 14)
  assert.equal(slots[5].spec.id, 'session-archive-delete-confirm')
  /* The rows are structured context-menu actions, not the legacy React slot: the
   * footer (afterContent) block sorts by order around the built-in archive (600),
   * so the folder at 500 reads above it and the delete at 700 below. 0.5.0 adds
   * the workspace-family archive action between rename (100) and delete (300). */
  assert.deepEqual(menus.map((entry) => [entry.id, entry.target, entry.order]), [
    ['session.archive-open-dir', 'session', 500],
    ['session.archive-delete', 'session', 700],
    ['session.archive-workspace', 'workspace', 200],
  ])
})

/* -------------------------------------------------------------- rendering */

const sampleRow = (id, overrides = {}) => ({
  id,
  title: `T ${id}`,
  workspace: 'W1',
  archived: false,
  live: false,
  running: false,
  persisted: true,
  ghost: false,
  pendingDelete: false,
  accountingPending: false,
  bytes: 128,
  updatedAt: 1_700_000_000_000,
  canDelete: false,
  ...overrides,
})

const pendingFixture = (overrides = {}) => {
  const items = [{ id: 'session-ok', kind: 'stored', bytes: 512, files: 1, derived: 0, unknown: 1, taken: null }]
  const totals = { sessions: 1, bytes: 512, files: 1, derived: 0, unknown: 1, children: 0 }
  return {
    ids: ['session-ok'],
    requested: ['session-ok'],
    items,
    totals,
    skipped: 1,
    resident: 1,
    derived: 0,
    children: 0,
    cascade: true,
    ...overrides,
  }
}

/** Mount the settings page with seeded hook state and return its mounted tree. */
function renderPage(seeds) {
  const exports = loadExports(React)
  const { ctx, slots } = applyWith()
  exports.apply(ctx)
  const page = slots.find((entry) => entry.spec.name === 'settings.section').component
  React.__begin(seeds)
  return mount(page({}))
}

/** Collect mounted nodes matching one predicate. */
function collect(node, predicate, out = []) {
  if (node === null || node === undefined || typeof node !== 'object') return out
  if (Array.isArray(node)) {
    for (const item of node) collect(item, predicate, out)
    return out
  }
  if (predicate(node)) out.push(node)
  for (const child of node.children ?? []) collect(child, predicate, out)
  return out
}

/** Every text node of a mounted tree, flattened. */
function texts(node, out = []) {
  if (node === null || node === undefined || typeof node === 'boolean') return out
  if (typeof node === 'string' || typeof node === 'number') {
    out.push(String(node))
    return out
  }
  if (Array.isArray(node)) {
    for (const item of node) texts(item, out)
    return out
  }
  for (const child of node.children ?? []) texts(child, out)
  return out
}

const byClass = (node, className) => collect(node, (entry) => entry.props?.className === className)
const rowTitles = (tree) => byClass(tree, 'sa-rowTitle').map((node) => node.children[0])

/** Click the one button whose only child is this label. */
function click(tree, label) {
  const node = collect(tree, (entry) => entry.type === 'button' && entry.children.length === 1 && entry.children[0] === label)[0]
  assert.ok(node !== undefined, `no button labelled '${label}'`)
  node.props.onClick()
}

test('the page renders the loading state without data', () => {
  const tree = renderPage([null, null, null, null, null, null, null, null, null])
  assert.equal(tree.type, 'section')
  assert.equal(tree.props.className, 'sa-page')
  const toolbars = byClass(tree, 'sa-toolbar')
  assert.equal(toolbars.length, 1)
  assert.equal(toolbars[0].children.length, 5, 'filter + refresh + archive all + unarchive all + delete all')
  assert.equal(toolbars[0].props['aria-busy'], undefined)
  /* The list panel is addressed by the filter control's aria-controls. */
  assert.equal(byClass(tree, 'sa-list').length, 0, 'no panel before the first answer')
})

test('the page renders every row shape, both dialogs and the leftover-cache line', () => {
  const data = {
    active: [
      sampleRow('session-live', { live: true }),
      sampleRow('session-open', { live: true, running: true }),
      sampleRow('session-ghost', { persisted: false, ghost: true }),
    ],
    archived: [
      sampleRow('session-ok', { archived: true, canDelete: true }),
      sampleRow('session-running', { archived: true, running: true }),
      sampleRow('session-queued', { archived: true, pendingDelete: true }),
      sampleRow('session-deferred', { archived: true, canDelete: true, live: true }),
      sampleRow('session-partial', { archived: true, canDelete: true, accountingPending: true }),
    ],
    untrackedStored: 2,
    untrackedLive: 1,
    pendingDeletion: ['session-queued'],
    partial: ['session-partial'],
    residueCount: 3,
  }
  const details = {
    'session-ok': {
      state: 'ready',
      item: { kind: 'stored', bytes: 4096, files: [{ name: 'session.v4.jsonl.zstd', bytes: 4096 }], derived: [], cache: false, children: [], unknown: [], lock: false },
    },
  }
  const tree = renderPage(['ready', data, null, 'all', null, pendingFixture(), null, { count: 3 }, details])
  const all = JSON.stringify(tree)
  assert.equal(all.includes('sa-modalBody'), true)
  assert.equal(all.includes('sa-dangerGlyph'), true)
  /* The footprint panel states the attachment rule without inventing a count. */
  assert.equal(all.includes('content-addressed and shared'), true)
  assert.equal(all.includes('Attachment store '), false)
  /* Queue-dependent actions stay out of the toolbar, so its layout is stable. */
  const toolbars = byClass(tree, 'sa-toolbar')
  assert.equal(toolbars.length, 1)
  assert.equal(toolbars[0].children.length, 5)
  /* Pending cleanup, bookkeeping leftovers, leftover cache, the idle organizer
   * (active rows exist) and the retention hint. */
  assert.equal(byClass(tree, 'sa-statusRow').length, 5)
  const lines = texts(tree)
  assert.equal(lines.includes('Bookkeeping pending'), true, 'the row carries the accounting badge')
  assert.equal(lines.some((line) => line.includes('still hold bookkeeping')), true)
  /* Every control the list owns sits under it; nothing jumps into the toolbar. */
  assert.equal(byClass(tree, 'sa-list').length, 1)
})

test('the list panel id matches the filter control aria-controls for every filter', () => {
  const data = { active: [], archived: [], untrackedStored: 0, untrackedLive: 0, pendingDeletion: [], partial: [], residueCount: 0 }
  for (const filter of ['all', 'archived', 'active']) {
    const tree = renderPage(['ready', data, null, filter, null, null, null, null, {}])
    const panels = byClass(tree, 'sa-list')
    assert.equal(panels.length, 1)
    assert.equal(panels[0].props.id, `dsh-session-archive-filter-${filter}-panel`)
    /* The fallback control is a tablist whose button controls that exact panel. */
    const tabs = collect(tree, (entry) => entry.props?.role === 'tab')
    const current = tabs.find((entry) => entry.props['aria-selected'] === 'true')
    assert.equal(current.props['aria-controls'], panels[0].props.id)
    assert.equal(current.props.id, `dsh-session-archive-filter-${filter}`)
    const tablist = collect(tree, (entry) => entry.props?.role === 'tablist')[0]
    assert.equal(typeof tablist.props['aria-label'], 'string')
  }
})

test('the delete dialog counts the child Sessions the cascade takes along', () => {
  const data = {
    active: [],
    archived: [sampleRow('session-ok', { archived: true, canDelete: true })],
    untrackedStored: 0,
    untrackedLive: 0,
    pendingDeletion: [],
    partial: [],
    residueCount: 0,
  }
  const cascaded = texts(renderPage(['ready', data, null, 'all', null, pendingFixture({ derived: 2 }), null, null, {}]))
  assert.equal(cascaded.some((line) => line.includes('leave with their parent')), true)
  /* No subagent child in the preview means no sentence at all, not a zero. */
  const alone = texts(renderPage(['ready', data, null, 'all', null, pendingFixture(), null, null, {}]))
  assert.equal(alone.some((line) => line.includes('leave with their parent')), false)
})

test('an unticked cascade keeps the archived children out of the totals', () => {
  const data = {
    active: [],
    archived: [sampleRow('session-ok', { archived: true, canDelete: true })],
    untrackedStored: 0,
    untrackedLive: 0,
    pendingDeletion: [],
    partial: [],
    residueCount: 0,
  }
  const childRow = { id: 'session-child', kind: 'stored', bytes: 100, files: 1, derived: 0, unknown: 0, taken: 'child' }
  const both = {
    ids: ['session-child', 'session-ok'],
    items: [{ ...childRow }, { id: 'session-ok', kind: 'stored', bytes: 512, files: 1, derived: 0, unknown: 1, taken: null }],
    totals: { sessions: 2, bytes: 612, files: 2, derived: 0, unknown: 1, children: 1 },
    children: 1,
  }
  const on = texts(renderPage(['ready', data, null, 'all', null, pendingFixture({ ...both, cascade: true }), null, null, {}])).join('\n')
  assert.equal(on.includes('Permanently delete 2 Session'), true)
  assert.equal(on.includes('will be kept'), false)
  /* The toggle itself is on screen because an archived child depends on it. */
  assert.equal(on.includes('Delete archived child Sessions too'), true)
  const off = texts(renderPage(['ready', data, null, 'all', null, pendingFixture({ ...both, cascade: false }), null, null, {}])).join('\n')
  assert.equal(off.includes('Permanently delete 1 Session'), true)
  assert.equal(off.includes('1 archived child Session(s) will be kept'), true)
})

test('a queued deletion opens an explanation dialog with the retry action', () => {
  const data = {
    active: [],
    archived: [sampleRow('session-queued', { archived: true, pendingDelete: true })],
    untrackedStored: 0,
    untrackedLive: 0,
    pendingDeletion: ['session-queued'],
    partial: [],
    residueCount: 0,
  }
  const tree = renderPage(['ready', data, null, 'all', null, null, null, { count: 1, source: 'delete' }, {}])
  const all = texts(tree).join('\n')
  assert.equal(all.includes('pending cleanup'), true)
  assert.equal(all.includes('still open'), true)
  assert.equal(all.includes('restart DSH'), true)
  /* One acknowledgement button only: the retry action lives in the footer row. */
  const footers = byClass(tree, 'sa-modalFooter')
  assert.equal(footers.length, 1)
  assert.equal(footers[0].children.length, 1)
  assert.equal(all.includes('OK'), true)
})

test('the delete dialog offers the manifest export next to the confirmation', () => {
  const data = {
    active: [],
    archived: [sampleRow('session-ok', { archived: true, canDelete: true })],
    untrackedStored: 0,
    untrackedLive: 0,
    pendingDeletion: [],
    partial: [],
    residueCount: 0,
  }
  const tree = renderPage(['ready', data, null, 'all', null, pendingFixture(), null, null, {}])
  const footers = byClass(tree, 'sa-modalFooter')
  assert.equal(footers.length, 1)
  assert.deepEqual(footers[0].children.map((node) => node.children[0]), ['Export manifest', 'Cancel', 'Delete permanently'])
})

test('TK-30: the orphan card appears only when candidates exist', () => {
  const base = { active: [], archived: [], untrackedStored: 0, untrackedLive: 0, pendingDeletion: [], partial: [], residueCount: 0 }
  const withOrphans = renderPage(['ready', { ...base, orphanCount: 2 }, null, 'all', null, null, null, null, {}, null])
  const rows = byClass(withOrphans, 'sa-statusRow')
  assert.equal(rows.length, 1)
  assert.equal(texts(withOrphans).some((line) => line.includes('orphaned subagent')), true)
  const without = renderPage(['ready', { ...base, orphanCount: 0 }, null, 'all', null, null, null, null, {}, null])
  assert.equal(byClass(without, 'sa-statusRow').length, 0)
})

test('TK-30: the orphan confirmation quotes the verified count and offers the sweep', () => {
  const data = { active: [], archived: [], untrackedStored: 0, untrackedLive: 0, pendingDeletion: [], partial: [], residueCount: 0, orphanCount: 2 }
  const tree = renderPage(['ready', data, null, 'all', null, null, null, null, {}, { count: 2, ids: ['c'] }])
  const footers = byClass(tree, 'sa-modalFooter')
  assert.equal(footers.length, 1)
  assert.deepEqual(footers[0].children.map((node) => node.children[0]), ['Cancel', 'Clean orphan sessions'])
  assert.equal(texts(tree).some((line) => line.includes('physically gone')), true)
})

/* ------------------------------------------------------------ live runtime */

/** A React stand-in with working state and effects, so a run can be observed. */
function createLiveReact() {
  let root = null
  let active = null
  let cursor = 0
  const memoStats = { skips: [], runs: [] }

  function shallowEqualProps(a, b) {
    if (a === b) return true
    if (a === null || b === null || typeof a !== 'object' || typeof b !== 'object') return false
    const left = Object.keys(a)
    const right = Object.keys(b)
    if (left.length !== right.length) return false
    for (const key of left) if (!Object.is(a[key], b[key])) return false
    return true
  }

  function slot(scope) {
    if (!scope.hooks.has(active)) scope.hooks.set(active, [])
    const list = scope.hooks.get(active)
    const index = cursor++
    if (list.length <= index) list.push({ value: undefined, init: false, pending: null })
    return list[index]
  }

  const schedule = () => {
    if (root !== null) root.dirty = true
  }

  function paint(node) {
    if (node === null || node === undefined || typeof node === 'boolean') return null
    if (typeof node === 'string' || typeof node === 'number') return node
    if (Array.isArray(node)) return node.map(paint)
    if (typeof node.type === 'function') {
      const outer = active
      active = node.type
      cursor = 0
      let rendered
      try {
        rendered = node.type({ ...node.props, children: node.children.length <= 1 ? node.children[0] : node.children })
      } finally {
        active = outer
      }
      return paint(rendered)
    }
    return { type: node.type, props: node.props, children: node.children.map(paint) }
  }

  function runEffects(scope) {
    for (const list of scope.hooks.values()) {
      for (const entry of list) {
        if (entry.pending === null) continue
        const effect = entry.pending
        entry.pending = null
        effect()
      }
    }
  }

  function draw(component, props) {
    active = component
    cursor = 0
    root.tree = paint(react.createElement(component, props))
    runEffects(root)
  }

  const react = {
    createElement: (type, props, ...children) => ({ type, props, children }),
    Fragment: 'fragment',
    /* A small memo() good enough for SessionRow: per-key cache compared with the
     * same shallow equality React uses. Skips/runs are exposed for the paging and
     * stable-callback regression tests. */
    memo(component) {
      const cache = new Map()
      return function Memoized(props) {
        const key = props.key === undefined ? null : props.key
        const entry = cache.get(key)
        if (entry !== undefined && shallowEqualProps(entry.props, props)) {
          memoStats.skips.push(key)
          return entry.tree
        }
        memoStats.runs.push(key)
        const tree = component(props)
        cache.set(key, { props, tree })
        return tree
      }
    },
    __memo: memoStats,
    useRef(value) {
      const entry = slot(root)
      if (entry.init !== true) {
        entry.value = { current: value }
        entry.init = true
      }
      return entry.value
    },
    useState(value) {
      const entry = slot(root)
      if (entry.init !== true) {
        entry.value = value
        entry.init = true
      }
      return [entry.value, (update) => {
        const next = typeof update === 'function' ? update(entry.value) : update
        if (Object.is(next, entry.value)) return
        entry.value = next
        schedule()
      }]
    },
    useCallback(fn) {
      const entry = slot(root)
      if (entry.init !== true) {
        entry.value = fn
        entry.init = true
      }
      return entry.value
    },
    useMemo(fn) {
      const entry = slot(root)
      if (entry.init !== true) {
        entry.value = fn()
        entry.init = true
      }
      return entry.value
    },
    useEffect(effect) {
      const entry = slot(root)
      if (entry.init !== true) {
        entry.init = true
        entry.pending = effect
      }
    },
    async mount(component, props = {}) {
      root = { hooks: new Map(), dirty: false, tree: null, component, props }
      draw(component, props)
      return react.flush()
    },
    /** Repaint until nothing is dirty; returns the tree the reader would see. */
    async flush() {
      for (let round = 0; round < 200; round += 1) {
        await new Promise((resolve) => setTimeout(resolve, 0))
        if (root === null || root.dirty !== true) break
        root.dirty = false
        draw(root.component, root.props)
      }
      return root === null ? null : root.tree
    },
  }
  return react
}

/** Answer the route the way the Host does: a token, then JSON per operation. */
function routeFetch(read) {
  return async (url, init = {}) => {
    if ((init.method ?? 'GET').toUpperCase() === 'GET') {
      const token = JSON.stringify({ ok: true, token: 'test-token' })
      return { ok: true, status: 200, json: async () => JSON.parse(token), text: async () => token }
    }
    const body = init.body === undefined ? {} : JSON.parse(init.body)
    const text = JSON.stringify(read(body))
    return { ok: true, status: 200, text: async () => text }
  }
}

/** A route whose answers the test releases by hand, with a call log. */
function scriptedRoute(handle) {
  const calls = []
  const fetchImpl = async (url, init = {}) => {
    if ((init.method ?? 'GET').toUpperCase() === 'GET') {
      const token = JSON.stringify({ ok: true, token: 'test-token' })
      return { ok: true, status: 200, json: async () => JSON.parse(token), text: async () => token }
    }
    const body = init.body === undefined ? {} : JSON.parse(init.body)
    const index = calls.length
    calls.push(body)
    const value = await handle(body, index)
    return { ok: true, status: 200, text: async () => JSON.stringify(value) }
  }
  return { calls, fetch: fetchImpl, count: (op) => calls.filter((body) => body.op === op).length }
}

/** A promise the test resolves when it wants the answer to arrive. */
function gate() {
  let release
  const promise = new Promise((resolve) => {
    release = resolve
  })
  return { promise, release }
}

const zhReader = (key, params) => {
  const template = dictionaries.zh[key] === undefined ? key : dictionaries.zh[key]
  return template.replace(/\{(\w+)\}/g, (match, name) => (params?.[name] === undefined ? match : String(params[name])))
}

/** Load the page against a live runtime and a scripted route. */
function mountLive(fetchImpl, options = {}) {
  const react = createLiveReact()
  const exports = loadExports(react, {
    fetch: fetchImpl,
    EventSource: options.EventSource,
    document: options.document,
    windowExtra: options.windowExtra,
    globals: options.globals,
    modules: options.modules,
  })
  const { ctx, slots, menus } = applyWith(options.ctxExtra ?? {})
  exports.apply(ctx)
  const page = slots.find((entry) => entry.spec.name === 'settings.section').component
  const props = options.t === undefined ? {} : { t: options.t }
  return {
    slots,
    menus,
    react,
    mount: () => react.mount(page, props),
    /* Render any other registered component (the notice overlay, say) against the
     * same runtime, so a test can read what the page told the reader. */
    render: (component, renderProps) => react.mount(component, renderProps),
    flush: () => react.flush(),
  }
}

const listPayload = (overrides = {}) => ({
  ok: true,
  op: 'list',
  active: [],
  archived: [],
  untrackedStored: 0,
  untrackedLive: 0,
  pendingDeletion: [],
  partial: [],
  residue: { count: 0, backups: 0 },
  ...overrides,
})

test('the pending-cleanup notice is explained once per document, not on every mount', async () => {
  const queued = sampleRow('session-queued', { archived: true, pendingDelete: true })
  const page = mountLive(routeFetch(() => listPayload({
    archived: [queued],
    pendingDeletion: ['session-queued'],
  })))
  const first = await page.mount()
  assert.equal(byClass(first, 'sa-modalBody').length, 1)
  /* Leaving the page and coming back is not new information about the queue. */
  const second = await page.mount()
  assert.equal(byClass(second, 'sa-modalBody').length, 0)
})

test('a refresh keeps the row order the page already shows', async () => {
  const one = sampleRow('session-one')
  const two = sampleRow('session-two')
  let active = [one, two]
  const page = mountLive(routeFetch(() => listPayload({ active })))
  assert.deepEqual(rowTitles(await page.mount()), ['T session-one', 'T session-two'])
  /* The server hands the same rows back in another order: what the reader is
   * looking at must not be reshuffled for it. */
  active = [two, one]
  assert.deepEqual(rowTitles(await page.mount()), ['T session-one', 'T session-two'])
})

test('every short code is localized: no raw code reaches the page', async () => {
  for (const code of SHORT_CODES) {
    const route = scriptedRoute(() => ({ ok: false, error: code }))
    const page = mountLive(route.fetch, { t: zhReader })
    const rendered = texts(await page.mount()).join('\n')
    assert.equal(rendered.includes(code), false, `code '${code}' leaked into the page`)
    assert.equal(rendered.trim() === '', false)
    /* The reader sees a sentence, not an empty slot where the reason goes. */
    assert.equal(rendered.includes('读取会话列表失败') || rendered.includes('归档状态暂不可用'), true, `no copy for '${code}'`)
  }
})

test('a refused handshake names the refusal, and never tells the reader to restart DSH', async () => {
  const refusal = JSON.stringify({ ok: false, error: 'cross-origin request rejected' })
  const page = mountLive(async (url, init = {}) => {
    if ((init.method ?? 'GET').toUpperCase() === 'GET') {
      return { ok: false, status: 403, text: async () => refusal }
    }
    throw new Error('the page must not post without a token')
  }, { t: zhReader })
  const rendered = texts(await page.mount()).join('\n')
  /* A bare status is not a diagnosis: the route's own code is the only thing that
   * says whether the handshake was refused or the Host never answered. */
  assert.equal(rendered.includes('HTTP 403'), false)
  assert.equal(rendered.includes('请重启 DSH'), false, 'a restart cannot fix a refused handshake')
  assert.equal(rendered.includes(zhReader('routeRejected')), true, rendered)
})

test('a refusal that names the admission rule says what a reload cannot fix', async () => {
  for (const [rule, key] of [
    ['peer-not-loopback', 'routeNotLocalPeer'],
    ['host-not-local', 'routeNotLocalHost'],
    ['origin-not-local', 'routeNotLocalOrigin'],
  ]) {
    const refusal = JSON.stringify({ ok: false, error: 'cross-origin request rejected', rule })
    const page = mountLive(async (url, init = {}) => {
      if ((init.method ?? 'GET').toUpperCase() === 'GET') {
        return { ok: false, status: 403, text: async () => refusal }
      }
      throw new Error('the page must not post without a token')
    }, { t: zhReader })
    const rendered = texts(await page.mount()).join('\n')
    assert.equal(rendered.includes(zhReader(key)), true, `no copy for ${rule}: ${rendered}`)
    /* The generic sentence tells the reader to reload, which is the one thing that
     * cannot help here. */
    assert.equal(rendered.includes(zhReader('routeRejected')), false, rendered)
    assert.equal(rendered.includes('请重启 DSH'), false)
  }
})

test('an expired token is refetched once and the same call still lands', async () => {
  const row = sampleRow('session-one')
  const sent = []
  let issued = 0
  const page = mountLive(async (url, init = {}) => {
    if ((init.method ?? 'GET').toUpperCase() === 'GET') {
      issued += 1
      const token = `token-${issued}`
      return { ok: true, status: 200, text: async () => JSON.stringify({ ok: true, token }) }
    }
    const body = JSON.parse(init.body)
    sent.push([body.op, init.headers['x-dsh-session-archive-token']])
    /* The first token expired between the handshake and the call. */
    if (init.headers['x-dsh-session-archive-token'] === 'token-1') {
      return { ok: false, status: 403, text: async () => JSON.stringify({ ok: false, error: 'unauthorized' }) }
    }
    return { ok: true, status: 200, text: async () => JSON.stringify(listPayload({ active: [row] })) }
  }, { t: zhReader })
  assert.deepEqual(rowTitles(await page.mount()), ['T session-one'])
  assert.equal(issued, 2, 'one handshake, then one more after the refusal')
  assert.deepEqual(sent, [['list', 'token-1'], ['list', 'token-2']])
})

test('an archive moves the row without a loading state and without a list refetch', async () => {
  const row = sampleRow('session-one')
  const route = scriptedRoute((body) => {
    if (body.op === 'archive') return { ok: true, done: ['session-one'], skipped: [] }
    return listPayload({ active: [row] })
  })
  const page = mountLive(route.fetch)
  const first = await page.mount()
  assert.deepEqual(rowTitles(first), ['T session-one'])
  click(first, 'Archive all')
  const second = await page.flush()
  /* The row moved to the archive group in the same paint as the answer. */
  assert.equal(rowTitles(second).length, 1)
  const groups = byClass(second, 'sa-group')
  assert.equal(groups.length, 2)
  const archivedCard = groups[0].children
  assert.equal(JSON.stringify(archivedCard).includes('T session-one'), true)
  assert.equal(JSON.stringify(groups[1]).includes('T session-one'), false)
  /* No loading state was flashed back over the list. */
  const loading = texts(second).filter((line) => line === 'Reading…')
  assert.equal(loading.length, 0)
  assert.equal(route.count('list'), 1, 'the accepted outcome is local; the list is not re-read')
  assert.equal(route.count('archive'), 1)
})

test('a bulk action travels in slices and reports progress', async () => {
  const rows = Array.from({ length: 30 }, (unused, index) => sampleRow(`session-${index}`))
  const pending = gate()
  let firstArchive = true
  const route = scriptedRoute(async (body) => {
    if (body.op !== 'archive') return listPayload({ active: rows })
    if (firstArchive) {
      firstArchive = false
      await pending.promise
    }
    return { ok: true, done: body.ids, skipped: [] }
  })
  const page = mountLive(route.fetch)
  const first = await page.mount()
  click(first, 'Archive all')
  const running = await page.flush()
  /* The first slice is in flight: the toolbar says so and the page counts. */
  assert.equal(byClass(running, 'sa-toolbar')[0].props['aria-busy'], 'true')
  const progress = collect(running, (entry) => String(entry.props?.className ?? '').includes('sa-progress'))
  assert.equal(progress.length, 1)
  assert.equal(progress[0].props['data-done'], '0')
  assert.equal(progress[0].props['data-total'], '30')
  pending.release()
  const done = await page.flush()
  /* 30 ids at 25 per request is two slices, and the counters end clear. */
  assert.equal(route.count('archive'), 2)
  assert.equal(byClass(done, 'sa-toolbar')[0].props['aria-busy'], undefined)
  assert.equal(collect(done, (entry) => String(entry.props?.className ?? '').includes('sa-progress')).length, 0)
})

test('a live frame asks the route for the list again', async () => {
  const created = []
  class FakeEventSource {
    constructor(url) {
      this.url = url
      this.closed = false
      created.push(this)
    }

    close() {
      this.closed = true
    }
  }
  const route = scriptedRoute(() => listPayload())
  const page = mountLive(route.fetch, { EventSource: FakeEventSource })
  await page.mount()
  assert.equal(created.length, 1, 'the page follows the route')
  const before = route.count('list')
  created[0].onmessage({ data: JSON.stringify({ type: 'ready' }) })
  await new Promise((resolve) => setTimeout(resolve, 200))
  await page.flush()
  assert.equal(route.count('list'), before, 'the ready frame carries no news')
  created[0].onmessage({ data: JSON.stringify({ type: 'changed' }) })
  await new Promise((resolve) => setTimeout(resolve, 200))
  await page.flush()
  assert.equal(route.count('list'), before + 1)
  /* A workspace baseline swap is the same kind of news. */
  created[0].onmessage({ data: JSON.stringify({ type: 'workspace' }) })
  await new Promise((resolve) => setTimeout(resolve, 200))
  await page.flush()
  assert.equal(route.count('list'), before + 2)
  /* A burst collapses into one read. */
  created[0].onmessage({ data: JSON.stringify({ type: 'changed' }) })
  created[0].onmessage({ data: JSON.stringify({ type: 'changed' }) })
  await new Promise((resolve) => setTimeout(resolve, 200))
  await page.flush()
  assert.equal(route.count('list'), before + 3)
})

test('the page asks for the live channel with a query marker', async () => {
  const created = []
  class FakeEventSource {
    constructor(url) {
      this.url = url
      created.push(this)
    }

    close() {}
  }
  const route = scriptedRoute(() => listPayload())
  const page = mountLive(route.fetch, { EventSource: FakeEventSource })
  await page.mount()
  assert.equal(created.length, 1)
  /* The page owns its own URL; `accept` is a header an intermediary may rewrite,
   * so it cannot be the thing that decides whether the live channel opens. */
  assert.match(created[0].url, /[?&]stream=1$/u)
})

test('a stale list answer never overwrites what the page already applied', async () => {
  const one = sampleRow('session-one')
  const two = sampleRow('session-two')
  const three = sampleRow('session-three')
  const stale = gate()
  const older = gate()
  const newer = gate()
  let listCall = 0
  const route = scriptedRoute(async (body) => {
    if (body.op === 'archive') return { ok: true, done: ['session-one'], skipped: [] }
    listCall += 1
    if (listCall === 1) return listPayload({ active: [one] })
    if (listCall === 2) return stale.promise
    if (listCall === 3) return older.promise
    return newer.promise
  })
  const page = mountLive(route.fetch)
  const first = await page.mount()
  assert.deepEqual(rowTitles(first), ['T session-one'])
  /* A refresh is in flight… */
  click(first, 'Refresh')
  await page.flush()
  /* …and an accepted archive moves the row while it still is. */
  const moved = await page.flush()
  click(moved, 'Archive')
  const archived = await page.flush()
  assert.equal(JSON.stringify(byClass(archived, 'sa-group')[0]).includes('T session-one'), true)
  /* The answer that started before that change must not undo it. */
  stale.release(listPayload({ active: [one] }))
  await new Promise((resolve) => setTimeout(resolve, 0))
  const afterStale = await page.flush()
  assert.equal(rowTitles(afterStale).length, 1)
  assert.equal(JSON.stringify(byClass(afterStale, 'sa-group')[0]).includes('T session-one'), true)
  /* Two refreshes racing: the answer to the later request wins, the earlier one is
   * dropped even though it arrives after it. */
  click(afterStale, 'Refresh')
  await page.flush()
  click(await page.flush(), 'Refresh')
  await page.flush()
  newer.release(listPayload({ active: [two] }))
  const twoShown = await page.flush()
  assert.deepEqual(rowTitles(twoShown), ['T session-two'])
  older.release(listPayload({ active: [three] }))
  await new Promise((resolve) => setTimeout(resolve, 0))
  const stillTwo = await page.flush()
  assert.deepEqual(rowTitles(stillTwo), ['T session-two'])
})

test('row bookkeeping badges follow the payload and the accepted delete', async () => {
  const partialRow = sampleRow('session-partial', { archived: true, canDelete: true, accountingPending: true })
  const planned = [{
    id: 'session-partial', kind: 'ghost', bytes: 0, files: [], derived: [], lock: false,
    unknown: [], cache: false, children: [], cascadeChildren: [], schedule: [], resident: false, detail: null,
  }]
  const route = scriptedRoute((body) => {
    if (body.op === 'delete' && body.dryRun === true) return { ok: true, planned, deferred: [], failed: [] }
    if (body.op === 'delete') {
      return {
        ok: true,
        deleted: [{ id: 'session-partial', bytes: 0, complete: false }],
        deferred: [],
        failed: [],
        partial: [{ id: 'session-partial', step: 'accounting', detail: 'still-accounted' }],
      }
    }
    return listPayload({ archived: [partialRow], partial: ['session-partial'], residue: { count: 2, backups: 1 } })
  })
  const page = mountLive(route.fetch)
  const first = await page.mount()
  assert.equal(texts(first).includes('Bookkeeping pending'), true)
  assert.equal(texts(first).some((line) => line.includes('still hold bookkeeping')), true)
  /* Delete: the row keeps its place because the bookkeeping survived. */
  click(first, 'Delete archived')
  const dialog = await page.flush()
  click(dialog, 'Delete permanently')
  const after = await page.flush()
  assert.deepEqual(rowTitles(after), ['T session-partial'])
  assert.equal(texts(after).includes('Bookkeeping pending'), true)
  assert.equal(route.count('list'), 1, 'delete success does not refetch the list')
})

test('the dialog counts only the schedule tasks the Host says are removable', async () => {
  const row = sampleRow('session-one', { archived: true, canDelete: true })
  const planned = [{
    id: 'session-one',
    kind: 'files',
    bytes: 10,
    files: [{ name: 'session.v4.jsonl', bytes: 10 }],
    derived: [],
    unknown: [],
    cascadeChildren: [],
    schedule: [
      /* Goes: an active target the scheduler's service will remove. */
      { taskId: 'task-a', role: 'target', status: 'active', removable: true, title: 'morning', kind: 'after' },
      /* Stays: paused, so it keeps its delivery history. */
      { taskId: 'task-b', role: 'target', status: 'paused', removable: false, title: 'evening', kind: 'after' },
      /* Stays even though role and status look removable: no scheduler service, so
       * the Host answered `removable: false` and the dialog must not count it. */
      { taskId: 'task-c', role: 'target', status: 'active', removable: false, title: 'night', kind: 'after' },
    ],
  }]
  const route = scriptedRoute((body) => {
    if (body.op === 'delete' && body.dryRun === true) return { ok: true, planned, deferred: [], failed: [] }
    return listPayload({ archived: [row] })
  })
  const page = mountLive(route.fetch)
  const first = await page.mount()
  click(first, 'Delete archived')
  const dialog = await page.flush()
  const body = texts(dialog).join('\n')
  /* One of three goes, two stay — and the `removable` flag is what decides, not the
   * role/status pair that made the old count over-promise. */
  assert.equal(body.includes('1 schedule task(s)'), true, body)
  assert.equal(body.includes('2 more are kept'), true, body)
  assert.equal(body.includes('3 schedule task(s)'), false, body)
})

test('a rejected save bridge falls back to the anchor exactly once', async () => {
  /* The anchor is the fallback: one attempt, and only its own failure earns a notice.
   * A `.then(...).catch(...)` chain across the two would click twice and warn twice. */
  let anchors = 0
  const doc = documentStub([])
  const create = doc.createElement
  doc.createElement = (tag) => {
    if (String(tag).toLowerCase() === 'a') {
      anchors += 1
      throw new Error('this view cannot make an anchor')
    }
    return create(tag)
  }
  const row = sampleRow('session-one', { archived: true, canDelete: true })
  const planned = [{
    id: 'session-one',
    kind: 'files',
    bytes: 10,
    files: [{ name: 'session.v4.jsonl', bytes: 10 }],
    derived: [],
    unknown: [],
    cascadeChildren: [],
    schedule: [],
  }]
  const page = mountLive(async (url, init = {}) => {
    if ((init.method ?? 'GET').toUpperCase() === 'GET') {
      return { ok: true, status: 200, text: async () => JSON.stringify({ ok: true, token: 't' }) }
    }
    const body = JSON.parse(init.body)
    const value = body.op === 'delete' && body.dryRun === true
      ? { ok: true, planned, deferred: [], failed: [] }
      : listPayload({ archived: [row] })
    return { ok: true, status: 200, text: async () => JSON.stringify(value) }
  }, {
    document: doc,
    /* The desktop bridge exists but refuses: the fallback must still run once. */
    windowExtra: {
      dshDesktop: {
        fileActions: {
          save: async () => {
            throw new Error('the shell refused the write')
          },
        },
      },
    },
    /* The anchor path needs a real `Blob`, so it can get as far as the view. */
    globals: { Blob },
  })
  const first = await page.mount()
  click(first, 'Delete archived')
  const dialog = await page.flush()
  click(dialog, 'Export manifest')
  await page.flush()
  assert.equal(anchors, 1, 'the anchor is tried once, not once per handler')

  /* What the reader was told, read from the overlay the page registers. */
  const overlay = page.slots.find((entry) => entry.spec.name === 'shell.overlay')
  const store = overlay.spec.inject().hooks.notice
  const tree = await page.render(overlay.component, {
    useNotice: (selector) => selector(store.getSnapshot()),
  })
  const notices = texts(tree).filter((line) => line === dictionaries.en.exportFailed)
  assert.equal(notices.length, 1, JSON.stringify(texts(tree)))
})

test('a status the route did not explain reaches the page as a sentence, not as "HTTP 502"', async () => {
  const page = mountLive(async (url, init = {}) => {
    if ((init.method ?? 'GET').toUpperCase() === 'GET') {
      return { ok: false, status: 502, text: async () => '<html>bad gateway</html>' }
    }
    throw new Error('the page must not post without a token')
  }, { t: zhReader })
  const rendered = texts(await page.mount()).join('\n')
  assert.equal(rendered.includes('HTTP 502'), false)
  /* The number survives as a detail inside a sentence that says what to do. */
  assert.equal(rendered.includes('502'), true, rendered)
  assert.equal(rendered.includes(zhReader('routeStatus', { status: '502' })), true, rendered)
})

/* ------------------------------------------------------------ row menu */

/** The confirmation overlay this plugin registers. */
function deleteOverlayEntry(page) {
  return page.slots.filter((entry) => entry.spec.name === 'shell.overlay')
    .find((entry) => entry.spec.id === 'session-archive-delete-confirm')
}

/** The delete row this plugin contributes to a Session's "..." menu. */
function sessionDeleteAction(page, target = { sessionId: 'session-one', displayTitle: 'T session-one' }) {
  const contribution = page.menus.find((entry) => entry.id === 'session.archive-delete')
  assert.ok(contribution !== undefined, 'the row is registered as a context-menu action')
  const actions = contribution.resolve(target, new AbortController().signal)
  /* 0.6.0 keeps open-dir and delete; copying the id is the shell's own action. */
  const row = actions.find((action) => action.id === 'delete')
  assert.ok(row !== undefined, 'the delete row is present')
  return row
}

test('the row menu offers one forced delete after the built-in archive row', async () => {
  const route = scriptedRoute((body) => {
    if (body.op === 'footprint') {
      return {
        ok: true,
        items: [{ id: 'session-one', kind: 'stored', resident: true, bytes: 256, files: [{ name: 'a', bytes: 256 }], derived: [], unknown: [], children: [], pendingDelete: false, schedule: [] }],
      }
    }
    return listPayload()
  })
  const page = mountLive(route.fetch, { t: zhReader })
  await page.mount()
  const action = sessionDeleteAction(page)
  /* `afterContent` is what puts it under 归档会话 rather than above it: the built-in
   * archive registers the same flag at order 600. */
  assert.equal(action.id, 'delete')
  assert.equal(action.afterContent, true)
  assert.equal(action.danger, true)
  /* The sandbox locale binding is the identity, so the label is the dictionary key. */
  assert.equal(action.label, 'menuDelete')
  /* The action crosses the sandbox realm, so compare the field, not the object. */
  assert.equal(action.icon.key, 'session-archive.delete')
  assert.equal(page.menus.find((entry) => entry.id === 'session.archive-delete').order, 700)
  action.run()
  await new Promise((resolve) => setTimeout(resolve, 0))
  assert.deepEqual(route.calls.filter((body) => body.op === 'footprint').map((body) => body.ids), [['session-one']])
})

test('a forced delete from the row menu posts force and reports what it freed', async () => {
  const route = scriptedRoute((body) => {
    if (body.op === 'footprint') {
      return {
        ok: true,
        items: [{ id: 'session-one', kind: 'stored', resident: true, bytes: 256, files: [{ name: 'a', bytes: 256 }], derived: [], unknown: [], children: [], pendingDelete: false, schedule: [] }],
      }
    }
    if (body.op === 'delete' && body.dryRun === true) {
      return { ok: true, planned: [{
        id: 'session-one', kind: 'stored', resident: true, bytes: 256, files: [{ name: 'a', bytes: 256 }],
        derived: [], unknown: [], taken: null, schedule: [], rewind: { files: 0, bytes: 0 }, spill: { files: 0, bytes: 0 },
      }], deferred: [], failed: [] }
    }
    if (body.op === 'delete') {
      return { ok: true, deleted: [{ id: 'session-one', bytes: 256, complete: true, resident: true }], deferred: [], failed: [], partial: [] }
    }
    return listPayload()
  })
  const page = mountLive(route.fetch, { t: zhReader })
  await page.mount()
  /* Raise the request through the row the menu would run. */
  sessionDeleteAction(page).run()
  await new Promise((resolve) => setTimeout(resolve, 0))

  const overlay = deleteOverlayEntry(page)
  const store = overlay.spec.inject().hooks.deleteRequest
  const read = { useDeleteRequest: (selector) => selector(store.getSnapshot()) }
  const dialog = await page.render(overlay.component, { t: zhReader, ...read })
  const shown = texts(dialog)
  assert.equal(shown.includes('T session-one'), true)
  /* The dialog says the Session is still in memory instead of promising it is gone. */
  assert.equal(shown.includes(zhReader('deleteForced')), true, JSON.stringify(shown))

  click(dialog, zhReader('deleteConfirm'))
  await page.flush()
  const posted = route.calls.find((body) => body.op === 'delete' && body.dryRun !== true)
  /* A row delete is one Session, forced, and never a cascade of archived children. */
  assert.deepEqual(posted, { op: 'delete', ids: ['session-one'], cascade: false, force: true })
  /* The preview was a read-only dry run of exactly that request (cascade:false). */
  assert.deepEqual(route.calls.filter((body) => body.op === 'delete' && body.dryRun === true), [
    { op: 'delete', ids: ['session-one'], dryRun: true, cascade: false, force: true },
  ])
  /* The request is consumed, so a later repaint cannot reopen the dialog. */
  assert.equal(await page.render(overlay.component, { t: zhReader, ...read }), null)

  /* What the reader was told, read from the overlay the page registers. */
  const noticeEntry = page.slots.filter((entry) => entry.spec.name === 'shell.overlay')[0]
  const noticeStore = noticeEntry.spec.inject().hooks.notice
  const toast = await page.render(noticeEntry.component, {
    useNotice: (selector) => selector(noticeStore.getSnapshot()),
  })
  assert.equal(texts(toast).includes(zhReader('deletedDone', { n: 1, size: '256 B' })), true, JSON.stringify(texts(toast)))
})

test('the page previews and commits a forced delete, and warns about residency', async () => {
  const row = sampleRow('session-ok', { archived: true, canDelete: true })
  const planned = [{
    id: 'session-ok', kind: 'stored', bytes: 512, files: [{ name: 'a', bytes: 512 }], derived: [],
    unknown: [], taken: null, schedule: [], resident: true, children: [], cascadeChildren: [],
  }]
  const route = scriptedRoute((body) => {
    if (body.op === 'delete' && body.dryRun === true) return { ok: true, planned, deferred: [], failed: [] }
    if (body.op === 'delete') {
      return { ok: true, deleted: [{ id: 'session-ok', bytes: 512, complete: true, resident: true }], deferred: [], failed: [], partial: [] }
    }
    return listPayload({ archived: [row] })
  })
  const page = mountLive(route.fetch, { t: zhReader })
  const first = await page.mount()
  click(first, zhReader('deleteAll'))
  const dialog = await page.flush()
  /* A forced preview reports residency as a plan fact, not as a deferral. */
  const preview = route.calls.find((body) => body.op === 'delete')
  assert.deepEqual(preview, { op: 'delete', ids: ['session-ok'], dryRun: true, cascade: true, force: true })
  assert.equal(texts(dialog).includes(zhReader('deleteForced')), true, JSON.stringify(texts(dialog)))

  click(dialog, zhReader('deleteConfirm'))
  await page.flush()
  const committed = route.calls.filter((body) => body.op === 'delete').at(-1)
  assert.deepEqual(committed, { op: 'delete', ids: ['session-ok'], cascade: true, force: true })
})

test('an unarchived row offers the delete button and previews it forced', async () => {
  /* What the settings page shows for a Session nobody archived: the delete button
   * used to exist only in the archived group. */
  const row = sampleRow('session-open', { live: true, canDelete: true })
  const planned = [{
    id: 'session-open', kind: 'stored', bytes: 128, files: [{ name: 'a', bytes: 128 }], derived: [],
    unknown: [], taken: null, schedule: [], resident: true, children: [], cascadeChildren: [],
  }]
  const route = scriptedRoute((body) => {
    if (body.op === 'delete' && body.dryRun === true) return { ok: true, planned, deferred: [], failed: [] }
    if (body.op === 'delete') {
      return { ok: true, deleted: [{ id: 'session-open', bytes: 128, complete: true, resident: true }], deferred: [], failed: [], partial: [] }
    }
    return listPayload({ active: [row] })
  })
  const page = mountLive(route.fetch, { t: zhReader })
  const first = await page.mount()
  /* The delete control is a button whose own text is exactly the delete label; the
   * toolbar's bulk action reads differently, so it cannot match by accident. */
  const buttons = collect(first, (entry) => entry.type === 'button' && texts(entry).includes(zhReader('delete')))
  assert.equal(buttons.length, 1, 'the active row carries one delete button')
  buttons[0].props.onClick()
  const dialog = await page.flush()
  const preview = route.calls.find((body) => body.op === 'delete')
  assert.deepEqual(preview, { op: 'delete', ids: ['session-open'], dryRun: true, cascade: true, force: true })
  assert.equal(texts(dialog).includes(zhReader('deleteForced')), true, JSON.stringify(texts(dialog)))
  click(dialog, zhReader('deleteConfirm'))
  await page.flush()
  const committed = route.calls.filter((body) => body.op === 'delete').at(-1)
  assert.deepEqual(committed, { op: 'delete', ids: ['session-open'], cascade: true, force: true })
})

/* --------------------------------------------------- the view hand-off */

/**
 * The two Client services the delete flow asks for when the Session on screen is
 * the one being deleted: the workspace navigation (the only writer that clears the
 * current selection) and the Session service (who is showing what).
 * @param options - `{ mainView, quietRefused, refused }`; `mainView` maps an id to
 *   its main-view reference count, the other two name ids whose archive refuses.
 */
function viewServices(options = {}) {
  const calls = []
  const mainView = options.mainView ?? {}
  const quietRefused = options.quietRefused ?? new Set()
  const refused = options.refused ?? new Set()
  const workspace = {
    async archiveSession(id, settings) {
      const stop = settings?.stopActivity === true
      calls.push((stop ? 'archive-stop:' : 'archive:') + id)
      if (refused.has(id)) throw new Error('archive refused')
      if (!stop && quietRefused.has(id)) throw new Error('the Session still runs work')
    },
    async unarchiveSession(id) {
      calls.push('unarchive:' + id)
    },
  }
  const sessions = {
    retainInfo: (id) => ({
      getSnapshot: () => ({ referenceCount: 0, retainedBy: { mainView: mainView[id] ?? 0 } }),
    }),
  }
  return {
    calls,
    ctxExtra: {
      get: (name) => (name === 'uiWorkspace' ? workspace : (name === 'sessions' ? sessions : undefined)),
    },
  }
}

/** One footprint answer for a single row delete. */
const footprintOf = (id, extra = {}) => ({
  ok: true,
  items: [{
    id, kind: 'stored', resident: true, bytes: 256, files: [{ name: 'a', bytes: 256 }],
    derived: [], unknown: [], children: [], pendingDelete: false, schedule: [], ...extra,
  }],
})

/** One dry-run plan row, as the page receives it. */
const plannedOf = (id) => ({
  id, kind: 'stored', bytes: 256, files: [{ name: 'a', bytes: 256 }], derived: [],
  unknown: [], taken: null, schedule: [], resident: true, children: [], cascadeChildren: [],
})

/** Raise the row-menu confirmation and click its confirm button. */
async function confirmRowDelete(page) {
  sessionDeleteAction(page).run()
  await new Promise((resolve) => setTimeout(resolve, 0))
  const overlay = deleteOverlayEntry(page)
  const store = overlay.spec.inject().hooks.deleteRequest
  const read = { useDeleteRequest: (selector) => selector(store.getSnapshot()) }
  const dialog = await page.render(overlay.component, { t: zhReader, ...read })
  click(dialog, zhReader('deleteConfirm'))
  await page.flush()
  return { overlay, read, store }
}

test('deleting the Session the pane shows archives it first, then sends the delete', async () => {
  const views = viewServices({ mainView: { 'session-one': 1 } })
  const route = scriptedRoute((body) => {
    if (body.op === 'footprint') return footprintOf('session-one')
    if (body.op === 'delete' && body.dryRun === true) return { ok: true, planned: [plannedOf('session-one')], deferred: [], failed: [] }
    if (body.op === 'delete') {
      views.calls.push('post:' + body.ids.join(','))
      return {
        ok: true,
        deleted: [{ id: 'session-one', bytes: 256, complete: true, resident: true }],
        deferred: [], failed: [], partial: [],
      }
    }
    return listPayload()
  })
  const page = mountLive(route.fetch, { t: zhReader, ctxExtra: views.ctxExtra })
  await page.mount()
  await confirmRowDelete(page)
  /* One archive write for the pane, and it lands before the log disappears: the
   * request that removes the log comes second. */
  assert.deepEqual(views.calls, ['archive:session-one', 'post:session-one'])
  assert.equal(route.calls.filter((body) => body.op === 'delete' && body.dryRun !== true).length, 1)
})

test('TK-11/TK-12: active work is never pre-cancelled — quiet refusal posts delete, no stopActivity, no restore', async () => {
  /* D11-#1: the old fallback called `archiveSession(id, { stopActivity: true })`
   * before the delete. On a Host that cancels Turns/jobs/subagents that is an
   * irreversible loss even when the delete then fails. The fixed client only
   * tries the quiet archive; if that is refused it leaves the pane and the work
   * alone and lets the server's admission answer the delete. */
  const views = viewServices({ mainView: { 'session-one': 1 }, quietRefused: new Set(['session-one']) })
  const route = scriptedRoute((body) => {
    if (body.op === 'footprint') return footprintOf('session-one')
    if (body.op === 'delete' && body.dryRun === true) return { ok: true, planned: [plannedOf('session-one')], deferred: [], failed: [] }
    if (body.op === 'delete') {
      views.calls.push('post:' + body.ids.join(','))
      /* The server refuses to delete a running Session — after it checked the
       * activity waterfall and without touching the work. */
      return { ok: true, deleted: [], deferred: [], failed: [{ id: 'session-one', error: 'running' }], partial: [] }
    }
    return listPayload()
  })
  const page = mountLive(route.fetch, { t: zhReader, ctxExtra: views.ctxExtra })
  await page.mount()
  const { store } = await confirmRowDelete(page)
  assert.deepEqual(views.calls, ['archive:session-one', 'post:session-one'])
  assert.equal(views.calls.some((call) => call.startsWith('archive-stop:')), false, 'no stopActivity form may be called')
  assert.equal(views.calls.some((call) => call.startsWith('unarchive:')), false, 'nothing was quiet-archived, so nothing is restored')
  /* The server's refusal reached the reader; no "deleted" toast. */
  assert.equal(store.getSnapshot().id, null)

  /* Even a registry that refuses the quiet archive outright gets no stop form
   * and no restore: the delete still runs and its refusal is the only outcome. */
  const blocked = viewServices({ mainView: { 'session-one': 1 }, refused: new Set(['session-one']) })
  const second = scriptedRoute((body) => {
    if (body.op === 'footprint') return footprintOf('session-one')
    if (body.op === 'delete' && body.dryRun === true) return { ok: true, planned: [plannedOf('session-one')], deferred: [], failed: [] }
    if (body.op === 'delete') {
      blocked.calls.push('post:' + body.ids.join(','))
      return { ok: true, deleted: [], deferred: [], failed: [{ id: 'session-one', error: 'active' }], partial: [] }
    }
    return listPayload()
  })
  const other = mountLive(second.fetch, { t: zhReader, ctxExtra: blocked.ctxExtra })
  await other.mount()
  await confirmRowDelete(other)
  assert.deepEqual(blocked.calls, ['archive:session-one', 'post:session-one'])
  assert.equal(blocked.calls.some((call) => call.startsWith('archive-stop:')), false)
  assert.equal(blocked.calls.some((call) => call.startsWith('unarchive:')), false)
})

test('the archive taken for the view is put back for every id the delete did not finish', async () => {
  /* A whole request that fails before it changed anything: the archive this
   * document added is the only state to undo. */
  const failed = viewServices({ mainView: { 'session-one': 1 } })
  const failing = scriptedRoute((body) => {
    if (body.op === 'footprint') return footprintOf('session-one')
    if (body.op === 'delete' && body.dryRun === true) return { ok: true, planned: [plannedOf('session-one')], deferred: [], failed: [] }
    if (body.op === 'delete') return { ok: false, error: 'unlink-failed' }
    return listPayload()
  })
  const first = mountLive(failing.fetch, { t: zhReader, ctxExtra: failed.ctxExtra })
  await first.mount()
  const { store } = await confirmRowDelete(first)
  assert.deepEqual(failed.calls, ['archive:session-one', 'unarchive:session-one'])
  /* A failed delete is not a finished one: the request stays raised, so the dialog
   * (and its error) survive for the reader instead of the toast that says "deleted". */
  assert.equal(store.getSnapshot().id, 'session-one')

  /* A mixed outcome: only the refused id gets its archive back. A `deleted` row was
   * already unarchived by the Host, and a `partial` row keeps its entry on purpose
   * (that entry is the retry handle). */
  const rows = ['session-a', 'session-b', 'session-c']
  const mixed = viewServices({ mainView: { 'session-a': 1, 'session-b': 1, 'session-c': 1 } })
  const route = scriptedRoute((body) => {
    if (body.op === 'delete' && body.dryRun === true) {
      return { ok: true, planned: rows.map(plannedOf), deferred: [], failed: [] }
    }
    if (body.op === 'delete') {
      mixed.calls.push('post:' + body.ids.join(','))
      return {
        ok: true,
        deleted: [
          { id: 'session-a', bytes: 256, complete: true, resident: true },
          { id: 'session-b', bytes: 256, complete: false, remaining: 'still-pinned', resident: true },
        ],
        partial: [{ id: 'session-b', step: 'accounting', detail: 'still-pinned' }],
        deferred: [],
        failed: [{ id: 'session-c', error: 'running' }],
      }
    }
    return listPayload({ archived: rows.map((id) => sampleRow(id, { archived: true, canDelete: true })) })
  })
  const second = mountLive(route.fetch, { t: zhReader, ctxExtra: mixed.ctxExtra })
  const rendered = await second.mount()
  click(rendered, zhReader('deleteAll'))
  const dialog = await second.flush()
  click(dialog, zhReader('deleteConfirm'))
  await second.flush()
  assert.deepEqual(mixed.calls, [
    'archive:session-a', 'archive:session-b', 'archive:session-c',
    'post:session-a,session-b,session-c',
    'unarchive:session-c',
  ])
})

/* ------------------------------------------- 0.5.0 capability surfaces */

/** Click a button inside one container subtree (a dialog footer, a status row). */
function clickIn(container, label) {
  const node = collect(container, (entry) => entry.type === 'button' && texts(entry).includes(label))[0]
  assert.ok(node !== undefined, `no button labelled '${label}' in the container`)
  node.props.onClick()
}

test('TK-36: the idle organizer previews and commits exactly its batch', async () => {
  const rows = [sampleRow('session-idle'), sampleRow('session-other')]
  const route = scriptedRoute((body) => {
    if (body.op === 'idleArchive' && body.dryRun === true) return { ok: true, planned: ['session-idle'], count: 1 }
    if (body.op === 'idleArchive') return { ok: true, done: ['session-idle'], skipped: [] }
    return listPayload({ active: rows })
  })
  const page = mountLive(route.fetch, { t: zhReader })
  const first = await page.mount()
  click(first, zhReader('idleAction'))
  const dialog = await page.flush()
  const footer = byClass(dialog, 'sa-modalFooter')[0]
  clickIn(footer, zhReader('idlePreview'))
  const previewed = await page.flush()
  const dry = route.calls.find((body) => body.op === 'idleArchive' && body.dryRun === true)
  assert.equal(dry.days, 30)
  assert.deepEqual(dry.protect, [])
  assert.equal(texts(previewed).includes(zhReader('idlePreview') + ': 1'), true)
  clickIn(byClass(previewed, 'sa-modalFooter')[0], zhReader('idleCommit'))
  const committed = await page.flush()
  const commit = route.calls.find((body) => body.op === 'idleArchive' && body.dryRun !== true)
  assert.equal(commit.days, 30)
  /* The batch moved to archived; the undo handle is gone with the feature. */
  assert.equal(rowTitles(committed).includes('T session-idle'), true)
  assert.equal(route.count('unarchive'), 0)
})

test('TK-34: the cache card diagnoses, rebuilds in batches, and reports the split outcome', async () => {
  const items = [{ id: 'session-a', identity: '[4,1,null,false]' }, { id: 'session-b', identity: '[4,1,null,false]' }]
  const route = scriptedRoute((body) => {
    if (body.op === 'diagnoseCaches') return { ok: true, count: 2, items }
    if (body.op === 'rebuildCaches') return { ok: true, rebuilt: ['session-a'], skipped: ['session-b'], missingSource: [], failed: [] }
    return listPayload({ cacheMissing: { count: 2 } })
  })
  const page = mountLive(route.fetch, { t: zhReader })
  const first = await page.mount()
  click(first, zhReader('cacheRebuild'))
  const dialog = await page.flush()
  assert.deepEqual(route.calls.find((body) => body.op === 'diagnoseCaches'), { op: 'diagnoseCaches' })
  assert.equal(texts(dialog).includes(zhReader('cacheBody', { n: 2 })), true)
  clickIn(byClass(dialog, 'sa-modalFooter')[0], zhReader('cacheRebuild'))
  await page.flush()
  const rebuild = route.calls.find((body) => body.op === 'rebuildCaches')
  assert.deepEqual(rebuild.items, items)
})

test('TK-39: the row menu opens the workspace folder through the official launcher', async () => {
  const launched = []
  const route = scriptedRoute((body) => {
    if (body.op === 'openDir') return { ok: true, path: '/home/user/project' }
    return listPayload()
  })
  const fetchImpl = async (url, init = {}) => {
    if (String(url).includes('/open-in-app/apps')) {
      return { ok: true, status: 200, json: async () => ({ apps: ['explorer', 'vscode'] }), text: async () => '{"apps":["explorer"]}' }
    }
    if (String(url).includes('/open-in-app/open')) {
      launched.push(JSON.parse(init.body))
      return { ok: true, status: 200, text: async () => '{"ok":true}' }
    }
    return route.fetch(url, init)
  }
  const page = mountLive(fetchImpl, { t: zhReader })
  await page.mount()
  /* The folder row registers above the built-in archive (500 < 600); the delete
   * stays below it (700). Copying the id is the shell's native action. */
  const folder = page.menus.find((entry) => entry.id === 'session.archive-open-dir')
  const remove = page.menus.find((entry) => entry.id === 'session.archive-delete')
  assert.equal(folder.order < 600 && remove.order > 600, true)
  const actions = folder.resolve({ sessionId: 'session-one', displayTitle: 'T session-one' }, new AbortController().signal)
  assert.deepEqual(Array.from(actions, (action) => action.id), ['open-dir'])
  assert.equal(actions[0].icon.key, 'session-archive.open-dir')
  actions[0].run()
  await page.flush()
  assert.deepEqual(launched, [{ app: 'explorer', path: '/home/user/project' }])
})

/** Native Host primitives stand-in that marks which components the page picked. */
function nativeUiStub() {
  const Button = (props) => React.createElement('button', { ...props, type: 'button', 'data-native': 'Button' }, props.children)
  const Tooltip = ({ label, children }) => React.createElement('span', { 'data-native': 'Tooltip', 'data-label': label }, children)
  const SegmentedControl = ({ id, value, options = [], label }) => React.createElement('div', {
    'data-native': 'SegmentedControl',
    role: 'tablist',
    id,
    'aria-label': label,
  }, options.map((option) => React.createElement('span', { key: option.value, 'data-value': option.value, 'data-active': String(option.value === value) }, option.label)))
  const Modal = ({ open, title, children, footer }) => open === true
    ? React.createElement('div', { 'data-native': 'Modal', role: 'dialog', 'aria-modal': 'true', 'aria-label': title }, children, footer)
    : null
  const Toast = ({ text, tone }) => React.createElement('div', { 'data-native': 'Toast', role: 'alert', 'data-tone': tone ?? '' }, text)
  const Checkbox = ({ checked, onChange, label, disabled }) => React.createElement('label', { 'data-native': 'Checkbox' },
    React.createElement('input', { type: 'checkbox', checked, disabled, onChange: (event) => onChange(event.target.checked) }),
    label)
  const Input = ({ icon, className, ...rest }) => React.createElement('span', { 'data-native': 'Input', className },
    icon ?? null,
    React.createElement('input', rest))
  const MenuItemButton = ({ children, onSelect, danger }) => React.createElement('button', {
    'data-native': 'MenuItemButton',
    type: 'button',
    role: 'menuitem',
    'data-danger': String(danger === true),
    onClick: onSelect,
  }, children)
  const icon = (name) => ({ size, className }) => React.createElement('svg', { 'data-native': name, width: size, className })
  return {
    Button,
    Tooltip,
    SegmentedControl,
    Modal,
    Toast,
    Checkbox,
    Input,
    MenuItemButton,
    IconArchiveOutlineMedium: icon('IconArchiveOutlineMedium'),
    IconTrashOutlineRegular: icon('IconTrashOutlineRegular'),
    IconFolderCloseRegular: icon('IconFolderCloseRegular'),
  }
}

test('native UI: the page binds every control and icon to the Host primitives when available', async () => {
  const parent = sampleRow('session-parent', { archived: true, canDelete: true })
  const child = sampleRow('session-child', { archived: true })
  const withCascade = [
    { ...plannedOf('session-child'), taken: 'child' },
    plannedOf('session-parent'),
  ]
  const withoutCascade = [plannedOf('session-parent')]
  const route = scriptedRoute((body) => {
    if (body.op === 'delete' && body.dryRun === true) {
      return { ok: true, planned: body.cascade === false ? withoutCascade : withCascade, deferred: [], failed: [] }
    }
    if (body.op === 'delete') {
      return { ok: true, deleted: [{ id: 'session-parent', bytes: 256, complete: true }], deferred: [], failed: [], partial: [] }
    }
    return listPayload({ active: [sampleRow('session-a')], archived: [parent, child] })
  })
  const page = mountLive(route.fetch, {
    t: zhReader,
    modules: { '@deepseek-ai/dsh-client-ui-primitives': nativeUiStub() },
  })
  let tree = await page.mount()
  const native = (node, name) => collect(node, (entry) => entry.props?.['data-native'] === name)

  /* The toolbar, row actions and tablist are the injected Host components. */
  assert.ok(native(tree, 'Button').length > 0, 'buttons use the native Button')
  assert.equal(native(tree, 'SegmentedControl').length, 1, 'the filter uses the native SegmentedControl')
  assert.equal(native(tree, 'SegmentedControl')[0].props['aria-label'], zhReader('filterLabel'))
  assert.ok(native(tree, 'Tooltip').some((entry) => entry.props['data-label'] === 'session-a'), 'the row title id uses the native Tooltip')
  assert.equal(clientSource.includes('@deepseek-ai/dsh-client-ui-primitives'), true)
  assert.equal(clientSource.includes('const primitives = optional(\'@deepseek-ai/dsh-client-ui-primitives\')'), true)
  for (const [exportName, fallback] of [
    ['Button', 'fallbackButton'], ['SegmentedControl', 'fallbackSegmented'], ['Modal', 'fallbackModal'],
    ['Toast', 'fallbackToast'], ['Checkbox', 'fallbackCheckbox'], ['MenuItemButton', 'fallbackMenuRow'],
    ['Tooltip', 'fallbackTooltip'], ['Input', 'fallbackInput'],
  ]) {
    assert.equal(clientSource.includes(`pick('${exportName}', ${fallback})`), true, `${exportName} must be selected from Host primitives with a fallback`)
  }
  const fallbackClasses = collect(tree, (entry) => typeof entry.props?.className === 'string' && /(?:^| )sa-fb[A-Z]/.test(entry.props.className))
  assert.equal(fallbackClasses.length, 0, 'the native path does not mount the local fallback controls')

  /* The idle dialog uses the native Modal and Input, with props intact. */
  click(tree, zhReader('idleAction'))
  tree = await page.flush()
  assert.equal(native(tree, 'Modal').length, 1, 'the idle dialog uses the native Modal')
  const fields = native(tree, 'Input')
  assert.equal(fields.length, 1, 'the days field uses the native Input')
  const idleInput = collect(fields[0], (entry) => entry.type === 'input')[0]
  assert.ok(idleInput !== undefined, 'the native Input wraps a native input element')
  assert.equal(idleInput.props['aria-label'], zhReader('idleDaysLabel'))
  assert.equal(idleInput.props.type, 'number')

  /* The bulk delete dialog gets the native cascade Checkbox. */
  click(tree, zhReader('cancel'))
  tree = await page.flush()
  click(tree, zhReader('deleteAll'))
  tree = await page.flush()
  assert.equal(native(tree, 'Checkbox').length, 1, 'the cascade toggle uses the native Checkbox')
  assert.equal(native(tree, 'Modal').length, 1, 'the delete confirmation uses the native Modal')

  /* A completed delete raises the native Toast through the notice overlay. */
  click(tree, zhReader('deleteConfirm'))
  await new Promise((resolve) => setTimeout(resolve, 0))
  await page.flush()
  const noticeEntry = page.slots.find((entry) => entry.spec.name === 'shell.overlay' && entry.spec.id === 'session-archive-notice')
  assert.ok(noticeEntry !== undefined, 'the notice overlay is registered')
  const noticeStore = noticeEntry.spec.inject().hooks.notice
  const toast = await page.render(noticeEntry.component, { useNotice: (selector) => selector(noticeStore.getSnapshot()) })
  assert.equal(native(toast, 'Toast').length, 1, 'page notices use the native Toast')

  /* Native archive, delete and workspace glyphs supply every registered icon slot. */
  const archiveSlot = page.slots.find((entry) => entry.spec.name === 'settings.section.icon' && entry.spec.id === 'session-archive')
  const archiveGlyph = await page.render(archiveSlot.component, { size: 16, active: true })
  assert.equal(archiveGlyph.props['data-native'], 'IconArchiveOutlineMedium')
  const deleteSlot = page.slots.find((entry) => entry.spec.name === 'contextMenu.icon' && entry.spec.key === 'session-archive.delete')
  const deleteGlyph = await page.render(deleteSlot.component, { size: 14 })
  assert.equal(deleteGlyph.props['data-native'], 'IconTrashOutlineRegular')
  const folderSlot = page.slots.find((entry) => entry.spec.name === 'contextMenu.icon' && entry.spec.key === 'session-archive.open-dir')
  const folderGlyph = await page.render(folderSlot.component, { size: 14 })
  assert.equal(folderGlyph.props['data-native'], 'IconFolderCloseRegular')
})

test('TK-31 regression: without Host primitives the page keeps its own controls', async () => {
  /* `loadExports` throws on any require other than `react`: mounting the page at
   * all proves the bundle still renders without the optional native module. */
  assert.equal(clientSource.includes('@deepseek-ai/dsh-client-store'), false)
  const row = sampleRow('session-a', { archived: true })
  const activeRow = sampleRow('session-b')
  const page = mountLive(routeFetch(() => listPayload({ archived: [row], active: [activeRow] })), { t: zhReader })
  const tree = await page.mount()
  /* The row title's hover hint is the native title walk of the page's own
   * tooltip wrapper, and every action is a native button with its own class. */
  const tips = byClass(tree, 'sa-tip')
  assert.ok(tips.some((entry) => entry.props.title === 'session-a'))
  assert.ok(collect(tree, (entry) => entry.type === 'button' && String(entry.props.className ?? '').includes('sa-fbBtn')).length > 0)
  /* The idle-days field is the page's own input wrapper; the inner input carries
   * the type/value/min/max/aria-label/onChange contract. */
  click(tree, zhReader('idleAction'))
  const dialog = await page.flush()
  const fields = collect(dialog, (entry) => typeof entry.props?.className === 'string' && entry.props.className.split(' ').includes('sa-fbInput'))
  assert.equal(fields.length, 1)
  const input = collect(fields[0], (entry) => entry.type === 'input')[0]
  assert.equal(input.props.type, 'number')
  assert.equal(input.props['aria-label'], zhReader('idleDaysLabel'))
  /* The open-dir menu glyph is this page's inline SVG, not a Host icon. */
  const iconSlot = page.slots.find((entry) => entry.spec.name === 'contextMenu.icon' && entry.spec.key === 'session-archive.open-dir')
  assert.ok(iconSlot !== undefined, 'the open-dir glyph is registered')
  const glyph = await page.render(iconSlot.component, { size: 14 })
  assert.equal(glyph.type, 'svg')
  assert.equal(glyph.props.width, 14)
})

test('TK-39: the workspace menu archives by registry id', async () => {
  const route = scriptedRoute((body) => {
    if (body.op === 'archiveWorkspace') return { ok: true, done: ['session-a'], skipped: [] }
    return listPayload()
  })
  const page = mountLive(route.fetch, { t: zhReader })
  await page.mount()
  const contribution = page.menus.find((entry) => entry.id === 'session.archive-workspace')
  assert.equal(contribution.target, 'workspace')
  const actions = contribution.resolve({ workspaceId: 'W1', path: '/p', displayTitle: 'W1' }, new AbortController().signal)
  assert.equal(actions.length, 1)
  actions[0].run()
  await page.flush()
  assert.deepEqual(route.calls.find((body) => body.op === 'archiveWorkspace'), { op: 'archiveWorkspace', workspaceId: 'W1' })
})

/** A document stub that records the guard's capture-phase keydown listener. */
function guardDocument() {
  const listeners = []
  const buttons = [
    { disabled: false, focused: false, focus() { this.focused = true } },
    { disabled: false, focused: false, focus() { this.focused = true } },
  ]
  const dialog = {
    querySelectorAll: () => buttons,
    contains: (node) => node === buttons[0] || node === buttons[1],
  }
  const stub = {
    currentScript: { src: 'http://127.0.0.1:9/dsh-session-archive/client.js' },
    querySelector: () => null,
    querySelectorAll: (selector) => (selector === '[role="dialog"]' ? [dialog] : []),
    createElement: () => ({ dataset: {}, textContent: '' }),
    head: { appendChild: () => {} },
    addEventListener: (event, fn, capture) => listeners.push({ event, fn, capture }),
    removeEventListener: () => {},
    activeElement: null,
    visibilityState: 'visible',
  }
  return { listeners, buttons, dialog, stub }
}

test('TK-39: the dialog guard owns Escape in the capture phase and traps Tab', async () => {
  const doc = guardDocument()
  const row = sampleRow('session-ok', { archived: true, canDelete: true })
  const planned = [{ id: 'session-ok', kind: 'stored', bytes: 128, files: [{ name: 'a', bytes: 128 }], derived: [], unknown: [], taken: null, schedule: [], resident: false, children: [], cascadeChildren: [] }]
  const route = scriptedRoute((body) => {
    if (body.op === 'delete' && body.dryRun === true) return { ok: true, planned, deferred: [], failed: [] }
    return listPayload({ archived: [row] })
  })
  const page = mountLive(route.fetch, { t: zhReader, document: doc.stub })
  const first = await page.mount()
  click(first, zhReader('deleteAll'))
  await page.flush()
  const guard = doc.listeners.find((entry) => entry.event === 'keydown' && entry.capture === true)
  assert.ok(guard !== undefined, 'the guard listens in the capture phase')
  let stopped = false
  let prevented = false
  guard.fn({ key: 'Escape', stopImmediatePropagation: () => { stopped = true }, preventDefault: () => { prevented = true } })
  assert.equal(stopped, true, 'Escape must not reach the page underneath')
  assert.equal(prevented, true)
  const closed = await page.flush()
  assert.equal(byClass(closed, 'sa-modalBody').length, 0, 'Escape closed the dialog')
  /* Reopen for the Tab trap: focus on the tail cycles to the head. */
  click(closed, zhReader('deleteAll'))
  await page.flush()
  const guard2 = doc.listeners.filter((entry) => entry.event === 'keydown' && entry.capture === true).at(-1)
  doc.stub.activeElement = doc.buttons[1]
  let tabPrevented = false
  guard2.fn({ key: 'Tab', shiftKey: false, stopImmediatePropagation: () => {}, preventDefault: () => { tabPrevented = true } })
  assert.equal(tabPrevented, true)
  assert.equal(doc.buttons[0].focused, true, 'Tab from the tail wraps to the head')
})

/* ------------------------------------------------ remediation (client) */

/** The confirm button inside one rendered delete dialog. */
const confirmButton = (tree) => collect(tree, (entry) => entry.type === 'button' && texts(entry).includes(zhReader('deleteConfirm')))[0]

test('TK-16: the row-menu confirm stays disabled while the preview loads and after it fails', async () => {
  const release = gate()
  let broken = false
  const route = scriptedRoute(async (body) => {
    if (body.op === 'delete' && body.dryRun === true) {
      if (broken) return { ok: false, error: 'read-failed' }
      await release.promise
      return { ok: true, planned: [plannedOf('session-one')], deferred: [], failed: [] }
    }
    if (body.op === 'footprint') {
      if (broken) return { ok: false, error: 'read-failed' }
      await release.promise
      return footprintOf('session-one')
    }
    return listPayload()
  })
  const page = mountLive(route.fetch, { t: zhReader })
  await page.mount()
  sessionDeleteAction(page).run()
  await new Promise((resolve) => setTimeout(resolve, 0))
  const overlay = deleteOverlayEntry(page)
  const store = overlay.spec.inject().hooks.deleteRequest
  const read = { useDeleteRequest: (selector) => selector(store.getSnapshot()) }

  const loading = await page.render(overlay.component, { t: zhReader, ...read })
  assert.equal(store.getSnapshot().phase, 'loading')
  const loadingButton = confirmButton(loading)
  assert.equal(loadingButton.props.disabled, true, 'loading preview: confirm is disabled')
  /* A disabled button carries no handler at all: Enter or a synthetic click
   * cannot run the delete before the impact preview is in. */
  assert.equal(loadingButton.props.onClick, undefined)
  assert.equal(route.calls.some((body) => body.op === 'delete' && body.dryRun !== true), false)

  release.release()
  await new Promise((resolve) => setTimeout(resolve, 0))
  const ready = await page.render(overlay.component, { t: zhReader, ...read })
  assert.equal(store.getSnapshot().phase, 'ready')
  const readyButton = confirmButton(ready)
  assert.equal(readyButton.props.disabled, false)
  assert.equal(typeof readyButton.props.onClick, 'function')
  assert.equal(texts(ready).includes(zhReader('deleteForced')), true)

  /* The same gate holds when the preview fails: alert shown, confirm dead, and
   * not a single destructive request was sent. */
  broken = true
  sessionDeleteAction(page).run()
  await new Promise((resolve) => setTimeout(resolve, 0))
  const failed = await page.render(overlay.component, { t: zhReader, ...read })
  assert.equal(store.getSnapshot().phase, 'failed')
  const failedButton = confirmButton(failed)
  assert.equal(failedButton.props.disabled, true, 'failed preview: confirm stays disabled')
  assert.equal(failedButton.props.onClick, undefined)
  assert.equal(texts(failed).some((line) => line.includes(zhReader('reasonReadFailed'))), true)
  assert.equal(route.calls.some((body) => body.op === 'delete' && body.dryRun !== true), false)
})

test('TK-41: a late details answer cannot reopen a closed panel or overwrite the newer open', async () => {
  const rows = [sampleRow('session-a', { archived: true }), sampleRow('session-b', { archived: true })]
  const first = gate()
  const second = gate()
  let calls = 0
  const route = scriptedRoute(async (body) => {
    if (body.op === 'footprint') {
      const id = body.ids[0]
      if (id === 'session-a') {
        calls += 1
        if (calls === 1) {
          await first.promise
          return footprintOf('session-a', { bytes: 111, files: [{ name: 'a', bytes: 111 }] })
        }
        await second.promise
        return footprintOf('session-a', { bytes: 222, files: [{ name: 'a', bytes: 222 }] })
      }
      return footprintOf('session-b', { bytes: 333, files: [{ name: 'b', bytes: 333 }] })
    }
    return listPayload({ archived: rows })
  })
  const page = mountLive(route.fetch, { t: zhReader })
  let tree = await page.mount()
  click(tree, zhReader('details'))
  await new Promise((resolve) => setTimeout(resolve, 0))
  tree = await page.flush()
  assert.equal(calls, 1)
  /* Close while the read is still in flight. */
  const toggles = collect(tree, (entry) => entry.type === 'button' && texts(entry).includes(zhReader('detailsClose')))
  assert.ok(toggles.length >= 1)
  toggles[0].props.onClick()
  tree = await page.flush()
  assert.equal(byClass(tree, 'sa-details').length, 0)
  first.release()
  await new Promise((resolve) => setTimeout(resolve, 0))
  tree = await page.flush()
  assert.equal(byClass(tree, 'sa-details').length, 0, 'a closed panel is not reopened by a late response')

  /* Reopen: this is a NEW generation (A1 → close → A2). The first answer arrives
   * late with 111 B and must be ignored; the second answer's 222 B is shown. */
  click(tree, zhReader('details'))
  await new Promise((resolve) => setTimeout(resolve, 0))
  assert.equal(calls, 2)
  first.release()
  await new Promise((resolve) => setTimeout(resolve, 0))
  tree = await page.flush()
  assert.equal(texts(tree).join('\n').includes('111 B'), false, 'stale answer must not paint')
  assert.equal(texts(tree).some((line) => line.includes(zhReader('loading'))), true)
  second.release()
  await new Promise((resolve) => setTimeout(resolve, 0))
  tree = await page.flush()
  assert.equal(texts(tree).some((line) => line.includes(zhReader('detailsLogs', { n: 1, size: '222 B' }))), true, JSON.stringify(texts(tree)))
  assert.equal(texts(tree).join('\n').includes('111 B'), false)
})

test('TK-41: a slow A preview cannot overwrite the newer A after A→B→A', async () => {
  const stale = gate()
  let aCalls = 0
  const plan = (id, bytes, files) => ({ ...plannedOf(id), bytes, files: files.map((name) => ({ name, bytes })) })
  const route = scriptedRoute(async (body) => {
    if (body.op === 'delete' && body.dryRun === true) {
      if (body.ids[0] === 'session-a') {
        aCalls += 1
        if (aCalls === 1) {
          await stale.promise
          return { ok: true, planned: [plan('session-a', 111, ['a'])], deferred: [], failed: [] }
        }
        return { ok: true, planned: [plan('session-a', 222, ['a'])], deferred: [], failed: [] }
      }
      return { ok: true, planned: [plan('session-b', 333, ['b'])], deferred: [], failed: [] }
    }
    if (body.op === 'footprint') {
      if (body.ids[0] === 'session-a') {
        if (aCalls === 1) {
          await stale.promise
          return footprintOf('session-a', { bytes: 111, files: [{ name: 'a', bytes: 111 }] })
        }
        return footprintOf('session-a', { bytes: 222, files: [{ name: 'a', bytes: 222 }] })
      }
      return footprintOf('session-b', { bytes: 333, files: [{ name: 'b', bytes: 333 }] })
    }
    return listPayload()
  })
  const page = mountLive(route.fetch, { t: zhReader })
  await page.mount()
  const overlay = deleteOverlayEntry(page)
  const store = overlay.spec.inject().hooks.deleteRequest
  const targetA = { sessionId: 'session-a', displayTitle: 'T session-a' }
  const targetB = { sessionId: 'session-b', displayTitle: 'T session-b' }
  sessionDeleteAction(page, targetA).run()
  await new Promise((resolve) => setTimeout(resolve, 0))
  sessionDeleteAction(page, targetB).run()
  await new Promise((resolve) => setTimeout(resolve, 0))
  assert.equal(store.getSnapshot().id, 'session-b')
  sessionDeleteAction(page, targetA).run()
  await new Promise((resolve) => setTimeout(resolve, 0))
  let snapshot = store.getSnapshot()
  assert.equal(snapshot.id, 'session-a')
  assert.equal(snapshot.bytes, 222)
  assert.equal(snapshot.phase, 'ready')
  const newestSeq = snapshot.seq
  stale.release()
  await new Promise((resolve) => setTimeout(resolve, 0))
  snapshot = store.getSnapshot()
  assert.equal(snapshot.seq, newestSeq)
  assert.equal(snapshot.bytes, 222, 'the older A response must not overwrite the newer A preview')
  assert.equal(snapshot.phase, 'ready')
})

test('TK-25: the delete dialog quotes same-source dry-run plans and cascade-off keeps descendants out', async () => {
  const parent = sampleRow('session-parent', { archived: true, canDelete: true })
  const child = sampleRow('session-child', { archived: true })
  const grandchild = sampleRow('session-grand', { archived: true })
  const withCascade = [
    { ...plannedOf('session-grand'), taken: 'subagent', bytes: 50, files: [] },
    { ...plannedOf('session-child'), taken: 'child', bytes: 100, files: [] },
    { ...plannedOf('session-parent'), taken: null, bytes: 500, files: [] },
  ]
  /* cascade:false: the archived ordinary child is kept, and so is its subagent
   * descendant — only the picked root leaves. */
  const withoutCascade = [{ ...plannedOf('session-parent'), taken: null, bytes: 500, files: [] }]
  const route = scriptedRoute((body) => {
    if (body.op === 'delete' && body.dryRun === true) {
      return { ok: true, planned: body.cascade === false ? withoutCascade : withCascade, deferred: [], failed: [] }
    }
    if (body.op === 'delete') {
      return { ok: true, deleted: [{ id: 'session-parent', bytes: 500, complete: true }], deferred: [], failed: [], partial: [] }
    }
    return listPayload({ archived: [parent, child, grandchild] })
  })
  const page = mountLive(route.fetch, { t: zhReader })
  const first = await page.mount()
  click(first, zhReader('deleteAll'))
  let dialog = await page.flush()
  /* Both plans were read from the Host's dry run — never from footprint.children. */
  assert.deepEqual(route.calls.filter((body) => body.op === 'delete' && body.dryRun === true).map((body) => [body.cascade, body.force]), [[true, true], [false, true]])
  assert.equal(route.count('footprint'), 0)
  assert.equal(texts(dialog).includes(zhReader('deleteBody', { n: 3, size: '650 B' })), true, JSON.stringify(texts(dialog)))
  assert.equal(texts(dialog).includes(zhReader('deleteChildren', { n: 1 })), true)
  const box = collect(dialog, (entry) => entry.type === 'input' && entry.props.type === 'checkbox')[0]
  assert.ok(box !== undefined, 'the archived-child cascade is offered')
  assert.equal(box.props.checked, true)
  box.props.onChange({ target: { checked: false } })
  dialog = await page.flush()
  assert.equal(texts(dialog).includes(zhReader('deleteBody', { n: 1, size: '500 B' })), true, JSON.stringify(texts(dialog)))
  assert.equal(texts(dialog).includes(zhReader('deleteChildrenKept', { n: 1 })), true)
  assert.equal(texts(dialog).includes(zhReader('deleteChildren', { n: 1 })), false, 'the kept child’s subagent descendant is not promised deleted')
  assert.equal(collect(dialog, (entry) => entry.type === 'input' && entry.props.type === 'checkbox').length, 1, 'the toggle stays available to turn the cascade back on')
  click(dialog, zhReader('deleteConfirm'))
  await page.flush()
  const posted = route.calls.filter((body) => body.op === 'delete' && body.dryRun !== true)
  assert.deepEqual(posted, [{ op: 'delete', ids: ['session-parent'], cascade: false, force: true }])
})

test('TK-27: a schedule task the Host kept is named in the delete summary instead of a clean success', async () => {
  const row = sampleRow('session-ok', { archived: true, canDelete: true })
  const route = scriptedRoute((body) => {
    if (body.op === 'delete' && body.dryRun === true) {
      return { ok: true, planned: [{ ...plannedOf('session-ok'), schedule: [{ removable: true }] }], deferred: [], failed: [] }
    }
    if (body.op === 'delete') {
      return {
        ok: true,
        deleted: [{ id: 'session-ok', bytes: 256, complete: false, remaining: 'schedule-failed', schedule: { removed: 0, kept: 0, failed: 2 } }],
        deferred: [],
        failed: [],
        partial: [{ id: 'session-ok', step: 'schedule', detail: 'schedule-failed' }],
      }
    }
    return listPayload({ archived: [row] })
  })
  const page = mountLive(route.fetch, { t: zhReader })
  const first = await page.mount()
  click(first, zhReader('deleteAll'))
  const dialog = await page.flush()
  click(dialog, zhReader('deleteConfirm'))
  await page.flush()
  const noticeEntry = page.slots.filter((entry) => entry.spec.name === 'shell.overlay')[0]
  const noticeStore = noticeEntry.spec.inject().hooks.notice
  const toast = await page.render(noticeEntry.component, { useNotice: (selector) => selector(noticeStore.getSnapshot()) })
  const shown = texts(toast).join(' ')
  assert.equal(shown.includes(zhReader('deletedDone', { n: 1, size: '256 B' })), true, shown)
  assert.equal(shown.includes(zhReader('deleteScheduleFailed', { n: 2 })), true, shown)
  assert.equal(toast.props.tone === 'success', false, 'a kept schedule task is not reported as a clean success')
})

test('TK-28: visibilitychange and focus share one debounced list read, with one in-flight read at a time', async () => {
  const docListeners = {}
  const winListeners = {}
  const doc = {
    currentScript: { src: 'http://127.0.0.1:9/dsh-session-archive/client.js' },
    baseURI: 'http://127.0.0.1:9/',
    querySelector: () => null,
    createElement: () => ({ dataset: {}, textContent: '' }),
    head: { appendChild: () => {} },
    addEventListener: (event, fn) => { (docListeners[event] ??= []).push(fn) },
    removeEventListener: (event, fn) => { docListeners[event] = (docListeners[event] ?? []).filter((entry) => entry !== fn) },
    activeElement: null,
    visibilityState: 'visible',
  }
  const win = {
    addEventListener: (event, fn) => { (winListeners[event] ??= []).push(fn) },
    removeEventListener: (event, fn) => { winListeners[event] = (winListeners[event] ?? []).filter((entry) => entry !== fn) },
  }
  let hold = null
  const route = scriptedRoute(async (body) => {
    if (body.op === 'list' && hold !== null) await hold.promise
    return listPayload()
  })
  const page = mountLive(route.fetch, { t: zhReader, document: doc, windowExtra: win })
  await page.mount()
  const before = route.count('list')

  /* Both events fire when one tab is brought back: exactly one list read. */
  for (const fn of docListeners.visibilitychange ?? []) fn()
  for (const fn of winListeners.focus ?? []) fn()
  await new Promise((resolve) => setTimeout(resolve, 220))
  assert.equal(route.count('list'), before + 1)

  /* A read is in flight: waking again cannot overlap it; the wake is folded into
   * one trailing read after the in-flight one settles. */
  hold = gate()
  for (const fn of winListeners.focus ?? []) fn()
  await new Promise((resolve) => setTimeout(resolve, 200))
  const during = route.count('list')
  assert.equal(during, before + 2)
  for (const fn of winListeners.focus ?? []) fn()
  await new Promise((resolve) => setTimeout(resolve, 200))
  assert.equal(route.count('list'), during, 'no second list request while one is in flight')
  hold.release()
  await new Promise((resolve) => setTimeout(resolve, 260))
  assert.equal(route.count('list'), during + 1, 'exactly one trailing read after the in-flight read')
})

test('TK-29: long lists page by 50 rows and unchanged SessionRow instances are memoized', async () => {
  const archived = Array.from({ length: 60 }, (_, index) => sampleRow('session-' + String(index).padStart(2, '0'), { archived: true, canDelete: true }))
  const route = scriptedRoute((body) => {
    if (body.op === 'footprint') return footprintOf(body.ids[0], { files: [{ name: 'a', bytes: 128 }] })
    return listPayload({ archived })
  })
  const page = mountLive(route.fetch, { t: zhReader })
  let tree = await page.mount()
  assert.equal(byClass(tree, 'sa-rowTitle').length, 50)
  assert.equal(texts(byClass(tree, 'sa-groupCount')[0]).join(''), '60')
  const more = collect(tree, (entry) => entry.type === 'button' && texts(entry).includes(zhReader('loadMoreRows', { n: 10 })))[0]
  assert.ok(more !== undefined, 'the remaining rows are reachable through "show more"')
  more.props.onClick()
  tree = await page.flush()
  assert.equal(byClass(tree, 'sa-rowTitle').length, 60)
  assert.equal(collect(tree, (entry) => entry.type === 'button' && texts(entry).includes(zhReader('loadMoreRows', { n: 10 }))).length, 0)

  /* Open the first row's details: only that row repaints; the 59 unchanged rows
   * are skipped by SessionRow's memo thanks to stable callbacks. */
  page.react.__memo.skips.length = 0
  page.react.__memo.runs.length = 0
  const detailButton = collect(tree, (entry) => entry.type === 'button' && texts(entry).includes(zhReader('details')))[0]
  detailButton.props.onClick()
  tree = await page.flush()
  assert.equal(byClass(tree, 'sa-details').length, 1)
  assert.equal(page.react.__memo.runs.length > 0, true)
  assert.equal(page.react.__memo.runs.every((key) => key === 'session-00'), true, JSON.stringify(page.react.__memo.runs))
  assert.equal(page.react.__memo.skips.length >= 59, true)
})

test('TK-30: the stylesheet is owned by ctx.effect, removed on dispose and replaced on re-apply', async () => {
  const head = {
    children: [],
    appendChild(node) { node.parentNode = head; head.children.push(node); return node },
    removeChild(node) {
      const index = head.children.indexOf(node)
      if (index >= 0) head.children.splice(index, 1)
      node.parentNode = null
      return node
    },
  }
  const doc = {
    currentScript: { src: 'http://127.0.0.1:9/dsh-session-archive/client.js' },
    baseURI: 'http://127.0.0.1:9/',
    querySelector: () => null,
    createElement: () => ({ dataset: {}, textContent: '', parentNode: null }),
    head,
    addEventListener: () => {},
    removeEventListener: () => {},
    activeElement: null,
    visibilityState: 'visible',
  }
  const exports = loadExports(React, { document: doc })
  const disposers = []
  const first = applyWith({
    effect: (callback) => {
      const dispose = callback()
      if (typeof dispose === 'function') disposers.push(dispose)
    },
  })
  exports.apply(first.ctx)
  assert.equal(head.children.length, 1, 'apply installs exactly one style tag')
  const firstTag = head.children[0]
  assert.equal(firstTag.dataset.plugin, 'dsh-session-archive')
  assert.equal(String(firstTag.textContent).includes('.sa-page'), true)
  assert.equal(disposers.length >= 1, true, 'the style installer is registered with ctx.effect and returns a disposer')

  for (const dispose of disposers) dispose()
  assert.equal(head.children.length, 0, 'dispose removes the tag this instance created')

  /* Hot reload / re-enable: a fresh apply gets a fresh tag and fresh CSS. */
  const again = []
  const second = applyWith({
    effect: (callback) => {
      const dispose = callback()
      if (typeof dispose === 'function') again.push(dispose)
    },
  })
  exports.apply(second.ctx)
  assert.equal(head.children.length, 1)
  assert.notEqual(head.children[0], firstTag)
  assert.equal(String(head.children[0].textContent).includes('.sa-page'), true)
  for (const dispose of again) dispose()
  assert.equal(head.children.length, 0)
})

test('TK-22: under a prefix-stripping publicUrl every API and open-in-app URL keeps the /ui/ prefix', async () => {
  const doc = {
    currentScript: { src: 'https://app.example/ui/plugins/session-archive/client.js' },
    baseURI: 'https://app.example/ui/',
    querySelector: () => null,
    createElement: () => ({ dataset: {}, textContent: '' }),
    head: { appendChild: () => {} },
    addEventListener: () => {},
    removeEventListener: () => {},
    activeElement: null,
    visibilityState: 'visible',
  }
  const fetched = []
  const jsonResponse = (value) => ({ ok: true, status: 200, json: async () => value, text: async () => JSON.stringify(value) })
  const fetchImpl = async (url, init = {}) => {
    fetched.push(String(url))
    const target = String(url)
    if (target.includes('/open-in-app/apps')) return jsonResponse({ apps: ['explorer'] })
    if (target.includes('/open-in-app/open')) return { ok: true, status: 200, text: async () => '{}' }
    if ((init.method ?? 'GET') === 'GET') return jsonResponse({ ok: true, token: 'test-token' })
    const body = init.body === undefined ? {} : JSON.parse(init.body)
    if (body.op === 'list') return jsonResponse(listPayload())
    if (body.op === 'openDir') return jsonResponse({ ok: true, path: '/home/user/project' })
    return jsonResponse({ ok: true })
  }
  const page = mountLive(fetchImpl, { t: zhReader, document: doc })
  await page.mount()
  assert.equal(fetched.length > 0, true)
  assert.equal(fetched.every((url) => url.startsWith('https://app.example/ui/')), true, JSON.stringify(fetched))
  assert.equal(fetched.includes('https://app.example/ui/dsh-session-archive/api'), true, JSON.stringify(fetched))

  const contribution = page.menus.find((entry) => entry.id === 'session.archive-open-dir')
  const actions = contribution.resolve({ sessionId: 'session-a' }, new AbortController().signal)
  actions.find((action) => action.id === 'open-dir').run()
  await new Promise((resolve) => setTimeout(resolve, 0))
  await page.flush()
  assert.equal(fetched.includes('https://app.example/ui/open-in-app/apps'), true, JSON.stringify(fetched))
  assert.equal(fetched.includes('https://app.example/ui/open-in-app/open'), true, JSON.stringify(fetched))
  assert.equal(fetched.some((url) => url.startsWith('https://app.example/dsh-session-archive') || url.startsWith('https://app.example/open-in-app')), false, JSON.stringify(fetched))
})

test('TK-32: the bundle constants and reason tables are injected from lib/protocol.js', () => {
  assert.equal(/const PLUGIN_ID = '([^']+)'/.exec(clientSource)?.[1], protocol.PLUGIN_ID)
  const protocolMatch = /const PROTOCOL = (\{[^\n]*\})\n/.exec(clientSource)
  assert.ok(protocolMatch !== null, 'PROTOCOL literal injected')
  assert.deepEqual(JSON.parse(protocolMatch[1]), {
    packageName: protocol.PACKAGE_NAME,
    pluginId: protocol.PLUGIN_ID,
    routePath: protocol.ROUTE_PATH,
    tokenHeader: protocol.TOKEN_HEADER,
  })
  const reasonsMatch = /const REASONS = (\{[^\n]*\})\n/.exec(clientSource)
  assert.ok(reasonsMatch !== null, 'REASONS literal injected')
  const reasons = JSON.parse(reasonsMatch[1])
  assert.deepEqual(reasons, { ...protocol.ERROR_REASONS })
  const admissionMatch = /const ADMISSION_RULES = (\{[^\n]*\})\n/.exec(clientSource)
  assert.ok(admissionMatch !== null, 'ADMISSION_RULES literal injected')
  assert.deepEqual(JSON.parse(admissionMatch[1]), { ...protocol.ADMISSION_REASONS })

  /* Every server wire code has a browser explanation, every explanation names a
   * dictionary key present in all eight shipped languages. */
  for (const code of protocol.ERROR_CODES) assert.equal(Object.prototype.hasOwnProperty.call(reasons, code), true, `REASONS misses ${code}`)
  for (const key of new Set([...Object.values(protocol.ERROR_REASONS), ...Object.values(protocol.ADMISSION_REASONS)])) {
    for (const [language, table] of Object.entries(dictionaries)) {
      assert.equal(typeof table[key], 'string', `${language} is missing ${key}`)
    }
  }
  for (const code of ['unsupported-backend', 'queue-write-failed', 'workspace-state-unavailable', 'schedule-failed']) {
    assert.equal(Object.prototype.hasOwnProperty.call(reasons, code), true, `new wire code ${code} is localizable`)
  }
})

/** Every mounted element in a tree (text nodes and nulls excluded). */
function countElements(node) {
  if (node === null || node === undefined || typeof node !== 'object') return 0
  if (Array.isArray(node)) return node.reduce((sum, item) => sum + countElements(item), 0)
  return 1 + (node.children ?? []).reduce((sum, child) => sum + countElements(child), 0)
}

test('TK-50: an 800-Session archive stays inside the row/page/DOM/call budgets', async () => {
  const archived = Array.from({ length: 800 }, (_, index) => sampleRow('session-' + String(index).padStart(3, '0'), {
    archived: true,
    canDelete: true,
    bytes: 1024 + index,
    workspace: 'workspace-' + (index % 12),
  }))
  const route = scriptedRoute((body) => {
    if (body.op === 'footprint') return footprintOf(body.ids[0], { files: [{ name: 'a', bytes: 128 }] })
    return listPayload({ archived })
  })
  const page = mountLive(route.fetch, { t: zhReader })
  const mountStarted = performance.now()
  let tree = await page.mount()
  const mountMs = performance.now() - mountStarted

  /* Budget 1 — rows: only the first page of 50 rows is mounted, while the group
   * heading still reports all 800. */
  assert.equal(byClass(tree, 'sa-rowTitle').length, 50)
  assert.equal(texts(byClass(tree, 'sa-groupCount')[0]).join(''), '800')
  /* Budget 2 — DOM: ≤ 5,000 elements. Mounting all 800 rows (the old behaviour)
   * measured tens of thousands here; 50 rows are well under this ceiling. */
  const nodes = countElements(tree)
  assert.equal(nodes <= 5000, true, `800-Session page mounted ${nodes} elements (budget 5000)`)
  /* Budget 3 — calls: one list request on open, no per-row calls. */
  assert.equal(route.count('list'), 1)
  assert.equal(route.count('footprint'), 0)
  /* Budget 4 — time: the initial mount of 800 rows (50 painted) must stay far
   * below a 4 s ceiling on this stand-in runtime. */
  assert.equal(mountMs < 4000, true, `800-Session initial mount took ${mountMs.toFixed(1)} ms (budget 4000 ms)`)

  /* Opening one details panel calls footprint once, repaints only that row and
   * keeps the DOM within budget. */
  page.react.__memo.runs.length = 0
  page.react.__memo.skips.length = 0
  const detailStarted = performance.now()
  const firstDetails = collect(tree, (entry) => entry.type === 'button' && texts(entry).includes(zhReader('details')))[0]
  firstDetails.props.onClick()
  tree = await page.flush()
  const detailMs = performance.now() - detailStarted
  assert.equal(route.count('footprint'), 1)
  assert.equal(route.count('list'), 1, 'opening details does not refetch the 800-Session list')
  assert.equal(page.react.__memo.runs.every((key) => key === 'session-000'), true, JSON.stringify(page.react.__memo.runs))
  assert.equal(page.react.__memo.skips.length >= 49, true)
  assert.equal(detailMs < 3000, true, `details toggle on 800 rows took ${detailMs.toFixed(1)} ms (budget 3000 ms)`)
  assert.equal(countElements(tree) <= 6000, true)

  /* "Show more" reveals exactly one more page (100 rows) without any list call. */
  const more = collect(tree, (entry) => entry.type === 'button' && texts(entry).includes(zhReader('loadMoreRows', { n: 750 })))[0]
  assert.ok(more !== undefined)
  const moreStarted = performance.now()
  more.props.onClick()
  tree = await page.flush()
  const moreMs = performance.now() - moreStarted
  assert.equal(byClass(tree, 'sa-rowTitle').length, 100)
  assert.equal(route.count('list'), 1)
  assert.equal(countElements(tree) <= 10000, true)
  assert.equal(moreMs < 3000, true, `"show more" took ${moreMs.toFixed(1)} ms (budget 3000 ms)`)
  console.log(`TK-50 client budget (800 sessions): mount=${mountMs.toFixed(1)}ms nodes=${nodes} details=${detailMs.toFixed(1)}ms more=${moreMs.toFixed(1)}ms`)
})

test('ST-14: the row-menu preview counts an array keptChildren and keeps the numeric shape working', async () => {
  const parent = sampleRow('session-parent', { archived: true, canDelete: true })
  const child = sampleRow('session-child', { archived: true })
  let kept = ['session-child']
  const route = scriptedRoute((body) => {
    if (body.op === 'footprint') {
      return footprintOf('session-parent', { children: ['session-child'], keptChildren: kept })
    }
    if (body.op === 'delete' && body.dryRun === true) {
      /* cascade:false: only the picked root is planned; the archived child is kept. */
      return { ok: true, planned: [plannedOf('session-parent')], deferred: [], failed: [] }
    }
    return listPayload({ archived: [parent, child] })
  })
  const page = mountLive(route.fetch, { t: zhReader })
  await page.mount()
  const overlay = deleteOverlayEntry(page)
  const store = overlay.spec.inject().hooks.deleteRequest
  const read = { useDeleteRequest: (selector) => selector(store.getSnapshot()) }
  const target = { sessionId: 'session-parent', displayTitle: 'T session-parent' }

  /* Current Host shape: footprint.keptChildren is the array of kept child ids. */
  sessionDeleteAction(page, target).run()
  await new Promise((resolve) => setTimeout(resolve, 0))
  assert.equal(store.getSnapshot().phase, 'ready')
  assert.equal(store.getSnapshot().keptChildren, 1)
  const dialog = await page.render(overlay.component, { t: zhReader, ...read })
  const shown = texts(dialog).join('\n')
  assert.equal(shown.includes(zhReader('deleteChildrenKept', { n: 1 })), true, shown)
  assert.equal(shown.includes(zhReader('deleteBody', { n: 1, size: '256 B' })), true, shown)
  assert.equal(route.calls.some((body) => body.op === 'delete' && body.dryRun === true && body.cascade === false && body.force === true), true)

  /* Older numeric shape still counts as a number. */
  kept = 2
  sessionDeleteAction(page, target).run()
  await new Promise((resolve) => setTimeout(resolve, 0))
  assert.equal(store.getSnapshot().keptChildren, 2)
  const again = await page.render(overlay.component, { t: zhReader, ...read })
  assert.equal(texts(again).join('\n').includes(zhReader('deleteChildrenKept', { n: 2 })), true, texts(again).join('\n'))
})

async function readPageNotice(page) {
  const noticeEntry = page.slots.find((entry) => entry.spec.name === 'shell.overlay' && entry.spec.inject().hooks.notice !== undefined)
  const noticeStore = noticeEntry.spec.inject().hooks.notice
  const toast = await page.render(noticeEntry.component, {
    useNotice: (selector) => selector(noticeStore.getSnapshot()),
  })
  return texts(toast).join('')
}

test('row delete previews serially and surfaces a busy refusal from either branch instead of nothing-to-delete', async () => {
  const row = sampleRow('session-race', { archived: false, canDelete: true })
  const planned = [{
    id: 'session-race', kind: 'stored', bytes: 319, files: [{ name: 'a', bytes: 319 }], derived: [],
    unknown: [], taken: null, schedule: [], resident: true, children: [], cascadeChildren: [],
  }]
  let activePreview = 0
  let maxActivePreview = 0
  const route = scriptedRoute(async (body) => {
    if (body.op === 'delete' && body.dryRun === true) {
      activePreview += 1
      maxActivePreview = Math.max(maxActivePreview, activePreview)
      await new Promise((resolve) => setTimeout(resolve, 5))
      activePreview -= 1
      /* Reproduce the trace shape: cascade:true planned, cascade:false busy. */
      if (body.cascade === true) return { ok: true, planned, deferred: [], failed: [] }
      return { ok: true, planned: [], deferred: [], failed: [{ id: 'session-race', error: 'busy' }] }
    }
    return listPayload({ active: [row] })
  })
  const page = mountLive(route.fetch, { t: zhReader })
  const first = await page.mount()
  const buttons = collect(first, (entry) => entry.type === 'button' && texts(entry).includes(zhReader('delete')))
  assert.equal(buttons.length, 1)
  buttons[0].props.onClick()
  await new Promise((resolve) => setTimeout(resolve, 30))
  await page.flush()

  assert.equal(maxActivePreview, 1, 'the two cascade previews must not overlap')
  assert.equal(route.calls.filter((body) => body.op === 'delete' && body.dryRun === true).length, 2)
  assert.equal(route.calls.some((body) => body.op === 'delete' && body.dryRun !== true), false)
  const notice = await readPageNotice(page)
  assert.equal(notice.includes(zhReader('actionFailed', { reason: zhReader('reasonBusy') })), true, notice)
  assert.equal(notice.includes(zhReader('reasonNothingToDelete')), false, notice)
})

test('row delete never masks non-preview responses or deferred-only outcomes as nothing-to-delete', async () => {
  for (const answer of [
    { ok: true, deleted: [], failed: [], deferred: [{ id: 'session-x', reason: 'resident' }] },
    { ok: true, planned: [], failed: [], deferred: [{ id: 'session-x', reason: 'resident' }] },
  ]) {
    const row = sampleRow('session-x', { archived: false, canDelete: true })
    const route = scriptedRoute((body) => body.op === 'delete' && body.dryRun === true ? answer : listPayload({ active: [row] }))
    const page = mountLive(route.fetch, { t: zhReader })
    const first = await page.mount()
    collect(first, (entry) => entry.type === 'button' && texts(entry).includes(zhReader('delete')))[0].props.onClick()
    await new Promise((resolve) => setTimeout(resolve, 20))
    await page.flush()
    const notice = await readPageNotice(page)
    assert.equal(notice.includes(zhReader('reasonNothingToDelete')), false, notice)
    const expected = Array.isArray(answer.planned) ? zhReader('reasonRunning') : zhReader('reasonInternal')
    assert.equal(notice.includes(expected), true, notice)
  }
})

test('rows label side conversations, missing side parents and blank sessions', async () => {
  const sideOrphan = sampleRow('s-orphan', { origin: 'side', parentMissing: true, blank: true, canDelete: true })
  const sideLiveParent = sampleRow('s-parented', { origin: 'side', parentMissing: false, blank: false, canDelete: true })
  const route = scriptedRoute(() => listPayload({ active: [sideOrphan, sideLiveParent] }))
  const page = mountLive(route.fetch, { t: zhReader })
  const shown = texts(await page.mount())
  assert.equal(shown.includes(zhReader('sideOrphanBadge')), true, shown)
  assert.equal(shown.includes(zhReader('blankBadge')), true, shown)
  assert.equal(shown.includes(zhReader('sideBadge')), true, shown)
})
