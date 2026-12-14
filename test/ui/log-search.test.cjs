// Browser plugin against a synthetic SLS response. No network, customer data or delivery.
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
  const target = { project: 'demo-project', logstore: 'web-app', lookbackMinutes: 60 }
  const ds = { id: 'sls', current: true, type: 'sls', name: 'Sample', database: target.project, logstore: target.logstore, lookbackMinutes: 60 }
  const list = [ds, { id: 'mysql', type: 'mysql', name: 'SQL', database: 'demo' }]
  const rows = [
    [1700000000, 'ERROR', 'Timeout at /get/345', 'pod-a', 'host', 'Timeout at /get/{id}'],
    [1700000100, 'ERROR', 'Timeout at /get/678', 'pod-b', 'host', 'Timeout at /get/{id}'],
    [1700000200, 'ERRO', 'Connection closed', 'pod-a', 'host', 'Connection closed'],
    [1700000300, '', null, 'pod-c', 'host', null],
  ]
  const logSearch = { ...target, from: 1700000000, to: 1700003600, matched: 12345, scanned: 100, withContent: 90, bodyFields: ['body'], level: 'ERROR', keywords: 'api', limit: 100 }
  const result = { resultId: 'sample', title: 'Demo', sql: '', datasourceName: ds.name, datasourceId: ds.id, queryScope: target, rowCount: rows.length, rows,
    columns: ['__time__', 'level', 'content', 'pod', 'source', 'template'].map(name => ({ name, kind: 'text' })), logSearch }
  const calls = [], errors = [], cleanups = [], regs = {}
  let search = () => result, snapshot = result
  global.fetch = async (_, init) => {
    const { method, payload } = JSON.parse(init.body)
    calls.push({ method, payload })
    let value
    if (method === 'listDatasources') value = list
    if (method === 'listChannels') value = []
    if (method === 'searchLogs') value = await search(payload)
    if (method === 'getResult') value = snapshot
    if (method === 'setCurrent') list.forEach(d => { d.current = d.id === payload.id })
    if (method === 'listHistory') value = [{ ...result, rows: result.rowCount, source: 'ui' }]
    return { json: async () => ({ ok: true, value }) }
  }
  let plugin, dict
  const lang = { active: 'zh' }
  window.__ModuleLoader__ = { load(mod) { plugin = mod.factory(req) } }
  require(path.join(rootDir, 'lib/client.js'))
  const root = createRoot(document.querySelector('#root'))
  const ctx = {
    effect(fn) { const cleanup = fn(); if (typeof cleanup === 'function') cleanups.push(cleanup) },
    locale: { register(ns, locales) { dict = locales.zh; assert.deepEqual(Object.keys(dict).filter(k => k.startsWith('logs.')).sort(), Object.keys(locales.en).filter(k => k.startsWith('logs.')).sort()) }, bind() { return k => dict[k] ?? `!!${k}` }, subscribe() { return () => {} }, getSnapshot() { return lang } },
    slots: { inject(k, fn) { fn() }, register(opt, Component) { regs[opt.key] = Component } },
    uiWorkspace: {}, layout: {},
  }
  const report = console.error
  console.error = (...args) => errors.push(args.map(String).join(' '))
  const settle = () => act(() => new Promise(resolve => setTimeout(resolve, 20)))
  const mount = async (component, props) => { await act(async () => root.render(React.createElement(component, props))); await settle() }
  const click = async el => { assert.ok(el, 'expected control'); await act(async () => el.click()); await settle() }
  const input = async (el, value) => act(async () => {
    if (el.tagName === 'SELECT') el.value = value
    else Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, 'value').set.call(el, value)
    el.dispatchEvent(new window.Event(el.tagName === 'SELECT' ? 'change' : 'input', { bubbles: true }))
  })
  const query = sel => document.querySelector(sel)
  const button = text => [...document.querySelectorAll('button')].find(b => b.textContent.trim() === text)
  const submit = () => query('.n2s-log-form button[type=submit]')
  const body = () => document.body.textContent
  const checkNoSQL = () => {
    assert.ok(!button('查询语句'))
    assert.ok(!button('重新执行'))
    assert.ok(!query('[aria-label="固定到看板"]'))
    assert.ok(!calls.some(c => ['runQuery', 'explain', 'pinWidget', 'sendToChannel'].includes(c.method)))
  }
  try {
    await act(async () => plugin.apply(ctx))
    await mount(regs.nl2sql)
    await test('Ask log search uses SLS scope, valid limit and trimmed keyword, then shows sample counts', async () => {
      await click(button('日志搜索'))
      const limit = query('.n2s-log-form input[type=number]')
      await input(limit, '501'); assert.ok(submit().disabled)
      await input(limit, '0'); assert.ok(submit().disabled)
      await input(limit, '100')
      await input(query('.n2s-log-form input[type=search]'), ' api ')
      await click(submit())
      assert.deepEqual(calls.filter(c => c.method === 'searchLogs').at(-1).payload, { datasourceId: 'sls', queryScope: target, level: 'ERROR', keywords: 'api', limit: 100 })
      assert.match(query('.n2s-log-sample').textContent, /12,345.*最近 100 条中有 4 条 ERROR.*10 条未识别到正文/)
      assert.equal(query('.n2s-wr-preview').textContent, rows[0][2])
      assert.match(body(), /此条日志没有可用正文/)
      assert.doesNotMatch(body(), /!!logs\./)
      checkNoSQL()
    })
    await test('sample templates filter exact matches locally, expand body and retain filter in JSON', async () => {
      const ranks = document.querySelectorAll('.n2s-log-ranks button')
      assert.equal(ranks.length, 2)
      assert.equal(ranks[0].querySelector('b').textContent, '2 / 4')
      assert.ok(!ranks[0].closest('details'))
      await click(ranks[0])
      assert.equal(document.querySelectorAll('.n2s-wr-row').length, 2)
      assert.equal(query('.n2s-wr-body').textContent, rows[0][2])
      assert.match(query('.n2s-work-find').textContent, /2 \/ 4/)
      await click(button('JSON'))
      assert.equal(JSON.parse(query('.n2s-wr-json').textContent).length, 2)
      await click(button('清除模板筛选'))
      assert.equal(document.querySelectorAll('.n2s-wr-row').length, 4)
      assert.equal(calls.filter(c => c.method === 'searchLogs').length, 1)
      checkNoSQL()
    })
    await test('SLS highlights the error and keeps diagnostics separate from raw fields', async () => {
      const id = '1234567890abcdef1234567890abcdef'
      const text = `2026-12-14 19:18:00 | ERROR | ${id} | api/process | 19:18:00.543 | worker:callback:27 - Callback: token=[REDACTED], network=chain, platform=5, error=timeout | retry failed`
      const template = text.replace('2026-12-14 19:18:00', '<time>').replace(id, '<id>')
      search = () => ({ ...result, resultId: 'focus', rows: [[1700000000, 'ERROR', text, 'pod-a', 'host-a', template],
        [1700000001, 'ERROR', text.replace('callback:27','callback:30'), 'pod-b', 'host-b', template.replace('callback:27','callback:30')]], rowCount: 2 })
      await click(submit())
      const row = query('.n2s-wr-row')
      assert.match(row.querySelector('.n2s-wr-preview').textContent, /^Callback: timeout \| retry failed · network=chain · platform=5/)
      assert.doesNotMatch(row.textContent, /worker:|1234567890abcdef|pod-a|host-a|token=/)
      assert.doesNotMatch(query('.n2s-log-ranks').textContent, /<time>|<id>|worker:|token=/)
      await click(row.querySelector('.n2s-wr-toggle'))
      assert.match(row.textContent, /worker:callback:27/)
      assert.ok(row.textContent.includes(id) && row.textContent.includes('pod-a'))
      assert.doesNotMatch(row.querySelector('dl').textContent, /__time__|level|source|template|host-a|token=/)
      assert.equal(query('.n2s-log-ranks b').textContent, '2 / 2')
      await click(query('.n2s-log-ranks button'))
      assert.equal(document.querySelectorAll('.n2s-wr-row').length, 2)
      await click(button('JSON'))
      assert.equal(JSON.parse(query('.n2s-wr-json').textContent)[0].content, text)
    })
    await test('JSON preview keeps nested fields out of the summary', async () => {
      const obj = { message: 'timeout', data: [{ code: 503 }] }
      search = () => ({ ...result, resultId: 'nested', columns: [...result.columns, { name: 'body_json', kind: 'text' }],
        rows: [[1700000000, 'ERROR', 'timeout', 'pod-a', null, 'timeout', JSON.stringify(obj)]], rowCount: 1 })
      await click(submit())
      assert.equal(query('.n2s-wr-preview').textContent, 'timeout')
      await click(query('.n2s-wr-toggle'))
      await click(query('.n2s-wr-body summary'))
      assert.deepEqual(JSON.parse(query('.n2s-wr-body pre').textContent), obj)
    })
    await test('JSON body preview is discoverable before expanding a row', async () => {
      const text = '  {"message":"bad input","orderId":9007199254740993123,"payload":{"code":400}}'
      search = () => ({ ...result, resultId: 'json-text', rows: [[1700000000, 'ERROR', text, null, null, null]], rowCount: 1 })
      await click(submit())
      assert.equal(query('.n2s-wr-preview').textContent, 'bad input')
      await click(query('.n2s-wr-json-toggle'))
      assert.match(query('.n2s-wr-body pre').textContent, /9007199254740993123/)
    })
    await test('application prefix remains visible next to a JSON response preview', async () => {
      const text = '[123] response: {"error":"timeout","nested":[1,2]}'
      search = () => ({ ...result, resultId: 'prefix', rows: [[1700000000, 'INFO', text, null, null, null]], rowCount: 1 })
      await click(submit())
      assert.equal(query('.n2s-wr-preview').textContent, '[123] response: timeout')
      await click(query('.n2s-wr-json-toggle'))
      assert.ok(query('.n2s-wr-body details').open)
      assert.deepEqual(JSON.parse(query('.n2s-wr-body pre').textContent), { error: 'timeout', nested: [1,2] })
    })
    await test('empty result distinguishes missing body fields and unknown full-text total', async () => {
      search = () => ({ ...result, resultId: 'empty', rows: [], rowCount: 0, logSearch: { ...logSearch, withContent: 0, matched: null, bodyFields: [] } })
      await input(query('.n2s-log-form select'), '')
      await input(query('.n2s-log-form input[type=search]'), '')
      await click(submit())
      assert.match(body(), /全文命中总数未知/)
      assert.match(body(), /未识别出日志正文/)
      assert.match(body(), /样本中没有匹配记录/)
      assert.equal(calls.filter(c => c.method === 'searchLogs').at(-1).payload.level, '')
    })
    await test('changing datasource while a search runs drops stale sample rows', async () => {
      let release
      search = () => new Promise(resolve => { release = resolve })
      await click(submit()); assert.ok(submit().disabled)
      await input(query('.n2s-dspill select'), 'mysql'); await settle()
      await act(async () => release(result)); await settle()
      assert.ok(!query('.n2s-log-form') && !query('.n2s-wr-row'))
      assert.ok(!button('日志搜索'))
    })
    await test('expired and available chat log searches never expose SQL rerun or pin actions', async () => {
      const view = snapshot => mount(regs.nl2sql_logs, { phase: 'result', block: { meta: { resultId: snapshot, rowCount: 4, logSearch }, call: { argsRaw: '{}' } } })
      await view('sample'); await click(query('.n2s-summary-line .n2s-iconbtn'))
      assert.ok(query('.n2s-log-ranks'))
      checkNoSQL()
      snapshot = null
      await view('gone'); await click(query('.n2s-summary-line .n2s-iconbtn'))
      assert.match(body(), /日志样本已过期/)
      checkNoSQL()
      assert.deepEqual(errors, [])
    })
    await test('count card shows the value and opens examples without losing the original interval', async () => {
      const logExample = { from: 1797177600, to: 1797247200, level: '', keywords: 'ERROR' }
      const meta = { resultId: 'hits', logExample, scalar: 182129, queryScope: target, title: '全文命中', rowCount: 1, datasourceId: ds.id, datasourceName: ds.name, columns: [{ name: 'hits', kind: 'number' }], chart: { type: 'kpi', y: ['hits'] }, sql: 'SELECT COUNT(*) FROM "web-app"' }
      snapshot = { ...meta, rows: [[182129]] }
      search = () => result
      await mount(regs.nl2sql_query, { sessionId: 'original', phase: 'result', block: { meta, call: { argsRaw: '{}' } } })
      assert.match(query('.n2s-summary-line').textContent, /182,129/)
      assert.match(query('.n2s-summary').textContent, /ERROR.*GMT/)
      await click(query('.n2s-summary-line .n2s-iconbtn'))
      await click(button('查看同一时段的日志样例'))
      assert.deepEqual(calls.filter(c => c.method === 'searchLogs').at(-1).payload, { ...logExample, sessionId: 'original', datasourceId: ds.id, queryScope: target, limit: 100 })
      assert.ok(query('.n2s-log-examples .n2s-wr-preview'))
      await click(query('.n2s-summary-open'))
      const modal = query('.n2s-work-modal')
      const ctl = label => [...modal.querySelectorAll('button')].find(b => b.textContent.trim() === label)
      await click(ctl('查看同一时段的日志样例'))
      const before = calls.filter(c => c.method === 'searchLogs').length
      await click(ctl('JSON'))
      assert.ok(modal.querySelector('.n2s-log-examples .n2s-wr-preview'))
      assert.equal(calls.filter(c => c.method === 'searchLogs').length, before)
      assert.deepEqual(errors, [])
    })
  } finally {
    await act(async () => root.unmount())
    await act(async () => { for (const cleanup of cleanups.reverse()) cleanup() })
    await settle(); console.error = report; dom.window.close()
  }
  summary('Log search')
})().catch(e => { process.stderr.write(String(e.stack || e)); process.exitCode = 1 })
