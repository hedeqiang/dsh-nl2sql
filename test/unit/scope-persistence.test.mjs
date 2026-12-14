// Scoped definitions go through plugin RPCs. Keep network and delivery mocked.
import { test, summary, assert } from '../lib/assert.mjs'
import { boot, fakeSchedule } from '../lib/harness.mjs'

const schedule = fakeSchedule()
const app = await boot({ label: 'scope-persistence', services: { schedule } })
const { call, service: svc, tool } = app
const calls = []
const sql = 'SELECT 1 AS n'
const a = { database: 'report_a' }, b = { database: 'report_b' }
const pgScope = { database: 'accounting', schema: 'merchant' }
const esScope = { indices: ['web', 'worker-*'], timeField: '@timestamp', lookbackMinutes: 15 }
const rows = [[1]]
const query = async input => {
  calls.push(input)
  return { resultId: `r-${calls.length}`, ...input, columns: [{ name: 'n', kind: 'number' }], rows, rowCount: rows.length, elapsedMs: 1 }
}
svc.runQuery = svc.queryMetric = query
const save = (type, name, database, extra = {}) => call('saveDatasource', { type, name, database, user: 'test', host: 'localhost', ...extra })
try {
  const mysql = await save('mysql', 'mysql-test', 'default_db')
  const pg = await save('postgres', 'pg-test', 'default_pg', { schemas: 'public' })
  const es = await save('elasticsearch', 'es-test', 'test-*')
  const sqlite = await save('sqlite', 'files', '')
  const pin = (ds, title, queryScope) => call('pinWidget', { title, datasourceId: ds.id, sql, queryScope })
  await test('widgets and alerts keep the scope across dashboard copies, edits and replay', async () => {
    for (const [ds, queryScope] of [[mysql, a], [pg, pgScope], [es, esScope], [sqlite, { table: 'orders' }]]) {
      const widget = await pin(ds, ds.name, queryScope)
      assert.deepEqual(widget.queryScope, queryScope)
      await call('runWidget', { id: widget.id })
      assert.deepEqual(calls.at(-1).queryScope, queryScope)
      const alert = await call('saveAlert', { name: ds.name, datasourceId: ds.id, source: 'sql', sql, queryScope })
      const updated = await call('saveAlert', { id: alert.id, enabled: false })
      assert.deepEqual(updated.queryScope, queryScope)
      await call('checkAlert', { id: alert.id, dryRun: true })
      assert.deepEqual(calls.at(-1).queryScope, queryScope)
    }
    const copy = await svc.saveDashboard({ name: 'copy', copyFrom: svc.currentDashboardObj().id })
    const [widget] = svc.listDashboard(copy.current)
    assert.deepEqual(widget.queryScope, a)
    await call('updateWidget', { id: widget.id, queryScope: b })
    await call('runWidget', { id: widget.id })
    assert.deepEqual(calls.at(-1).queryScope, b)
    await assert.rejects(call('updateWidget', { id: widget.id, queryScope: pgScope }))
    assert.deepEqual(widget.queryScope, b)
  })
  await test('saved reports include only matching targets, with each saved ES time window', async () => {
    await pin(mysql, 'only-A', a)
    const report = await call('saveReport', { title: 'only A', datasourceId: mysql.id, queryScope: a, scope: 'dashboard' })
    const prompt = schedule.sched.get(report.scheduleId).prompt
    assert.match(prompt, /nl2sql_scope action=use/)
    assert.match(prompt, /only-A/)
    assert.doesNotMatch(prompt, /report_b/)
    await pin(es, 'same-resources', { ...esScope, lookbackMinutes: 300 })
    await pin(es, 'other-resources', { ...esScope, indices: ['other-*'] })
    const report2 = await call('saveReport', { title: 'ES', datasourceId: es.id, queryScope: esScope, scope: 'dashboard' })
    const prompt2 = schedule.sched.get(report2.scheduleId).prompt
    assert.match(prompt2, /same-resources/)
    assert.match(prompt2, /"lookbackMinutes":300/)
    assert.doesNotMatch(prompt2, /other-resources/)
  })
  await test('history keeps same-title scopes separate and can remove one exact scope', async () => {
    for (const [i, queryScope] of [a, b, a, null].entries()) svc.records.put('history', { id: `hist-${i}`, at: i + 1, title: 'same', source: 'agent', datasourceId: mysql.id, sql, queryScope })
    const suggestions = await call('askSuggestions', { datasourceId: mysql.id, queryScope: a })
    assert.equal(suggestions.recent.length, 3)
    assert.equal(svc.listHistory({ search: 'report_a' }).length, 2)
    assert.equal((await call('deleteHistory', { title: 'same', datasourceId: mysql.id, queryScope: null })).deleted, 1)
    assert.equal((await call('deleteHistory', { title: 'same', datasourceId: mysql.id, queryScope: a })).deleted, 2)
    assert.deepEqual(svc.listHistory({ search: 'same' }).map(h => h.queryScope), [b])
  })
  await test('same connection reconciles two databases; stored sides and derived results stay scoped', async () => {
    const def = { name: 'same connection', left: { datasourceId: mysql.id, sql, queryScope: a }, right: { datasourceId: mysql.id, sql, queryScope: b }, keys: [{ left: 'n' }] }
    const job = await call('saveReconcile', def)
    const out = await call('runReconcile', { id: job.id, dryRun: true })
    assert.deepEqual(calls.slice(-2).map(r => r.queryScope), [a, b])
    assert.deepEqual(out.results[0].reconcileSources.map(s => s.queryScope), [a, b])
    assert.match(out.left.label, /report_a/)
    assert.match(out.right.label, /report_b/)
    const side = queryScope => ({ datasource: mysql.id, sql, queryScope })
    const viaTool = await tool('nl2sql_reconcile', { left: side(a), right: side(b), keys: def.keys })
    assert.deepEqual(viaTool.model.right.queryScope, b)
  })
  await test('config roundtrip restores scopes and never broadens existing connection grants', async () => {
    await call('savePolicy', { id: mysql.id, scopeGrants: ['grant-one'] })
    const doc = await call('exportConfig')
    const other = await boot({ label: 'scope-restore' })
    try {
      await other.call('importConfig', { data: doc })
      const imported = other.service.requireDatasource(mysql.name)
      assert.deepEqual(imported.scopeGrants, ['grant-one'])
      assert.deepEqual(imported.scopeBoundary, svc.requireDatasource(mysql.id).scopeBoundary)
      const exported = await other.call('exportConfig')
      for (const key of ['alerts', 'reports']) assert.deepEqual(exported[key].map(x => x.queryScope), doc[key].map(x => x.queryScope))
      const widgets = exported.dashboards.find(d => d.name === 'copy').widgets
      assert.deepEqual(widgets.map(w => w.queryScope), doc.dashboards.find(d => d.name === 'copy').widgets.map(w => w.queryScope))
      const cfg = doc.datasources.find(d => d.id === mysql.id)
      cfg.scopeGrants = ['grant-two']; cfg.scopeBoundary = { database: 'other' }
      await other.call('importConfig', { data: doc, sections: ['datasources'] })
      assert.deepEqual(other.service.requireDatasource(mysql.name).scopeGrants, ['grant-one'])
      assert.equal(other.service.requireDatasource(mysql.name).scopeBoundary.database, 'default_db')
    } finally { await other.close() }
  })
  await test('SQL evaluations and Bitable definitions keep the saved database', async () => {
    svc.state.knowledge[mysql.id] = { examples: [{ id: 'e1', question: 'total', sql, queryScope: a }] }
    const run = await svc.runEval({ datasourceId: mysql.id, mode: 'sql' })
    await svc.evalJobs.get(run.id)
    assert.deepEqual(calls.slice(-2).map(c => c.queryScope), [a, a])
    svc.state.channels.push({ id: 'mock', type: 'lark_app', name: 'mock' })
    const sync = await call('saveBitableSync', { name: 'sync', channelId: 'mock', appToken: 'examplefixture', tableId: 'tblFixture', source: { datasourceId: mysql.id, queryScope: b, sql } })
    const edited = await call('saveBitableSync', { id: sync.id, name: 'renamed' })
    assert.deepEqual(edited.source.queryScope, b)
  })
  await test('subscriptions retain original target and stop when access changes', async () => {
    const actor = { kind: 'lark', id: 'test', role: 'analyst', datasourceIds: [mysql.id] }
    const conv = { channelId: 'mock', chatId: 'only' }
    svc.requireChatContext = () => ({ actor, conv, createdBy: { ...actor, platform: 'lark' }, platform: 'lark' })
    svc.resolveCreator = () => ({ actor })
    svc.chatDeliveryTarget = () => ({})
    svc.deliverToChat = async () => ({})
    await call('savePolicy', { id: mysql.id, scopeGrants: [a.database] })
    svc.results.set('fixture', { datasourceId: mysql.id, sql, queryScope: a })
    const sub = await svc.createChatSubscription('chat', { resultId: 'fixture', period: 'daily', time: '18:00' })
    await svc.setQueryScope({ sessionId: 'chat', datasourceId: mysql.id, queryScope: b })
    await svc.runSubscription(sub.id)
    assert.deepEqual(calls.at(-1).queryScope, a)
    await call('savePolicy', { id: mysql.id, scopeGrants: [] })
    const before = calls.length
    assert.equal((await svc.runSubscription(sub.id)).skipped, true)
    assert.equal(calls.length, before)
  })
} finally { await app.close() }
summary('scope persistence')
