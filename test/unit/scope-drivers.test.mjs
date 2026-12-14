// Driver contracts with no database or cluster required. The driver implementations
// are real; only their transport boundaries are replaced.
import { test, assert, summary } from '../lib/assert.mjs'
import { createDriver, DriverError } from '../../drivers.js'

const options = { timeoutMs: 7000, maxRows: 50 }
const open = (type, conf = {}) => createDriver({ type, host: 'localhost', database: 'demo', ...conf })

await test('MySQL database discovery uses account-visible schemata in a read-only transaction', async () => {
  const d = await open('mysql', { database: '' })
  const events = []
  d.pool.getConnection = async () => ({
    query: async q => {
      events.push(q)
      if (q.sql) return [[['orders'], ['reporting']], [{ name: 'name' }]]
    }, release: () => events.push('release'),
  })
  try {
    assert.deepEqual(await d.listResources('databases'), ['orders', 'reporting'])
    assert.match(events[1].sql, /information_schema\.SCHEMATA/)
    for (const system of ['information_schema', 'performance_schema', 'mysql', 'sys']) assert.ok(events[1].sql.includes(`'${system}'`))
    assert.deepEqual(events.filter(x => typeof x === 'string'), ['START TRANSACTION READ ONLY', 'ROLLBACK', 'release'])
    await assert.rejects(d.listResources('schemas'), DriverError)
  } finally { await d.close() }
})

function pgTransport(d) {
  const events = []
  d.pool.connect = async () => ({
    query: async q => {
      events.push(q)
      if (q.text?.includes('pg_database')) return { rows: [{ name: 'finance' }] }
      if (q.text?.includes('pg_namespace')) return { rows: [{ name: 'app' }] }
      return { rows: [], fields: [] }
    }, release: broken => events.push({ released: true, broken }),
  })
  return events
}

await test('PostgreSQL discovery checks CONNECT and USAGE and skips templates and system schemas', async () => {
  const d = await open('postgres')
  try {
    const events = pgTransport(d)
    assert.deepEqual(await d.listResources('databases'), ['finance'])
    assert.deepEqual(await d.listResources('schemas'), ['app'])
    const statements = events.filter(e => e.text)
    assert.equal(statements.length, 2, 'an unscoped connection keeps its existing search_path')
    assert.match(statements[0].text, /datallowconn AND NOT datistemplate/)
    assert.match(statements[0].text, /has_database_privilege\(oid, 'CONNECT'\)/)
    assert.match(statements[1].text, /!~ '\^pg_'.*information_schema/)
    assert.match(statements[1].text, /has_schema_privilege\(oid, 'USAGE'\)/)
    await assert.rejects(d.listResources('aliases'), DriverError)
  } finally { await d.close() }
})

await test('PostgreSQL identifier quoting and LOCAL search_path apply to SHOW, cursor, explain and sampling', async () => {
  const schema = 'North "A"'
  const d = await open('postgres', { schemas: 'old', queryScope: { database: 'demo', schema } })
  try {
    const events = pgTransport(d)
    assert.deepEqual(d.schemas, [schema])
    assert.deepEqual(d.schemaFilter('n.nspname').params, [[schema]])
    await d.query('SHOW search_path', options)
    await d.query('SELECT * FROM orders', options)
    await d.explain('SELECT * FROM orders', options)
    await d.sampleColumn('orders', 'status')
    const local = events.filter(q => q.text?.includes('set_config'))
    assert.equal(local.length, 4)
    for (const q of local) {
      assert.equal(q.text, "SELECT pg_catalog.set_config('search_path', $1, true)")
      assert.equal(q.queryMode, 'extended')
      assert.deepEqual(q.values, ['"North ""A""", pg_temp'])
    }
    assert.equal(events.filter(q => q === 'ROLLBACK').length, 4)
    assert.equal(events.filter(q => q.released && !q.broken).length, 4)
    const declare = events.findIndex(q => q.text?.startsWith('DECLARE'))
    assert.ok(events[declare - 1].text.includes('set_config'))
    assert.ok(events[declare + 1].text.includes('FETCH FORWARD 51'))
  } finally { await d.close() }
})

await test('legacy PostgreSQL schema list applies in order; failed setup rolls back before release', async () => {
  const d = await open('postgres', { schemas: 'reports, app' })
  const events = []
  d.pool.connect = async () => ({
    query: async q => {
      events.push(q)
      if (q.text?.includes('set_config')) throw new Error('bad scope')
    }, release: () => events.push('release'),
  })
  try {
    await assert.rejects(d.query('SELECT * FROM orders', options), /bad scope/)
    assert.deepEqual(events[2].values, ['"reports", "app", pg_temp'])
    assert.deepEqual(events.slice(-2), ['ROLLBACK', 'release'])
    assert.ok(!events.some(q => q.text?.startsWith('DECLARE')))
  } finally { await d.close() }
})

