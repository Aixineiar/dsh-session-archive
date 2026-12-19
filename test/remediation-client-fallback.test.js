// TK-44 / T-Web-#4: when the Host does not provide its native primitives, the
// page's local fallback controls carry the modal focus lifecycle and the
// tablist keyboard contract. This file renders the real bundle without that
// module against a small React runtime that actually runs effect cleanups and
// compares dependencies, plus a minimal DOM (refs, focus, querySelectorAll) —
// none of which test/client.test.js's eager stand-ins do.
import test from 'node:test'
import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import vm from 'node:vm'
import dictionaries from '../src/client/dictionaries.js'

const clientSource = await readFile(new URL('../client.js', import.meta.url), 'utf8')

const zhReader = (key, params) => {
  const template = dictionaries.zh[key] === undefined ? key : dictionaries.zh[key]
  return template.replace(/\{(\w+)\}/g, (match, name) => (params?.[name] === undefined ? match : String(params[name])))
}

/** The one selector shape the modal uses to find its focusable controls. */
function matchesSelector(node, selector) {
  for (const raw of selector.split(',')) {
    const part = raw.trim()
    if (part === 'button' || part === 'input' || part === 'select' || part === 'textarea') {
      if (node.tag === part) return true
      continue
    }
    if (part === '[href]') {
      if (node.props.href !== undefined && node.props.href !== null) return true
      continue
    }
    if (part === '[tabindex]:not([tabindex="-1"])') {
      const tabIndex = node.props.tabIndex
      if (tabIndex !== undefined && String(tabIndex) !== '-1') return true
      continue
    }
    if (part === '[role="dialog"]') {
      if (node.props.role === 'dialog') return true
      continue
    }
    if (part === '[role="tab"]') {
      if (node.props.role === 'tab') return true
      continue
    }
  }
  return false
}

/**
 * A small React with state, refs, memo-less rendering, and — unlike the eager
 * stand-ins elsewhere — real effect dependencies, cleanup-before-re-run and
 * cleanup-on-unmount. `document` is a minimal DOM with focus and selectors.
 */
