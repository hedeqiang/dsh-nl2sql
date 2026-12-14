import { test, assert, summary } from '../lib/assert.mjs'
import { createDriver, DIALECTS } from '../../drivers.js'
import { admitSql, prepareSql } from '../../sql-guard.js'
import { applyFilters } from '../../filters.js'
import { buildMetricSql } from '../../analysis.js'
import { slsEndpoint } from '../../sls-driver.js'

const config = { type: 'sls', host: 'cn-hongkong.log.aliyuncs.com', database: 'demo-project', logstore: 'app-logs', lookbackMinutes: 15, accessKeyId: 'fake-id', accessKeySecret: 'fake-secret' }
const opts = { dialect: 'sls', timeoutMs: 500, maxRows: 2 }
const sql = 'SELECT count(*) AS n FROM "app-logs"'
const driver = await createDriver(config)
const response = (keys, columnTypes, data) => ({ body: { meta: { progress: 'Complete', hasSQL: true, keys, columnTypes }, data } })
const success = () => response(['n'], ['long'], [{ n: '42', __time__: '0', __source__: '' }])

await test('SLS HTTPS endpoint and scope are validated before SDK calls', async () => {
  assert.equal(DIALECTS.sls.defaultPort, 443)
  assert.equal(slsEndpoint('https://cn-hongkong.log.aliyuncs.com/'), config.host)
  for (const host of ['http://cn-hongkong.log.aliyuncs.com', 'arbitrary.test', 'cn-hongkong.log.aliyuncs.com@host.test', 'cn-hongkong.log.aliyuncs.com/path', 'project.cn-hongkong.log.aliyuncs.com']) {
    await assert.rejects(createDriver({ ...config, host }), /Endpoint/)
  }
  for (const invalid of [{ database: 'a.b' }, { logstore: '*' }, { logstore: '../foo' }, { accessKeySecret: '' }]) {
    await assert.rejects(createDriver({ ...config, ...invalid }))
  }
})

await test('SLS only accepts a single SELECT on the exact configured Logstore', async () => {
  let calls = 0
  driver.client.getLogsV2WithOptions = async () => { calls++; return success() }
  for (const q of ['DROP TABLE x', 'SHOW TABLES', 'WITH x AS (SELECT 1) SELECT * FROM x', 'SELECT * FROM log',
    'SELECT * FROM "other"', 'SELECT * FROM "app-logs", "other"', 'SELECT * FROM "app-logs" AS x',
    'SELECT * FROM "app-logs" JOIN "other" USING (id)', 'SELECT 1', 'SELECT (SELECT 1) FROM "app-logs"',
    '* | ' + sql, sql + ' UNION ALL SELECT * FROM "other"', sql + '; DELETE FROM x', sql + ' LIMIT ALL',
    sql + ' LIMIT 1 OFFSET 100', sql + ' -- ignore', sql + ' /*+ parallel_sql=true */']) {
    await assert.rejects(driver.query(q, opts), undefined, q)
  }
  assert.equal(calls, 0)
  assert.equal(prepareSql(admitSql(sql + ' LIMIT 99999;', opts), opts), sql + ' LIMIT 3')
  assert.equal(prepareSql(admitSql(sql + ' LIMIT 1', opts), opts), sql + ' LIMIT 1')
  await driver.query(sql + " WHERE message = 'join | drop; -- SELECT'", opts)
  assert.equal(calls, 1)
})

await test('SLS result uses SQL keys and types, keeps large integers exact and ignores transport metadata', async () => {
  let sent
  driver.client.getLogsV2WithOptions = async (...args) => {
    sent = args
    return response(['n', 'amount', 'bytes', 'bucket', 'missing'], ['long', 'double', 'long', 'timestamp', 'long'], [
      { amount: '12.3', n: '4', bytes: '9007199254740993', bucket: '2026-01-01', missing: 'null', __time__: '0', __source__: '' },
    ])
  }
  const r = await driver.query(sql, opts)
  const [project, logstore, req, , runtime] = sent
  assert.equal(project, config.database)
  assert.equal(logstore, config.logstore)
  assert.equal(req.query, '* | ' + sql + '\nLIMIT 3')
  assert.equal(req.to - req.from, 900)
  assert.equal(req.powerSql, false)
  assert.ok(runtime.readTimeout > 0 && runtime.readTimeout <= opts.timeoutMs)
  assert.deepEqual(r.columns.map(c => c.kind), ['number', 'number', 'number', 'time', 'number'])
  assert.deepEqual(r.rows, [[4, 12.3, '9007199254740993', '2026-01-01', null]])
  driver.client.getLogsV2WithOptions = async () => response(['n'], ['long'], [])
  assert.deepEqual((await driver.query(sql, opts)).rows, [])
})

await test('SLS retries partial results with identical bounds, refuses incomplete and non-SQL results', async () => {
  let calls = []
  const partial = { body: { meta: { progress: 'Incomplete' } } }
  driver.client.getLogsV2WithOptions = async (p, l, req) => { calls.push(req); return calls.length === 2 ? success() : partial }
  assert.deepEqual((await driver.query(sql, opts)).rows, [[42]])
  assert.equal(calls.length, 2)
  assert.deepEqual(calls[0], calls[1])
  await assert.rejects(driver.query(sql, opts), { code: 'sls/incomplete' })
  assert.equal(calls.length, 5)
  driver.client.getLogsV2WithOptions = async () => ({ body: { meta: { progress: 'Complete', hasSQL: false } } })
  await assert.rejects(driver.query(sql, opts), { code: 'sls/result' })
})

await test('SLS sanitizes remote errors, handles deadlines and cancellation', async () => {
  driver.client.getLogsV2WithOptions = async () => { throw Object.assign(new Error('Authorization fake-id fake-secret'), { statusCode: 403 }) }
  await assert.rejects(driver.query(sql, opts), e => e.code === 'sls/auth' && !/fake-/.test(e.message))
  driver.client.getLogsV2WithOptions = async () => new Promise(() => {})
  await assert.rejects(driver.query(sql, { ...opts, timeoutMs: 15 }), { code: 'query/timeout' })
  const controller = new AbortController()
  const pending = driver.query(sql, { ...opts, signal: controller.signal })
  controller.abort()
  await assert.rejects(pending, { code: 'query/cancelled' })
  await assert.rejects(driver.query(sql, { ...opts, signal: controller.signal }), { code: 'query/cancelled' })
})

await test('SLS time filters use Unix seconds and metric buckets use Presto functions', () => {
  const schema = { tables: [{ name: config.logstore, columns: [{ name: '__time__', dataType: 'bigint' }] }] }
  const f = applyFilters(sql, [{ column: '__time__', kind: 'time', range: 'custom', from: '2026-01-01', to: '2026-01-01' }], { ...opts, schema })
  assert.match(f.sql, /"__time__" >= to_unixtime\(TIMESTAMP '2026-01-01 00:00:00'\)/)
  assert.match(f.sql, /"__time__" < to_unixtime\(TIMESTAMP '2026-01-02 00:00:00'\)/)
  const metric = { table: config.logstore, timeColumn: '__time__', name: 'logs', expression: 'count(*)' }
  const built = buildMetricSql({ metric, dialect: 'sls', grain: 'hour', from: '2026-01-01', to: '2026-01-02' })
  assert.match(built.sql, /date_trunc\('hour', from_unixtime\(__time__\)\)/)
  driver.checkSql(built.sql)
})
await driver.close()
summary()
