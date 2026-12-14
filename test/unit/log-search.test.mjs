import { test, assert, summary } from '../lib/assert.mjs'
import { boot } from '../lib/harness.mjs'
import { selectReplyResults } from '../../service/bots.js'

const app = await boot({ label: 'raw-logs' })
const { call, service, tool, exec } = app
try {
  const ds = await call('saveDatasource', { type: 'sls', name: 'test', host: 'cn-hongkong.log.aliyuncs.com', database: 'demo-prod', logstore: 'backend', accessKeyId: 'mock', accessKeySecret: 'mock' })
  const driver = await service.driver(service.requireDatasource(ds.id))
  const requests = []
  const original = [
    { __time__: '1700000003', content: '[ERROR] timeout orderId=123456 token=very-private', '__tag__:_pod_name_': 'api-1' },
    { __time__: '1700000002', content: '[ERROR] timeout orderId=654321 token=very-private', '__tag__:_pod_name_': 'api-2' },
    { __time__: '1700000001', content: '{"level":"INFO","message":"handled ERROR"}' },
    { __time__: '1700000000', log: '{"level":"ERRO","msg":"downstream failed"}' },
    { __time__: '1699999999', unlisted: 'never-return-this' },
  ]
  driver.client.getIndexWithOptions = async () => ({ body: { line: {}, keys: {} } })
  driver.client.getLogsV2WithOptions = async (project, store, req) => {
    requests.push({ project, store, req })
    return { body: { meta: { progress: 'Complete', hasSQL: false }, data: original.slice(0, req.line) } }
  }
  const args = { datasource: ds.id, project: 'other-project', logstore: 'web-logs', level: 'ERRO', keywords: 'timeout "order failed"', from: 1699999900, to: 1700000100, limit: 5 }
  driver.client.getHistogramsWithOptions = async (_p, _l, req) => ({ body: [
    { from: req.from, to: 1700000000, progress: 'Complete', count: 7 }, { from: 1700000000, to: req.to, progress: 'Complete', count: 13 },
  ] })
  await test('SQL schema remains honest, raw search finds content, filters INFO, and groups redacted templates', async () => {
    const schema = await tool('nl2sql_schema', { datasource: ds.id })
    assert.ok(schema.text.includes('nl2sql_logs'))
    const { model, display } = await tool('nl2sql_logs', args)
    assert.deepEqual(JSON.parse(JSON.stringify({ model, display })), { model, display })
    assert.equal(model.privacy, 'summary'); assert.equal(model.rows, undefined)
    assert.equal(model.matched, 20); assert.equal(model.scanned, 5); assert.equal(model.withContent, 4)
    assert.equal(model.sampleFirst, 1699999999); assert.equal(model.sampleLast, 1700000003)
    assert.deepEqual(model.bodyFields, ['content', 'log'])
    assert.equal(model.rowCount, 3); assert.equal(model.templates[0].count, 2)
    assert.equal(model.peakBuckets[0].count, 13)
    const { project, store, req } = requests.at(-1)
    assert.equal(project, args.project); assert.equal(store, args.logstore)
    assert.equal(req.query, '("ERROR" OR "ERRO" OR "ERR") AND "timeout" AND "order failed"')
    assert.equal(req.reverse, true); assert.equal(req.line, 5); assert.equal(req.from, args.from); assert.equal(req.to, args.to)
    const saved = await call('getResult', { resultId: model.resultId })
    assert.ok(saved.logSearch); assert.equal(saved.rows[0][3], 'api-1'); assert.match(saved.rows[0][2], /timeout/)
    assert.equal(saved.rows[2][2], 'downstream failed'); assert.equal(saved.rows[2][1], 'ERROR')
    assert.doesNotMatch(JSON.stringify({ model, display, saved }), /very-private|never-return-this|handled ERROR/)
    const [entry] = await call('listHistory', { sessionId: 's-test' })
    assert.equal(entry.logSearch, true); assert.equal(entry.sql, '')
    assert.deepEqual(selectReplyResults([saved]), [])
    assert.throws(() => service.chatSourceFromResult('s-test', model.resultId), /订阅/)
  })
  await test('single full-text count and table view retain the exact interval and a single value', async () => {
    const previous = driver.client.getLogsV2WithOptions
    let calls = 0
    driver.client.getLogsV2WithOptions = async () => {
      calls++
      return { body: { meta: { progress: 'Complete', hasSQL: true, keys: ['hits'], columnTypes: ['long'] }, data: [{ hits: '20' }] } }
    }
    try {
      const sql = `SELECT count(*) AS hits FROM "backend" WHERE __time__ >= 1699999900 AND __time__ < 1700000100 AND __line__ = 'ERROR'`
      const r = await tool('nl2sql_query', { datasource: ds.id, sql })
      assert.equal(r.display.scalar, 20)
      assert.deepEqual(r.model.summary, [{ name: 'hits', value: 20 }])
      assert.deepEqual(r.display.logExample, { from: args.from, to: args.to, keywords: 'ERROR', level: '' })
      const table = await tool('nl2sql_chart', { resultId: r.model.resultId, chart: { type: 'table' } })
      assert.deepEqual(table.model.summary, r.model.summary)
      assert.equal(calls, 1)
      const filtered = await tool('nl2sql_query', { datasource: ds.id, sql: sql + ` AND __source__ = 'other'` })
      assert.equal(filtered.display.logExample, undefined)
    } finally { driver.client.getLogsV2WithOptions = previous }
  })
  await test('histogram failure leaves the full count unknown and preserves bounded rows', async () => {
    driver.client.getHistogramsWithOptions = async () => { throw new Error('unavailable') }
    const r = await call('searchLogs', { datasourceId: ds.id, limit: 2, keywords: 'ERRO' })
    assert.equal(r.logSearch.matched, null); assert.equal(r.rows.length, 2); assert.equal(r.logSearch.level, 'ERROR')
    assert.equal(requests.at(-1).req.to - requests.at(-1).req.from, 3600)
    assert.equal(requests.at(-1).req.query, '("ERROR" OR "ERRO" OR "ERR")')
    const all = await call('searchLogs', { datasourceId: ds.id })
    assert.equal(requests.at(-1).req.query, '*'); assert.equal(all.rows.length, 5)
    assert.equal(all.rows[4][2], '')
    const any = await call('searchLogs', { datasourceId: ds.id, level: '', keywords: 'ERROR' })
    assert.equal(any.logSearch.level, '')
    assert.equal(requests.at(-1).req.query, '"ERROR"')
  })
  await test('privacy settings prevent samples or templates reaching restricted model output', async () => {
    const base = service.requireDatasource(ds.id)
    base.privacy = { resultToModel: 'none' }
    const hidden = await tool('nl2sql_logs', args)
    assert.equal(hidden.model.templates, undefined)
    assert.equal(hidden.model.rows, undefined)
    assert.doesNotMatch(JSON.stringify(hidden), /downstream failed|very-private/)
    base.privacy = { resultToModel: 'rows', modelRows: 1 }
    const limited = await tool('nl2sql_logs', args)
    assert.equal(limited.model.rows.length, 1)
    assert.doesNotMatch(JSON.stringify(limited), /very-private/)
    delete base.privacy
  })
  await test('page past the SLS 100-row cap, retry incomplete pages at the same offset', async () => {
    const pages = []
    driver.client.getLogsV2WithOptions = async (_p, _l, req) => {
      pages.push([req.offset, req.line])
      const progress = pages.length === 2 ? 'Incomplete' : 'Complete'
      return { body: { meta: { progress }, data: Array.from({ length: Math.min(100, req.line) }, (_, i) => ({ content: `ERROR event ${req.offset + i}` })) } }
    }
    const sample = await call('searchLogs', { datasourceId: ds.id, limit: 237 })
    assert.deepEqual(pages, [[0, 100], [100, 100], [100, 100], [200, 37]])
    assert.equal(sample.logSearch.scanned, 237)
    assert.equal(new Set(sample.rows.map(row => row[2])).size, 237)
  })
  await test('fail closed on invalid search, partial records and restricted data', async () => {
    const start = requests.length
    for (const params of [{ keywords: 'err | select *' }, { level: 'other' }, { limit: 501 }, { from: 100, to: 10 }]) {
      await assert.rejects(call('searchLogs', { datasourceId: ds.id, ...params }))
    }
    service.state.sessionActors = { viewer: { role: 'viewer', kind: 'lark', datasourceIds: [ds.id] }, analyst: { role: 'analyst', kind: 'lark', datasourceIds: [ds.id], rowRules: [{ column: 'tenant', values: ['a'] }] } }
    for (const sid of ['viewer', 'analyst']) await assert.rejects(tool('nl2sql_logs', { datasource: ds.id }, exec(sid)), /只读|行级/)
    await call('savePolicy', { id: ds.id, policy: { maskedColumns: ['*.content'] } })
    await assert.rejects(call('searchLogs', { datasourceId: ds.id }), /字段限制/)
    assert.equal(requests.length, start)
    await call('savePolicy', { id: ds.id, policy: null })
    driver.client.getLogsV2WithOptions = async () => ({ body: { meta: { progress: 'Incomplete' }, data: original } })
    await assert.rejects(call('searchLogs', { datasourceId: ds.id }), /不完整/)
  })
} finally { await app.close() }
summary('SLS log search')