const mappings = {
  'logs-01': { mappings: { properties: { '@timestamp': { type: 'date' }, level: { type: 'keyword' }, details: { properties: { cost: { type: 'double' } } } } } },
  'logs-02': { mappings: { properties: { '@timestamp': { type: 'date' }, level: { type: 'integer' }, other: { type: 'text' } } } },
}
const aliases = {
  'logs-01': { aliases: { recent: {}, private_alias: { is_hidden: true } } }, 'logs-02': { aliases: { recent: {}, audit: {} } },
  '.internal': { aliases: { hidden: {}, audit: {} } }, 'other': { aliases: {} },
}
async function esDriver(indices, extra = {}) {
  const d = await open('elasticsearch', { database: 'legacy', queryScope: { indices, ...extra } })
  const requests = []
  d.request = async (method, path, body) => {
    requests.push({ method, path, body })
    if (path === '/') return { version: { number: '7.7.1' } }
    if (path === '/_alias?expand_wildcards=open') return aliases
    if (path.startsWith('/_cat/indices')) return Object.keys(mappings).map(index => ({ index, 'docs.count': '12', status: 'open' }))
    if (path.endsWith('/_mapping')) return mappings
    if (path === '/_sql?format=json') return body.cursor ? { rows: [[2]] } : { columns: [{ name: 'n', type: 'long' }], rows: [[1]], cursor: 'page2' }
    if (path === '/_sql/translate' || path.endsWith('/_search')) return {}
    throw new Error(`unexpected request: ${method} ${path}`)
  }
  return { d, requests }
}

await test('ES 7.7 discovery includes indices without aliases and excludes hidden/system targets', async () => {
  const { d, requests } = await esDriver(['logs-*'])
  assert.deepEqual(await d.listResources('indices'), ['logs-01', 'logs-02', 'other'])
  assert.deepEqual(await d.listResources('aliases'), ['recent'])
  assert.ok(requests.every(r => r.method === 'GET'))
  await assert.rejects(d.listResources('schemas'), DriverError)
})

await test('ES aliases retain their backing-index metadata without offering direct access to concrete tables', async () => {
  const { d, requests } = await esDriver(['recent'])
  const raw = await d.introspect(5000)
  assert.ok(requests.some(r => r.path === '/recent/_mapping'))
  assert.deepEqual(raw.tables.map(t => t.name), ['recent'])
  assert.equal(raw.tables[0].type, 'VIEW')
  assert.deepEqual(raw.tables[0].indices, ['logs-01', 'logs-02'])
  assert.ok(raw.columns.every(c => c.table === 'recent'))
  assert.equal(raw.columns.find(c => c.name === 'level').columnType, 'conflict')
  assert.deepEqual(raw.columns.map(c => c.name).sort(), ['@timestamp', 'details.cost', 'level', 'other'])
})

await test('ES multi-target and pattern metadata match the quoted single SQL source; default * stays concrete', async () => {
  for (const indices of [['logs-*'], ['logs-01', 'logs-02'], ['*']]) {
    const { d } = await esDriver(indices)
    const raw = await d.introspect(5000)
    assert.deepEqual(raw.tables.filter(t => t.type === 'TABLE').map(t => t.name), ['logs-01', 'logs-02'])
    if (indices[0] === '*') assert.equal(raw.tables.length, 2)
    else {
      const table = raw.tables.find(t => t.type === 'VIEW')
      assert.equal(table.name, indices.join(','))
      assert.deepEqual(table.indices, ['logs-01', 'logs-02'])
      assert.equal(d.previewSql(table.name, 5), `SELECT * FROM "${table.name}" LIMIT 5`)
    }
  }
})

await test('ES mixed alias and concrete target use one metadata lookup without exposing the other backing table', async () => {
  const { d, requests } = await esDriver(['recent', 'logs-02'])
  const request = d.request
  d.request = (method, path) => path === '/recent,logs-02/_alias' ? aliases : request(method, path)
  const raw = await d.introspect(5000)
  assert.equal(requests.filter(r => r.path.endsWith('/_mapping')).length, 1)
  assert.deepEqual(raw.tables.filter(t => t.type === 'TABLE').map(t => t.name), ['logs-02'])
  assert.deepEqual(raw.tables.find(t => t.name === 'recent').indices, ['logs-01', 'logs-02'])
  assert.deepEqual(raw.tables.find(t => t.name === 'recent,logs-02').indices, ['logs-01', 'logs-02'])
})

await test('ES applies the same relative time filter to initial SQL, translate and samples, never to continuation cursors', async () => {
  const { d, requests } = await esDriver(['logs-01', 'logs-02'], { timeField: '@timestamp', lookbackMinutes: 15 })
  const sql = 'SELECT COUNT(*) AS n FROM "logs-01,logs-02"'
  assert.deepEqual((await d.query(sql, options)).rows, [[1], [2]])
  await d.explain(sql, options)
  await d.sampleColumn('logs-01,logs-02', 'level')
  const expected = { range: { '@timestamp': { gte: 'now-15m', lt: 'now' } } }
  assert.deepEqual(requests[0].body.filter, expected)
  assert.deepEqual(requests[1].body, { cursor: 'page2' })
  assert.deepEqual(requests[2].body.filter, expected)
  assert.equal(requests[3].path, '/logs-01,logs-02/_search')
  assert.deepEqual(requests[3].body.query, expected)
  const { d: invalid } = await esDriver(['logs-*'], { lookbackMinutes: 30 })
  await assert.rejects(invalid.query(sql, options), DriverError)
})

summary('scope drivers')
