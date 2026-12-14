// Exercise the actual composer slot with a saved, credential-free datasource descriptor.
const fs = require('node:fs')
const path = require('node:path')
const rootDir = path.resolve(__dirname, '..', '..')
const modules = [process.env.NL2SQL_UI_MODULES, '/tmp/node_modules', path.join(rootDir, 'node_modules')].find(dir =>
  dir && ['jsdom', 'react', 'react-dom'].every(name => fs.existsSync(path.join(dir, name, 'package.json'))))

;(async () => {
  const { test, skipFile, assert, summary } = await import('../lib/assert.mjs')
  if (!modules) skipFile('Set NL2SQL_UI_MODULES to a directory containing jsdom, react, react-dom')
  const req = name => require(path.join(modules, name))
  const { JSDOM } = req('jsdom')
  const dom = new JSDOM('<!doctype html><html><head></head><body><div id="root"></div></body></html>', { url: 'http://localhost/' })
  const { window } = dom
  Object.assign(global, { window, document: window.document, localStorage: window.localStorage, HTMLElement: window.HTMLElement,
    getComputedStyle: window.getComputedStyle, requestAnimationFrame: fn => setTimeout(fn, 0), IS_REACT_ACT_ENVIRONMENT: true })
  Object.defineProperty(global, 'navigator', { value: window.navigator, configurable: true })
  const React = req('react'), { act } = React, { createRoot } = req('react-dom/client')
  const ds = { id: 'sls-hk', type: 'sls', name: 'SLS HK', host: 'cn-hongkong.log.aliyuncs.com', database: 'default-project', logstore: 'default-store', lookbackMinutes: 60 }
  const info = id => ({ sessionId: id, preset: 'nl2sql', datasourceId: ds.id, slsScope: scopes[id] })
  const scopes = {}, calls = [], errors = [], cleanups = []
  let deny = false, failApply = false, release
  global.fetch = async (_, init) => {
    const { method, payload } = JSON.parse(init.body)
    calls.push({ method, payload })
    let value, error
    if (method === 'sessionInfo') value = info(payload.sessionId)
    if (method === 'listDatasources') value = [ds]
    if (method === 'listHistory') value = []
    if (method === 'discoverSls') {
      if (deny) error = 'denied'
      else if (!payload.project) value = ['default-project', 'other-project', 'slow-project']
      else if (payload.project === 'slow-project') value = await new Promise(resolve => { release = resolve })
      else value = payload.project === 'other-project' ? ['web', 'worker'] : ['default-store']
    }
    if (method === 'setSlsScope') {
      if (failApply) error = 'scope rejected'
      else { scopes[payload.sessionId] = payload.slsScope; value = info(payload.sessionId) }
    }
    return { json: async () => error ? { ok: false, error: { message: error } } : { ok: true, value } }
  }
  let plugin, composer, dict
  const lang = { active: 'zh' }
  window.__ModuleLoader__ = { load(mod) { plugin = mod.factory(req) } }
  require(path.join(rootDir, 'lib/client.js'))
  const root = createRoot(document.querySelector('#root'))
  const ctx = {
    effect(fn) { const cleanup = fn(); if (typeof cleanup === 'function') cleanups.push(cleanup) },
    locale: { register(ns, locales) { dict = locales.zh }, bind() { return k => dict[k] ?? `!!${k}` }, subscribe() { return () => {} }, getSnapshot() { return lang } },
    slots: { inject(k, fn) { fn() }, register(opt, Component) { if (opt.id === 'nl2sql-datasource') composer = Component } },
    uiWorkspace: {}, layout: {},
  }
  const report = console.error
  console.error = (...args) => errors.push(args.map(String).join(' '))
  const settle = () => act(() => new Promise(resolve => setTimeout(resolve, 15)))
  const mount = async sessionId => { await act(async () => root.render(React.createElement(composer, { sessionId }))); await settle() }
  const click = async el => { assert.ok(el, 'control exists'); await act(async () => el.click()); await settle() }
  const input = async (el, value) => act(async () => {
    Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, 'value').set.call(el, value)
    el.dispatchEvent(new window.Event('input', { bubbles: true }))
  })
  const query = sel => document.querySelector(sel)
  const trigger = () => query('.n2s-scope-trigger')
  const dialog = () => query('.n2s-scope-modal')
  const field = label => query(`.n2s-scope-column input[aria-label="${label}"]`)
  const option = name => query(`.n2s-scope-option[title="${name}"]`)
  const apply = () => query('.n2s-scope-editor .primary')
  const scopeCalls = () => calls.filter(c => c.method === 'setSlsScope')
  try {
    await act(async () => plugin.apply(ctx))
    await test('saved SLS defaults, searchable projects, scoped stores, refresh and race protection', async () => {
      await mount('one')
      assert.match(trigger().title, /default-project.*default-store/)
      await click(trigger())
      assert.ok(!document.querySelector('#root').contains(dialog()), 'editor is portalled')
      assert.doesNotMatch(dialog().textContent, /!!/)
      assert.ok(option('default-store'))
      await input(field('Project'), 'slow')
      assert.equal(option('other-project'), null)
      assert.equal(field('Logstore').value, '')
      assert.ok(apply().disabled)
      await click(option('slow-project'))
      await click(option('other-project'))
      await act(async () => release(['stale-store']))
      assert.equal(option('stale-store'), null)
      const before = calls.filter(c => c.method === 'discoverSls').length
      await click(query('button[aria-label$=" Logstore"]'))
      const lookups = calls.filter(c => c.method === 'discoverSls')
      assert.equal(lookups.length, before + 1)
      assert.deepEqual(lookups.at(-1).payload, { sessionId: 'one', datasourceId: ds.id, project: 'other-project' })
      await click(option('worker').nextElementSibling)
      await click(option('worker'))
      await click(dialog().querySelector('.n2s-seg button'))
      assert.equal(query('input[type=number]').value, '15')
      await input(query('input[type=number]'), '43201')
      assert.ok(apply().disabled)
      await input(query('input[type=number]'), '37')
      assert.equal(scopeCalls().length, 0)
      await click(apply())
      assert.deepEqual(scopeCalls()[0].payload, { sessionId: 'one', datasourceId: ds.id, slsScope: { project: 'other-project', logstore: 'worker', lookbackMinutes: 37 } })
      assert.match(trigger().title, /other-project.*worker.*37/)
      assert.equal(dialog(), null)
    })
    await test('favorites and recent names follow their parent, cancellation leaves scope intact', async () => {
      await click(trigger())
      assert.match(dialog().textContent, /最近使用/)
      assert.equal(option('worker').nextElementSibling.getAttribute('aria-pressed'), 'true')
      await click(option('default-project'))
      assert.equal(option('worker'), null)
      await click(dialog().querySelector('.n2s-modal-x'))
      assert.equal(scopeCalls().length, 1)
      assert.match(trigger().title, /other-project/)
    })
    await test('keyboard traversal selects a matching project/store pair without applying it', async () => {
      const key = (field, key) => act(async () => field.dispatchEvent(new window.KeyboardEvent('keydown', { key, bubbles: true })))
      await click(trigger())
      await input(field('Project'), 'default')
      await key(field('Project'), 'ArrowDown'); await key(field('Project'), 'Enter'); await settle()
      assert.equal(field('Project').value, 'default-project')
      assert.equal(document.activeElement, field('Logstore'))
      await key(field('Logstore'), 'ArrowDown'); await key(field('Logstore'), 'Enter')
      assert.equal(field('Logstore').value, 'default-store')
      assert.ok(!apply().disabled)
      await key(field('Logstore'), 'Escape')
      assert.equal(dialog(), null)
      assert.equal(scopeCalls().length, 1)
    })
    await test('no list permission: manual entry works and failed apply does not overwrite scope', async () => {
      deny = true
      scopes.two = { project: '', logstore: '', lookbackMinutes: 60 }
      await mount('two'); await click(trigger())
      assert.ok(apply().disabled)
      assert.match(dialog().textContent, /手动输入/)
      assert.equal(option('other-project'), null, 'discovery permission also gates previous shortcuts')
      await input(field('Project'), 'handmade')
      await input(field('Logstore'), 'manual')
      failApply = true
      await click(apply())
      assert.match(dialog().textContent, /scope rejected/)
      assert.equal(scopes.two.project, '')
      failApply = false
      await click(apply())
      assert.equal(scopes.two.logstore, 'manual')
      assert.equal(scopes.one.logstore, 'worker')
      deny = false
    })
    await test('agent scope events apply to the matching session and are removed on unmount', async () => {
      const change = id => act(async () => { window.dispatchEvent(new window.CustomEvent('n2s-scope-change', { detail: { sessionId: id } })) })
      scopes.two = { project: 'agent', logstore: 'events', lookbackMinutes: 15 }
      await change('one'); assert.match(trigger().title, /manual/)
      await change('two'); assert.match(trigger().title, /agent.*events/)
      await click(trigger()); await mount('one')
      assert.equal(dialog(), null)
      assert.match(trigger().title, /worker/)
      await act(async () => root.unmount())
      const n = calls.length
      await change('one'); assert.equal(calls.length, n)
      assert.deepEqual(errors, [])
    })
  } finally {
    await act(async () => { for (const cleanup of cleanups.reverse()) cleanup() })
    await settle(); console.error = report; dom.window.close()
  }
  summary('SLS composer scope')
})().catch(e => { process.stderr.write(String(e.stack || e)); process.exitCode = 1 })