function createRuntime() {
  const focusLog = []
  const listeners = []
  const doc = {
    currentScript: { src: 'http://127.0.0.1:9/dsh-session-archive/client.js' },
    baseURI: 'http://127.0.0.1:9/',
    visibilityState: 'visible',
    activeElement: null,
    listeners,
    __nodes: [],
    querySelector: () => null,
    querySelectorAll: (selector) => (selector === '[role="dialog"]' ? doc.__nodes.filter((node) => node.props.role === 'dialog') : []),
    createElement: () => ({ dataset: {}, textContent: '', parentNode: null }),
    head: { appendChild: () => {} },
    addEventListener(event, fn, capture) { listeners.push({ event, fn, capture: capture === true }) },
    removeEventListener(event, fn, capture) {
      const index = listeners.findIndex((entry) => entry.event === event && entry.fn === fn && entry.capture === (capture === true))
      if (index >= 0) listeners.splice(index, 1)
    },
  }
  doc.body = { children: [] }

  function makeElement(tag, props) {
    const el = {
      tag,
      props,
      children: [],
      parentNode: null,
      parentElement: null,
      get disabled() { return props.disabled === true },
      focus() {
        if (props.disabled === true) return
        doc.activeElement = el
        focusLog.push(el)
      },
      contains(other) {
        let cursor = other
        while (cursor !== null && cursor !== undefined) {
          if (cursor === el) return true
          cursor = cursor.parentNode
        }
        return false
      },
      querySelectorAll(selector) {
        const out = []
        const walk = (node) => {
          for (const child of node.children ?? []) {
            if (child === null || typeof child !== 'object') continue
            if (matchesSelector(child, selector)) out.push(child)
            walk(child)
          }
        }
        walk(el)
        return out
      },
    }
    return el
  }

  let root = null
  let active = null
  let cursor = 0
  let dirty = false
  let allNodes = []
  let rendered = new Set()

  function slot() {
    if (!root.hooks.has(active)) root.hooks.set(active, [])
    const list = root.hooks.get(active)
    const index = cursor++
    if (list.length <= index) list.push({ value: undefined, init: false, pending: null, deps: null, cleanup: null })
    return list[index]
  }

  function paint(node, parent) {
    if (node === null || node === undefined || typeof node === 'boolean') return null
    if (typeof node === 'string' || typeof node === 'number') return String(node)
    if (Array.isArray(node)) return node.map((child) => paint(child, parent))
    if (typeof node.type === 'function') {
      rendered.add(node.type)
      const outer = active
      active = node.type
      cursor = 0
      let output
      try {
        output = node.type({ ...node.props, children: node.children.length <= 1 ? node.children[0] : node.children })
      } finally {
        active = outer
      }
      return paint(output, parent)
    }
    const props = node.props ?? {}
    const el = makeElement(node.type, props)
    allNodes.push(el)
    if (props.ref !== undefined && props.ref !== null && typeof props.ref === 'object') props.ref.current = el
    el.parentNode = parent
    el.parentElement = parent
    for (const child of node.children ?? []) {
      const painted = paint(child, el)
      const flattened = Array.isArray(painted) ? painted.flat(Infinity) : [painted]
      for (const item of flattened) if (item !== null && item !== undefined) el.children.push(item)
    }
    return el
  }

  function runEffects() {
    for (const list of root.hooks.values()) {
      for (const entry of list) {
        if (entry.pending === null) continue
        const effect = entry.pending
        entry.pending = null
        if (typeof entry.cleanup === 'function') entry.cleanup()
        const cleanup = effect()
        entry.cleanup = typeof cleanup === 'function' ? cleanup : null
      }
    }
  }

  function draw(component, props) {
    allNodes = []
    rendered = new Set()
    active = component
    cursor = 0
    root.tree = paint(react.createElement(component, props), null)
    doc.__nodes = allNodes
    /* Components that did not render this pass were unmounted: run their
     * cleanups exactly as React would. */
    for (const [type, list] of [...root.hooks.entries()]) {
      if (rendered.has(type)) continue
      for (const entry of list) {
        if (typeof entry.cleanup === 'function') entry.cleanup()
        entry.cleanup = null
      }
      root.hooks.delete(type)
    }
    runEffects()
  }

  const react = {
    createElement: (type, props, ...children) => ({ type, props: props ?? {}, children }),
    Fragment: 'fragment',
    useRef(value) {
      const entry = slot()
      if (entry.init !== true) {
        entry.value = { current: value }
        entry.init = true
      }
      return entry.value
    },
    useState(value) {
      const entry = slot()
      if (entry.init !== true) {
        entry.value = value
        entry.init = true
      }
      return [entry.value, (update) => {
        const next = typeof update === 'function' ? update(entry.value) : update
        if (Object.is(next, entry.value)) return
        entry.value = next
        dirty = true
      }]
    },
    useCallback(fn) {
      const entry = slot()
      if (entry.init !== true) {
        entry.value = fn
        entry.init = true
      }
      return entry.value
    },
    useMemo(fn) {
      const entry = slot()
      if (entry.init !== true) {
        entry.value = fn()
        entry.init = true
      }
      return entry.value
    },
    useEffect(effect, deps) {
      const entry = slot()
      if (entry.init !== true) {
        entry.init = true
        entry.deps = deps
        entry.pending = effect
        return
      }
      const same = Array.isArray(deps) && Array.isArray(entry.deps)
        && deps.length === entry.deps.length
        && deps.every((value, index) => Object.is(value, entry.deps[index]))
      if (same) return
      entry.deps = deps
      entry.pending = effect
    },
    async mount(component, props = {}) {
      root = { hooks: new Map(), tree: null, component, props }
      draw(component, props)
      return react.flush()
    },
    async flush() {
      for (let round = 0; round < 100; round += 1) {
        await new Promise((resolve) => setTimeout(resolve, 0))
        if (dirty !== true) break
        dirty = false
        draw(root.component, root.props)
      }
      return root.tree
    },
    unmount() {
      for (const list of root.hooks.values()) {
        for (const entry of list) {
          if (typeof entry.cleanup === 'function') entry.cleanup()
          entry.cleanup = null
        }
      }
      root.hooks.clear()
    },
  }

  /** Fire a document-level keydown through the capture listeners first. */
  const press = (key) => {
    const event = {
      key,
      defaultPrevented: false,
      preventDefault() { this.defaultPrevented = true },
      stopImmediatePropagation() { this.stopped = true },
    }
    for (const capture of [true, false]) {
      for (const entry of listeners.slice()) {
        if (entry.event === 'keydown' && entry.capture === capture) entry.fn(event)
      }
    }
    return event
  }

  return { react, doc, focusLog, press, nodes: () => allNodes }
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

const row = (id, overrides = {}) => ({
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

/** Load the real bundle against the hook-aware runtime and a scripted route. */
function boot(listPayloadValue) {
  const runtime = createRuntime()
  const registrations = []
  const sandbox = {
    console,
    URL,
    setTimeout,
    clearTimeout,
    fetch: async (url, init = {}) => {
      if ((init.method ?? 'GET') === 'GET') {
        const token = JSON.stringify({ ok: true, token: 'test-token' })
        return { ok: true, status: 200, json: async () => JSON.parse(token), text: async () => token }
      }
      const body = init.body === undefined ? {} : JSON.parse(init.body)
      let value = { ok: true }
      if (body.op === 'list') value = listPayloadValue
      else if (body.op === 'footprint') value = { ok: true, items: [{}] }
      return { ok: true, status: 200, text: async () => JSON.stringify(value) }
    },
    window: {
      __ModuleLoader__: { load: (registration) => registrations.push(registration) },
      location: { href: 'http://127.0.0.1:9/' },
      addEventListener: () => {},
      removeEventListener: () => {},
    },
    document: runtime.doc,
  }
  vm.createContext(sandbox)
  new vm.Script(clientSource, { filename: 'client.js' }).runInContext(sandbox)
  const exports = registrations[0].factory((name) => {
    if (name === 'react') return runtime.react
    throw new Error(`unexpected require('${name}')`)
  })
  const slots = []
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
      register: () => () => {},
    },
    effect: (callback) => callback(),
  }
  exports.apply(ctx)
  const page = slots.find((entry) => entry.spec.name === 'settings.section').component
  return { runtime, page }
}

test('TK-44: fallback Modal keeps focus while typing and restores it only on close', async () => {
  const { runtime, page } = boot(listPayload({
    active: [row('session-a')],
    archived: [row('session-ok', { archived: true, canDelete: true })],
  }))
  await runtime.react.mount(page, { t: zhReader })
  const idleButton = runtime.nodes().find((node) => node.tag === 'button' && node.props.onClick !== undefined && node.children.join('') === zhReader('idleAction'))
  assert.ok(idleButton !== undefined, 'the idle organizer trigger is rendered')

  /* A click focuses the trigger in a real browser; then the modal opens. */
  runtime.doc.activeElement = idleButton
  idleButton.props.onClick()
  await runtime.react.flush()
  const dialog = runtime.doc.__nodes.find((node) => node.props.role === 'dialog')
  assert.ok(dialog !== undefined, 'the fallback modal rendered')
  assert.equal(dialog.props['aria-modal'], 'true')
  assert.equal(dialog.props['aria-labelledby'], 'dsh-session-archive-dialog-title')
  const input = dialog.querySelectorAll('input')[0]
  assert.ok(input !== undefined, 'the idle-days input is inside the modal')
  assert.equal(runtime.doc.activeElement, input, 'opening moves focus to the first focusable control')

  /* Type one digit: the page re-renders with a fresh inline onClose. The old
   * implementation's effect depended on that arrow and refocused the trigger on
   * every keystroke. Focus must stay where the reader is typing. */
  const focusedBefore = runtime.doc.activeElement
  const focusCallsBefore = runtime.focusLog.length
  input.props.onChange({ target: { value: '7' } })
  await runtime.react.flush()
  assert.equal(runtime.doc.activeElement, focusedBefore, 'typing does not move focus out of the input')
  assert.equal(runtime.focusLog.length, focusCallsBefore, 'no focus() call happened during the re-render')
  const dialogAfter = runtime.doc.__nodes.find((node) => node.props.role === 'dialog')
  const inputAfter = dialogAfter.querySelectorAll('input')[0]
  assert.equal(inputAfter.props.value, '7')

  /* Escape closes through the capture-phase guard; the modal unmounts and only
   * then restores focus to the trigger, once. */
  runtime.press('Escape')
  await runtime.react.flush()
  assert.equal(runtime.doc.__nodes.some((node) => node.props.role === 'dialog'), false, 'Escape closed the dialog')
  assert.equal(runtime.doc.activeElement, idleButton, 'closing restores the previously focused trigger')
  assert.equal(runtime.focusLog.at(-1), idleButton)
  assert.equal(runtime.doc.listeners.filter((entry) => entry.event === 'keydown').length, 0, 'both keydown listeners are removed on close')

  /* The Tab trap still wraps inside the open dialog. */
  runtime.doc.activeElement = idleButton
  idleButton.props.onClick()
  await runtime.react.flush()
  const reopened = runtime.doc.__nodes.find((node) => node.props.role === 'dialog')
  const focusables = reopened.querySelectorAll('button, [href], input, select, textarea, [tabindex]:not([tabindex="-1"])').filter((node) => node.disabled !== true)
  assert.ok(focusables.length >= 2)
  const tail = focusables.at(-1)
  runtime.doc.activeElement = tail
  runtime.press('Tab')
  assert.equal(runtime.doc.activeElement, focusables[0], 'Tab at the tail wraps to the first focusable control')
  runtime.press('Escape')
  await runtime.react.flush()
})

test('TK-44: fallback SegmentedControl has roving tabindex and Arrow/Home/End selection with focus', async () => {
  const { runtime, page } = boot(listPayload({ active: [row('session-a')] }))
  await runtime.react.mount(page, { t: zhReader })
  const tabs = () => runtime.doc.__nodes.filter((node) => node.props.role === 'tab')
  let current = tabs()
  assert.equal(current.length, 3)
  assert.equal(current.filter((tab) => tab.props.tabIndex === 0).length, 1, 'exactly one tab is a tab stop')
  const selected = current.find((tab) => tab.props['aria-selected'] === 'true')
  assert.equal(selected.props.id, 'dsh-session-archive-filter-all')
  assert.equal(selected.props.tabIndex, 0)
  for (const tab of current) if (tab !== selected) assert.equal(tab.props.tabIndex, -1)

  const pressOn = (tab, key) => tab.props.onKeyDown({
    key,
    currentTarget: tab,
    preventDefault() {},
  })

  /* ArrowRight selects and focuses the next tab. */
  pressOn(selected, 'ArrowRight')
  await runtime.react.flush()
  assert.equal(runtime.focusLog.at(-1).props.id, 'dsh-session-archive-filter-archived', 'focus moves with the selection')
  current = tabs()
  assert.equal(current.find((tab) => tab.props['aria-selected'] === 'true').props.id, 'dsh-session-archive-filter-archived')
  assert.equal(runtime.nodes().some((node) => node.props.id === 'dsh-session-archive-filter-archived-panel'), true, 'the panel follows the filter')

  /* End jumps to the last option, Home back to the first; ArrowLeft wraps. */
  pressOn(current.find((tab) => tab.props['aria-selected'] === 'true'), 'End')
  await runtime.react.flush()
  assert.equal(runtime.focusLog.at(-1).props.id, 'dsh-session-archive-filter-active')
  current = tabs()
  pressOn(current.find((tab) => tab.props['aria-selected'] === 'true'), 'Home')
  await runtime.react.flush()
  assert.equal(runtime.focusLog.at(-1).props.id, 'dsh-session-archive-filter-all')
  current = tabs()
  pressOn(current.find((tab) => tab.props['aria-selected'] === 'true'), 'ArrowLeft')
  await runtime.react.flush()
  assert.equal(runtime.focusLog.at(-1).props.id, 'dsh-session-archive-filter-active', 'ArrowLeft from the first option wraps to the last')

  /* A non-navigation key is left alone. */
  current = tabs()
  const before = runtime.focusLog.length
  pressOn(current.find((tab) => tab.props['aria-selected'] === 'true'), 'a')
  assert.equal(runtime.focusLog.length, before)
})

test('TK-44: fallback buttons forward aria-expanded for the details toggle', async () => {
  const { runtime, page } = boot(listPayload({ archived: [row('session-ok', { archived: true, canDelete: true })] }))
  await runtime.react.mount(page, { t: zhReader })
  const toggle = () => runtime.doc.__nodes.find((node) => node.tag === 'button' && node.props['aria-expanded'] !== undefined)
  assert.equal(toggle().props['aria-expanded'], 'false')
  toggle().props.onClick()
  await runtime.react.flush()
  assert.equal(toggle().props['aria-expanded'], 'true')
})
