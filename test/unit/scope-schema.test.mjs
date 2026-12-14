// Service-level scope tests. Only the driver is replaced, so the same cache,
// authorization, persistence and RPC paths run as in the plugin.
import { readFileSync, readdirSync } from 'node:fs'
import { join } from 'node:path'
import { test, assert, summary } from '../lib/assert.mjs'
import { boot } from '../lib/harness.mjs'

const app = await boot({ label: 'scope-schema' })
const { call, service } = app
const add = (type, database, extra = {}) => {
  const ds = { id: `test-${type}-${service.state.datasources.length}`, name: type, type, host: 'localhost', database, privacy: { sampleMode: 'off' }, ...extra }
  service.state.datasources.push(ds)
  return ds
}
const db1 = { database: 'sales' }, db2 = { database: 'archive' }
const mysql = add('mysql', db1.database)
const pg = add('postgres', 'warehouse', { schemas: 'public,finance' })
const es = add('elasticsearch', '*')
const sqlite = add('sqlite', 'local')
const reads = [], queries = []
service.withDriver = async (ds, fn) => {
  const scope = service.queryScopeOf(ds)
  const marker = scope.schema || scope.table || scope.indices?.join('_') || scope.database
  const table = ds.type === 'postgres' ? `${ds.schemas}.orders` : ds.type === 'sqlite' ? scope.table || 'all_tables' : ds.type === 'elasticsearch' ? ds.database : 'orders'
  const merged = ds.type === 'elasticsearch' && ds.database === 'combined'
  return fn({
    async introspect() {
      reads.push(scope)
      const columns = [{ name: 'created_at', dataType: 'timestamp' }, { name: `value_${marker}`, dataType: 'int' }]
      return { version: marker, tables: [{ name: table, type: merged ? 'VIEW' : 'TABLE', ...(merged ? { indices: ['a', 'b'] } : {}) }],
        columns: columns.map(c => ({ ...c, table, columnType: c.dataType })), indexes: [], foreignKeys: [] }
    },
    previewSql: name => `SELECT * FROM ${name} LIMIT 1`,
    async query(sql) {
      queries.push({ scope, sql })
      if (sql.startsWith('SELECT *')) return { columns: [{ name: `value_${marker}` }], rows: [[marker]] }
      const lag = scope.lookbackMinutes ?? (ds.database === 'archive' ? 40 : 2)
      const value = sql.includes('AS latest_at') ? Math.floor(Date.now() / 1000) - lag * 60 : 0
      return { columns: [{ name: 'n', kind: 'number' }], rows: [[value]] }
    },
  })
}
const schema = (ds, queryScope, extra) => call('analyzeSchema', { id: ds.id, queryScope, ...extra })
try {
  await test('database schema, sample and partial analysis never cross scopes or replace the default file', async () => {
    const first = await schema(mysql, db1)
    const file = join(app.dir, `schema-${mysql.id}.json`)
    const original = readFileSync(file, 'utf8')
    const target = service.scopedDatasource(mysql, db2)
    assert.equal(await service.readSchemaFile(mysql.id, target), undefined)
    await assert.rejects(schema(mysql, db2, { tables: ['orders'] }), /完整分析/)
    assert.equal((await schema(mysql, db2)).tables[0].columns[1].name, 'value_archive')
    const dynamic = await service.visibleSchema(target)
    assert.deepEqual(dynamic.queryScope, db2)
    assert.equal((await service.cachedVisibleSchema(target)).database, 'archive')
    target.privacy = { sampleMode: 'all' }
    assert.equal((await service.sampleRows(target, 'orders', 1)).rows[0][0], 'archive')
    await schema(mysql, db2, { tables: ['orders'] })
    assert.equal(first.database, 'sales')
    assert.equal(readFileSync(file, 'utf8'), original)
    assert.equal(mysql.schemaAnalyzedAt, first.analyzedAt)
    assert.deepEqual(readdirSync(app.dir).filter(n => n.startsWith('schema-')), [`schema-${mysql.id}.json`])
    assert.equal((await service.readSchemaFile(mysql.id)).database, 'sales')
    assert.equal(service.listSchemaChanges({ datasourceId: mysql.id }).length, 0)
  })

  await test('PG schemas, ES index targets and SQLite table choices are distinct', async () => {
    const publicScope = { database: 'warehouse', schema: 'public' }
    const finance = { ...publicScope, schema: 'finance' }
    const [p, f] = await Promise.all([schema(pg, publicScope), schema(pg, finance)])
    assert.deepEqual([p.tables[0].name, f.tables[0].name], ['public.orders', 'finance.orders'])
    assert.equal(pg.schemas, 'public,finance')
    await schema(pg)
    pg.schemas = 'finance'
    assert.equal(await service.readSchemaFile(pg.id), undefined, 'a changed default schema invalidates its previous file')
    assert.equal((await schema(sqlite, { table: 'orders' })).tables[0].name, 'orders')
    assert.equal((await schema(sqlite, { table: 'payments' })).tables[0].name, 'payments')
    assert.equal((await schema(es, { indices: ['sales-*'] })).tables[0].name, 'sales-*')
    assert.equal((await schema(es, { indices: ['logs-a', 'logs-b'] })).tables[0].name, 'logs-a,logs-b')
    const alias = service.scopedDatasource(es, { indices: ['combined'] })
    assert.equal((await service.visibleSchema(alias)).tables.length, 1)
    es.policy = { mode: 'deny', tables: ['a'] }
    const restricted = service.scopedDatasource(es, { indices: ['combined'] })
    assert.equal((await service.visibleSchema(restricted)).tables.length, 0)
    assert.equal((await schema(es, { indices: ['combined'] })).tables[0].blocked, true)
    restricted.privacy = { sampleMode: 'all' }
    await assert.rejects(service.sampleRows(restricted, 'combined', 1), /无权/)
    delete es.policy
  })

  await test('different time windows reuse ES schema but never freshness, and quality stays on its requested database', async () => {
    const opts = { indices: ['svc'], timeField: 'created_at', lookbackMinutes: 15 }
    const ids = [15, 90, 15]
    const before = reads.length
    for (const lookbackMinutes of ids) {
      const view = await call('freshnessFor', { datasourceId: es.id, queryScope: { ...opts, lookbackMinutes } })
      assert.equal(view.tables[0].lagMinutes, lookbackMinutes)
      assert.equal(view.queryScope.lookbackMinutes, lookbackMinutes)
    }
    assert.equal(reads.length - before, 1)
    assert.equal(queries.filter(q => q.scope.indices?.[0] === 'svc').length, 2)
    for (const queryScope of [db1, db2]) {
      const request = { datasourceId: mysql.id, queryScope }
      const fresh = await call('freshnessFor', request)
      assert.equal(fresh.tables[0].lagMinutes, queryScope === db1 ? 2 : 40)
      const scan = await call('qualityScan', request)
      assert.deepEqual(scan.queryScope, queryScope)
      assert.deepEqual(queries.at(-1).scope, queryScope)
      const results = await call('qualityResults', request)
      assert.equal(results.latest.id, scan.id)
      assert.equal(results.history.length, 1)
    }
    const baseline = await call('qualityResults', { datasourceId: mysql.id })
    assert.deepEqual(baseline.latest.queryScope, db1)
    assert.equal(service.state.quality.latest[mysql.id].runId, baseline.latest.id)
    assert.equal(service.state.freshness[mysql.id].orders.lagMinutes, 2)
  })

  await test('freshness tool respects one-off scope and session scope independently', async () => {
    const sessionId = 'metadata-test'
    await service.setQueryScope({ datasourceId: mysql.id, sessionId, queryScope: db2 })
    const check = queryScope => app.tool('nl2sql_freshness', { queryScope, tables: ['orders'] }, app.exec(sessionId))
    assert.deepEqual((await check()).queryScope, db2)
    assert.deepEqual((await check(db1)).queryScope, db1)
    assert.deepEqual((await check()).queryScope, db2)
    assert.equal(service.freshnessKey(service.scopedDatasource(mysql, db1)), mysql.id)
    assert.notEqual(service.freshnessKey(service.scopedDatasource(mysql, db2)), mysql.id)
  })

  await test('scoped examples and metrics survive export and import without merging same names', async () => {
    for (const queryScope of [db1, db2]) {
      await service.saveKnowledgeItem({ datasourceId: mysql.id, kind: 'example', queryScope, item: { question: 'orders total', sql: 'SELECT COUNT(*) FROM orders' } })
      await service.saveKnowledgeItem({ datasourceId: mysql.id, kind: 'metric', item: { queryScope, name: 'orders total', expression: 'COUNT(*)', table: 'orders' } })
    }
    const data = service.exportKnowledge({ datasourceId: mysql.id })
    await service.importKnowledge({ data, targetDatasourceId: mysql.id, mode: 'replace' })
    assert.equal(service.getKnowledge(mysql.id).examples.length, 2)
    for (const queryScope of [db1, db2]) {
      const scoped = service.scopedDatasource(mysql, queryScope)
      for (const k of [service.getKnowledge(mysql.id, queryScope), service.searchKnowledge(mysql.id, 'orders total', 10, scoped)]) {
        assert.deepEqual(k.examples.map(e => e.queryScope), [queryScope])
        assert.deepEqual(k.metrics.map(m => m.queryScope), [queryScope])
      }
    }
  })

  await test('empty database defaults skip scheduled checks and dynamic browsing never persists them', async () => {
    for (const type of ['mysql', 'postgres']) {
      const ds = add(type, '', { schemaAnalyzedAt: 10 })
      const scope = type === 'mysql' ? db1 : { ...db1, schema: 'public' }
      assert.deepEqual((await schema(ds, scope)).queryScope, scope)
      assert.equal(await service.readSchemaFile(ds.id), undefined)
      assert.equal((await call('freshnessFor', { datasourceId: ds.id })).disabled, true)
      assert.equal((await call('qualityResults', { datasourceId: ds.id })).latest, null)
      assert.deepEqual(service.getKnowledge(ds.id).metrics, [])
    }
    for (const list of [await service.checkAllSchemas(), await service.runFreshnessAll(), await service.runQualityAll()]) {
      assert.ok(list.every(row => !service.missingDefaultScope(service.requireDatasource(row.id ?? row.datasourceId))))
    }
  })
} finally { await app.close() }
summary('query scope metadata')
