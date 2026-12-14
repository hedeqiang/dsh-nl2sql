// Explicit opt-in only. No fixture writes or raw log queries.
import { readFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { test, assert, skipFile, summary } from '../lib/assert.mjs'
import { boot } from '../lib/harness.mjs'
import { slsEndpoint, slsResource } from '../../sls-driver.js'
import sdk from '@alicloud/sls20201230'
import { overviewPlans, slsAnalytics } from '../../service/shared.js'

if (process.env.NL2SQL_SLS_LIVE !== '1') skipFile('set NL2SQL_SLS_LIVE=1 with SLS_PROJECT and SLS_LOGSTORE to test real SLS')
const host = slsEndpoint(process.env.SLS_ENDPOINT ?? 'cn-hongkong.log.aliyuncs.com')
const database = slsResource(process.env.SLS_PROJECT, 'Project')
const logstore = slsResource(process.env.SLS_LOGSTORE, 'Logstore')
const credentials = () => {
  const { ALIBABA_CLOUD_ACCESS_KEY_ID: id, ALIBABA_CLOUD_ACCESS_KEY_SECRET: secret } = process.env
  if (id && secret) return { accessKeyId: id, accessKeySecret: secret }
  const file = readFileSync(process.env.SLS_KEY_FILE ?? join(homedir(), '.aliyun.key'), 'utf8')
  const values = file.split(/\r?\n/).map(line => line.trim().replace(/^[\w -]+\s*[:：=]\s*/, '')).filter(Boolean)
  if (values.length !== 2) throw new Error('Expected a two-line SLS key file')
  return { accessKeyId: values[0], accessKeySecret: values[1] }
}
const keys = credentials()
const form = { type: 'sls', name: 'live-sls', host, database, logstore, lookbackMinutes: 5, ...keys }
const app = await boot({ label: 'sls-live' })
const { call, tool } = app
const to = Math.floor(Date.now() / 60000) * 60 - 180
const from = to - 300
const where = `FROM "${logstore}" WHERE __time__ >= ${from} AND __time__ < ${to}`

try {
  await test('SLS live: test connection, save credentials and discover indexes via plugin RPC', async () => {
    const check = await call('testConnection', form)
    assert.equal(check.ok, true, check.error)
    const ds = await call('saveDatasource', form)
    const schema = await call('analyzeSchema', { id: ds.id, refresh: true })
    assert.equal(schema.tables.length, 1)
    assert.equal(schema.tables[0].name, logstore)
    assert.ok(schema.tables[0].columns.some(c => c.name === '__time__'))
    const overview = await tool('nl2sql_schema', { datasource: ds.id })
    assert.match(overview.text, /SLS SQL/)
    assert.match(overview.text, /last 5 minutes/)
    const publicData = JSON.stringify([check, ds, await call('exportConfig'), overview])
    for (const secret of Object.values(keys)) assert.ok(!publicData.includes(secret), 'credential must not be public')
    console.log(`  ${host} · connection ${check.latencyMs} ms · ${schema.tables[0].columns.length} columns`)
  })

  await test('SLS live: match nl2sql_query totals and each minute against GetHistograms', async () => {
    const client = new sdk.default({ ...keys, endpoint: host, protocol: 'HTTPS', regionId: host.split('.')[0].replace(/-intranet$/, ''), readTimeout: 15000, connectTimeout: 10000 })
    const hist = await client.getHistograms(database, logstore, new sdk.GetHistogramsRequest({ from, to, query: '*' }))
      .catch(() => { throw new Error('GetHistograms failed, check SLS permissions') })
    const expected = new Map()
    for (const h of hist.body) {
      assert.equal(h.progress, 'Complete')
      const minute = h.from - h.from % 60
      assert.ok(minute >= from && h.to <= minute + 60 && h.to <= to)
      expected.set(minute, (expected.get(minute) ?? 0) + h.count)
    }
    const total = [...expected.values()].reduce((sum, count) => sum + count, 0)
    assert.ok(total > 0, 'Choose an active Logstore. Empty data does not verify the analysis.')
    const query = async sql => {
      const { model } = await tool('nl2sql_query', { sql, datasource: form.name })
      assert.equal(model.privacy, 'summary')
      assert.equal(model.truncated, false)
      return call('getResult', { resultId: model.resultId })
    }
    const count = await query(`SELECT count(*) AS n ${where}`)
    assert.deepEqual(count.rows, [[total]])
    assert.equal(count.columns[0].kind, 'number')
    const trend = await query(`SELECT __time__ - __time__ % 60 AS bucket, count(*) AS n ${where} GROUP BY 1 ORDER BY 1`)
    assert.deepEqual(trend.rows, [...expected].filter(([, n]) => n > 0))
    // Exercise a numeric row rule without reading application fields or log bodies.
    const minute = trend.rows[0][0]
    const values = Array.from({ length: 60 }, (_, i) => String(minute + i))
    const restricted = await app.service.runQuery({
      sql: `SELECT count(*) AS n ${where}`, datasourceId: count.datasourceId,
      actor: { id: 'sls-live', kind: 'test', role: 'analyst', datasourceIds: [count.datasourceId], rowRules: [{ column: '__time__', values }] },
    })
    assert.equal(restricted.filters[0].rowPolicy, true)
    assert.deepEqual(restricted.rows, [[expected.get(minute)]])
    console.log(`  [${new Date(from * 1000).toISOString()}, ${new Date(to * 1000).toISOString()}) · ${total} logs · ${trend.rowCount} matching minutes · ${hist.body.length} histogram buckets`)
  })

  await test('SLS live: default time window, automatic overview and freshness', async () => {
    const [ds] = await call('listDatasources')
    const overview = await call('tableOverview', { datasourceId: ds.id, table: logstore })
    assert.ok(overview.results.length >= 2)
    for (const r of overview.results) assert.ok(!r.error, r.error)
    const [total, trend] = overview.results
    assert.ok(!total.error && total.rows[0][0] > 0, total.error)
    assert.ok(!trend.error && trend.rowCount > 0 && trend.rowCount <= 6, trend.error)
    assert.equal(trend.chart.type, 'line')
    assert.equal(trend.columns[0].kind, 'time')
    const schema = await app.service.analyzeSchema(ds.id)
    const fresh = await app.service.measureFreshness(ds, schema.tables)
    assert.ok(fresh[logstore].latestAt > Date.now() - 360000, fresh[logstore].error ?? 'no recent log timestamp')
  })

  if (process.env.SLS_HTTP_FIELD) await test('SLS live: HTTP rates and latency by status match independent grouped aggregates', async () => {
    const begin = Number(process.env.SLS_HTTP_FROM ?? from)
    const end = Number(process.env.SLS_HTTP_TO ?? to)
    assert.ok(Number.isSafeInteger(begin) && Number.isSafeInteger(end) && begin < end)
    const [ds] = await call('listDatasources')
    const [table] = (await app.service.visibleSchema(ds)).tables
    const { http, duration } = slsAnalytics(table.columns)
    assert.equal(http, process.env.SLS_HTTP_FIELD)
    if (process.env.SLS_DURATION_FIELD) assert.equal(duration, process.env.SLS_DURATION_FIELD)
    const time = `__time__ >= ${begin} AND __time__ < ${end}`
    const plans = overviewPlans('sls', table, {}, 5).filter(p => p.title.startsWith('HTTP'))
    assert.equal(plans.length, 2)
    const execute = async plan => {
      const sql = plan.sql.replace(' WHERE ', ` WHERE ${time} AND `)
      const { model } = await tool('nl2sql_query', { sql, datasource: ds.id })
      assert.equal(model.truncated, false)
      return (await call('getResult', { resultId: model.resultId })).rows
    }
    const [[samples, ok, pct, errors]] = await execute(plans[0])
    const breakdown = await execute(plans[1])
    // Group directly by the source field. Recompute ratios in JS and check P95 bounds.
    const metrics = duration ? `, min("${duration}") AS lo, max("${duration}") AS hi, avg("${duration}") AS mean` : ''
    const query = `* | SELECT "${http}" AS code, count(*) AS n${metrics} FROM "${logstore}" WHERE "${http}" IS NOT NULL GROUP BY 1 LIMIT 1000`
    const client = new sdk.default({ ...keys, endpoint: host, protocol: 'HTTPS', regionId: host.split('.')[0].replace(/-intranet$/, ''), readTimeout: 15000, connectTimeout: 10000 })
    const { body } = await client.getLogsV2(database, logstore, new sdk.GetLogsV2Request({ from: begin, to: end, query, powerSql: false }))
      .catch(() => { throw new Error('SLS HTTP comparison failed') })
    assert.equal(body.meta.progress, 'Complete')
    assert.ok(body.data.length < 1000)
    const groups = body.data.filter(r => /^[1-5]\d\d$/.test(r.code))
    const sum = prefix => groups.filter(r => String(r.code).startsWith(prefix)).reduce((acc, r) => acc + Number(r.n), 0)
    assert.ok(samples > 0)
    assert.deepEqual([samples, ok, errors], [sum(''), sum('2'), sum('5')])
    assert.ok(Math.abs(pct - 100 * ok / samples) <= 0.005001)
    assert.equal(breakdown.length, Math.min(20, groups.length))
    for (const [code, n, mean, p95] of breakdown) {
      const group = groups.find(g => Number(g.code) === code)
      assert.equal(n, Number(group.n))
      if (duration && group.mean != null && group.mean !== 'null') {
        assert.ok(Math.abs(mean - Number(group.mean)) <= 0.005001)
        assert.ok(p95 >= Number(group.lo) && p95 <= Number(group.hi))
      }
    }
    console.log(`  HTTP · ${samples} valid · ${ok} 2xx (${pct}%) · ${errors} 5xx · ${breakdown.length} status groups`)
  })
} finally {
  await app.close()
}
summary()
