import { test, assert, summary } from '../lib/assert.mjs'
import { boot } from '../lib/harness.mjs'

const app = await boot({ label: 'query-scope' })
const { call, service, tool, exec } = app
const make = (type, database, extra = {}) => call('saveDatasource', { name: type, type, host: 'localhost', database, user: 'test', ...extra })
const scope = (sessionId, datasourceId, action, params) => tool('nl2sql_scope', { datasource: datasourceId, action, ...params }, exec(sessionId))
try {
  const my = await make('mysql', 'sales')
  const pg = await make('postgres', 'finance', { schemas: 'public' })
  const es = await make('elasticsearch', 'logs-*')
  const member = { kind: 'lark', role: 'analyst', datasourceIds: [my.id, pg.id, es.id] }
  service.state.sessionActors ??= {}
  service.state.sessionActors.member = member
  service.state.sessions.member = my.id
  const realDriver = service.withDriver.bind(service)
  const calls = []
  service.withDriver = async (ds, fn) => {
    if (ds.type === 'sqlite') return realDriver(ds, fn)
    return fn({
      listResources: async kind => ({ databases: ds.type === 'postgres' ? ['finance', 'archive'] : ['sales', 'ledger'], schemas: ['public', 'orders', 'internal'], indices: ['logs-a', 'private'], aliases: ['logs-read'] })[kind],
      query: async () => { calls.push(ds.queryScope); return { columns: [{ name: 'n', kind: 'number' }], rows: [[ds.database === 'sales' ? 1 : 2]] } },
    })
  }
  await test('scope tool keeps each connection and session independent, handles reset and inline queries', async () => {
    assert.deepEqual((await scope('member', my.id, 'list', { kind: 'databases' })).databases, ['sales'])
    await assert.rejects(scope('member', my.id, 'use', { queryScope: { database: 'ledger' } }), /无权/)
    await call('savePolicy', { id: my.id, scopeGrants: ['ledger'] })
    await scope('member', my.id, 'use', { queryScope: { database: 'ledger' } })
    assert.equal((await call('sessionInfo', { sessionId: 'member' })).queryScope.database, 'ledger')
    assert.equal((await scope('other', my.id, 'current')).queryScope.database, 'sales')
    const sql = 'SELECT COUNT(*) AS n FROM orders'
    const query = queryScope => call('runQuery', { sql, sessionId: 'member', datasourceId: my.id, queryScope, useCache: true })
    service.state.settings.cacheTtlSec = 60
    const [a, b] = await Promise.all([query(), query({ database: 'sales' })])
    assert.deepEqual([a.rows, b.rows], [[[2]], [[1]]])
    assert.equal((await query()).cached, true)
    assert.equal(calls.length, 2)
    await assert.rejects(query({ project: 'wrong-engine' }), /不匹配/)
    await assert.rejects(call('runQuery', { sql: 'SELECT * FROM sales.orders', sessionId: 'member' }), /范围/)
    await scope('member', my.id, 'reset')
    assert.equal((await scope('member', my.id, 'current')).queryScope.database, 'sales')
    assert.equal((await call('runQuery', { datasourceId: my.id, originalResultId: a.resultId, sql })).queryScope.database, 'ledger')
    await call('savePolicy', { id: my.id, scopeGrants: [] })
    await assert.rejects(query({ database: 'ledger' }), /无权/)
    await assert.rejects(call('runQuery', { datasourceId: my.id, sql, originalResultId: 'legacy-without-scope' }), /旧结果/)
    assert.throws(() => service.assertResultAccess({ datasourceId: my.id }, member), /旧结果/)
  })
  await test('PostgreSQL: only explicit database.schema grants extend access', async () => {
    await call('savePolicy', { id: pg.id, scopeGrants: ['archive.orders'] })
    assert.deepEqual(await call('discoverResources', { sessionId: 'member', datasourceId: pg.id, kind: 'schemas', database: 'archive' }), ['orders'])
    await assert.rejects(scope('member', pg.id, 'use', { queryScope: { database: 'archive' } }), /无权/)
    await scope('member', pg.id, 'use', { queryScope: { database: 'archive', schema: 'orders' } })
    const scoped = service.datasourceForSession('member')
    assert.equal(scoped.schemas, 'orders')
    assert.equal(service.requireDatasource(pg.id).schemas, 'public')
    await assert.rejects(tool('nl2sql_query', { sql: 'SELECT * FROM public.orders' }, exec('member')), /范围/)
    await scope('member', my.id, 'use', { queryScope: { database: 'sales' } })
    assert.equal((await scope('member', pg.id, 'current')).queryScope.schema, 'orders')
  })
  await test('ES multi selection, alias and timestamp scope is normalized and enforced', async () => {
    const queryScope = { indices: ['logs-a', 'logs-read'], timeField: '@timestamp', lookbackMinutes: 30 }
    await scope('web', es.id, 'use', { queryScope })
    const r = await tool('nl2sql_query', { sql: 'SELECT count(*) AS n FROM "logs-a,logs-read"' }, exec('web'))
    assert.deepEqual(r.model.queryScope, queryScope)
    assert.deepEqual(r.display.queryScope, queryScope)
    assert.deepEqual(calls.at(-1), queryScope)
    await assert.rejects(scope('web', es.id, 'use', { queryScope: { indices: ['other'], lookbackMinutes: 30 } }), /时间字段/)
    await assert.rejects(scope('member', es.id, 'use', { queryScope: { indices: ['private'] } }), /无权/)
    await assert.rejects(tool('nl2sql_query', { sql: 'SELECT * FROM "private"' }, exec('web')), /范围/)
    assert.deepEqual((await scope('web', es.id, 'current')).queryScope, queryScope)
    const scoped = service.scopedDatasource(service.requireDatasource(es.id), queryScope)
    const schema = { tables: [{ name: 'logs-a' }, { name: 'logs-read', indices: ['logs-a', 'private'] }] }
    scoped.policy = { mode: 'deny', tables: ['private'], hiddenColumns: [], maskedColumns: [] }
    assert.throws(() => service.checkIndexScope(scoped, 'SELECT * FROM "logs-read"', schema), /具体/)
    assert.throws(() => service.checkIndexScope(scoped, 'SELECT * FROM "logs-*"', schema), /具体/)
    scoped.policy.hiddenColumns.push('logs-a.@timestamp')
    assert.throws(() => service.checkIndexScope(scoped, 'SELECT * FROM "logs-a"', schema), /时间字段/)
  })
  await test('SQLite real worker: table discovery, scoped schema, SQL guard, native read guard and reset', async () => {
    const ds = await make('sqlite', 'local')
    for (const table of ['orders', 'archive']) {
      const result = await call('importUpload', { datasourceId: ds.id, fileName: `${table}.csv`, base64: Buffer.from('id,amount\n1,100\n2,150').toString('base64'), picks: [{ sheet: table, table }] })
      assert.ok(result.results[0].ok)
    }
    assert.deepEqual((await scope('files', ds.id, 'list', { kind: 'tables' })).tables, ['archive', 'orders'])
    await scope('files', ds.id, 'use', { queryScope: { table: 'orders' } })
    const target = service.datasourceForSession('files')
    assert.deepEqual((await service.visibleSchema(target)).tables.map(t => t.name), ['orders'])
    const sql = 'SELECT COUNT(*) AS n FROM orders'
    assert.equal((await call('runQuery', { sessionId: 'files', sql })).rows[0][0], 2)
    await assert.rejects(call('runQuery', { sessionId: 'files', sql: 'SELECT * FROM archive' }), /范围/)
    const driver = await service.driver(target)
    await assert.rejects(driver.query('SELECT * FROM archive'), /范围|拒绝|不允许|access to archive\.id is prohibited/)
    await scope('files', ds.id, 'reset')
    assert.equal((await call('runQuery', { sessionId: 'files', sql: 'SELECT count(*) FROM archive' })).rows[0][0], 2)
  })
} finally { await app.close() }
summary('query scopes')
