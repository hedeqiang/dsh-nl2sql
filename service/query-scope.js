import { createHash } from 'node:crypto'
import { tableAllowed } from '../policy.js'
import { UserError, clampInt } from './shared.js'

const invalid = message => { throw new UserError('nl2sql/invalid', message) }
const denied = () => { throw new UserError('nl2sql/access-denied', '无权访问所选查询范围，请检查数据源访问控制') }
const engines = {
  mysql: ['database'], postgres: ['database', 'schema', 'schemas'], sqlite: ['table'],
  elasticsearch: ['indices', 'lookbackMinutes', 'timeField'], sls: ['project', 'logstore', 'lookbackMinutes'],
}
const resourceKinds = { mysql: ['databases'], postgres: ['databases', 'schemas'], sqlite: ['tables'], elasticsearch: ['indices', 'aliases'], sls: ['projects', 'logstores'] }
const schemas = ds => String(ds.schemas ?? '').split(/[,\s]+/).filter(Boolean)
const digest = value => createHash('sha256').update(JSON.stringify(value)).digest('hex').slice(0, 24)
const selected = (state, id, ds) => id && Object.hasOwn(state.queryScopes ?? {}, id) ? state.queryScopes[id]?.[ds.id] : undefined
const resource = scope => {
  if (!scope) return ''
  if (scope.indices) return JSON.stringify([[...scope.indices].sort(), scope.timeField || ''])
  return JSON.stringify([scope.database || '', scope.schema || '', scope.schemas || [], scope.table || '', scope.project || '', scope.logstore || ''])
}
function name(value, label) {
  if (typeof value !== 'string' || !value.trim() || value.length > 255 || /[\x00-\x1f\x7f]/.test(value)) invalid(`请指定有效的${label}`)
  return value.trim()
}
function databaseName(value, type) {
  const db = name(value, '数据库名称')
  if (type === 'mysql' ? /^(mysql|sys|information_schema|performance_schema)$/i.test(db) : /^template[01]$/i.test(db)) denied()
  return db
}
function indexNames(value) {
  if (!Array.isArray(value) || !value.length || value.length > 100) invalid('请选择 1 至 100 个索引、别名或索引模式')
  return [...new Set(value.map(v => {
    const index = name(v, '索引名称')
    if (/^[._+\-]|[\s,\\/?:"<>|#{}\[\]]/.test(index)) invalid('索引名称无效，不能访问系统索引或远程集群')
    return index
  }))]
}
function configFor(ds, queryScope) {
  if (!queryScope) return ds
  const scoped = { ...ds, queryScope }
  if (ds.type === 'sls') return { ...scoped, database: queryScope.project, logstore: queryScope.logstore, lookbackMinutes: queryScope.lookbackMinutes }
  if (ds.type === 'elasticsearch') scoped.database = queryScope.indices.join(',')
  if (!ds.type || ds.type === 'mysql' || ds.type === 'postgres') scoped.database = queryScope.database
  if (ds.type === 'postgres') scoped.schemas = queryScope.schema || queryScope.schemas?.join(',') || ''
  return scoped
}

// Additional grants are exact names. A new default never widens an existing
// member's database privileges. Table/column and database-server rules still apply.
function permitted(ds, scope, actor) {
  if (!actor || actor.kind === 'owner') return true
  if (actor.kind === 'eval' && actor.queryScope) return resource(actor.queryScope) === resource(scope)
  const grants = ds.scopeGrants || []
  const original = ds.scopeBoundary ?? ds
  if (!ds.type || ds.type === 'mysql') return scope.database === original.database || grants.includes(scope.database)
  if (ds.type === 'postgres') {
    const list = schemas(original)
    const requested = scope.schema ? [scope.schema] : scope.schemas ?? []
    if (scope.database === original.database && (!list.length || (requested.length > 0 && requested.every(s => list.includes(s))))) return true
    return !!scope.schema && grants.includes(`${scope.database}.${scope.schema}`)
  }
  if (ds.type === 'elasticsearch') {
    const allowed = (original.database || '*').split(',').map(s => s.trim())
    // A wildcard describes a set of physical indices. An alias that happens
    // to match the same text must not extend it to unrelated indices.
    return scope.indices.every(i => allowed.includes(i) || grants.includes(i) || allowed.includes('*'))
  }
  return true
}

export const methods = {
  queryScopeOf(ds) {
    if (!ds) return undefined
    if (ds.type === 'sls') return this.slsScopeOf(ds)
    if (ds.queryScope) return ds.queryScope
    if (ds.type === 'sqlite') return {}
    if (ds.type === 'elasticsearch') return { indices: (ds.database || '*').split(',').map(s => s.trim()).filter(Boolean) }
    const list = ds.type === 'postgres' ? schemas(ds) : []
    return { database: ds.database || '', ...(list.length === 1 ? { schema: list[0] } : list.length ? { schemas: list } : {}) }
  },

  scopeFields(ds) {
    const queryScope = this.queryScopeOf(ds)
    return queryScope ? { queryScope, ...(ds.type === 'sls' ? { slsScope: queryScope } : {}) } : {}
  },

  scopeLabel(scope) {
    if (!scope) return ''
    return [scope.project, scope.logstore, scope.database, scope.schema, scope.schemas?.join(', '), scope.indices?.join(', '), scope.table,
      scope.timeField, scope.lookbackMinutes ? `${scope.lookbackMinutes} min` : ''].filter(Boolean).join(' / ')
  },

  matchesScope(ds, record) {
    const scope = record?.queryScope ?? record?.slsScope
    if (!scope && ds.type === 'sls') return false
    return resource(this.queryScopeOf(ds)) === resource(scope ?? this.queryScopeOf(this.findDatasource(ds.id) ?? ds))
  },

  resolveQueryScope(ds, explicit, sessionId, actor = this.actorFor(sessionId)) {
    const type = ds.type ?? 'mysql'
    this.assertAccess(actor, ds)
    if (explicit != null && (typeof explicit !== 'object' || Array.isArray(explicit) || Object.keys(explicit).some(k => !engines[type]?.includes(k)))) {
      invalid(`查询范围与 ${type} 不匹配。仅 SLS 支持 Project 和 Logstore。`)
    }
    if (type === 'sls') return this.resolveSlsScope(ds, explicit, sessionId, actor)
    const base = this.requireDatasource(ds.id)
    const current = selected(this.state, sessionId, base) ?? this.queryScopeOf(ds)
    const input = explicit ?? current
    let scope
    if (type === 'sqlite') {
      const table = input.table ? name(input.table, '表名') : ''
      if (table && (/^(sqlite_|__nl2sql_)/i.test(table) || !tableAllowed(base.policy, table))) denied()
      scope = table ? { table } : {}
    } else if (type === 'elasticsearch') {
      const indices = indexNames(input.indices ?? current.indices)
      const hasTime = input.lookbackMinutes != null || !!input.timeField
      scope = { indices }
      if (hasTime) {
        const timeField = name(input.timeField, '时间字段')
        if (!/^[\p{L}\p{N}_@.-]+$/u.test(timeField)) invalid('Elasticsearch 时间字段名称无效')
        scope.timeField = timeField
        scope.lookbackMinutes = clampInt(input.lookbackMinutes, 1, 43200, 'lookbackMinutes')
      }
      if (indices.some(i => !i.includes('*') && !tableAllowed(base.policy, i))) denied()
    } else {
      const database = databaseName(input.database ?? current.database, type)
      scope = { database }
      if (type === 'postgres') {
        if (input.schemas != null && (!Array.isArray(input.schemas) || input.schema || input.schemas.length > 100)) invalid('无效的 Schema 列表')
        const list = input.schema ? [input.schema] : input.schemas ?? (database === base.database ? schemas(base) : [])
        const names = list.map(value => {
          const schema = name(value, 'Schema')
          if (/^(?:pg_|information_schema$)/i.test(schema) || /[.,]/.test(schema)) invalid('请选择一个用户 Schema')
          return schema
        })
        if (names.length === 1) scope.schema = names[0]
        else if (names.length > 1) scope.schemas = names
      }
    }
    if (!permitted(base, scope, actor)) denied()
    return scope
  },

  scopedDatasource(ds, explicit, sessionId, actor) {
    const scope = this.resolveQueryScope(ds, explicit, sessionId, actor)
    // Rebuild from the connection, never from another scope's overridden settings.
    return configFor(this.requireDatasource(ds.id), scope)
  },

  sessionDatasource(ds, sessionId) {
    if (ds.type === 'sls') return this.slsSessionDatasource(ds, sessionId)
    return configFor(ds, selected(this.state, sessionId, ds))
  },

  async setQueryScope({ sessionId, datasourceId, queryScope }) {
    if (!sessionId || typeof sessionId !== 'string' || queryScope === undefined) invalid('缺少会话或查询范围')
    const ds = this.datasourceForSession(sessionId, datasourceId)
    if (ds.type === 'sls' && queryScope !== null) return this.setSlsScope({ sessionId, datasourceId: ds.id, slsScope: queryScope })
    if (queryScope === null) {
      delete this.state.queryScopes?.[sessionId]?.[ds.id]
      delete this.state.slsScopes?.[sessionId]?.[ds.id]
    } else {
      const scope = this.resolveQueryScope(ds, queryScope, sessionId)
      this.state.queryScopes ??= {}
      this.state.queryScopes[sessionId] = { ...this.state.queryScopes[sessionId], [ds.id]: scope }
    }
    this.state.sessions[sessionId] = ds.id
    await this.save()
    return this.sessionInfo(sessionId)
  },

  async discoverResources({ sessionId, datasourceId, kind, database, project }) {
    const selectedDs = this.datasourceForSession(sessionId, datasourceId)
    const ds = this.requireDatasource(selectedDs.id)
    const actor = this.actorFor(sessionId)
    if (!resourceKinds[ds.type ?? 'mysql']?.includes(kind)) invalid('此连接不支持该资源类型')
    if (ds.type === 'sls') {
      const target = kind === 'logstores' ? name(project ?? selectedDs.database, 'Project') : undefined
      return this.discoverSls({ sessionId, datasourceId: ds.id, project: target })
    }
    const allowedDatabase = db => permitted(ds, { database: db }, actor) || (ds.type === 'postgres' && (db === (ds.scopeBoundary ?? ds).database || (ds.scopeGrants ?? []).some(g => g.startsWith(`${db}.`))))
    let target = ds
    if (kind === 'schemas') {
      const db = databaseName(database ?? selectedDs.database, 'postgres')
      if (!allowedDatabase(db)) denied()
      target = { ...ds, database: db, schemas: '' }
    } else if (ds.type === 'postgres' && !ds.database) target = { ...ds, database: 'postgres' }
    const names = await this.withDriver(target, driver => driver.listResources(kind))
    return [...new Set(names)].filter(n => {
      if (kind === 'databases') return allowedDatabase(n)
      if (kind === 'schemas') return permitted(ds, { database: target.database, schema: n }, actor)
      if (kind === 'tables') return tableAllowed(ds.policy, n)
      return permitted(ds, { indices: [n] }, actor) && tableAllowed(ds.policy, n)
    }).sort((a, b) => a.localeCompare(b))
  },

  schemaKey(ds) {
    if (ds.type === 'sls') return this.slsSchemaKey(ds)
    const base = this.requireDatasource(ds.id)
    const scope = this.queryScopeOf(ds)
    const identity = ds.type === 'elasticsearch' ? { indices: scope.indices, timeField: scope.timeField } : scope
    if (JSON.stringify(identity) === JSON.stringify(this.queryScopeOf(base))) return ds.id
    return `${ds.id}-scope-${digest(identity)}`
  },

  driverKey(ds) {
    if (ds.type === 'sls') return ds.id
    if (ds.type === 'elasticsearch' && ds.queryScope?.timeField) return `${ds.id}-scope-${digest(ds.queryScope)}`
    return this.schemaKey(ds)
  },

  clearQueryCaches(id, clearSelections = false) {
    this.clearSlsCaches(id, clearSelections)
    for (const key of this.schemas.keys()) if (key.startsWith(`${id}-scope-`)) this.schemas.delete(key)
    delete this.state.quality?.latest?.[id]
    if (clearSelections) for (const scopes of Object.values(this.state.queryScopes ?? {})) delete scopes[id]
  },

  originalDatasource(result) {
    const ds = this.requireDatasource(result.datasourceId)
    const scope = result.queryScope ?? result.slsScope
    if (ds.type === 'sls' && (!scope?.project || !scope.logstore)) throw new UserError('nl2sql/sls-scope', '旧结果未记录 SLS 项目与日志库，请明确选择范围后重新查询。')
    if (!scope) throw new UserError('nl2sql/scope', '旧结果未记录原始查询范围，请在问答页选择范围并重新查询。')
    return this.scopedDatasource(ds, scope)
  },

  replayScope({ datasourceId, originalResultId, queryScope, slsScope }) {
    const scope = queryScope ?? slsScope
    if (!originalResultId) return scope
    const saved = this.lookupResult(originalResultId)
    if (saved?.datasourceId === datasourceId && (saved.queryScope || saved.slsScope)) return saved.queryScope ?? saved.slsScope
    const ds = this.findDatasource(datasourceId)
    if (ds?.type === 'sls' && !scope) throw new UserError('nl2sql/sls-scope', '旧结果未记录 SLS 查询范围，请在问答页选择 Project 和 Logstore 后执行原 SQL。')
    if (!scope) throw new UserError('nl2sql/scope', '旧结果未记录原始查询范围，请在问答页选择范围并重新查询。')
    return scope
  },

  migrateQueryScopes() {
    let changed = this.migrateSlsScopes()
    const pin = record => {
      if (!record?.datasourceId || record.queryScope) return
      const ds = this.findDatasource(record.datasourceId)
      if (!ds) return
      record.queryScope = record.slsScope ?? this.queryScopeOf(ds)
      changed = true
    }
    for (const ds of this.state.datasources) {
      if (!ds.type) { ds.type = 'mysql'; changed = true }
      if (!ds.scopeBoundary) {
        ds.scopeBoundary = { database: ds.database || '', schemas: ds.schemas || '', ...(ds.type === 'sls' ? { logstore: ds.logstore } : {}) }
        changed = true
      }
      const knowledge = this.state.knowledge[ds.id]
      for (const e of [...(knowledge?.examples ?? []), ...(knowledge?.metrics ?? [])]) {
        if (!e.queryScope) { e.queryScope = e.slsScope ?? this.queryScopeOf(ds); changed = true }
      }
    }
    for (const board of this.state.dashboards) board.widgets.forEach(pin)
    for (const report of this.state.reports) {
      if (!report.queryScope && !report.slsScope && report.scheduleId) report.needsScopeSync = true
      pin(report)
    }
    for (const item of [...this.state.alerts, ...(this.state.chatSubscriptions ?? [])]) pin(item)
    for (const job of this.state.reconciles ?? []) { pin(job.left); pin(job.right) }
    for (const sync of this.state.bitableSyncs ?? []) pin(sync.source)
    return changed
  },
}
