// Exercise the real SLS driver with only its SDK transport replaced.
import { test, assert, summary } from '../lib/assert.mjs'
import { boot } from '../lib/harness.mjs'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { createRequire } from 'node:module'

const app = await boot({ label: 'sls-routing' })
const { service, call, tool, exec } = app
try {
  const ds = await call('saveDatasource', { name: 'regional', type: 'sls', host: 'cn-hongkong.log.aliyuncs.com', accessKeyId: 'test', accessKeySecret: 'test' })
  const base = service.requireDatasource(ds.id)
  const a = { project: 'alpha-project', logstore: 'web-logs', lookbackMinutes: 15 }
  const b = { ...a, project: 'beta-project' }
  const sql = 'SELECT count(*) AS n FROM "web-logs"'
  const requests = []
  const driver = await service.driver(service.scopedDatasource(base, a))
  driver.client.getLogsV2WithOptions = async (project, store, req) => {
    requests.push([project, store, req.to - req.from])
    return { body: { meta: { progress: 'Complete', hasSQL: true, keys: ['n'], columnTypes: ['long'] }, data: [{ n: project === a.project ? '3' : '7' }] } }
  }
  const select = (sessionId, slsScope) => call('setSlsScope', { sessionId, datasourceId: ds.id, slsScope })
  const query = (sessionId, slsScope) => call('runQuery', { sessionId, sql, slsScope, datasourceId: ds.id, title: 'Events', useCache: true })
  service.state.settings.cacheTtlSec = 600
  await test('regional discovery paginates before filtering and connection tests work without defaults', async () => {
    const prototype = createRequire(import.meta.url)('@alicloud/sls20201230').default.prototype
    const original = prototype.listProjectWithOptions
    const offsets = []
    prototype.listProjectWithOptions = async req => {
      offsets.push(req.offset)
      const projects = req.offset ? [{ projectName: 'last-project', region: 'cn-hongkong' }]
        : Array.from({ length: 100 }, (_, i) => ({ projectName: `app-${i}`, region: i === 0 ? 'cn-shanghai' : 'cn-hongkong' }))
      return { body: { projects, total: 101 } }
    }
    try {
      const list = await call('listSlsResources', { id: ds.id })
      assert.equal(list.length, 100)
      assert.equal(list.at(-1), 'last-project')
      assert.deepEqual(offsets, [0, 100])
      assert.equal((await call('testConnection', { id: ds.id })).ok, true)
      assert.deepEqual(offsets, [0, 100, 0])
    } finally { prototype.listProjectWithOptions = original }
  })
  await test('concurrent sessions and lookback overrides isolate SDK routing and query cache', async () => {
    await assert.rejects(query('empty'), /Project.*Logstore/)
    await Promise.all([select('a', a), select('b', b)])
    const [first, second] = await Promise.all([query('a'), query('b')])
    assert.deepEqual([first.rows, second.rows], [[[3]], [[7]]])
    assert.deepEqual(requests.slice().sort(), [[a.project, a.logstore, 900], [b.project, b.logstore, 900]])
    assert.equal((await query('b')).cached, true)
    assert.deepEqual((await query('a')).rows, [[3]])
    assert.equal(requests.length, 2)
    const hour = await query('a', { lookbackMinutes: 60 })
    assert.equal(requests.at(-1)[2], 3600)
    assert.equal(hour.slsScope.lookbackMinutes, 60)
    assert.equal(service.sessionInfo('a').slsScope.lookbackMinutes, 15)
    assert.equal(base.database, '')
    assert.equal(base.logstore, '')
    const state = JSON.parse(readFileSync(join(app.dir, 'state.json'), 'utf8'))
    assert.deepEqual(state.slsScopes.b[ds.id], b)
    assert.ok(!JSON.stringify(state.slsScopes).includes('accessKey'))
    await assert.rejects(query('a', { logstore: 'another-store' }), /Logstore/)
  })
  await test('same-name stores reconcile and rerun under their original project after a switch', async () => {
    await select('a', b)
    const entry = (await call('listHistory', { sessionId: 'a', search: a.project, status: 'ok' })).find(r => r.slsScope.lookbackMinutes === 15)
    assert.deepEqual((await query('a', entry.slsScope)).rows, [[3]])
    const out = await tool('nl2sql_reconcile', { left: { ...a, sql }, right: { ...b, sql }, keys: [{ left: 'n' }] }, exec('a'))
    assert.deepEqual(out.model.left.slsScope, a)
    assert.deepEqual(out.model.right.slsScope, b)
    assert.equal(out.model.summary.hasDiff, true)
    const scopedActor = { kind: 'lark', role: 'analyst', datasourceIds: [ds.id] }
    await call('savePolicy', { id: ds.id, policy: { mode: 'allow', tables: ['alpha-project.web-logs'] } })
    assert.throws(() => service.assertResultAccess(service.lookupResult(out.model.resultIds.summary), scopedActor), /无权/)
    await call('savePolicy', { id: ds.id, policy: null })
    assert.deepEqual(service.sessionInfo('a').slsScope, b)
  })
  await test('delete recent question by scope does not delete same title in another project', async () => {
    for (const slsScope of [a, b]) await service.runQuery({ sql, slsScope, datasourceId: ds.id, title: 'recent', source: 'agent' })
    const result = await call('deleteHistory', { title: 'recent', datasourceId: ds.id, slsScope: a })
    assert.equal(result.deleted, 1)
    assert.deepEqual((await call('listHistory', { search: 'recent' })).map(r => r.slsScope), [b])
  })
  await test('viewer approvals and saved examples do not follow same-name logstores across projects', async () => {
    const first = service.scopedDatasource(base, a), second = service.scopedDatasource(base, b)
    await call('pinWidget', { title: 'KPI', sql, datasourceId: ds.id, slsScope: a })
    assert.ok(service.isVerifiedExample(first, sql))
    assert.ok(!service.isVerifiedExample(second, sql))
    const example = 'SELECT count(*) AS total FROM "web-logs"'
    await service.saveKnowledgeItem({ datasourceId: ds.id, kind: 'example', item: { question: 'total', slsScope: b, sql: example } })
    assert.ok(!service.isVerifiedExample(first, example))
    assert.ok(service.isVerifiedExample(second, example))
    assert.throws(() => service.originalDatasource({ datasourceId: ds.id }), /旧结果/)
    await assert.rejects(call('runQuery', { originalResultId: 'legacy', sessionId: 'b', datasourceId: ds.id, sql }), /旧结果/)
  })
  await test('migrate legacy defaults once without changing subsequent scope choices', async () => {
    const legacy = await call('saveDatasource', { name: 'legacy', type: 'sls', host: ds.host, accessKeyId: 'test', accessKeySecret: 'test', database: a.project, logstore: a.logstore, lookbackMinutes: a.lookbackMinutes })
    const widget = { datasourceId: legacy.id, sql }
    const report = { datasourceId: legacy.id, scheduleId: 'old' }
    service.state.dashboards[0].widgets.push(widget)
    service.state.reports.push(report)
    assert.equal(service.migrateSlsScopes(), true)
    assert.deepEqual(widget.slsScope, a)
    assert.equal(report.needsScopeSync, true)
    await call('saveDatasource', { id: legacy.id, database: b.project, logstore: b.logstore })
    assert.equal(service.migrateSlsScopes(), false)
    assert.deepEqual(widget.slsScope, a)
    assert.deepEqual(report.slsScope, a)
  })
  await test('existing shared access is restricted until a qualified allow rule grants another scope', async () => {
    const actor = { kind: 'lark', role: 'analyst', datasourceIds: [ds.id] }
    service.state.sessionActors ??= {}
    service.state.sessionActors.member = actor
    service.state.sessions.member = ds.id
    const before = requests.length
    await assert.rejects(select('member', b), /无权/)
    await assert.rejects(query('member', a), /无权/)
    assert.equal(requests.length, before)
    await call('savePolicy', { id: ds.id, policy: { mode: 'allow', tables: ['alpha-project.web-logs'] } })
    await select('member', a)
    await assert.rejects(select('member', b), /无权/)
    assert.deepEqual(service.sessionInfo('member').slsScope, a)
    await call('savePolicy', { id: ds.id, policy: null })
    await assert.rejects(query('member'), /无权/)
    await call('deleteDatasource', { id: ds.id })
    assert.ok(Object.values(service.state.slsScopes).every(scopes => !scopes[ds.id]))
  })
} finally { await app.close() }
summary('SLS routing')
