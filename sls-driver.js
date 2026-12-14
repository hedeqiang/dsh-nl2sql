/** A regional SLS connection shares a client across immutable query scopes. */
import { createRequire } from 'node:module'
import { DriverError } from './drivers.js'
import { bareColumnName, parseSelect, quoteIdent } from './analysis.js'
import { admitSql, prepareSql } from './sql-guard.js'

const require = createRequire(import.meta.url)
const version = 'SLS'
const dialect = 'sls'

export function slsEndpoint(host) {
  const endpoint = String(host ?? '').trim().toLowerCase().replace(/^https:\/\//, '').replace(/\/$/, '')
  if (!/^[a-z][a-z0-9-]{1,61}[a-z0-9]\.log\.aliyuncs\.com$/.test(endpoint)) {
    throw new DriverError('sls/endpoint', '请填写 SLS 地域 Endpoint，例如 cn-hongkong.log.aliyuncs.com，不含 Project 前缀')
  }
  return endpoint
}

export function slsResource(name, kind) {
  if (typeof name !== 'string' || !/^[a-z0-9][a-z0-9_-]{1,61}[a-z0-9]$/.test(name) || (kind === 'Project' && name.includes('_'))) {
    throw new DriverError('sls/resource', `请填写有效的 SLS ${kind} 名称`)
  }
  return name
}

function connect({ host, accessKeyId, accessKeySecret }) {
  if (!accessKeyId || !accessKeySecret) throw new DriverError('sls/auth', '请填写 AccessKey ID 和 AccessKey Secret')
  const endpoint = slsEndpoint(host)
  // Load the generated SDK only for SLS users.
  const sdk = require('@alicloud/sls20201230')
  const client = new sdk.default({
    accessKeyId, accessKeySecret, endpoint, protocol: 'HTTPS',
    regionId: endpoint.split('.')[0].replace(/-intranet$/, ''),
  })
  return { sdk, client }
}

// SDK errors can include request headers or the AccessKey ID. Never forward the raw error.
function safeError(error) {
  if (error instanceof DriverError) return error
  const code = String(error?.code ?? '')
  if (/timeout|ETIMEDOUT/i.test(code)) return new DriverError('query/timeout', 'SLS 请求超时')
  if ([401, 403].includes(error?.statusCode) || /Unauthorized|Forbidden|AccessKey|Signature|Denied/i.test(code)) {
    return new DriverError('sls/auth', 'SLS 鉴权失败，请检查 AccessKey 和 RAM 读取权限')
  }
  if (/NotExist|NotFound/i.test(code)) return new DriverError('sls/resource', 'SLS 资源不存在，请检查地域、Project、Logstore 和索引')
  if (/ParameterInvalid|InvalidQuery|SQL|Syntax/i.test(code)) return new DriverError('sls/sql', 'SLS 查询失败，请检查字段索引是否开启统计、SQL 语法和时间范围')
  const status = Number(error?.statusCode)
  return new DriverError('sls/error', `SLS 请求失败${Number.isInteger(status) ? ' (HTTP ' + status + ')' : ''}，请检查网络、配置和权限`)
}

async function request(fn, timeoutMs, signal) {
  let timer
  let cancel
  try {
    const stop = new Promise((_, reject) => {
      timer = setTimeout(() => reject(new DriverError('query/timeout', 'SLS 请求超时')), timeoutMs)
      cancel = () => reject(new DriverError('query/cancelled', '查询已取消'))
      signal?.addEventListener('abort', cancel, { once: true })
    })
    if (signal?.aborted) throw new DriverError('query/cancelled', '查询已取消')
    const res = await Promise.race([stop, fn({ connectTimeout: Math.min(timeoutMs, 10000), readTimeout: timeoutMs, autoretry: false })])
    return res.body
  } catch (error) {
    throw safeError(error)
  } finally {
    clearTimeout(timer)
    signal?.removeEventListener('abort', cancel)
  }
}

/** Optional picker, separate from querying so scoped keys need no list permissions. */
export async function listSlsResources(conf, { firstPage = false } = {}) {
  const { client, sdk } = connect(conf)
  const project = conf.database && slsResource(conf.database, 'Project')
  const names = []
  const size = 100
  const region = slsEndpoint(conf.host).split('.')[0].replace(/-intranet$/, '')
  let offset = 0
  do {
    const page = { offset, size }
    const body = await request(runtime => project
      ? client.listLogStoresWithOptions(project, new sdk.ListLogStoresRequest(page), {}, runtime)
      : client.listProjectWithOptions(new sdk.ListProjectRequest(page), {}, runtime), 15000)
    const batch = project ? body.logstores ?? [] : body.projects ?? []
    offset += batch.length
    if (project) names.push(...batch)
    else names.push(...batch.filter(p => !p.region || p.region === region).map(p => p.projectName))
    if (firstPage || !batch.length || offset >= body.total || (body.total == null && batch.length < size)) break
  } while (offset < 5000)
  return names
}

function resultOf({ data, meta }, table, select) {
  // SLS appends __source__ / __time__ even for aggregates. Only meta.keys are SQL outputs.
  if (!meta?.hasSQL || !Array.isArray(meta.keys) || !Array.isArray(data)) throw new DriverError('sls/result', 'SLS 未返回 SQL 分析结果')
  const columns = meta.keys.map((name, index) => {
    const type = meta.columnTypes?.[index] ?? ''
    const kind = /^(long|bigint|integer|double|float|decimal)$/i.test(type) ? 'number' : /^(timestamp|date)$/i.test(type) ? 'time' : 'auto'
    const item = select[index]
    const column = item?.alias && item.alias.toLowerCase() === name.toLowerCase() ? bareColumnName(item.expr) : undefined
    return { name, index, kind, table, column: column ?? name }
  })
  const rows = data.map(row => columns.map(({ name, kind }) => {
    if (!Object.hasOwn(row, name) || row[name] == null) return null
    const value = row[name]
    if (value === 'null' && kind !== 'auto') return null
    if (kind === 'number' && value !== '') {
      const n = Number(value)
      if (Number.isFinite(n) && (!Number.isInteger(n) || Number.isSafeInteger(n))) return n
    }
    return value
  }))
  return { columns, rows }
}

export class SlsDriver {
  constructor(conf) {
    this.dialect = dialect
    this.version = version
    this.project = slsResource(conf.database, 'Project')
    this.logstore = slsResource(conf.logstore, 'Logstore')
    this.lookbackMinutes = conf.lookbackMinutes ?? 60
    const { client, sdk } = connect(conf)
    this.client = client
    this.sdk = sdk
  }

  ident(name) { return quoteIdent(name, dialect) }

  // Keep request routing local to this operation. Concurrent queries must not
  // mutate the client-wide project, logstore or time window.
  forScope({ project, logstore, lookbackMinutes }) {
    if (this.project === project && this.logstore === logstore && this.lookbackMinutes === lookbackMinutes) return this
    return Object.assign(Object.create(SlsDriver.prototype), this, {
      project: slsResource(project, 'Project'), logstore: slsResource(logstore, 'Logstore'), lookbackMinutes,
    })
  }

  async test() {
    await this.introspect(15000)
    await this.query(`SELECT count(*) AS n FROM ${this.ident(this.logstore)} LIMIT 1`, { timeoutMs: 15000, maxRows: 1, minutes: 1 })
    return { version, database: this.project, tableCount: 1, grants: [], warnings: [] }
  }

  async introspect(timeoutMs = 15000) {
    const table = this.logstore
    const index = await request(runtime => this.client.getIndexWithOptions(this.project, table, {}, runtime), timeoutMs)
    const columns = []
    const add = (name, dataType, comment = '') => columns.push({ table, name, dataType, columnType: dataType, nullable: true, key: '', comment })
    add('__time__', 'bigint', 'Unix seconds')
    add('__topic__', 'varchar')
    add('__source__', 'varchar')
    if (index.line) add('__line__', 'varchar', 'Full-text search in WHERE only')
    for (const [name, spec] of Object.entries(index.keys ?? {})) {
      if (columns.some(c => c.name === name)) continue
      const type = spec.type === 'long' ? 'bigint' : spec.type === 'double' ? 'double' : 'varchar'
      add(name, type, spec.doc_value ? '' : 'Index filter only, SQL statistics disabled')
      columns.at(-1).analytics = Boolean(spec.doc_value)
    }
    const indexes = columns.map(c => ({ table, name: c.name, unique: false, column: c.name }))
    return { version, tables: [{ name: table, type: 'TABLE', rows: null, comment: 'SLS Logstore' }], columns, indexes, foreignKeys: [] }
  }

  checkSql(sql) {
    const admitted = admitSql(sql, { dialect })
    const parsed = parseSelect(admitted.sql, { dialect })
    if (!parsed || !(parsed.from === this.ident(this.logstore) || parsed.from === this.logstore && /^[a-z_][a-z0-9_]*$/.test(this.logstore))) {
      throw new DriverError('sls/sql', 'SLS 只支持当前选择的 Logstore，请用 FROM "日志库名"，不加表别名')
    }
    return { ...admitted, select: parsed.select }
  }

  // Search-only requests return original fields absent from GetIndex. A separate
  // histogram supplies full-text counts, never inferred from the page length.
  async searchLogs({ query, from, to, limit, timeoutMs, signal }) {
    if (!query || /[|\r\n\0]/.test(query) || !Number.isSafeInteger(limit) || limit < 1 || limit > 500) {
      throw new DriverError('sls/search', '日志检索只支持关键词，不允许 SQL 或管道')
    }
    const bounds = { from, to, query }
    const deadline = Date.now() + timeoutMs
    const histogram = request(runtime => this.client.getHistogramsWithOptions(this.project, this.logstore,
      new this.sdk.GetHistogramsRequest(bounds), {}, runtime), Math.min(timeoutMs, 5000), signal)
      .then(buckets => {
        if (!Array.isArray(buckets) || !buckets.length) return null
        let cursor = from, total = 0
        const trend = []
        for (const b of [...buckets].sort((a, b) => a.from - b.from)) {
          if (b.progress !== 'Complete' || !Number.isSafeInteger(b.count) || b.count < 0 || b.from !== cursor || !(b.to > b.from)) return null
          cursor = b.to
          total += b.count
          trend.push({ from: b.from, to: b.to, count: b.count })
        }
        return cursor === to && Number.isSafeInteger(total) ? { total, trend } : null
      }).catch(() => null)
    // Complete applies to one page. Some SLS endpoints cap raw pages at 100.
    const records = []
    while (records.length < limit) {
      const line = Math.min(100, limit - records.length)
      const req = new this.sdk.GetLogsV2Request({ ...bounds, line, offset: records.length, reverse: true, powerSql: false })
      let page
      for (let attempt = 0; attempt < 3; attempt++) {
        const remaining = deadline - Date.now()
        if (remaining <= 0) throw new DriverError('query/timeout', 'SLS 请求超时')
        const body = await request(runtime => this.client.getLogsV2WithOptions(this.project, this.logstore, req, {}, runtime), remaining, signal)
        if (body?.meta?.progress === 'Complete') {
          if (body.meta.hasSQL || !Array.isArray(body.data)) throw new DriverError('sls/result', 'SLS 未返回原始日志记录')
          page = body.data.slice(0, line)
          break
        }
        if (body?.meta?.progress !== 'Incomplete') break
      }
      if (!page) throw new DriverError('sls/incomplete', 'SLS 日志检索结果不完整，请缩小时间范围后重试')
      records.push(...page)
      if (page.length < line) break
    }
    const counts = await histogram
    if (signal?.aborted) throw new DriverError('query/cancelled', '查询已取消')
    const valid = counts && counts.total >= records.length
    return { records, matched: valid ? counts.total : null, trend: valid ? counts.trend : [] }
  }

  async query(sql, { timeoutMs, maxRows, signal, minutes = this.lookbackMinutes }) {
    const admitted = this.checkSql(sql)
    const prepared = prepareSql(admitted, { dialect, maxRows })
    const to = Math.floor(Date.now() / 1000)
    const req = new this.sdk.GetLogsV2Request({ from: to - minutes * 60, to, query: `* | ${prepared}`, powerSql: false })
    const deadline = Date.now() + timeoutMs
    for (let attempt = 0; attempt < 3; attempt++) {
      const remaining = deadline - Date.now()
      if (remaining <= 0) throw new DriverError('query/timeout', 'SLS 请求超时')
      const body = await request(runtime => this.client.getLogsV2WithOptions(this.project, this.logstore, req, {}, runtime), remaining, signal)
      if (body?.meta?.progress === 'Complete') return resultOf(body, this.logstore, admitted.select)
      if (body?.meta?.progress !== 'Incomplete') break
    }
    throw new DriverError('sls/incomplete', 'SLS 查询结果不完整，请缩小时间范围后重试')
  }

  previewSql(table, limit) { return `SELECT * FROM ${this.ident(table)} LIMIT ${limit}` }

  async explain(sql) {
    this.checkSql(sql)
    return { plan: [{ engine: 'SLS GetLogsV2', logstore: this.logstore, defaultMinutes: this.lookbackMinutes }], scans: [] }
  }

  async close() {}
}
