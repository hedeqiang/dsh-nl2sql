import { test, assert, summary } from '../lib/assert.mjs'
import { admitSql } from '../../sql-guard.js'
import { checkScopeSql } from '../../service/scope-sql.js'

const mysql = { type: 'mysql', database: 'default_db', queryScope: { database: 'finance' } }
const pg = { type: 'postgres', database: 'finance', schemas: 'public, sales', queryScope: { database: 'books', schema: 'sales' } }
const es = { type: 'elasticsearch', database: '*', queryScope: { indices: ['app-*', 'daily.usage'] } }
const sqlite = { type: 'sqlite', queryScope: { table: 'Order Details' } }
const check = (ds, sql) => checkScopeSql(ds, admitSql(sql, { dialect: ds.type }).sql)
const allow = (ds, ...statements) => statements.forEach(sql => assert.doesNotThrow(() => check(ds, sql), sql))
const deny = (ds, ...statements) => statements.forEach(sql => assert.throws(() => check(ds, sql), { code: 'nl2sql/access-denied' }, sql))

await test('MySQL checks relation names, not aliases, expressions or quoted literals', () => {
  allow(mysql, 'SELECT id FROM sales', 'SELECT `other`.`n` FROM `finance` . `orders` AS `other` ORDER BY `other`.`n` DESC',
    'SELECT a.x, b.y FROM finance.sales a JOIN finance.people b ON a.id=b.id, finance.region c WHERE a.id IN (1, 2)',
    "SELECT EXTRACT(day FROM a.d), TRIM('x' FROM a.label), 'FROM wrong.db' FROM finance.orders a /* JOIN wrong.db */",
    'WITH c AS (SELECT * FROM `finance`.`a.b`) SELECT c.key FROM c', 'SELECT count(*) FROM `a.b`',
    'SELECT 1 # FROM other.orders\n', 'SELECT x FROM finance.订单')
  deny(mysql, 'SELECT * FROM default_db.orders', 'SELECT * FROM `other` /* x */ . `logs`',
    'SELECT * FROM finance.orders t STRAIGHT_JOIN elsewhere.orders u USING (id)',
    'SELECT * FROM (finance.sales AS s INNER JOIN external.data AS t ON s.n=t.n)',
    'SELECT * FROM finance.orders WHERE EXISTS (SELECT 1 FROM other_db.info)',
    'SELECT * FROM finance.orders a JOIN b ON a.n=b.n, (SELECT 1) c, other_db.people d',
    'WITH a AS (SELECT * FROM foreign_db.orders) SELECT * FROM a', 'SELECT * FROM a UNION SELECT * FROM other_db.b')
  assert.throws(() => check(mysql, 'SELECT 1--1, TABLE_NAME FROM information_schema.tables'), /不允许查询系统目录/)
})

await test('metadata commands and EXPLAIN respect MySQL database bounds', () => {
  allow(mysql, 'SHOW TABLES', 'SHOW TABLE STATUS FROM finance', 'SHOW FULL COLUMNS FROM `finance`.orders',
    'SHOW KEYS IN orders FROM finance', 'EXPLAIN FORMAT=JSON SELECT * FROM finance.sales', 'DESC finance.orders')
  deny(mysql, 'SHOW TABLES IN `other`', 'SHOW FULL TABLES FROM other', 'SHOW COLUMNS FROM other.orders',
    'SHOW INDEX FROM orders IN other', 'DESC foreign_db.orders', 'EXPLAIN other.people', 'EXPLAIN SELECT * FROM other.people')
  deny({ database: 'app' }, 'SELECT * FROM other.t')
})

