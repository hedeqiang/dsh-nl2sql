import { lexSql } from '../sql-guard.js'
import { UserError } from './shared.js'

// Keep lexical rules identical to admission. In particular a quoted identifier
// containing a dot is a single name, and keywords inside literals are inert.
function tokensOf(sql, dialect) {
  const tokens = []
  const opens = []
  const { segments, unterminated, executableComment } = lexSql(sql, { dialect })
  if (unterminated || executableComment) deny()
  const words = dialect === 'elasticsearch' ? /[\p{L}\p{M}\p{N}_$@*?:.\-]+|\S/gu : /[\p{L}\p{M}\p{N}_$]+|\S/gu
  for (const { kind, text } of segments) {
    if (kind === 'comment') continue
    if (kind === 'ident' || (kind === 'string' && dialect === 'sqlite')) {
      const name = text[0] === '[' ? text.slice(1, -1) : text.slice(1, -1).replaceAll(text[0].repeat(2), text[0])
      tokens.push({ name })
    } else if (kind === 'string') tokens.push({ literal: true })
    else for (const [part] of text.matchAll(words)) {
      if (part === '(') opens.push(tokens.length)
      if (part === ')') {
        const start = opens.pop()
        if (start == null) deny()
        tokens[start].end = tokens.length
      }
      if (/^[\p{L}\p{M}\p{N}_$]/u.test(part) || (dialect === 'elasticsearch' && /^[*.@]/.test(part))) {
        tokens.push({ word: part.toUpperCase(), name: dialect === 'postgres' ? part.toLowerCase() : part })
      } else tokens.push({ word: part })
    }
  }
  if (opens.length) deny()
  return tokens
}

function deny(reason = '无法确认表名，请使用明确的表名或索引名') {
  throw new UserError('nl2sql/access-denied', `查询超出当前范围：${reason}`)
}

function checkIndex(name, indices) {
  // Quoted comma lists are one ES SQL source. Accept the exact configured
  // composite, or a single selected name or concrete member of its pattern.
  const targets = name === indices.join(',') ? indices : [name]
  for (const target of targets) {
    if (!target || /^[._+\-]/.test(target) || /[\s,:/\\]/.test(target)) deny('不允许查询系统索引、远程集群或未选择的索引')
    if (indices.includes(target)) continue
    const matches = !/[*?]/.test(target) && indices.some(pattern => {
      const escaped = pattern.replace(/[.+^${}()|[\]\\]/g, '\\$&').replaceAll('*', '.*').replaceAll('?', '.')
      return new RegExp(`^${escaped}$`, 'u').test(target)
    })
    if (!matches) deny(`索引 ${target} 不在当前选择中`)
  }
}

// Only SQLite limits individual tables. A WITH alias is legal only within its
// own statement and never excuses a qualified reference to a physical table.
function sqliteCtes(tokens, start) {
  const names = new Set()
  let i = start + (tokens[start + 1]?.word === 'RECURSIVE' ? 2 : 1)
  while (tokens[i]?.name) {
    const name = tokens[i++].name
    if (tokens[i]?.word === '(') i = tokens[i].end + 1
    if (tokens[i++]?.word !== 'AS') break
    if (tokens[i]?.word === 'NOT') i++
    if (tokens[i]?.word === 'MATERIALIZED') i++
    if (tokens[i]?.word !== '(') break
    names.add(name.toLowerCase())
    i = tokens[i].end + 1
    if (tokens[i++]?.word !== ',') break
  }
  return names
}

const endFrom = new Set(['WHERE', 'GROUP', 'HAVING', 'ORDER', 'LIMIT', 'OFFSET', 'FETCH', 'WINDOW', 'UNION', 'EXCEPT', 'INTERSECT', 'RETURNING', 'FOR'])

/** Run after admitSql. Checks explicit relation names; the connection's database,
 * PG search_path and SQLite authorizer also constrain server-side resolution. */
