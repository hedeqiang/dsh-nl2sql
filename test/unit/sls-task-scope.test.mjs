// Scope propagation through the real service, without cloud, scheduler or IM traffic.
import { test, assert, summary } from '../lib/assert.mjs'
import { boot, fakeSchedule } from '../lib/harness.mjs'

const schedule = fakeSchedule()
const app = await boot({ label: 'sls-task-scope', services: { schedule } })
const { call, service: svc } = app
const main = { project: 'main-project', logstore: 'logs', lookbackMinutes: 45 }
const other = { project: 'other-project', logstore: 'logs', lookbackMinutes: 90 }
const ds = { id: 'sls', name: 'Test connection', type: 'sls', database: other.project, logstore: other.logstore, lookbackMinutes: other.lookbackMinutes }
const sql = 'SELECT count(*) AS n FROM "logs"'
const calls = []
const result = { datasourceId: ds.id, slsScope: main, sql, title: 'Source', resultId: 'example', columns: [{ name: 'n', kind: 'number' }], rows: [[1]] }
svc.state.datasources.push(ds)
svc.runQuery = async input => { calls.push(input); return { ...result, slsScope: input.slsScope } }
svc.queryMetric = svc.runQuery
svc.findMetric = () => ({ name: 'count' })
try {
  await test('SLS widgets, schema filters and copied boards keep the original scope', async () => {
    const widget = await call('pinWidget', { datasourceId: ds.id, title: 'Main', sql, slsScope: main })
    assert.deepEqual(widget.slsScope, main)
    await call('runWidget', { id: widget.id })
    assert.deepEqual(calls.at(-1).slsScope, main)
    const board = svc.currentDashboardObj()
    const copy = await svc.saveDashboard({ name: 'Copy', copyFrom: board.id })
    const [copied] = svc.listDashboard(copy.current)
    await svc.runWidget(copied.id)
    assert.deepEqual(calls.at(-1).slsScope, main)
    const schemas = []
    svc.visibleSchema = async scoped => { schemas.push(svc.slsScopeOf(scoped)); return { tables: [{ name: 'logs', columns: [] }] } }
    await svc.filterCandidates()
    assert.deepEqual(schemas, [main])
    await svc.pinWidget({ datasourceId: ds.id, title: 'Other', sql, slsScope: other })
    await assert.rejects(svc.pinWidget({ datasourceId: ds.id, sql, slsScope: { project: 'new-project' } }), /Logstore/)
  })

  await test('SLS report scopes are explicit even for a reused session; no cross-project widgets', async () => {
    const report = await call('saveReport', { datasourceId: ds.id, slsScope: main, scope: 'dashboard', title: 'Fixed' })
    const entry = schedule.sched.get(report.scheduleId)
    assert.match(entry.prompt, /nl2sql_sls action=use/)
    assert.ok(entry.prompt.includes(JSON.stringify(main)))
    assert.match(entry.prompt, /Main/)
    assert.doesNotMatch(entry.prompt, /Other|other-project/)
    const updated = await call('saveReport', { id: report.id, datasourceId: ds.id, title: 'Question', question: 'Log count' })
    assert.deepEqual(updated.slsScope, main)
    assert.ok(entry.prompt.includes(JSON.stringify(main)))
    await assert.rejects(svc.saveReport({ ...report, id: undefined, slsScope: { ...main, project: 'missing' } }), /固定图表/)
  })

  await test('automatic overview pins the session scope, and history search includes project and store', async () => {
    const scope = { ...main, logstore: 'target-logs' }
    await svc.setSlsScope({ sessionId: 'overview', datasourceId: ds.id, slsScope: scope })
    svc.visibleSchema = async scoped => ({ tables: [{ name: scoped.logstore, columns: [] }] })
    const view = await svc.tableOverview({ sessionId: 'overview', datasourceId: ds.id, table: scope.logstore, pin: true })
    assert.equal(view.results.length, 1)
    assert.deepEqual(calls.at(-1).slsScope, scope)
    assert.deepEqual(svc.listDashboard().at(-1).slsScope, scope)
    svc.records.put('history', { id: 'test-history', datasourceId: ds.id, sql: 'SELECT 1', slsScope: scope })
    for (const search of ['MAIN-project', 'target-logs']) assert.equal(svc.listHistory({ search })[0].id, 'test-history')
  })

  await test('SQL and metric alerts, pause/resume, and draft evaluation keep the selected scope', async () => {
    for (const source of ['sql', 'metric']) {
      const input = { datasourceId: ds.id, name: 'test', source, metric: 'count', sql, slsScope: main }
      const alert = await call('saveAlert', input)
      assert.deepEqual((await call('saveAlert', { id: alert.id, enabled: false })).slsScope, main)
      await call('checkAlert', { id: alert.id, dryRun: true })
      assert.deepEqual(calls.at(-1).slsScope, main)
      await call('previewAlert', { id: alert.id })
      assert.deepEqual(calls.at(-1).slsScope, main)
      await call('previewAlert', { ...input, slsScope: other })
      assert.deepEqual(calls.at(-1).slsScope, other)
      assert.deepEqual(svc.state.alerts.find(a => a.id === alert.id).slsScope, main)
    }
  })

  await test('editing a scope while a check is running does not push or store a stale value', async () => {
    const a = await svc.saveAlert({ datasourceId: ds.id, name: 'changing', source: 'sql', sql, slsScope: main })
    const originalRun = svc.runQuery
    let release
    svc.runQuery = () => new Promise(resolve => { release = resolve })
    try {
      const check = svc.checkAlertInner(a.id)
      await svc.saveAlert({ id: a.id, slsScope: other })
      release(result)
      assert.equal((await check).skipped, true)
      const saved = svc.state.alerts.find(row => row.id === a.id)
      assert.equal(saved.lastValue, undefined)
      assert.deepEqual(saved.slsScope, other)
    } finally { svc.runQuery = originalRun }
  })

  await test('IM subscriptions and alerts retain result or metric scope and recheck grants at delivery', async () => {
    ds.policy = { mode: 'allow', tables: ['main-project.logs', 'other-project.logs'] }
    const actor = { id: 'user', name: 'Example', kind: 'lark', role: 'analyst', datasourceIds: [ds.id] }
    const conv = { channelId: 'example', chatId: 'group' }
    svc.requireChatContext = () => ({ actor, conv, createdBy: { ...actor, platform: 'lark' }, platform: 'lark' })
    svc.resolveCreator = () => ({ actor })
    svc.chatDeliveryTarget = () => ({})
    svc.deliverToChat = async () => ({})
    svc.results.set(result.resultId, result)
    const select = slsScope => svc.setSlsScope({ sessionId: 'bot', datasourceId: ds.id, slsScope })
    for (const source of [{ resultId: result.resultId }, { metric: 'count' }]) {
      await select(source.metric ? main : other)
      const sub = await svc.createChatSubscription('bot', { ...source, datasource: ds.id, period: 'daily', time: '08:00' })
      const alert = await svc.createChatAlert('bot', { ...source, datasource: ds.id, condition: { type: 'threshold', op: '>', value: 5 } })
      await select(other)
      await svc.runSubscription(sub.id)
      assert.deepEqual(calls.at(-1).slsScope, main)
      assert.equal(calls.at(-1).actor.id, actor.id)
      await svc.checkAlert(alert.id, { dryRun: true })
      assert.deepEqual(calls.at(-1).slsScope, main)
      assert.equal(calls.at(-1).actor.id, actor.id)
      const before = calls.length
      ds.policy.tables = ['other-project.logs']
      assert.equal((await svc.runSubscription(sub.id)).skipped, true)
      await assert.rejects(svc.checkAlert(alert.id, { dryRun: true }), /SLS/)
      assert.equal(calls.length, before)
      ds.policy.tables.push('main-project.logs')
    }
  })
} finally { await app.close() }
summary('SLS fixed task scopes')
