import { readFileSync } from 'node:fs'
import { test, assert, summary } from '../lib/assert.mjs'

// Run the same pure selection and ECharts option builders the client bundles.
const source = file => readFileSync(new URL(`../../client-src/${file}.js`, import.meta.url), 'utf8')
const { workspacePlot, workspaceFields, buildOption } = new Function('getComputedStyle', `
  ${source('pages/result-charts')}
  ${source('core/charts')}
  return { workspacePlot, workspaceFields, buildOption }
`)(() => ({ getPropertyValue: () => '' }))
const data = (columns, rows) => ({ columns: Object.entries(columns).map(([name, kind]) => ({ name, kind })), rows })
const plot = (r, choice = {}) => workspacePlot(r, workspaceFields(r), choice)
const option = p => buildOption(p.data, p.chart, { clientWidth: 800 })

await test('two days compare as bars, longer trends use lines, multiple axes are identified', () => {
  const r = data({ day: 'time', n: 'number', amount_u: 'number' }, [['2026-01-02', 3, 500], ['2026-01-01', 2, 400]])
  r.chart = { type: 'line', x: 'day', y: ['n', 'amount_u'] }
  const bars = option(plot(r))
  assert.equal(bars.series[0].type, 'bar')
  assert.deepEqual(bars.xAxis.data, ['2026-01-01', '2026-01-02'])
  assert.deepEqual(bars.yAxis.map(a => a.name), ['amount_u', 'n'])
  assert.deepEqual(bars.series[0].data, [2, 3])
  assert.equal(r.rows[0][1], 3)
  assert.equal(option(plot(r, { type: 'line', y: 'amount_u' })).series[0].showSymbol, true)
  r.rows.push(['2026-01-03', 4, 600])
  assert.equal(plot(r).type, 'line')
  const sls = data({ __time__: 'number', n: 'number' }, [[1700000000, 2], [1700000060, 4]])
  assert.equal(plot(sls).x, '__time__')
  assert.match(plot(sls).data.rows[0][0], /UTC$/)
  assert.equal(sls.rows[0][0], 1700000000)
  assert.ok(!plot(r).types.includes('pie'))
})

await test('choose appropriate types from actual category count, label lengths and signs', () => {
  const r = data({ token: 'text', n: 'number' }, [['ABC', 2], ['XYZ', 1]])
  assert.equal(plot(r).type, 'pie')
  assert.equal(option(plot(r)).series[0].data[1].value, 1)
  r.rows[1][1] = -1
  assert.ok(!plot(r).types.includes('pie'))
  r.rows[0][0] = 'a long category label'
  assert.equal(option(plot(r)).yAxis.type, 'category')
  r.rows = Array.from({ length: 20 }, (_, i) => ['a' + i, i])
  assert.equal(plot(r).type, 'barh')
  assert.ok(!plot(r).types.includes('pie'))
  assert.ok(option(plot(r)).dataZoom)
})

await test('duplicate labels split into distinct groups or require explicit aggregation', () => {
  const r = data({ day: 'time', token: 'text', amount: 'number' }, [['2026-01-01', 'A', 2], ['2026-01-01', 'B', 4], ['2026-01-02', 'B', 10]])
  const stack = option(plot(r, { type: 'stacked' }))
  assert.deepEqual(stack.series.map(s => s.data), [[2, null], [4, 10]])
  assert.equal(stack.series[0].stack, 'total')
  assert.equal(plot(r, { x: 'token' }).chart.series, 'day')
  r.rows.push(['2026-01-02', 'B', 20])
  assert.ok(plot(r).aggregate)
  assert.deepEqual(option(plot(r, { reduce: 'sum' })).series[0].data, [6, 30])
  assert.deepEqual(option(plot(r, { reduce: 'avg' })).series[0].data, [3, 15])
})

await test('skip private identifiers, nulls and unsafe integers; support single rows and paired values', () => {
  const r = data({ id: 'number', n: 'number', cost: 'number' }, [[1, 2, 30], [2, 4, 50]])
  assert.equal(plot(r).type, 'scatter')
  assert.deepEqual(option(plot(r)).series[0].data, [[2, 30], [4, 50]])
  r.rows.pop()
  assert.deepEqual(plot(r).chart, { type: 'kpi', y: ['n', 'cost'] })
  r.columns[1].masked = true
  r.rows[0][2] = '12345678901234567890'
  assert.equal(plot(r), null)
  assert.equal(plot(data({ day: 'time', n: 'number' }, [['2026-01-01', null]])), null)
})
await test('complete SLS count trend inserts empty minutes without changing raw data', () => {
  const r = data({ minute_local: 'time', events: 'number' }, [['2026-12-14 19:01', 1]])
  r.minuteSeries = { minutes: 3, timeline: [['2026-12-14 19:00', 0], ...r.rows, ['2026-12-14 19:02', 0]] }
  assert.deepEqual(option(plot(r)).series[0].data, [0, 1, 0])
  assert.equal(r.rows.length, 1)
  const interval = new Function(`${source('pages/log-search')};return logInterval`)()
  assert.match(interval(1797246000, 1797246900, 'UTC'), /11:00:00 – 11:15:00 UTC/)
  assert.match(interval(1797246000, 1797246900, 'Asia/Shanghai'), /19:00:00 – 19:15:00 Asia\/Shanghai/)
})
summary('workspace charts')
