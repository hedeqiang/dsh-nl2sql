// Exercise task editors and sharing through the registered page with canned RPCs.
const fs = require('node:fs')
const path = require('node:path')
const dir = path.resolve(__dirname, '../..')
const deps = [process.env.NL2SQL_UI_MODULES, '/tmp/node_modules', path.join(dir, 'node_modules')].find(p =>
  p && ['jsdom', 'react', 'react-dom'].every(m => fs.existsSync(path.join(p, m, 'package.json'))))

;(async () => {
  const { test, skipFile, assert, summary } = await import('../lib/assert.mjs')
  if (!deps) skipFile('Set NL2SQL_UI_MODULES to a directory containing jsdom, react, react-dom')
  const req = name => require(path.join(deps, name))
  const { JSDOM } = req('jsdom')
  const dom = new JSDOM('<main></main>', { url: 'http://localhost/' })
  const { window } = dom
  Object.assign(global, { window, document: window.document, localStorage: window.localStorage, HTMLElement: window.HTMLElement,
    MutationObserver: window.MutationObserver, getComputedStyle: window.getComputedStyle, requestAnimationFrame: fn => setTimeout(fn, 0),
    ResizeObserver: class { observe() {} disconnect() {} }, IS_REACT_ACT_ENVIRONMENT: true })
  Object.defineProperty(global, 'navigator', { value: window.navigator, configurable: true })
  const React = req('react'), { act } = React, { createRoot } = req('react-dom/client')
  const data = [
    { id: 'my', name: 'Orders', type: 'mysql', database: 'base', current: true },
    { id: 'pg', name: 'Accounting', type: 'postgres', database: 'finance', schemas: 'public' },
    { id: 'es', name: 'Search', type: 'elasticsearch', database: 'events-*' },
    { id: 'file', name: 'Uploads', type: 'sqlite', database: 'local' },
    { id: 'sls', name: 'Region', type: 'sls', database: 'test-project', logstore: 'api-logs', lookbackMinutes: 60 },
  ]
  const sqlScope = { database: 'sales' }
  const pgScope = { database: 'finance', schema: 'billing' }
  const logScope = { project: 'test-project', logstore: 'api-logs', lookbackMinutes: 60 }
  const widget = { id: 'w1', title: 'Count', datasourceId: 'my', queryScope: sqlScope }
  const calls = [], cleanups = [], errors = []
  let release
  const answers = {
    listDatasources: data, onboardingStatus: { dismissed: true }, askSuggestions: { examples: [], recent: [] },
    listDashboards: { current: 'b', dashboards: [{ id: 'b', name: 'Board' }] }, listDashboard: [widget],
    getDashboardFilters: [], filterCandidates: { time: [], dims: [] }, listChannels: [{ id: 'ch', name: 'Team', type: 'lark_app', isDefault: true }],
    listAlerts: [], listReports: [{ id: 'legacy', title: 'Legacy', datasourceId: 'sls', slsScope: { ...logScope, project: 'saved-project' },
      time: '09:00', period: 'daily', scope: 'question', question: 'Count logs', status: 'active' }],
    listUsers: [], listAlertEvents: [], schedulerStatus: {}, getKnowledge: { metrics: [] },
    listReconciles: [], reconcileRuns: [], listBitableSyncs: [], runReconcile: {},
    runWidget: () => ({ ...widget, resultId: 'r', datasourceName: 'Orders', rowCount: 1, columns: [{ name: 'n', kind: 'number' }], rows: [[1]], chart: { type: 'table' } }),
    updateWidget: p => Object.assign(widget, p),
    discoverResources: p => ({ databases: ['base', 'sales', 'finance'], schemas: ['public', 'billing'], indices: ['events-*', 'orders-*'], tables: ['invoices'] })[p.kind],
    previewAlert: () => new Promise(resolve => { release = resolve }),
  }
  global.fetch = async (_, init) => {
    const { method, payload } = JSON.parse(init.body)
    calls.push({ method, payload })
    const value = typeof answers[method] === 'function' ? await answers[method](payload) : answers[method] ?? null
    return { json: async () => ({ ok: true, value }) }
  }
  const last = method => calls.filter(c => c.method === method).at(-1)?.payload
  let plugin, Page
  const lang = { active: 'zh' }
  let dict
  window.__ModuleLoader__ = { load(mod) { plugin = mod.factory(req) } }
  require(path.join(dir, 'lib/client.js'))
  const ctx = {
    effect(fn) { const cleanup = fn(); if (typeof cleanup === 'function') cleanups.push(cleanup) },
    locale: { register(ns, locales) { dict = locales.zh }, bind() { return key => dict[key] ?? `!!${key}` }, subscribe() { return () => {} }, getSnapshot() { return lang } },
    slots: { inject(k, fn) { fn() }, register(opt, Component) { if (opt.name === 'main') Page = Component } }, layout: {}, uiWorkspace: {},
  }
  const q = (selector, parent = document) => parent.querySelector(selector)
  const click = async el => { assert.ok(el && !el.disabled, `clickable control: ${el?.textContent}`); await act(async () => el.click()) }
  const button = (text, parent = document) => [...parent.querySelectorAll('button')].find(b => b.textContent.trim().startsWith(text))
  const enter = async (el, value) => act(async () => {
    Object.getOwnPropertyDescriptor(Object.getPrototypeOf(el), 'value').set.call(el, value)
    el.dispatchEvent(new window.Event(el.tagName === 'SELECT' ? 'change' : 'input', { bubbles: true }))
  })
  const resource = async (name, parent = document) => {
    await click(q('.n2s-query-scope-trigger', parent))
    const box = q('.n2s-query-scope-modal')
    await click(q(`.n2s-resource-option[title="${name}"]`, box))
    await click(q('button.primary', box))
  }
  const admin = async text => {
    await click(q('#n2s-tab-admin'))
    await click([...document.querySelectorAll('.n2s-adminnav-item')].find(b => b.textContent.includes(text)))
  }
  const body = () => q('.n2s-adminbody')
  const root = createRoot(q('main'))
  const report = console.error
  console.error = (...args) => errors.push(args.map(String).join(' '))
  try {
    await act(async () => { plugin.apply(ctx); root.render(React.createElement(Page)) })
    await test('alerts: MySQL preview ignores late response after changing to a PostgreSQL schema', async () => {
      await admin('告警与报告'); await click(button('+ 新建告警', body()))
      await click(button('自定义 SQL', body()))
      await resource('sales', body())
      await click(button('试运行', body()))
      assert.deepEqual(last('previewAlert').queryScope, sqlScope)
      await enter(q('.n2s-form select', body()), 'pg')
      await resource('billing', body())
      await act(async () => release({ message: 'stale-preview' }))
      assert.doesNotMatch(body().textContent, /stale-preview/)
      assert.deepEqual(last('getKnowledge').queryScope, pgScope)
      await click(button('保存', body()))
      assert.deepEqual(last('saveAlert').queryScope, pgScope)
      assert.equal(last('saveAlert').slsScope, undefined)
    })
    await test('reports: editing a legacy SLS report preserves its saved scope rather than new defaults', async () => {
      await click(button('定时报告', body()))
      await click(q('.n2s-list2-row button[aria-haspopup=menu]', body())); await click(button('编辑', q('.n2s-menu')))
      assert.match(q('.n2s-scope-trigger', body()).title, /saved-project/)
      await click(button('保存', body()))
      assert.deepEqual(last('saveReport').queryScope, answers.listReports[0].slsScope)
      assert.deepEqual(last('saveReport').slsScope, answers.listReports[0].slsScope)
    })
    await test('reports: changing from SLS to ES clears the old project, retaining selected indices and time', async () => {
      await click(button('+ 新建报告', body()))
      await enter(q('.n2s-form input', body()), 'Report'); await enter(q('.n2s-form textarea', body()), 'Count')
      const source = q('.n2s-form select', body())
      await enter(source, 'sls'); assert.match(q('.n2s-scope-trigger', body()).title, /test-project/)
      await enter(source, 'es'); await click(q('.n2s-query-scope-trigger', body()))
      const box = q('.n2s-query-scope-modal')
      await click(q('[title="orders-*"]', box)); await enter(q('select', box), '60'); await click(q('button.primary', box))
      await click(button('保存', body()))
      const p = last('saveReport')
      assert.deepEqual(p.queryScope, { indices: ['events-*', 'orders-*'], timeField: '@timestamp', lookbackMinutes: 60 })
      assert.equal(p.slsScope, undefined)
    })
    await test('reconciliation: both sides submit independent scopes, including the legacy SLS field', async () => {
      await admin('对账'); await click(button('+ 新建对账', body()))
      const [left, right] = body().querySelectorAll('.n2s-rc-pane')
      await resource('sales', left); await enter(q('select', right), 'sls')
      await click(button('试运行', body()))
      const draft = last('runReconcile').definition
      assert.deepEqual(draft.left.queryScope, sqlScope)
      assert.deepEqual(draft.right.queryScope, logScope)
      assert.deepEqual(draft.right.slsScope, logScope)
      await click(button('保存', body()))
      assert.deepEqual(last('saveReconcile').right, draft.right)
    })
    await test('Bitable sync: SQL source keeps the selected SQLite table', async () => {
      await admin('多维表格同步'); await click(button('+ 新建同步', body()))
      await click(button('SQL 查询', body()))
      await enter(body().querySelectorAll('.n2s-form select')[1], 'file')
      await resource('invoices', body()); await click(button('保存', body()))
      assert.deepEqual(last('saveBitableSync').source.queryScope, { table: 'invoices' })
    })
    await test('dashboard: review shows saved scope, changing the widget targets only that widget', async () => {
      await click(q('#n2s-tab-dashboard'))
      assert.match(q('.n2s-widget .n2s-query-scope-trigger').title, /sales/)
      await click(q('.n2s-widget .n2s-query-scope-trigger'))
      await click(q('.n2s-resource-option[title="base"]'))
      await click(button('取消', q('.n2s-query-scope-modal')))
      assert.equal(last('updateWidget'), undefined)
      await click(button('发送看板'))
      assert.match(q('.n2s-share-review').textContent, /Orders · sales · Count/)
      await click(button('取消', q('.n2s-send-dialog')))
      await resource('base', q('.n2s-widget'))
      assert.deepEqual(last('updateWidget'), { id: 'w1', queryScope: { database: 'base' } })
      assert.equal(last('sendDashboard'), undefined)
      assert.equal(last('sendToChannel'), undefined)
      assert.equal(last('setCurrent'), undefined)
      assert.deepEqual(errors, [])
    })
  } finally {
    await act(async () => { root.unmount(); for (const cleanup of cleanups.reverse()) cleanup() })
    console.error = report; dom.window.close()
  }
  summary('task scope UI')
})().catch(error => { console.error(error); process.exitCode = 1 })
