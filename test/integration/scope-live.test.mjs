// End-to-end through the actual RPC, agent tools, read-only drivers and local fixtures.
import { test, skip, assert, summary } from '../lib/assert.mjs'
import { boot } from '../lib/harness.mjs'
import { MYSQL, PG, mysqlUnavailable, pgUnavailable, createPgFixture } from '../lib/env.mjs'

const app = await boot({ label: 'scope-live' })
const { call, tool, exec } = app
try {
  await test('MySQL connection without a default: browse, bind and run in the chosen database', async () => {
    const down = await mysqlUnavailable()
    if (down) return skip(down)
    const ds = await call('saveDatasource', { type: 'mysql', name: 'regional', ...MYSQL, database: '' })
    const list = await tool('nl2sql_scope', { action: 'list', datasource: ds.id, kind: 'databases' }, exec('one'))
    assert.ok(list.databases.includes(MYSQL.database))
    const queryScope = { database: MYSQL.database }
    await call('setQueryScope', { sessionId: 'one', datasourceId: ds.id, queryScope })
    const result = await tool('nl2sql_query', { sql: 'SELECT DATABASE() AS db' }, exec('one'))
    assert.equal((await call('getResult', { resultId: result.display.resultId })).rows[0][0], MYSQL.database)
    await assert.rejects(call('runQuery', { sessionId: 'other', datasourceId: ds.id, sql: 'SELECT 1' }), /数据库/)
    assert.equal((await call('listDatasources'))[0].database, '')
  })
  await test('PostgreSQL: two sessions query distinct schemas with the same unqualified table name', async () => {
    const down = await pgUnavailable()
    if (down) return skip(down)
    const a = await createPgFixture()
    let b
    try {
      b = await createPgFixture()
      const ds = await call('saveDatasource', { type: 'postgres', name: 'postgres', ...PG, database: '' })
      const schemas = await call('discoverResources', { datasourceId: ds.id, kind: 'schemas', database: PG.database })
      assert.ok(schemas.includes(a.schema) && schemas.includes(b.schema))
      const scopes = [a, b].map(({ schema }) => ({ database: PG.database, schema }))
      const sql = 'SELECT current_schema() AS selected_schema, COUNT(*) AS n FROM orders'
      const run = async (queryScope, i) => {
        const sessionId = `pg-${i}`
        await tool('nl2sql_scope', { action: 'use', datasource: ds.id, queryScope }, exec(sessionId))
        const r = await call('runQuery', { sql, sessionId, useCache: true })
        assert.equal(r.rows[0][0], queryScope.schema)
        assert.equal(Number(r.rows[0][1]), 600)
        assert.deepEqual(r.queryScope, queryScope)
        return r
      }
      await Promise.all(scopes.map(run))
      await assert.rejects(call('runQuery', { sessionId: 'pg-0', sql: `SELECT * FROM ${b.schema}.orders` }), /范围/)
      const result = await tool('nl2sql_reconcile', { left: { sql, queryScope: scopes[0] }, right: { sql, queryScope: scopes[1] }, keys: [{ left: 'n' }] }, exec('pg-0'))
      assert.deepEqual(result.model.left.queryScope, scopes[0])
      assert.deepEqual(result.model.right.queryScope, scopes[1])
      assert.deepEqual((await call('sessionInfo', { sessionId: 'pg-0' })).queryScope, scopes[0])
    } finally { await b?.drop(); await a.drop() }
  })
} finally { await app.close() }
summary('live query scopes')
