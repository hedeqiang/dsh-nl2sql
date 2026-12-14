    // The history index contains metadata only. Fetch just the selected snapshot.
    function ResultDialog({ t, onClose, ...props }) {
      return h(Modal, { label: t('tab.results'), className: 'n2s-work-modal', width: 1440, onClose },
        h(ResultWorkspace, { t, onClose, ...props }))
    }

    function ResultLauncher({ t, result, sessionId, summary }) {
      const [open, setOpen] = useState(false)
      const { datasources } = useStore(s => s)
      return h(React.Fragment, null,
        h('button', { type: 'button', className: summary ? 'n2s-summary-open' : 'n2s-btn small ghost', 'aria-haspopup': 'dialog', onClick: () => setOpen(true) },
          summary || Icon.expand(14), summary ? h('span', { className: 'n2s-summary-link' }, t('ws.view'), Icon.external(13)) : t('tab.results')),
        open && h(ResultDialog, { t, datasources, initial: result, sessionId, onClose: () => setOpen(false) }))
    }

    function mergeReplyInfo(row, fallback) {
      if (!fallback) return row
      const merged = { ...row }
      for (const key of ['title', 'datasourceId', 'datasourceName', 'queryScope', 'slsScope', 'logstore', 'sql', 'logSearch', 'at', 'rows', 'fields']) {
        const value = row[key]
        if (value == null || (typeof value === 'string' && !value.trim()) || (Array.isArray(value) && !value.length)) merged[key] = fallback[key]
      }
      return merged
    }

    // A reply is scoped by its durable message id. Older hosts can supply the
    // same reply's attachment ids via preview, without sending a message.
    async function loadReplyEntries(sessionId, messageId, ids, preview) {
      const request = { sessionId, messageId }
      let scoped = []
      try {
        const rows = await call('listReplyResults', request)
        scoped = Array.isArray(rows) ? rows.filter(r => r?.resultId && (!r.sessionId || r.sessionId === sessionId)) : []
      } catch { /* Older hosts only expose the reply preview. */ }
      const byId = new Map(scoped.map(r => [r.resultId, r]))
      const incomplete = scoped.some(r => (!r.title?.trim() && !r.fields?.length) || (!r.datasourceId && !r.datasourceName) || r.rows == null)
      if (!scoped.length || incomplete || ids?.some(id => !byId.has(id))) {
        try { preview ??= await call('previewAssistantMessage', request) }
        catch (e) { if (!scoped.length && !ids?.length) throw e }
      }
      // Previews can be truncated or ordered differently from the tool calls.
      const captions = new Map(preview?.resultIds?.map((id, i) => [id, preview.titles?.[i]]))
      const details = new Map(preview?.entries?.filter(r => !r.sessionId || r.sessionId === sessionId).map(r => [r.resultId, r]))
      const order = ids?.length ? [...new Set([...ids, ...byId.keys()])] : scoped.length ? [...byId.keys()] : [...captions.keys()]
      return order.map(resultId => {
        const row = mergeReplyInfo(byId.get(resultId) ?? {}, details.get(resultId))
        return { source: 'agent', ...row, sessionId, resultId, title: row.title?.trim() || captions.get(resultId) }
      })
    }

    function ResultWorkspace({ t, datasources, initial, sessionId, messageId, replyIds, preview, onClose, onHistory }) {
      const [scope, setScope] = useState(sessionId || '')
      const [source, setSource] = useState('')
      const [search, setSearch] = useState('')
      const [selected, setSelected] = useState(initial?.resultId)
      const [checked, setChecked] = useState(null)
      const [reruns, setReruns] = useState([])
      const [loadedInfo, setLoadedInfo] = useState(() => new Map())
      const rememberInfo = useCallback(result => {
        const { resultId, title, datasourceId, datasourceName, rowCount, columns, createdAt, sql } = result
        setLoadedInfo(prev => new Map(prev).set(resultId, { title, datasourceId, datasourceName, logSearch: result.logSearch, ...scopeFields(recordScope(result)), rows: rowCount ?? result.rows.length,
          fields: columns.map(c => c.name), at: createdAt, sql }))
      }, [])
      const [retry, setRetry] = useState(0)
      const autoSelect = useRef(Boolean(messageId))
      const list = useAsync(() => messageId
        ? loadReplyEntries(sessionId, messageId, replyIds, preview)
        : call('listHistory', { status: 'ok', resultsOnly: true, sessionId: scope || undefined, limit: 1000 }), [scope, messageId])
      useResultUpdates(scope, messageId ? null : list.reload)
      const entries = useMemo(() => {
        // Start getResult immediately, even while the display metadata is loading.
        const rows = messageId && replyIds?.length && !list.value?.length
          ? replyIds.map(resultId => ({ resultId, sessionId, source: 'agent' }))
          : (list.value || []).filter(r => r.resultId && (!scope || r.sessionId === scope))
        // Recharts or older results may not have a corresponding audit entry.
        if (initial && !rows.some(r => r.resultId === initial.resultId)) rows.unshift({ ...initial, rows: initial.rowCount ?? initial.rows, at: initial.createdAt ?? initial.at, sessionId })
        for (const r of reruns) if ((!scope || r.sessionId === scope) && !rows.some(item => item.resultId === r.resultId)) rows.unshift(r)
        return rows.map(row => {
          const info = loadedInfo.get(row.resultId)
          const r = mergeReplyInfo(row, info)
          const ds = datasources.find(d => d.id === r.datasourceId)
          const fields = r.fields ?? r.columns?.map(c => c.name) ?? []
          const title = r.title?.trim() || (r.logSearch && t('logs.search')) || fields.join(' · ') || r.sql?.replace(/\s+/g, ' ').trim() ||
            (list.loading ? t('pre.loading') : `${t('hist.untitled')} · ${r.resultId}`)
          const name = r.datasourceName || ds?.name || r.datasourceId
          // A connection's defaults can change after the snapshot was created.
          const queryScope = recordScope(r)
          const resource = scopePath(queryScope) || r.logstore
          const scopeLabel = scopeSummary(t, queryScope) || resource
          return { ...r, title, name, resource, scopeLabel, indexText: [title, name, scopeLabel, resource?.replaceAll(' / ', '/'), queryScope?.timeField, ...(queryScope?.indices ?? []), r.sql, r.logSearch?.keywords, r.logSearch?.level, ...fields].join(' ').toLowerCase() }
        })
      }, [list.value, list.loading, loadedInfo, initial, datasources, scope, sessionId, messageId, replyIds, t, reruns])
      const needle = search.trim().toLowerCase()
      const visible = entries.filter(r => (!source || r.datasourceId === source) && r.indexText.includes(needle))
      const index = Math.max(0, visible.findIndex(r => r.resultId === selected))
      const current = visible[index]
      const select = id => { autoSelect.current = false; setSelected(id) }
      const refresh = () => { list.reload(); if (messageId) setRetry(n => n + 1) }
      const onSnapshot = useCallback(available => {
        if (!autoSelect.current) return
        if (available) autoSelect.current = false
        else if (visible[index + 1]) setSelected(visible[index + 1].resultId)
      }, [index, entries, needle, source])
      const batch = checked ? entries.filter(r => checked.includes(r.resultId)) : []
      const hiddenCount = batch.filter(r => !r.indexText.includes(needle)).length
      const finishBatch = () => setChecked(null)
      const active = useRef(null)
      useEffect(() => {
        if (current) setSelected(current.resultId)
        active.current?.scrollIntoView?.({ block: 'nearest' })
      }, [current?.resultId])
      const addRerun = r => {
        const { resultId, datasourceId, datasourceName, title, sql, rowCount, createdAt, columns } = r
        setReruns(prev => [...prev, { resultId, datasourceId, datasourceName, ...scopeFields(recordScope(r)), sessionId: scope || undefined, title, sql, rows: rowCount, at: createdAt, fields: columns.map(c => c.name), source: 'ui' }])
        setSearch(''); setSelected(resultId)
      }
      const action = (label, icon, click, disabled) => h('button', { type: 'button', className: 'n2s-iconbtn', title: label, 'aria-label': label, onClick: click, disabled }, icon)
      return h('section', { className: 'n2s-work', 'aria-label': t('tab.results') },
        h('header', { className: 'n2s-work-head' },
          h('strong', null, fmt(t, messageId ? 'ws.replyCount' : 'ws.count', { n: visible.length })),
          h('span', { className: 'n2s-grow n2s-ellipsis n2s-work-title', title: current?.title }, current?.title),
          onHistory && h('button', { type: 'button', className: 'n2s-btn small ghost', onClick: onHistory }, t('ws.audit')),
          action(t('ws.refresh'), Icon.refresh(), refresh, list.loading),
          current && h('span', { className: 'n2s-small n2s-muted' }, `${index + 1} / ${visible.length}`),
          action(t('ws.prev'), h('span', { className: 'n2s-work-prev' }, Icon.arrow()), () => select(visible[index - 1].resultId), !index),
          action(t('ws.next'), Icon.arrow(), () => select(visible[index + 1].resultId), index + 1 >= visible.length),
          onClose && action(t('ds.close'), Icon.close(18), onClose)),
        h('div', { className: 'n2s-work-body' },
          h('aside', null,
            h('div', { className: 'n2s-work-filters' },
              h('div', { className: 'n2s-search' }, h('span', { className: 'n2s-ico' }, Icon.search()),
                h('input', { type: 'search', className: 'n2s-input', 'aria-label': t('ws.search'), placeholder: t('ws.search'), value: search, onChange: e => setSearch(e.target.value) })),
              sessionId && !messageId && h('div', { className: 'n2s-seg' }, [sessionId, ''].map(s => h('button', { key: s, type: 'button', 'aria-pressed': scope === s, onClick: () => { if (s !== scope) { setScope(s); setSource(''); finishBatch() } } }, t(s ? 'ws.session' : 'ws.all')))),
              h('select', { className: 'n2s-select', value: source, 'aria-label': t('hist.allSources'), onChange: e => { setSource(e.target.value); finishBatch() } },
                h('option', { value: '' }, t('hist.allSources')), [...new Map(entries.filter(r => r.datasourceId).map(r => [r.datasourceId, r.name]))].map(([id, name]) => h('option', { key: id, value: id }, name))),
              h('div', { className: 'n2s-batch' },
                h('button', { type: 'button', className: 'n2s-btn small ghost', 'aria-pressed': !!checked, disabled: !entries.length && !checked, onClick: () => setChecked(checked ? null : []) }, checked ? t('ds.cancel') : t('im.batch')),
                checked && h(ShareButton, { t, items: batch, batch: true, onSent: finishBatch }),
                checked && h('small', { className: 'n2s-muted' }, `${batch.length}/10`),
                hiddenCount > 0 && h('small', { className: 'n2s-batch-hidden', role: 'status' }, fmt(t, 'im.hiddenSelected', { count: hiddenCount })))),
            list.error && current && h('div', { className: 'n2s-notice err' }, list.error.message),
            h('div', { className: 'n2s-work-list' }, visible.map((r, i) => h('div', { className: 'n2s-work-item', key: r.resultId },
              checked && h('input', { type: 'checkbox', 'aria-label': fmt(t, 'im.selectResult', { title: r.title }), checked: checked.includes(r.resultId),
                disabled: batch.length >= 10 && !checked.includes(r.resultId),
                onChange: e => setChecked(e.target.checked ? [...checked, r.resultId] : checked.filter(id => id !== r.resultId)) }),
              h('button', { type: 'button', ref: i === index ? active : null, 'aria-current': i === index ? 'true' : undefined, onClick: () => select(r.resultId), title: [r.title, r.name, r.scopeLabel, sourceLabel(t, r.source), r.at && relTime(t, r.at)].filter(Boolean).join(' · ') },
                h('span', null, i + 1), h('div', null, h('b', null, r.title), h('small', null, [r.name, r.resource, r.rows != null && (r.logSearch ? fmt(t, 'logs.rows', { n: r.rows }) : fmt(t, 'result.rows', { count: r.rows }))].filter(Boolean).join(' · ')))))),
              entries.length >= 1000 && h('small', null, t('ws.limit')))),
          current ? h(WorkspaceSnapshot, { key: `${current.resultId}:${retry}`, t, entry: current, sessionId: scope || undefined, initial: initial?.resultId === current.resultId && Array.isArray(initial.rows) ? initial : null, onClose, onSnapshot, rememberInfo: messageId ? rememberInfo : null, addRerun: messageId ? null : addRerun, selecting: !!checked })
            : h('div', { className: 'n2s-work-empty', role: 'status' }, list.loading ? t('pre.loading') : list.error?.message || t(entries.length ? 'ws.none' : messageId ? 'ws.noReplyResults' : 'ws.empty'),
              !list.loading && (list.error || (messageId && !entries.length)) && h('button', { type: 'button', className: 'n2s-btn', onClick: list.reload }, Icon.refresh(), t('ws.refresh')))))
    }

    function WorkspaceSnapshot({ t, entry, sessionId, initial, onClose, onSnapshot, rememberInfo, addRerun, selecting }) {
      const snapshot = useAsync(() => initial || call('getResult', { resultId: entry.resultId }), [entry.resultId])
      const [busy, run] = useBusy()
      const [error, setError] = useState('')
      const result = snapshot.value
      useEffect(() => { if (result && result.resultId === entry.resultId) rememberInfo?.(result) }, [result, entry.resultId, rememberInfo])
      useEffect(() => {
        if (!snapshot.loading && !snapshot.error) onSnapshot(Boolean(result))
      }, [snapshot.loading, snapshot.error, result, onSnapshot])
      if (result) return h(WorkspaceDetail, { t, result, entry, onClose, selecting })
      if (snapshot.loading) return h('div', { className: 'n2s-work-empty' }, t('pre.loading'))
      return h('div', { className: 'n2s-work-empty' },
        h('div', null, error || snapshot.error?.message || t(entry.logSearch ? 'logs.expired' : addRerun ? 'result.expired' : 'ws.replyExpired')),
        !entry.logSearch && entry.sql && h('pre', { className: 'n2s-code' }, entry.sql),
        snapshot.error || !addRerun || entry.logSearch || !entry.sql ? h('button', { className: 'n2s-btn', onClick: snapshot.reload }, t('ws.refresh')) :
          addRerun && h('button', { className: 'n2s-btn', disabled: busy || !entry.datasourceId || !entry.sql, onClick: () => run(async () => {
            try { addRerun(await call('runQuery', { datasourceId: entry.datasourceId, sessionId, originalResultId: entry.resultId, ...scopeFields(recordScope(entry)), sql: entry.sql, title: entry.title })) }
            catch (e) { setError(e.message) }
          }) }, Icon.refresh(), t('result.rerun')))
    }

    function WorkspaceDetail({ t, result, entry, onClose, selecting }) {
      const log = logColumns(result)
      const sample = result.logSearch
      const [template, setTemplate] = useState(null)
      const canChart = useMemo(() => {
        if (result.logSearch) return false
        const { dimensions, metrics } = workspaceFields(result)
        return metrics.length && (result.rows.length === 1 || dimensions.length || metrics.length >= 2)
      }, [result])
      const [choice, setChoice] = useState({ type: 'auto' })
      const modes = [...(log ? ['logs'] : []), 'table', 'json', ...(canChart ? ['chart'] : [])]
      const [mode, setMode] = useState(log && log.message >= 0 ? 'logs' : 'table')
      const [filter, setFilter] = useState('')
      const [sql, setSql] = useState(false)
      const [page, setPage] = useState(0)
      const [flash, setFlash] = useFlash()
      const copySql = async () => {
        try { await navigator.clipboard.writeText(result.sql); setFlash(t('wr.copied')) }
        catch { setFlash(t('wr.copyFailed')) }
      }
      const filtered = useMemo(() => {
        const q = filter.trim().toLowerCase()
        const col = result.columns.findIndex(c => c.name === 'template')
        const rows = q || template ? result.rows.filter(row => (!template || logFocus(row[col] || '').body === template) && (!q || row.some(v => String(v).toLowerCase().includes(q)))) : result.rows
        return { ...result, rows, rowCount: rows.length, minuteSeries: q || template ? undefined : result.minuteSeries }
      }, [filter, result, template])
      const localFilter = !!(filter.trim() || template)
      const viewKey = JSON.stringify([mode, page, filter, template])
      const chooseTemplate = value => { setTemplate(value); setPage(0); setMode('logs'); setFilter('') }
      const count = filtered.rows.length
      const size = 50
      const slice = { ...filtered, rows: filtered.rows.slice(page * size, (page + 1) * size) }
      const when = result.createdAt || entry.at
      const scopeLabel = result.minuteSeries ? `${scopePath(recordScope(result))} · ${logInterval(result.minuteSeries.from, result.minuteSeries.to, result.minuteSeries.timeZone)}` : (sample || result.logExample ? scopePath(recordScope(result)) : scopeSummary(t, recordScope(result))) || entry.scopeLabel
      const icons = { logs: Icon.logs, table: Icon.table, json: Icon.json, chart: Icon.chart }
      return h('div', { className: 'n2s-work-detail' },
        h('div', { className: 'n2s-work-tools' },
          h('div', { className: 'n2s-row n2s-small n2s-muted' }, Icon.db(), h('strong', null, entry.name || result.datasourceName), scopeLabel && h('code', null, scopeLabel),
            when != null && h('time', null, new Date(when).toLocaleString(uiLocale())),
            result.elapsedMs != null && h('span', { className: 'n2s-work-elapsed' }, fmt(t, 'result.elapsed', { ms: result.elapsedMs })),
            result.hiddenColumns > 0 && h('span', { className: 'n2s-badge warn' }, fmt(t, 'policy.hiddenCount', { count: result.hiddenColumns })),
            result.filters?.length > 0 && h('span', { className: 'n2s-badge blue', title: result.filters.map(f => f.description).join('\n') }, fmt(t, 'filter.appliedCount', { count: result.filters.length })),
            flash && h('span', { role: 'status' }, flash),
            result.columns.some(c => c.masked) && h('span', { className: 'n2s-badge warn' }, t('result.masked')),
            !sample && result.truncated && h('span', { className: 'n2s-badge warn' }, t('result.truncated'))),
          h('div', { className: 'n2s-row n2s-work-actions' }, h('div', { className: 'n2s-seg', role: 'group', 'aria-label': t('ws.viewMode') }, modes.map(m => h('button', { type: 'button', key: m, 'aria-pressed': mode === m, onClick: () => setMode(m) }, icons[m](15), h('span', null, t(`ws.${m}`))))),
            h('div', { className: 'n2s-work-commands' },
            !sample && h('button', { className: 'n2s-btn small ghost', 'aria-expanded': sql, onClick: () => setSql(v => !v) }, Icon.code(), t('ws.sql')),
            h('button', { className: 'n2s-btn small ghost', disabled: !count, onClick: () => download(`${safeName(entry.title)}.csv`, new Blob([toCsv(filtered)], { type: 'text/csv;charset=utf-8' })) }, Icon.download(), t('result.csv')),
            !selecting && h(ShareButton, { t, items: [result] }),
            h(Dropdown, { label: t('result.more'), trigger: { content: Icon.more() }, items: [
              !sample && { label: t('result.copySql'), icon: Icon.copy(), onClick: copySql },
              { label: t('result.excel'), icon: Icon.download(), disabled: localFilter, onClick: () => exportExcel({ resultIds: [result.resultId], title: entry.title }) },
              entry.sessionId && fbCtx.openSession && { label: t('hist.openSession'), icon: Icon.external(), onClick: () => { onClose?.(); fbCtx.openSession(entry.sessionId) } },
            ] }))),
          !sample && sql && h('div', null, h('button', { className: 'n2s-btn small ghost', onClick: copySql }, Icon.copy(), t('result.copySql')), h('pre', { className: 'n2s-code' }, prettySql(result.sql)))),
        h('div', { className: 'n2s-row n2s-work-find' },
          template && h('div', { className: 'n2s-row n2s-log-active', style: { flexBasis: '100%', minWidth: 0 } },
            h('code', { className: 'n2s-ellipsis n2s-grow', title: template }, template),
            h('button', { type: 'button', className: 'n2s-btn small ghost', onClick: () => chooseTemplate(null) }, Icon.close(13), t('logs.clear'))),
          h('div', { className: 'n2s-search n2s-grow' }, h('span', { className: 'n2s-ico' }, Icon.search()), h('input', { type: 'search', className: 'n2s-input', placeholder: t('ws.filter'), 'aria-label': t('ws.filter'), value: filter, onChange: e => { setFilter(e.target.value); setPage(0) } })),
          h('span', { className: 'n2s-muted n2s-small', role: 'status' }, fmt(t, 'result.rows', { count: localFilter ? `${count} / ${result.rows.length}` : count })),
          sample && localFilter && h('span', { className: 'n2s-muted n2s-small', style: { flexBasis: '100%' } }, t('logs.shareAll'))),
        h('div', { className: 'n2s-work-data', key: result.logExample ? result.resultId : mode === 'chart' ? mode : viewKey },
          sample && h(LogSampleSummary, { t, result, selected: template, onSelect: chooseTemplate }),
          filtered.minuteSeries && h(MinuteSummary, { t, series: filtered.minuteSeries }),
          result.logExample && h('div', { className: 'n2s-small' }, logInterval(result.logExample.from, result.logExample.to),
            count > 0 && result.rows[0][0] > 0 && h(LogExamples, { key: result.resultId, result, sessionId: entry.sessionId, t })),
          !count ? h('div', { className: 'n2s-work-empty' }, t(localFilter ? 'ws.none' : sample ? 'logs.empty' : 'result.empty')) :
          mode === 'table' ? h(DataTable, { key: viewKey, result: slice, raw: true }) :
          mode === 'chart' ? h(WorkspaceChart, { result: filtered, t, choice, onChange: setChoice }) :
          h(WorkspaceRows, { key: viewKey, t, mode, result: slice, expandFirst: !!template && page === 0 })),
        mode !== 'chart' && count > size && h('div', { className: 'n2s-row n2s-work-pages' },
          h('button', { className: 'n2s-btn small', disabled: !page, onClick: () => setPage(page - 1) }, t('wr.prev')),
          `${page + 1} / ${Math.ceil(count / size)}`,
          h('button', { className: 'n2s-btn small', disabled: (page + 1) * size >= count, onClick: () => setPage(page + 1) }, t('wr.next'))))
    }
