// Exercise the real service and RPCs without contacting an SLS endpoint.
import { readdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { test, summary, assert } from '../lib/assert.mjs'
import { boot } from '../lib/harness.mjs'

const app = await boot({ label: 'sls-scoped-schema' })
const { service, call, tool } = app
const form = { name: 'scopes', type: 'sls', host: 'cn-hongkong.log.aliyuncs.com', accessKeyId: 'mock', accessKeySecret: 'mock', privacy: { sampleMode: 'all' } }
const other = { project: 'project-b', logstore: 'app-logs', lookbackMinutes: 30 }
const indices = [], queries = []
service.withDriver = async (ds, use) => {
  const table = ds.logstore
  const field = ds.database === 'project-b' ? 'field_b' : 'field_a'
  const columns = [{ name: '__time__', dataType: 'bigint' }, { name: field, dataType: 'varchar' }]
  return use({
    introspect: async () => {
      indices.push([ds.database, table])
      return { version: ds.database, tables: [{ name: table, type: 'TABLE' }], columns: columns.map(c => ({ ...c, columnType: c.dataType, table })), indexes: [], foreignKeys: [] }
    },
    previewSql: t => `SELECT * FROM "${t}" LIMIT 1`,
    query: async sql => {
      if (!sql.includes('MAX(')) return { columns, rows: [[1, ds.database]] }
      queries.push([ds.database, table, ds.lookbackMinutes])
      const lag = ds.database === 'project-b' ? ds.lookbackMinutes : 1
      return { columns: [{ name: 'latest_at', kind: 'number' }], rows: [[Math.floor(Date.now() / 1000) - lag * 60]] }
    },
  })
}

try {
  const { id } = await call('saveDatasource', { ...form, database: 'project-a', logstore: 'app-logs', lookbackMinutes: 30 })
  const base = service.requireDatasource(id)
  const b = service.scopedDatasource(base, other)
  const scoped = { id, slsScope: other }
  const file = join(app.dir, `schema-${id}.json`)
  await test('same logstore in two projects has independent indices, partial refresh and sample rows', async () => {
    const a = await call('analyzeSchema', { id })
    const original = readFileSync(file, 'utf8')
    assert.equal(a.tables[0].columns[1].name, 'field_a')
    assert.equal(await service.readSchemaFile(id, b), undefined)
    await assert.rejects(call('analyzeSchema', { ...scoped, tables: ['app-logs'] }), /完整分析/)
    const schema = await call('analyzeSchema', scoped)
    assert.equal(schema.database, 'project-b')
    assert.equal(schema.tables[0].columns[1].name, 'field_b')
    await call('analyzeSchema', { id, slsScope: { ...other, lookbackMinutes: 5 } })
    assert.equal(indices.length, 2, 'only project and logstore affect index discovery')
    assert.equal((await service.sampleRows(b, 'app-logs', 1)).rows[0][1], 'project-b')
    assert.equal((await service.cachedVisibleSchema(b)).database, 'project-b')
    await call('analyzeSchema', { ...scoped, tables: ['app-logs'] })
    assert.equal(base.schemaAnalyzedAt, a.analyzedAt)
    assert.equal(base.serverVersion, 'project-a')
    assert.equal((await service.visibleSchema(base)).database, 'project-a')
    assert.equal(readFileSync(file, 'utf8'), original)
    assert.deepEqual(readdirSync(app.dir).filter(f => f.startsWith('schema-')), [`schema-${id}.json`])
    assert.deepEqual(service.listSchemaChanges({ datasourceId: id }), [])
  })

  await test('freshness follows the session, isolates project and lookback, and never overwrites the default', async () => {
    await call('setSlsScope', { sessionId: 'scoped', datasourceId: id, slsScope: other })
    const baseline = await call('freshnessFor', { datasourceId: id, refresh: true })
    assert.equal(baseline.tables[0].lagMinutes, 1)
    const first = await tool('nl2sql_freshness', {}, app.exec('scoped'))
    assert.equal(first.tables[0].lagMinutes, 30)
    const window = await call('freshnessFor', { datasourceId: id, slsScope: { ...other, lookbackMinutes: 15 } })
    assert.equal(window.tables[0].lagMinutes, 15)
    assert.equal((await tool('nl2sql_freshness', {}, app.exec('scoped'))).tables[0].lagMinutes, 30)
    assert.deepEqual(queries, [['project-a', 'app-logs', 30], ['project-b', 'app-logs', 30], ['project-b', 'app-logs', 15]])
    const override = await tool('nl2sql_freshness', { project: 'project-a', logstore: 'app-logs', lookbackMinutes: 5 }, app.exec('scoped'))
    assert.deepEqual(queries.at(-1), ['project-a', 'app-logs', 5])
    assert.deepEqual(override.slsScope, { project: 'project-a', logstore: 'app-logs', lookbackMinutes: 5 })
    assert.deepEqual(service.sessionInfo('scoped').slsScope, other)
    assert.equal(service.state.freshness[id]['app-logs'].lagMinutes, 1)
    assert.deepEqual(service.freshnessEvents({ datasourceId: id }), [])
  })

  await test('qualified column rules apply only to the selected project and sample rows follow the same policy', async () => {
    await call('savePolicy', { id, policy: { mode: 'allow', tables: ['project-a.app-logs', 'project-b.app-logs'], hiddenColumns: ['project-b.app-logs.field_b'] } })
    const filtered = await service.visibleSchema(service.scopedDatasource(base, other))
    assert.deepEqual(filtered.tables[0].columns.map(c => c.name), ['__time__'])
    assert.deepEqual((await service.sampleRows(service.scopedDatasource(base, other), 'app-logs', 1)).columns, ['__time__'])
    assert.equal((await service.visibleSchema(base)).tables[0].columns[1].name, 'field_a')
    await call('savePolicy', { id, policy: null })
  })

  await test('connections without a default scope skip scheduled checks and never acquire a persistent schema', async () => {
    const empty = await call('saveDatasource', { ...form, name: 'no-default' })
    await assert.rejects(call('analyzeSchema', { id: empty.id }), /Project.*Logstore/)
    await call('analyzeSchema', { id: empty.id, slsScope: other })
    assert.equal(service.requireDatasource(empty.id).schemaAnalyzedAt, undefined)
    assert.equal((await service.checkAllSchemas()).some(d => d.datasourceId === empty.id), false)
    assert.equal((await service.runFreshnessAll()).some(d => d.id === empty.id), false)
    assert.equal(await service.readSchemaFile(empty.id), undefined)
  })

  await test('scoped cache bounds and invalidation preserve the default schema', async () => {
    const oldest = service.scopedDatasource(base, { project: 'project-0', logstore: 'app-logs' })
    for (let i = 0; i < 102; i++) {
      const scope = { project: `project-${i}`, logstore: 'app-logs' }
      const target = service.scopedDatasource(base, scope)
      await service.analyzeSchema(id, { slsScope: scope })
      service.freshnessBucket(target, true)
    }
    assert.equal(service.schemas.has(service.schemaKey(oldest)), false)
    assert.equal(service.freshnessBucket(oldest), undefined)
    assert.equal(service.schemas.get(id).database, 'project-a')
    const newest = service.scopedDatasource(base, { project: 'project-101', logstore: 'app-logs' })
    assert.ok(service.schemas.has(service.schemaKey(newest)))
    assert.ok(service.freshnessBucket(newest))
    await call('saveDatasource', { id, description: 'invalidate' })
    assert.equal(service.schemas.has(service.schemaKey(newest)), false)
    assert.equal(service.freshnessBucket(newest), undefined)
  })
} finally { await app.close() }
summary('SLS scoped schemas and freshness')
