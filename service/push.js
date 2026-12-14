/**
 * Nl2SqlService methods: sending assistant replies and dashboards to IM
 * channels, dashboard snapshots, and result feedback. Channel management and
 * delivery live in service/channels.js.
 * Mixed into the service prototype by index.js; `this` is the service.
 */
import { UserError, newId } from './shared.js'

async function replyEvents(ctx, sessionId) {
  const live = ctx.get('agents')?.get(sessionId)
  if (live) return live.session.snapshotEvents()
  const query = ctx.get('sessionQuery')
  if (query?.readSession) return (await query.readSession(sessionId)).events
  if (query?.inspectSession) return (await query.inspectSession(sessionId, session => session.snapshotEvents())) ?? []
  throw new UserError('nl2sql/unavailable', '无法读取会话内容')
}

export const methods = {
  // ------------------------------------------- assistant replies → IM

  /** Text of one assistant message of a session, for "send this reply to IM". */
  async assistantMessageText(sessionId, messageId) {
    const events = await replyEvents(this.ctx, sessionId)
    const event = events.find(e => e.type === 'assistant/message' && e.data.message?.id === messageId)
    const text = event?.data.message.content.filter(b => b.type === 'text').map(b => b.text).join('\n\n').trim()
    if (!text) throw new UserError('nl2sql/invalid', '这条回复没有文字内容')
    return text
  },

  // Build counts for all mounted reply actions in one pass. No row data or
  // assistant text is read for the badges. Never infer a turn from timestamps.
  async replyResults({ sessionId, messageId, includeIds = false }) {
    const messages = new Map(), turns = new Map(), tools = new Map()
    for (const { type, data } of await replyEvents(this.ctx, sessionId)) {
      if (data?.turn == null) continue
      if (type === 'assistant/message' && data.message?.id) messages.set(data.message.id, data.turn)
      if (type === 'tool/call') tools.set(data.callId, data.name)
      const meta = data.meta
      if (type !== 'tool/result' || data.error || data.message?.isError || !meta || meta.hidden) continue
      const name = tools.get(data.message?.toolCallId ?? data.message?.source?.callId)
      if (name && !name.startsWith('nl2sql_')) continue
      for (const item of [meta, ...(Array.isArray(meta.results) ? meta.results : [])]) {
        if (typeof item?.resultId !== 'string' || !item.resultId || item.error || item.hidden) continue
        if (!turns.has(data.turn)) turns.set(data.turn, new Map())
        turns.get(data.turn).set(item.resultId, item)
      }
    }
    if (messageId != null) return [...(turns.get(messages.get(messageId))?.values() ?? [])]
    return Object.fromEntries([...messages].map(([id, turn]) => {
      const results = turns.get(turn)
      return [id, includeIds ? [...(results?.keys() ?? [])] : results?.size ?? 0]
    }))
  },

  replyEntry(sessionId, item) {
    // Old events may contain only the id. Fill missing labels from the saved
    // snapshot without returning its data rows or running the query again.
    const saved = (!item.title?.trim() || !item.datasourceName || item.rowCount == null || !item.columns?.length || (!item.slsScope && item.datasourceId && this.findDatasource(item.datasourceId)?.type === 'sls'))
      ? this.lookupResult(item.resultId) : null
    const datasourceId = item.datasourceId || saved?.datasourceId
    const ds = datasourceId ? this.findDatasource(datasourceId) : null
    const columns = Array.isArray(item.columns) && item.columns.length ? item.columns : saved?.columns ?? []
    const slsScope = item.slsScope ?? saved?.slsScope
    const queryScope = item.queryScope ?? saved?.queryScope ?? slsScope
    return { resultId: item.resultId, sessionId, datasourceId, datasourceName: item.datasourceName || saved?.datasourceName || ds?.name,
      title: item.title?.trim() || saved?.title, sql: item.sql ?? saved?.sql, rows: item.rowCount ?? saved?.rowCount,
      ...(item.logSearch || saved?.logSearch ? { logSearch: true } : {}),
      at: item.createdAt ?? saved?.createdAt, source: 'agent', queryScope, ...(slsScope ? { slsScope, logstore: slsScope.logstore } : {}),
      fields: columns.map(c => typeof c === 'string' ? c : c?.name).filter(Boolean) }
  },

  async listReplyResults({ sessionId, messageId }) {
    if (!sessionId || !messageId) return []
    const results = await this.replyResults({ sessionId, messageId })
    return results.map(item => this.replyEntry(sessionId, item))
  },

  async replyAttachments(sessionId, messageId) {
    const items = await this.replyResults({ sessionId, messageId })
    // Log samples must be explicitly selected for sharing from Results.
    return items.map(r => this.lookupResult(r.resultId)).filter(r => r && !r.logSearch)
  },

  async sendAssistantMessage({ channelId, sessionId, messageId, title, withResults = true }) {
    const text = await this.assistantMessageText(sessionId, messageId)
    const resultIds = withResults ? (await this.replyAttachments(sessionId, messageId)).slice(-10).map(r => r.resultId) : []
    const firstLine = text.split('\n').map(l => l.replace(/^#+\s*|\*\*/g, '').trim()).find(Boolean) ?? '数据问答'
    return this.sendToChannel({ channelId, title: title || firstLine.slice(0, 60), text, resultIds, source: 'ui', sessionId })
  },

  async previewAssistantMessage({ sessionId, messageId }) {
    const text = await this.assistantMessageText(sessionId, messageId)
    const results = await this.replyAttachments(sessionId, messageId)
    const attached = results.slice(-10)
    return { text, resultIds: attached.map(r => r.resultId), titles: attached.map(r => r.title ?? ''),
      entries: attached.map(r => this.replyEntry(sessionId, r)), total: results.length }
  },

  /** Send the current dashboard (with saved global filters) to a channel. */
  async sendDashboard({ channelId, title, filters, dashboardId, chartMode, attachFull }) {
    const results = []
    const d = dashboardId ? this.requireDashboard(dashboardId) : this.currentDashboardObj()
    for (const w of d.widgets.slice(0, 10)) {
      try {
        const r = await this.runWidget(w.id, filters ?? d.filters)
        results.push({ ...r, title: w.title })
      } catch (error) {
        results.push({ title: w.title, error: error.message, columns: [], rows: [] })
      }
    }
    if (!results.length) throw new UserError('nl2sql/invalid', '看板为空')
    const sent = await this.sendToChannel({ channelId, title: title || d.name || '数据看板', results, source: 'dashboard', chartMode, attachFull })
    await this.saveDashboardSnapshot(d, results, 'push')
    return sent
  },

  /** Run every widget of a dashboard and keep a snapshot (for history / export). */
  async snapshotDashboard({ dashboardId, filters, reason = 'manual' } = {}) {
    const d = dashboardId ? this.requireDashboard(dashboardId) : this.currentDashboardObj()
    const results = []
    for (const w of d.widgets.slice(0, 30)) {
      try { results.push({ ...(await this.runWidget(w.id, filters ?? d.filters)), title: w.title }) } catch (error) { results.push({ title: w.title, error: error.message, columns: [], rows: [] }) }
    }
    return this.saveDashboardSnapshot(d, results, reason)
  },

  async saveDashboardSnapshot(d, results, reason) {
    const snap = { id: newId('snap'), dashboardId: d.id, name: d.name, reason, at: Date.now(), filters: d.filters ?? [], resultIds: results.map(r => r.resultId).filter(Boolean), widgets: results.map(r => ({ title: r.title, resultId: r.resultId ?? null, error: r.error ?? null, rowCount: r.rowCount ?? 0 })) }
    try { this.store?.putSnapshot({ id: snap.id, kind: 'dashboard', ref: d.id, createdAt: snap.at, body: snap }) } catch {}
    return snap
  },

  listDashboardSnapshots(dashboardId) {
    const d = dashboardId ? this.requireDashboard(dashboardId) : this.currentDashboardObj()
    return (this.store?.listSnapshots('dashboard', d.id, 30) ?? []).map(s => s.body)
  },

  // -------------------------------------------------------------- feedback

  async submitFeedback({ resultId, rating, comment, question, sql, datasourceId, sessionId, queryScope, slsScope, title }) {
    const r = resultId ? this.lookupResult(resultId) : undefined
    const ds = this.requireDatasource(r?.datasourceId ?? datasourceId)
    const entry = {
      id: newId('fb'),
      at: Date.now(),
      rating: rating === 'up' ? 'up' : 'down',
      datasourceId: ds.id,
      datasourceName: ds.name,
      ...this.scopeFields(this.scopedDatasource(ds, r?.queryScope ?? r?.slsScope ?? queryScope ?? slsScope, sessionId)),
      resultId: resultId ?? null,
      sessionId: sessionId ?? null,
      title: String(title ?? r?.title ?? '').slice(0, 120),
      question: String(question ?? '').slice(0, 1000),
      sql: String(sql ?? r?.baseSql ?? r?.sql ?? '').slice(0, 20000),
      comment: String(comment ?? '').slice(0, 2000),
      status: rating === 'up' ? 'resolved' : 'open',
    }
    if (!entry.sql) throw new UserError('nl2sql/invalid', '缺少 SQL')
    // A newer rating of the same result replaces the earlier one.
    if (resultId) for (const old of this.records.list('feedback', { limit: 5, filter: (f) => f.resultId === resultId })) this.records.delete('feedback', old.id)
    this.records.put('feedback', entry)
    await this.save()
    return entry
  },

  listFeedback({ status, datasourceId, rating } = {}) {
    return this.records.list('feedback', { ref: datasourceId, status, limit: 1000, filter: (f) => !rating || f.rating === rating })
  },

  feedbackStats(datasourceId) {
    const list = this.records.list('feedback', { ref: datasourceId, limit: 100000 })
    const up = list.filter(f => f.rating === 'up').length
    return { up, down: list.length - up, open: list.filter(f => f.status === 'open').length, rate: list.length ? Number((up / list.length).toFixed(3)) : null }
  },

  async resolveFeedback({ id, status, resolution, saveExample, correctedSql, question }) {
    const f = this.records.get('feedback', id)
    if (!f) throw new UserError('nl2sql/unknown-feedback', '反馈不存在')
    if (saveExample) {
      await this.saveKnowledgeItem({ datasourceId: f.datasourceId, kind: 'example', item: { question: question || f.question || f.title, sql: correctedSql || f.sql, queryScope: f.queryScope ?? f.slsScope, note: f.rating === 'down' && f.comment ? `修正自反馈：${f.comment}`.slice(0, 500) : '' } })
      f.savedAsExample = true
    }
    f.status = status === 'open' ? 'open' : status === 'ignored' ? 'ignored' : 'resolved'
    if (resolution !== undefined) f.resolution = String(resolution).slice(0, 1000)
    if (correctedSql) f.correctedSql = String(correctedSql).slice(0, 20000)
    f.resolvedAt = Date.now()
    this.records.put('feedback', f)
    await this.save()
    return f
  },

  async deleteFeedback(id) {
    this.records.delete('feedback', id)
    await this.save()
    return { deleted: id }
  },
}