export function checkScopeSql(ds, sql) {
  const dialect = ds.type ?? 'mysql'
  const scope = ds.queryScope ?? {}
  const database = scope.database ?? ds.database
  const pg = dialect === 'postgres', es = dialect === 'elasticsearch', sqlite = dialect === 'sqlite'
  if ((!pg && !es && !sqlite && dialect !== 'mysql') || (sqlite && !scope.table)) return
  const schemas = scope.schema ? [scope.schema] : scope.schemas ?? String(ds.schemas ?? '').split(/[,\s]+/).filter(Boolean)
  const indices = es ? (scope.indices ?? String(ds.database || '*').split(',').map(s => s.trim())) : []
  const tokens = tokensOf(sql, dialect)
  const frames = [{ from: false }]
  const checkDb = name => {
    if (database && name !== database) {
      if (/^(information_schema|performance_schema|mysql|sys)$/i.test(name)) deny('不允许查询系统目录')
      deny(`数据库 ${name} 不在当前选择中`)
    }
  }
  const relation = start => {
    const parts = []
    let i = start
    for (;;) {
      const token = tokens[i++]
      if (!token?.name || (pg && token.word === 'U' && tokens[i]?.word === '&')) deny()
      parts.push(token.name)
      if (tokens[i]?.word !== '.') break
      i++
    }
    if (parts.length > (pg ? 3 : 2)) deny()
    if (es) {
      if (parts.length !== 1) deny()
      checkIndex(parts[0], indices)
    } else if (sqlite) {
      const table = parts.at(-1).toLowerCase()
      if (parts.length === 1 && frames.some(f => f.ctes?.has(table))) return i
      if (parts.length === 2 && parts[0].toLowerCase() !== 'main') deny('仅允许访问当前 SQLite 文件')
      if (table !== scope.table.toLowerCase()) deny(`表 ${parts.at(-1)} 不在当前选择中`)
    } else if (pg) {
      if (parts.length === 3) checkDb(parts[0])
      const schema = parts.at(-2)
      if (schema && schemas.length && !schemas.includes(schema)) {
        if (/^(pg_catalog|information_schema|pg_toast)/.test(schema)) deny('不允许查询系统目录')
        deny(`Schema ${schema} 不在当前选择中`)
      }
    } else if (parts.length === 2) checkDb(parts[0])
    return i
  }

  // Metadata statements have different FROM/IN meanings than a SELECT.
  const head = tokens[0]?.word
  if (head === 'SHOW' && !pg) {
    let i = tokens[1]?.word === 'FULL' ? 2 : 1
    const what = tokens[i++]?.word
    if (what === 'TABLE' && tokens[i]?.word === 'STATUS') i++
    if (['COLUMNS', 'FIELDS', 'INDEX', 'INDEXES', 'KEYS'].includes(what)) {
      if (!['FROM', 'IN'].includes(tokens[i++]?.word)) deny()
      i = relation(i)
    } else if (es || !['TABLES', 'TABLE'].includes(what)) deny('请通过资源列表查看可用的数据库和表')
    if (['FROM', 'IN'].includes(tokens[i]?.word)) {
      if (es || !tokens[i + 1]?.name) deny()
      checkDb(tokens[i + 1].name)
    }
  }
  if (head === 'DESC' || head === 'DESCRIBE' || (head === 'EXPLAIN' && dialect === 'mysql')) {
    let i = 1
    if (tokens[i]?.word === 'FORMAT') i += 3
    if (['PARTITIONS', 'EXTENDED', 'ANALYZE'].includes(tokens[i]?.word)) i++
    if (!['SELECT', 'WITH', '('].includes(tokens[i]?.word)) relation(i)
  }

  for (let i = 0; i < tokens.length; i++) {
    const { word } = tokens[i]
    const frame = frames.at(-1)
    if (word === '(') {
      const grouped = frame.expect && !['SELECT', 'WITH', 'VALUES', 'TABLE'].includes(tokens[i + 1]?.word)
      frames.push({ from: grouped, expect: grouped })
      frame.expect = false
    } else if (word === ')') frames.pop()
    else if (frame.expect) {
      if (word === 'LATERAL' || (pg && word === 'ONLY')) continue
      i = relation(i) - 1
      frame.expect = false
    } else if (word === 'WITH' && sqlite) frame.ctes = sqliteCtes(tokens, i)
    else if (word === 'SELECT') { frame.select = true; frame.from = false }
    else if (word === 'TABLE' && pg && !frame.from) frame.expect = true
    else if (word === 'FROM' && frame.select && tokens[i - 1]?.word !== 'DISTINCT') {
      frame.from = true
      frame.expect = true
    } else if (frame.from && [',', 'JOIN', 'STRAIGHT_JOIN'].includes(word)) frame.expect = true
    else if (endFrom.has(word)) frame.from = false
  }
}
