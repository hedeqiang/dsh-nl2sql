import { boot } from '../lib/harness.mjs'
import { assert, summary, test } from '../lib/assert.mjs'

const app = await boot({ label: 'sls-tools' })
const { tool, service, call, exec, tools } = app
try {
  const ds = await call('saveDatasource', { name: 'logs', type: 'sls', host: 'cn-hongkong.log.aliyuncs.com', accessKeyId: 'dummy-id', accessKeySecret: 'dummy-secret' })
  const other = await call('saveDatasource', { name: 'ordinary', type: 'mysql', host: 'localhost', database: 'test', user: 'test' })
  const scope = { project: 'prod-app', logstore: 'access-logs', lookbackMinutes: 20 }
  const request = (action, args = {}, session = 'agent') => tool('nl2sql_sls', { action, datasource: ds.name, ...args }, exec(session))
  const sql = 'SELECT count(*) AS n FROM "access-logs"'
  const discovery = []
  service.listSlsResources = async ({ id, database }) => {
    discovery.push({ id, database })
    return database ? ['access-logs', 'error-logs'] : [scope.project, ...Array.from({ length: 120 }, (_, i) => `test-app-${i}`)]
  }
  // Keep all scope, cache and access checks; only the DB boundary is synthetic.
  service.withDriver = async (target, fn) => fn({ query: async () => ({ columns: [{ name: 'n', kind: 'number' }], rows: [[target.database === scope.project ? 5 : 8]] }) })

  await test('SLS tools discover unbound resources, filter and paginate without revealing secrets', async () => {
    const t = tools.get('nl2sql_sls')
    assert.equal(t.isConcurrencySafe({ action: 'use' }), false)
    for (const name of ['nl2sql_query', 'nl2sql_schema', 'nl2sql_overview']) {
      const { properties } = tools.get(name).parameters
      for (const field of Object.keys(scope)) assert.ok(properties[field], `${name} declares ${field}`)
    }
    assert.equal((await request('current')).slsScope.project, '')
    await assert.rejects(request('logstores'), /Project/)
    const first = await request('projects', { search: 'TEST' })
    assert.equal(first.total, 120)
    assert.equal(first.projects.length, 100)
    assert.equal(first.nextOffset, 100)
    const last = await request('projects', { search: 'TEST', offset: first.nextOffset })
    assert.equal(last.projects.length, 20)
    assert.equal(last.nextOffset, null)
    assert.deepEqual((await request('logstores', { project: scope.project })).logstores, ['access-logs', 'error-logs'])
    assert.deepEqual(discovery.at(-1), { id: ds.id, database: scope.project })
    assert.doesNotMatch(JSON.stringify(first), /dummy-|accessKey/)
  })

  await test('SLS selection is explicit, session-local, and visible to the agent and client', async () => {
    await call('setCurrent', { id: other.id })
    const selected = await request('use', scope)
    assert.deepEqual(selected.slsScope, scope)
    assert.equal(tools.get('nl2sql_sls').output.presentationMeta({ action: 'use' }, selected).slsScopeChanged, true)
    assert.deepEqual((await request('current')).slsScope, scope)
    assert.equal((await request('current', {}, 'another')).slsScope.project, '')
    assert.equal(service.state.current, other.id)
    const listed = await tool('nl2sql_datasource', { action: 'list' }, exec('agent'))
    assert.deepEqual(listed.datasources.find(d => d.id === ds.id).slsScope, scope)
    assert.ok(!('slsScope' in listed.datasources.find(d => d.id === other.id)))
    assert.doesNotMatch(JSON.stringify(listed), /dummy-|accessKey/)
    await assert.rejects(request('use', { project: 'another-project' }), /Logstore/)
    await assert.rejects(request('use', { lookbackMinutes: 0 }), /lookbackMinutes/)
    const updated = await call('setSlsScope', { sessionId: 'web', datasourceId: ds.id, slsScope: scope })
    assert.deepEqual(updated.slsScope, scope)
    assert.deepEqual(await call('discoverSls', { sessionId: 'web', project: scope.project }), ['access-logs', 'error-logs'])
  })

  await test('SLS queries and schema calls use per-call scopes without changing session state', async () => {
    const second = { ...scope, project: 'test-app-1', lookbackMinutes: 45 }
    const results = await Promise.all([scope, second].map(target => tool('nl2sql_query', { datasource: ds.id, ...target, sql }, exec('agent'))))
    assert.deepEqual(results.map(x => x.display.slsScope), [scope, second])
    assert.deepEqual(results.map(x => x.model.slsScope), [scope, second])
    assert.deepEqual(results.map(x => service.lookupResult(x.model.resultId).rows), [[[5]], [[8]]])
    const temp = await tool('nl2sql_query', { datasource: ds.id, ...second, sql }, exec('unbound'))
    assert.deepEqual(temp.display.slsScope, second)
    assert.equal(service.state.sessions.unbound, undefined)
    const saved = service.visibleSchema
    try {
      service.visibleSchema = async d => ({ database: d.database, tables: [], analyzedAt: Date.now(), relations: [] })
      const schema = await tool('nl2sql_schema', second, exec('agent'))
      assert.deepEqual(schema.slsScope, second)
      assert.match(schema.text, /test-app-1.*access-logs.*45/)
      await assert.rejects(tool('nl2sql_schema', { project: second.project }, exec('agent')), /Logstore/)
    } finally { service.visibleSchema = saved }
    assert.deepEqual((await request('current')).slsScope, scope)
    const web = await call('runQuery', { datasourceId: ds.id, sessionId: 'web', sql, slsScope: second })
    assert.deepEqual(web.slsScope, second)
    assert.deepEqual((await call('sessionInfo', { sessionId: 'web' })).slsScope, scope)
  })

  await test('unauthorized discovery, selection and cross-engine SLS parameters are rejected', async () => {
    service.state.sessionActors ??= {}
    service.state.sessionActors.member = { kind: 'lark', role: 'analyst', datasourceIds: [other.id] }
    service.state.sessions.member = other.id
    const before = discovery.length
    for (const action of ['current', 'projects', 'logstores', 'use']) await assert.rejects(request(action, scope, 'member'), /无权访问数据源/)
    assert.equal(discovery.length, before)
    assert.equal(service.state.sessions.member, other.id)
    await assert.rejects(request('current', { datasource: other.id }), /SLS/)
    await assert.rejects(tool('nl2sql_schema', { datasource: other.id, ...scope }), /SLS/)
    await assert.rejects(tool('nl2sql_query', { datasource: other.id, sql: 'SELECT 1', ...scope }), /SLS/)
  })
} finally { await app.close() }
summary('SLS tools')
