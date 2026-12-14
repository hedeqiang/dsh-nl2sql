import { createRequire } from 'node:module'
import { test, assert, summary } from '../lib/assert.mjs'
import { boot } from '../lib/harness.mjs'

// Desktop checks execute() before calling render() or presentationMeta().
// Plain Node CI can enforce the same JSON round-trip without a DSH install.
let isJsonValue
if (process.versions.electron && process.env.DSH_INSTALL_DIR) {
  const req = createRequire(import.meta.url)
  const path = req.resolve('@deepseek-ai/dsh-util-values', { paths: [process.env.DSH_INSTALL_DIR] })
  isJsonValue = req(path).isJsonValue
}
const check = value => {
  if (isJsonValue) assert.ok(isJsonValue(value), 'value is not lossless JSON')
  assert.deepEqual(value, JSON.parse(JSON.stringify(value)))
}
const app = await boot({ label: 'drill-output' })
try {
  const { service, call, tool, tools } = app
  const ds = await call('saveDatasource', { type: 'sls', name: 'demo', host: 'cn-hongkong.log.aliyuncs.com', database: 'demo-project', logstore: 'web-logs', accessKeyId: 'mock', accessKeySecret: 'mock' })
  const sql = 'SELECT __time__ AS day, count(*) AS n FROM "web-logs" GROUP BY 1'
  const driver = await service.driver(service.requireDatasource(ds.id))
  const reply = (keys, columnTypes, data) => ({ body: { meta: { progress: 'Complete', hasSQL: true, keys, columnTypes }, data } })
  driver.client.getLogsV2WithOptions = async () => reply(['day', 'n'], ['long', 'long'], [{ day: '1', n: '3' }, { day: '2', n: '2' }])
  const result = await tool('nl2sql_query', { sql, chart: { type: 'line', x: 'day', y: ['n'] } })
  const drill = async args => {
    const input = { resultId: result.model.resultId, ...args }
    const value = await tool('nl2sql_drill', input)
    check(value)
    const output = tools.get('nl2sql_drill').output
    check(output.presentationMeta(input, value))
    assert.deepEqual(JSON.parse(output.render(input, value)[0].text), value.model)
    return value
  }
  await test('drill why: falling total, unchanged group and unsupported SLS dimension', async () => {
    driver.client.getLogsV2WithOptions = async (_project, _store, req) => {
      if (req.query.includes('__path__')) throw Object.assign(new Error('unsupported'), { code: 'InvalidQuery' })
      return reply(['region', 'period', 'n'], ['varchar', 'varchar', 'long'], [
        { region: 'a', period: 'baseline', n: 2 }, { region: 'a', period: 'current', n: 1 },
        { region: 'b', period: 'baseline', n: 1 }, { region: 'b', period: 'current', n: 1 },
      ])
    }
    const { why, model } = await drill({ mode: 'why', dimensions: ['region', '__tag__:__path__'] })
    assert.equal(why.dimensions[0].attribution.total.delta, -1)
    assert.equal(model.dimensions[0].top[1].share, 0)
    assert.ok(model.dimensions[1].error)
  })
  for (const mode of ['breakdown', 'detail']) await test(`drill ${mode}: null label on min/max and tiny negative change`, async () => {
    driver.client.getLogsV2WithOptions = async () => reply(['region', 'n'], ['varchar', 'double'], [{ region: null, n: -0.000001 }])
    const { model, display } = await drill({ mode, xValue: '1', dimension: 'region' })
    assert.equal(model.summary[1].min, -0.000001)
    assert.equal(model.summary[1].sum, 0)
    assert.equal(model.rows, undefined)
    assert.equal(model.resultId, display.resultId)
    assert.equal((await call('getResult', { resultId: model.resultId })).rows[0][0], null)
  })
} finally { await app.close() }
summary('drill output')
