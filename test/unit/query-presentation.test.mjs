import { assert, test, summary } from '../lib/assert.mjs'
import { suggestChart } from '../../service/shared.js'
import { slsMinuteSeries } from '../../service/sls-minutes.js'
import { boot } from '../lib/harness.mjs'

const sql = `SELECT date_format(from_unixtime(__time__, 'Asia/Shanghai'), '%Y-%m-%d %H:%i') AS minute_local, count(*) AS events FROM "ledger-api-pro" WHERE __time__ >= 1797246000 AND __time__ < 1797246900 GROUP BY 1 ORDER BY 1`
const cols = [{ name: 'minute_local', kind: 'time' }, { name: 'events', kind: 'number' }]
const rows = [0,1,2,3,4,5,6,7,8,13,14].map(i => [`2026-12-14 19:${String(i).padStart(2,'0')}`, i === 13 ? 2 : 1])
await test('six measures and one timed row keep all columns, small numeric totals use KPI', () => {
  const fields = ['total','tokens','both','deposit','withdraw','closed'].map(name => ({ name, kind: 'number' }))
  assert.equal(suggestChart(fields, [[154,112,137,17,0,0]]).type, 'table')
  assert.equal(suggestChart(cols, [rows[0]]).type, 'table')
  assert.deepEqual(suggestChart(fields.slice(0,2), [[154,112]]), { type: 'kpi', y: ['total','tokens'] })
})
await test('minute counts: fill only explicit, complete, unambiguous windows', () => {
  const series = slsMinuteSeries(sql, rows, cols)
  assert.equal(series.minutes, 15); assert.equal(series.emptyMinutes, 4); assert.equal(series.perMinute, 0.8)
  assert.equal(series.timeline.length, 15); assert.equal(rows.length, 11)
  assert.deepEqual(series.timeline[10], ['2026-12-14 19:10',0])
  assert.equal(slsMinuteSeries(sql, [], cols).emptyMinutes, 15)
  for (const q of [sql+' LIMIT 5',sql.replace('count(*)','avg(duration)'),sql.replace('1797246000','1797246001'),sql.replace('GROUP BY 1','GROUP BY 1 HAVING count(*) > 1'),sql.replace('Asia/Shanghai','UTC')]) assert.equal(slsMinuteSeries(q, rows, cols), undefined)
  assert.equal(slsMinuteSeries(sql, rows, [cols[0], {...cols[1],masked:true}]), undefined)
})
const app = await boot({label:'query-presentation'})
try {
  await test('SLS agent summary uses full interval, stored rows untouched, privacy none respected', async () => {
    const ds = await app.call('saveDatasource', { name:'logs',type:'sls',host:'cn-hongkong.log.aliyuncs.com',database:'example-project',logstore:'ledger-api-pro',accessKeyId:'mock',accessKeySecret:'mock' })
    const driver = await app.service.driver(app.service.requireDatasource(ds.id))
    driver.client.getLogsV2WithOptions = async () => ({body:{meta:{hasSQL:true,progress:'Complete',keys:['minute_local','events'],columnTypes:['varchar','long']},data:rows.map(([minute_local,events])=>({minute_local,events:String(events)}))}})
    const {model}=await app.tool('nl2sql_query',{datasource:ds.id,sql})
    assert.equal(model.minuteCounts.emptyMinutes,4); assert.equal(model.summary[1].avg,0.8); assert.equal(model.summary[1].maxAt,'2026-12-14 19:13')
    assert.equal(model.minuteCounts.timeline,undefined)
    assert.deepEqual((await app.call('getResult',{resultId:model.resultId})).rows,rows)
    app.service.requireDatasource(ds.id).privacy={resultToModel:'none'}
    const hidden=await app.tool('nl2sql_chart',{resultId:model.resultId,chart:{type:'table'}})
    assert.equal(hidden.model.minuteCounts,undefined);assert.equal(hidden.model.summary,undefined)
  })
} finally {await app.close()}
summary('query presentation')