await test('PostgreSQL narrows configured schemas and handles ONLY, TABLE, LATERAL, comments and case folding', () => {
  const defaults = { type: 'postgres', database: 'books', schemas: 'public, sales' }
  allow(defaults, 'SELECT * FROM public.data', 'SELECT * FROM sales.data', 'SELECT * FROM books.sales.data')
  deny(defaults, 'SELECT * FROM archive.data', 'TABLE other.public.data')
  allow(pg, 'SELECT employee.name FROM SALES.team employee', 'TABLE ONLY "sales"."Fact.Table"',
    'SELECT s.k FROM ONLY (books.sales.events) s', 'SELECT * FROM sales.x JOIN LATERAL (SELECT t.a FROM sales.y t) sub ON true',
    'SELECT $$FROM other.x$$ AS "from", substring(x.v FROM x.n) FROM sales.t x WHERE x.k IS DISTINCT FROM x.a',
    'WITH q AS (SELECT * FROM sales.a) SELECT t.n FROM q t WHERE EXISTS (TABLE sales.b)',
    'SELECT 1 /* a /* FROM wrong.x */ b */ FROM "sales"."n""x"')
  deny(pg, 'SELECT * FROM public.x', 'SELECT * FROM finance.sales.y', 'SELECT * FROM "Sales".data',
    'WITH t AS (TABLE ONLY public.x) SELECT * FROM t', 'TABLE public.data', 'EXPLAIN TABLE public.data',
    'SELECT * FROM sales.x LEFT JOIN ONLY (public.x) p ON true',
    'SELECT * FROM sales.a CROSS JOIN LATERAL (TABLE public.x) t',
    'SELECT * FROM (sales.a JOIN public.b ON true)', 'SELECT * FROM sales.a, (SELECT 1 FROM public.a) t')
  allow({ ...pg, queryScope: { database: 'finance', schema: 'Sales Dept' } }, 'SELECT * FROM "Sales Dept".orders')
})

await test('SQLite allows only the selected physical table and locally visible CTE aliases', () => {
  allow(sqlite, 'SELECT a.amount FROM main.[Order Details] AS a', 'SELECT * FROM "order details"',
    'WITH "top"(n) AS NOT MATERIALIZED (SELECT id FROM [Order Details]), totals AS (SELECT sum(n) FROM "top") SELECT * FROM totals',
    'WITH RECURSIVE x(n) AS (VALUES(1) UNION ALL SELECT n+1 FROM x WHERE n<3) SELECT n FROM x',
    'SELECT * FROM ("Order Details" a JOIN main.`Order Details` b ON a.id=b.id)')
  deny(sqlite, 'SELECT * FROM users', "SELECT * FROM 'other'", 'SELECT * FROM temp.[Order Details]',
    'WITH x AS (SELECT * FROM users) SELECT * FROM x', 'WITH x AS (SELECT 1) SELECT * FROM main.x',
    'SELECT * FROM (WITH x AS (SELECT 1) SELECT * FROM x) v JOIN x ON true',
    'SELECT * FROM (users u JOIN [Order Details] d ON u.id=d.id)', 'SELECT * FROM [Order Details], [users]')
  allow({ type: 'sqlite' }, 'SELECT * FROM users')
})

await test('Elasticsearch scopes whole index names, exact multi-index expressions and concrete pattern members', () => {
  allow(es, 'SELECT level FROM "app-2026.12"', 'SELECT * FROM app-logs', 'SELECT COUNT(*) FROM "app-*"',
    'SELECT * FROM "app-*,daily.usage"', 'SELECT * FROM daily.usage', 'DESCRIBE "daily.usage"', 'SHOW COLUMNS IN "app-logs"')
  deny(es, 'SELECT * FROM "logs-*"', 'SELECT * FROM "app-*,other"', 'SELECT * FROM "app-other*"',
    'SELECT * FROM "app-x:other"', 'SELECT * FROM "app-x,other"', 'SELect * FROM app-logs, other',
    'DESCRIBE "other"', 'SHOW COLUMNS FROM "other"', 'SELECT * FROM "*"')
  allow({ type: 'elasticsearch', database: 'app-*' }, 'SELECT count(*) FROM "app-logs"')
  deny({ type: 'elasticsearch', database: '*' }, 'SELECT * FROM ".security"', 'SELECT * FROM "_all"', 'SELECT * FROM "remote:logs"')
  deny({ ...es, queryScope: { indices: ['tenant.2026-*'] } }, 'SELECT * FROM "tenantX2026-01"')
})

await test('SLS remains guarded by its own driver', () => {
  assert.equal(checkScopeSql({ type: 'sls', database: 'project' }, 'SELECT count(*) FROM "logs"'), undefined)
})
summary('query scope SQL')
