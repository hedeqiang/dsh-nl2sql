import { createHash } from 'node:crypto'
import { slsResource } from '../sls-driver.js'
import { glob, normalizePolicy, tableAllowed } from '../policy.js'
import { UserError, clampInt } from './shared.js'

// A session selects a scope under an existing connection. Credentials, access
// grants and the persisted connection always retain their original datasource id.
function selected(state, sessionId, ds) {
  return sessionId && Object.hasOwn(state.slsScopes ?? {}, sessionId) ? state.slsScopes[sessionId][ds.id] : undefined
}

function qualifiedGrants(ds) {
  return ds.policy?.mode === 'allow' ? ds.policy.tables.filter(p => p.includes('.')) : []
}

// Existing grants on a single logstore must not silently grant the entire RAM
// account to a bot, shared member or MCP token. Additional scopes require an
// explicit project.logstore allow pattern on the connection.
function canUse(base, actor, project, logstore) {
  if (!actor || actor.kind === 'owner') return true
  if (actor.kind === 'eval' && actor.slsScope) return actor.slsScope.project === project && actor.slsScope.logstore === logstore
  const original = base.scopeBoundary?.logstore !== undefined ? base.scopeBoundary : base
  if (project === original.database && logstore === original.logstore) return true
  return qualifiedGrants(base).some(p => glob(p).test(`${project}.${logstore}`))
}

