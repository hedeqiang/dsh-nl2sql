// End-to-end composer interactions against the compiled client and a simulated host.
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
  const datasources = [
    { id: 'legacy', name: 'Old', database: 'ledger', current: true, scopeGrants: ['finance'] },
    { id: 'mysql', type: 'mysql', name: 'MySQL', database: '' },
    { id: 'pg', type: 'postgres', name: 'PG', database: 'finance', schemas: 'public' },
    { id: 'es', type: 'elasticsearch', name: 'ES', database: '*' },
    { id: 'file', type: 'sqlite', name: 'Files', database: 'spreadsheet' },
  ]
  const scopes = {}, calls = [], cleanups = [], errors = []
  const info = sessionId => ({ sessionId, preset: 'nl2sql', datasourceId: sessionId.split('-')[0], queryScope: scopes[sessionId] })
  let deny = false, refuse = false, release
  global.fetch = async (_, init) => {
    const { method, payload } = JSON.parse(init.body)
    calls.push({ method, payload })
    let value, error
    if (method === 'sessionInfo') value = payload.sessionId === 'bound-general' ? { preset: 'general', boundDatasourceId: 'pg', datasourceId: 'pg' } : info(payload.sessionId)
    if (method === 'listDatasources') value = datasources
    if (method === 'listHistory') value = payload.sessionId === 'bound-general' ? [{ sessionId: 'bound-general', resultId: 'old' }] : payload.sessionId === 'mysql-slow' ? await new Promise(() => {}) : []
    if (method === 'discoverResources') {
      if (deny) error = 'denied'
      else if (payload.kind === 'schemas' && payload.database === 'slow') value = await new Promise(resolve => { release = resolve })
      else value = { databases: ['finance', 'ledger', 'slow'], schemas: payload.database === 'ledger' ? ['audit'] : ['public'], indices: ['users','payments'], aliases: ['recent'], tables: ['orders','items'] }[payload.kind]
    }
    if (method === 'setQueryScope') {
      if (refuse) error = 'scope rejected'
      else { scopes[payload.sessionId] = payload.queryScope; value = info(payload.sessionId) }
    }
    return { json: async () => error ? { ok: false, error: { message: error } } : { ok: true, value } }
  }
  let plugin, composer, page, dict
  const lang = { active: 'zh' }
  window.__ModuleLoader__ = { load(mod) { plugin = mod.factory(req) } }
  require(path.join(rootDir, 'lib/client.js'))
  const root = createRoot(document.querySelector('#root'))
  const ctx = {
    effect(fn) { const cleanup = fn(); if (typeof cleanup === 'function') cleanups.push(cleanup) },
    locale: { register(ns, locales) { dict = locales.zh; assert.deepEqual(Object.keys(dict).filter(k => k.startsWith('scope.')).sort(), Object.keys(locales.en).filter(k => k.startsWith('scope.')).sort()) }, bind() { return k => dict[k] ?? `!!${k}` }, subscribe() { return () => {} }, getSnapshot() { return lang } },
    slots: { inject(k, fn) { fn() }, register(opt, Component) { if (opt.id === 'nl2sql-datasource') composer = Component; if (opt.name === 'main') page = Component } },
    uiWorkspace: {}, layout: {},
  }
  const report = console.error
  console.error = (...args) => errors.push(args.map(String).join(' '))
  const settle = () => act(() => new Promise(resolve => setTimeout(resolve, 15)))
  const mount = async sessionId => { await act(async () => root.render(React.createElement(composer, { sessionId }))); await settle() }
  const click = async el => { assert.ok(el, 'control exists'); await act(async () => el.click()); await settle() }
  const input = async (el, value) => act(async () => {
    Object.getOwnPropertyDescriptor(el.tagName === 'TEXTAREA' ? window.HTMLTextAreaElement.prototype : window.HTMLInputElement.prototype, 'value').set.call(el, value)
    el.dispatchEvent(new window.Event('input', { bubbles: true }))
  })
  const key = (field, key) => act(async () => field.dispatchEvent(new window.KeyboardEvent('keydown', { key, bubbles: true })))
  const query = sel => document.querySelector(sel)
  const trigger = () => query('.n2s-query-scope-trigger')
  const dialog = () => query('.n2s-query-scope-modal')
  const field = kind => query(`.n2s-resource-${kind} input[type=search]`)
  const option = name => query(`.n2s-resource-option[title="${name}"]`)
  const action = text => [...dialog().querySelectorAll('button')].find(b => b.textContent.trim() === text)
  const apply = () => query('.n2s-query-scope-modal .primary')
  const updates = () => calls.filter(c => c.method === 'setQueryScope')
  try {
    await act(async () => plugin.apply(ctx))
    await test('ordinary new window never shows bound database or previous query controls', async () => {
      await mount('bound-general')
      assert.ok(!query('.n2s-composer'), 'data controls leaked into ordinary conversation')
      assert.ok(!calls.some(c => ['listHistory', 'listDatasources'].includes(c.method)))
    })
    await test('slow count never leaves a persistent loading placeholder in the composer', async () => {
      await mount('mysql-slow')
      assert.doesNotMatch(query('#root').textContent, /查询结果…|加载中/)
      await mount('bound-general')
      assert.ok(!query('.n2s-composer'), 'switched away from slow session')
    })
    await test('live preset changes hide the composer even with cached Data Q&A metadata', async () => {
      const renderPreset = async agentPreset => {
        const useSessions = selector => selector({ byId: { pg: { projectionValues: { agentPreset } } } })
        await act(async () => root.render(React.createElement(composer, { sessionId: 'pg', useSessions })))
        await settle()
      }
      await renderPreset('nl2sql'); assert.ok(trigger())
      const before = calls.length
      await renderPreset('standard'); assert.ok(!query('.n2s-composer'))
      await renderPreset(null); assert.ok(!query('.n2s-composer'))
      assert.equal(calls.length, before)
      await renderPreset('nl2sql'); assert.ok(trigger())
    })
    await test('legacy MySQL default, empty target, search, recent, favorite, refresh, reset', async () => {
      await mount('legacy'); assert.equal(trigger().title, 'ledger')
      await mount('mysql-a'); await click(trigger())
      assert.ok(apply().disabled)
      assert.doesNotMatch(dialog().textContent, /!!/)
      assert.ok(!query('#root').contains(dialog()))
      await input(field('databases'), 'FIN')
      assert.equal(option('ledger'), null)
      await click(option('finance').nextElementSibling)
      await key(field('databases'), 'ArrowDown'); await key(field('databases'), 'Enter')
      assert.equal(field('databases').value, 'finance')
      await click(apply())
      assert.deepEqual(updates()[0].payload, { sessionId: 'mysql-a', datasourceId: 'mysql', queryScope: { database: 'finance' } })
      assert.equal(trigger().title, 'finance')
      await click(trigger()); assert.equal(option('finance').nextElementSibling.getAttribute('aria-pressed'), 'true')
      await click(option('finance').nextElementSibling); assert.match(dialog().textContent, /最近使用/)
      const n = calls.length
      await click(query('.n2s-resource-databases .n2s-iconbtn')); assert.equal(calls.length, n + 1)
      await click(action('恢复默认')); assert.equal(updates().at(-1).payload.queryScope, null)
      assert.equal(trigger().title, '选择查询范围')
    })
    await test('PostgreSQL switches the parent, ignores old schemas and accepts an optional schema', async () => {
      await mount('pg'); assert.match(trigger().title, /finance.*public/); await click(trigger())
      await click(option('slow')); assert.equal(field('schemas').value, '')
      await click(option('ledger')); await act(async () => release(['stale']))
      assert.ok(!option('stale')); assert.ok(option('audit'))
      assert.deepEqual(calls.filter(c => c.method === 'discoverResources').at(-1).payload, { datasourceId: 'pg', sessionId: 'pg', kind: 'schemas', database: 'ledger' })
      await click(option('audit')); await click(apply()); assert.deepEqual(scopes.pg, { database: 'ledger', schema: 'audit' })
      await click(trigger()); await click(action('默认 Schema 范围')); await click(apply()); assert.deepEqual(scopes.pg, { database: 'ledger' })
      scopes.pg = { database: 'finance', schemas: ['public', 'North East'] }
      await mount('legacy'); await mount('pg'); await click(trigger()); await click(apply())
      assert.deepEqual(scopes.pg, { database: 'finance', schemas: ['public', 'North East'] })
    })
    await test('Elasticsearch replaces *, accepts aliases, patterns and bounded lookback', async () => {
      await mount('es'); await click(trigger()); await click(option('users')); await click(action('别名')); await click(option('recent'))
      await input(field('aliases'), 'payment-*'); assert.ok(apply().disabled); await key(field('aliases'), 'Enter')
      await input(field('aliases'), 'payment-*'); await click(action('添加'))
      const select = dialog().querySelector('select')
      await act(async () => { select.value = '15'; select.dispatchEvent(new window.Event('change', { bubbles: true })) })
      await input(dialog().querySelector('input[type=number]'), '43201'); assert.ok(apply().disabled)
      await input(dialog().querySelector('input[type=number]'), ''); assert.ok(apply().disabled)
      await input(dialog().querySelector('input[type=number]'), '37'); await click(apply())
      assert.deepEqual(scopes.es, { indices: ['users','recent','payment-*'], timeField: '@timestamp', lookbackMinutes: 37 })
      await click(trigger()); await click(action('全部清除')); assert.ok(apply().disabled)
      await click(action('取消')); assert.deepEqual(scopes.es.indices, ['users','recent','payment-*'])
    })
    await test('SQLite scopes a table without mistaking a filename for the table', async () => {
      await mount('file'); assert.equal(trigger().title, '全部可访问的表'); await click(trigger())
      await click(option('orders')); await click(apply()); assert.deepEqual(scopes.file, { table: 'orders' })
      await click(trigger()); await click(action('全部可访问的表')); await click(apply()); assert.deepEqual(scopes.file, {})
    })
    await test('manual input, no permission leakage, rejected apply and session switch', async () => {
      deny = true; refuse = true
      await mount('mysql-b'); await click(trigger()); assert.match(dialog().textContent, /手动输入/)
      assert.equal(option('finance'), null)
      await input(field('databases'), 'manual'); await click(apply()); assert.match(dialog().textContent, /scope rejected/)
      assert.equal(scopes['mysql-b'], undefined)
      refuse = false; await click(apply()); assert.equal(trigger().title, 'manual')
      await click(trigger()); await mount('mysql-a'); assert.equal(dialog(), null); assert.equal(trigger().title, '选择查询范围')
      assert.deepEqual(errors, [])
    })
    await test('source actions edit precise grants and browse directly into Ask', async () => {
      deny = false
      localStorage.setItem('nl2sql:nav', JSON.stringify({ tab: 'admin', section: 'sources' }))
      await act(async () => root.render(React.createElement(page))); await settle()
      assert.deepEqual([...document.querySelectorAll('.n2s-browse')].map(b => b.textContent), ['浏览数据库', '浏览数据库', '浏览数据库', '浏览索引', '浏览数据表'])
      await click(query('.n2s-sources button[aria-haspopup=menu]'))
      await click([...document.querySelectorAll('.n2s-menu button')].find(b => b.textContent.includes('访问控制')))
      const grants = query('textarea[aria-label="额外开放给共享成员的范围"]')
      assert.equal(grants.value, 'finance')
      const save = () => click([...document.querySelectorAll('.n2s-card .primary')].find(b => b.textContent.trim() === '保存'))
      await input(grants, 'prod-*'); await save()
      assert.ok(!calls.some(c => c.method === 'savePolicy'))
      await input(grants, 'finance\napp\nfinance'); await save()
      const policy = calls.find(c => c.method === 'savePolicy').payload
      assert.deepEqual(policy.scopeGrants, ['finance', 'app'])
      assert.equal(policy.policy.scopeGrants, undefined)
      await click(query('.n2s-browse')); await click(option('finance')); await click(apply())
      assert.equal(query('#n2s-tab-ask').getAttribute('aria-selected'), 'true')
      assert.equal(trigger().title, 'finance')
      assert.equal(datasources[0].database, 'ledger')
      assert.deepEqual(errors, [])
    })
  } finally {
    await act(async () => root.unmount())
    await act(async () => { for (const cleanup of cleanups.reverse()) cleanup() })
    await settle(); console.error = report; dom.window.close()
  }
  summary('Query scope picker')
})().catch(e => { process.stderr.write(String(e.stack || e)); process.exitCode = 1 })
