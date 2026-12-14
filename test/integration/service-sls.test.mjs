// The real plugin with the network boundary replaced at the SLS SDK client.
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { test, assert, summary } from '../lib/assert.mjs'
import { boot } from '../lib/harness.mjs'
import { overviewPlans, slsAnalytics } from '../../service/shared.js'

const form = {
  name: 'SLS test', type: 'sls', host: 'https://cn-hongkong.log.aliyuncs.com/', database: 'app-project',
  logstore: 'app-logs', accessKeyId: 'example-access-id', accessKeySecret: 'example-secret-value', lookbackMinutes: 20,
}
const app = await boot({ label: 'sls-mock' })
const { call, service, tool } = app
const publicOnly = value => {
  const text = JSON.stringify(value)
  for (const key of [form.accessKeyId, form.accessKeySecret]) assert.ok(!text.includes(key), 'no credential in public data')
}
const log = []
const queries = async (p, l, req) => {
  log.push(req.query)
  return { body: {
    meta: { progress: 'Complete', hasSQL: true, keys: ['region', 'password', 'email', 'code'], columnTypes: ['varchar', 'varchar', 'varchar', 'long'] },
    data: [1, 2, 3].map(code => ({ region: 'hk', password: 'hidden', email: 'user@example.test', code: String(code) })),
  } }
}
let ds, driver
try {
  await test('SLS datasource round-trip, protected credentials and HTTPS only', async () => {
    await assert.rejects(call('saveDatasource', { ...form, accessKeyId: '' }), /AccessKey/)
    await assert.rejects(call('saveDatasource', { ...form, lookbackMinutes: 0 }), /lookbackMinutes/)
    await assert.rejects(call('saveDatasource', { ...form, host: 'invalid.example.org' }), /Endpoint/)
    ds = await call('saveDatasource', { ...form, port: 9200, ssl: false })
    assert.equal(ds.host, 'cn-hongkong.log.aliyuncs.com')
    assert.equal(ds.port, 443)
    assert.equal(ds.ssl, true)
    assert.equal(ds.hasAccessKey, true)
    assert.equal(ds.user, undefined)
    assert.equal(ds.ssh.enabled, false)
    await call('saveDatasource', { id: ds.id, description: 'updated', accessKeyId: '', accessKeySecret: '' })
    assert.deepEqual(await service.readSecrets(ds.id), { accessKeyId: form.accessKeyId, accessKeySecret: form.accessKeySecret })
    publicOnly([ds, await call('listDatasources'), await tool('nl2sql_datasource', {}), await call('exportConfig'), readFileSync(join(app.dir, 'state.json'), 'utf8')])
  })

  await test('SLS config import preserves target, requests new keys and never reuses another engine', async () => {
    const other = await boot({ label: 'sls-import' })
    try {
      await other.call('importConfig', { data: await call('exportConfig'), sections: ['datasources'] })
      const [copy] = await other.call('listDatasources')
      assert.ok(copy.needsSecret && !copy.hasAccessKey)
      assert.equal(copy.logstore, ds.logstore)
      assert.equal(copy.lookbackMinutes, 20)
      assert.equal((await other.call('testConnection', { id: copy.id })).ok, false)
      await assert.rejects(other.call('saveDatasource', { id: copy.id, type: 'elasticsearch' }), /类型/)
    } finally { await other.close() }
  })

  await test('SLS index-only schema discovery and model hints', async () => {
    driver = await service.driver(service.requireDatasource(ds.id))
    driver.client.getIndexWithOptions = async () => ({ body: { line: {}, keys: {
      region: { type: 'text', doc_value: true }, password: { type: 'text' }, email: { type: 'text' }, code: { type: 'long', doc_value: true },
    } } })
    driver.client.getLogsV2WithOptions = queries
    const schema = await call('analyzeSchema', { id: ds.id, refresh: true })
    assert.equal(log.length, 0)
    const [t] = schema.tables
    assert.equal(t.name, 'app-logs')
    assert.ok(t.columns.find(c => c.name === '__time__').roles.includes('time'))
    assert.equal(t.columns.find(c => c.name === 'code').dataType, 'bigint')
    assert.ok(t.columns.some(c => c.name === '__line__'))
    const { text } = await tool('nl2sql_schema', {})
    assert.match(text, /SLS SQL/)
    assert.match(text, /last 20 minutes/)
    const suggestions = await call('askSuggestions', { datasourceId: ds.id, pageSize: 3 })
    assert.equal(suggestions.examples.length, 3)
    assert.match(suggestions.examples[0], /20 分钟/)
    assert.ok(suggestions.examples.every(q => q.includes('日志')))
    assert.doesNotMatch(suggestions.examples.join(' '), /业务表|订单/)
    const en = await call('askSuggestions', { datasourceId: ds.id, pageSize: 3, locale: 'en' })
    assert.match(en.examples[0], /20 minutes/)
    publicOnly(text)
  })

  await test('SLS runs through table and column permissions, row filters, masking, limits, and audit', async () => {
    const sql = 'SELECT * FROM "app-logs" WHERE code > 0 LIMIT 99999'
    await call('savePolicy', { id: ds.id, policy: { mode: 'deny', tables: ['app-*'] } })
    await assert.rejects(tool('nl2sql_query', { sql }), /无权查询/)
    await call('savePolicy', { id: ds.id, policy: { mode: 'allow', tables: ['app-logs'], hiddenColumns: ['*.password'], maskedColumns: ['*.email'] } })
    await assert.rejects(tool('nl2sql_query', { sql: 'SELECT password FROM "app-logs"' }), /隐藏/)
    await assert.rejects(tool('nl2sql_query', { sql: 'SELECT email AS user_email FROM "app-logs"' }), /脱敏/)
    await assert.rejects(tool('nl2sql_query', { sql: 'SELECT * FROM "other-logs"' }))
    await assert.rejects(tool('nl2sql_query', { sql: 'DELETE FROM "app-logs"' }), /read-only/)
    assert.equal(log.length, 0)
    const actor = { id: 'u1', role: 'analyst', kind: 'lark', datasourceIds: [ds.id], rowRules: [{ column: 'region', values: ['hk'] }, { column: 'code', values: ['1', '2'] }] }
    const result = await service.runQuery({ sql, actor, datasourceId: ds.id, maxRows: 2, sessionId: 'workspace-test' })
    assert.match(log[0], /"region" IN \('hk'\)/)
    assert.match(log[0], /CAST\("code" AS varchar\) IN \('1', '2'\)/)
    assert.match(log[0], /LIMIT 3$/)
    assert.equal(result.truncated, true)
    assert.equal(result.hiddenColumns, 1)
    assert.deepEqual(result.rows, [['hk', 'u***@example.test', 1], ['hk', 'u***@example.test', 2]])
    assert.equal(result.columns[1].masked, true)
    const history = await call('listHistory', {})
    assert.ok(history.some(h => h.status === 'blocked'))
    assert.ok(history.some(h => h.resultId === result.resultId))
    const entries = await call('listHistory', { resultsOnly: true, sessionId: 'workspace-test' })
    assert.deepEqual(entries.map(h => h.resultId), [result.resultId])
    assert.deepEqual(entries[0].fields, ['region', 'email', 'code'])
    assert.equal(entries[0].logstore, 'app-logs')
    assert.deepEqual(await call('listHistory', { resultsOnly: true, sessionId: 'workspace-test', compact: true }), [{ sessionId: 'workspace-test', resultId: result.resultId }])
    assert.deepEqual(await call('listHistory', { resultsOnly: true, sessionId: 'different-session' }), [])
    assert.deepEqual((await call('getResult', { resultId: entries[0].resultId })).rows, result.rows)
    assert.equal(log.length, 1, 'browsing a saved result must not rerun SQL')
    publicOnly(history)
  })

  await test('SLS preserves a sensitive column origin when the query aliases it', async () => {
    await call('savePolicy', { id: ds.id, policy: null })
    driver.client.getLogsV2WithOptions = async () => ({ body: {
      meta: { progress: 'Complete', hasSQL: true, keys: ['value'], columnTypes: ['varchar'] },
      data: [{ value: 'hidden-field-content' }],
    } })
    const r = await call('runQuery', { datasourceId: ds.id, sessionId: 'workspace-rerun', sql: 'SELECT "password" AS value FROM "app-logs"' })
    const scoped = await call('listHistory', { sessionId: 'workspace-rerun', resultsOnly: true, compact: true })
    assert.deepEqual(scoped, [{ resultId: r.resultId, sessionId: 'workspace-rerun' }])
    assert.deepEqual(r.rows, [['******']])
    assert.equal(r.columns[0].masked, true)
  })

  await test('SLS business suggestions and overview respect analytics capability and column restrictions', async () => {
    driver.client.getIndexWithOptions = async () => ({ body: { keys: {
      httpCode: { type: 'text', doc_value: true }, cons: { type: 'long', doc_value: true },
      level: { type: 'text', doc_value: true }, request_time: { type: 'double', doc_value: false },
    } } })
    await call('analyzeSchema', { id: ds.id, refresh: true })
    const plans = async () => overviewPlans('sls', (await service.visibleSchema(service.requireDatasource(ds.id))).tables[0], {}, 20)
    const qs = async () => (await call('askSuggestions', { datasourceId: ds.id, pageSize: 3 })).examples
    assert.match((await qs())[0], /2xx/)
    assert.match((await qs())[1], /P95/)
    const http = await plans()
    assert.match(http[2].sql, /try_cast\("httpCode" AS bigint\) BETWEEN 100 AND 599/)
    assert.match(http[3].sql, /approx_percentile\("cons", 0.95\)/)
    await call('savePolicy', { id: ds.id, policy: { mode: 'all', maskedColumns: ['*.cons'] } })
    assert.doesNotMatch(JSON.stringify(await plans()), /cons|request_time|P95/)
    await call('savePolicy', { id: ds.id, policy: { mode: 'all', hiddenColumns: ['*.httpCode'] } })
    assert.doesNotMatch((await qs()).join(' '), /HTTP|5xx/)
    assert.match((await plans())[2].sql, /"level"/)
    assert.equal(slsAnalytics([{ name: 'status', analytics: true }]).http, undefined)
    assert.equal(slsAnalytics(['status', 'request_method'].map(name => ({ name, analytics: true }))).http, 'status')
    await call('savePolicy', { id: ds.id, policy: null })
  })

  await test('SLS updates invalidate stale schema, and deletion clears the credential record', async () => {
    await call('saveDatasource', { id: ds.id, logstore: 'other-logs' })
    assert.equal(await service.readSchemaFile(ds.id), undefined)
    await call('deleteDatasource', { id: ds.id })
    assert.equal(app.creds.size, 0)
  })
} finally { await app.close() }
summary()