export const methods = {
  slsScopeOf(ds) {
    if (ds?.type !== 'sls') return undefined
    return { project: ds.database || '', logstore: ds.logstore || '', lookbackMinutes: ds.lookbackMinutes ?? 60 }
  },

  matchesSlsScope(ds, record) {
    if (ds.type !== 'sls') return true
    const scope = record.slsScope
    return !!scope && scope.project === ds.database && scope.logstore === ds.logstore
  },

  slsPolicy(ds) {
    const p = normalizePolicy(ds.policy)
    // Existing unqualified table and table.column rules still apply in every project.
    const local = (patterns, depth) => patterns.flatMap(pattern => {
      const parts = pattern.split('.')
      if (parts.length <= depth) return [pattern]
      return glob(parts.shift()).test(ds.database) ? [parts.join('.')] : []
    })
    return { ...p, tables: local(p.tables, 1), hiddenColumns: local(p.hiddenColumns, 2), maskedColumns: local(p.maskedColumns, 2) }
  },

  resolveSlsScope(ds, explicit, sessionId, actor = this.actorFor(sessionId)) {
    if (ds.type !== 'sls') {
      if (explicit != null) throw new UserError('nl2sql/invalid', '仅 SLS 数据源支持指定 Project 和 Logstore')
      return undefined
    }
    this.assertAccess(actor, ds)
    if (explicit != null && (typeof explicit !== 'object' || Array.isArray(explicit))) throw new UserError('nl2sql/invalid', '无效的 SLS 查询范围')
    const base = this.requireDatasource(ds.id)
    const current = selected(this.state, sessionId, ds) ?? this.slsScopeOf(ds)
    const project = String(explicit?.project ?? current.project).trim()
    const logstore = String(explicit?.logstore ?? (project === current.project ? current.logstore : '')).trim()
    if (!project || !logstore) throw new UserError('nl2sql/sls-scope', '请先选择 SLS Project 和 Logstore，或用 nl2sql_sls 查找可用资源。切换 Project 时请明确指定 Logstore。')
    slsResource(project, 'Project'); slsResource(logstore, 'Logstore')
    const lookbackMinutes = clampInt(explicit?.lookbackMinutes ?? current.lookbackMinutes, 1, 43200, 'lookbackMinutes')
    if (!canUse(base, actor, project, logstore) || !tableAllowed(this.slsPolicy({ ...base, database: project }), logstore)) {
      throw new UserError('nl2sql/access-denied', '无权查询此 SLS Project 或 Logstore')
    }
    return { project, logstore, lookbackMinutes }
  },

  // Discovery must also work before the user has chosen any logstore.
  slsSessionDatasource(ds, sessionId) {
    const scope = ds.type === 'sls' && selected(this.state, sessionId, ds)
    if (!scope) return ds
    return { ...ds, database: scope.project, logstore: scope.logstore, lookbackMinutes: scope.lookbackMinutes }
  },

  async setSlsScope({ sessionId, datasourceId, slsScope }) {
    if (!sessionId || typeof sessionId !== 'string' || !slsScope) throw new UserError('nl2sql/invalid', '缺少会话或 SLS 查询范围')
    const ds = this.datasourceForSession(sessionId, datasourceId)
    if (ds.type !== 'sls') throw new UserError('nl2sql/invalid', '请选择 SLS 数据源')
    const scope = this.resolveSlsScope(ds, slsScope, sessionId)
    this.state.slsScopes ??= {}
    this.state.slsScopes[sessionId] = { ...(Object.hasOwn(this.state.slsScopes, sessionId) ? this.state.slsScopes[sessionId] : {}), [ds.id]: scope }
    this.state.sessions[sessionId] = ds.id
    await this.save()
    return this.sessionInfo(sessionId)
  },

  async discoverSls({ sessionId, datasourceId, project }) {
    const ds = this.datasourceForSession(sessionId, datasourceId)
    if (ds.type !== 'sls') throw new UserError('nl2sql/invalid', '请选择 SLS 数据源')
    const actor = this.actorFor(sessionId)
    const base = this.requireDatasource(ds.id)
    this.assertAccess(actor, base)
    const original = base.scopeBoundary?.logstore !== undefined ? base.scopeBoundary : base
    const allowed = name => !actor || actor.kind === 'owner' || original.database === name || qualifiedGrants(base).some(p => glob(p.split('.')[0]).test(name))
    if (project != null) {
      slsResource(project, 'Project')
      if (!allowed(project)) throw new UserError('nl2sql/access-denied', '无权访问该 SLS Project')
    }
    const names = await this.listSlsResources({ id: ds.id, database: project })
    return project ? names.filter(name => canUse(base, actor, project, name)) : names.filter(allowed)
  },

  slsSchemaKey(ds) {
    if (ds.type !== 'sls') return ds.id
    const base = this.requireDatasource(ds.id)
    if (base.host === ds.host && base.database === ds.database && base.logstore === ds.logstore) return ds.id
    const hash = createHash('sha256').update(JSON.stringify([ds.host, ds.database, ds.logstore])).digest('hex').slice(0, 24)
    return `${ds.id}-sls-${hash}`
  },

  clearSlsCaches(id, clearSelections = false) {
    for (const key of this.schemas.keys()) if (key === id || key.startsWith(`${id}-sls-`)) this.schemas.delete(key)
    this.slsFreshness?.delete(id)
    delete this.state.freshness?.[id]
    if (clearSelections) for (const scopes of Object.values(this.state.slsScopes ?? {})) delete scopes[id]
  },

  migrateSlsScopes() {
    let changed = false
    const pin = record => {
      if (!record?.datasourceId || record.slsScope) return
      const scope = this.slsScopeOf(this.findDatasource(record.datasourceId))
      if (!scope?.project || !scope.logstore) return
      record.slsScope = scope
      changed = true
    }
    for (const board of this.state.dashboards ?? []) board.widgets.forEach(pin)
    for (const report of this.state.reports ?? []) {
      if (report.slsScope) continue
      pin(report)
      if (report.slsScope && report.scheduleId) report.needsScopeSync = true
    }
    for (const ds of this.state.datasources) {
      if (ds.type !== 'sls' || !ds.database || !ds.logstore) continue
      for (const example of this.state.knowledge[ds.id]?.examples ?? []) {
        if (!example.slsScope) { example.slsScope = this.slsScopeOf(ds); changed = true }
      }
    }
    for (const record of [...(this.state.alerts ?? []), ...(this.state.chatSubscriptions ?? [])]) pin(record)
    for (const job of this.state.reconciles ?? []) { pin(job.left); pin(job.right) }
    for (const sync of this.state.bitableSyncs ?? []) pin(sync.source)
    return changed
  },
}
