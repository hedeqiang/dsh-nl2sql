    /**
     * Show just the next setup action.
     * Hidden once every required step is done or the user dismisses it.
     */
    function Onboarding({ t, ds, onNavigate, onAsk, examples, queryScope }) {
      const st = useAsync(() => call('onboardingStatus').catch(() => null), [ds?.id, ds?.schemaAnalyzedAt], [])
      const [busy, setBusy] = useState(false)
      const v = st.value
      if (!v || v.dismissed) return null
      const steps = [
        { key: 'connect', done: v.hasDatasource, action: () => onNavigate({ tab: 'admin', section: 'sources' }) },
        { key: 'analyze', done: v.analyzed, action: async () => { if (!ds) return; setBusy(true); try { await call('analyzeSchema', { id: ds.id, ...scopeFields(queryScope), refresh: true }); await refreshDatasources(); st.reload(); notify(t('ob.analyzed'), 'ok') } catch (e) { notifyError(e) } setBusy(false) } },
        { key: 'ask', done: v.askedQuestion, action: () => examples[0] && onAsk(examples[0]) },
      ]
      const current = steps.find(x => !x.done)
      if (!current) return null
      const dismiss = async () => { try { await call('dismissOnboarding', { dismissed: true }); st.reload() } catch (e) { notifyError(e) } }
      return h('section', { className: 'n2s-onboard n2s-row', 'aria-label': t('ob.title') },
        h('span', { className: 'n2s-muted n2s-small' }, t('ob.title'), ' · ', steps.indexOf(current) + 1, '/3'),
        h('span', { className: 'n2s-grow', title: t(`ob.${current.key}.desc`) }, t(`ob.${current.key}`)),
        h('button', { type: 'button', className: 'n2s-btn small', disabled: busy || (current.key !== 'connect' && !ds), onClick: current.action }, busy && h('span', { className: 'n2s-spin' }), t(`ob.${current.key}.cta`)),
        h('button', { type: 'button', className: 'n2s-iconbtn', title: t('ob.dismiss'), 'aria-label': t('ob.dismiss'), onClick: dismiss }, Icon.close(13)))
    }

    function AskTab({ t, ds, datasources, onAsk, presetReady, onNavigate, initialScope, rememberScope }) {
      const [question, setQuestion] = useState('')
      const [sql, setSql] = useState('')
      const [running, setRunning] = useState(false)
      const [result, setResult] = useState(null)
      const [plan, setPlan] = useState(null)
      const [error, setError] = useState(null)
      const [exOffset, setExOffset] = useState(0)
      const [recentOpen, setRecentOpen] = useState(true)
      const [hiddenRecent, setHiddenRecent] = useState(() => new Set())
      const [override, setOverride] = useState(initialScope)
      const [mode, setMode] = useState('ask')
      const sqlOpen = mode === 'sql'
      const logsOpen = mode === 'logs' && ds?.type === 'sls'
      const drafts = useRef(new Map())
      const isSls = ds?.type === 'sls'
      // Data source switched: reset paging and per-source results during render, so the
      // first request for the new source already uses offset 0 (no extra fetch).
      const sourceKey = JSON.stringify([ds?.id, ds?.type, ds && scopeDefaults(ds)])
      const [stateFor, setStateFor] = useState(sourceKey)
      if (stateFor !== sourceKey) {
        setStateFor(sourceKey)
        if (mode === 'logs' && !isSls) setMode('ask')
        drafts.current.clear()
        setOverride(initialScope)
        setExOffset(0); setSql(''); setHiddenRecent(new Set())
        setResult(null); setPlan(null); setError(null)
      }
      const queryScope = ds ? scopeDefaults(ds, stateFor === sourceKey ? override : initialScope) : undefined
      const ready = !!ds && scopeReady(ds, queryScope)
      const scopeKey = JSON.stringify([ds?.id, queryScope])
      const changeScope = next => {
        const target = scopeDefaults(ds, next)
        // Drafts follow the selected resource. Adjusting only the time window keeps the SQL.
        const draftKey = ({ lookbackMinutes, ...resource } = {}) => JSON.stringify(resource)
        if (ready && draftKey(queryScope) !== draftKey(target)) {
          drafts.current.set(draftKey(queryScope), sql)
          setSql(drafts.current.get(draftKey(target)) ?? '')
        }
        rememberScope(next); setOverride(next); setExOffset(0); setHiddenRecent(new Set())
        setResult(null); setPlan(null); setError(null)
      }
      const ask = q => onAsk(q, queryScope)
      const askAgain = r => onAsk(r.question, recordScope(r) ?? queryScope)
      const pageOffset = stateFor === sourceKey ? exOffset : 0
      // Scoped by data source + language: within one source the previous page stays on
      // screen while the next loads (no flicker on 换一批); another source's never does.
      const sugg = useAsync(() => (ds ? call('askSuggestions', { datasourceId: ds.id, ...scopeFields(queryScope), locale: uiLang, offset: pageOffset, pageSize: 3, recentLimit: 3 }).catch(() => null) : null), [scopeKey, ds?.schemaAnalyzedAt, uiLang, pageOffset], [scopeKey, uiLang])
      useEffect(() => { if (sugg.value && !sugg.stale) setHiddenRecent(new Set()) }, [sugg.value])
      const data = sugg.value
      const examples = data?.examples?.length ? data.examples : isSls ? [t('ask.slsPlaceholder')] : [t('ask.ex.tables'), t('ask.ex.biggest')]
      const canShuffle = (data?.total ?? 0) > (data?.pageSize ?? 3)
      const recentKey = r => JSON.stringify([r.question, recordScope(r)])
      const recent = (data?.recent ?? []).filter(r => !hiddenRecent.has(recentKey(r)))
      const removeRecent = async (r) => {
        const q = [r.question, scopeSummary(t, recordScope(r))].filter(Boolean).join(' · ')
        if (!await confirmDialog({ title: t('ask.deleteRecent'), message: fmt(t, 'ask.deleteRecentMsg', { q }), confirmLabel: t('ds.delete'), danger: true })) return
        const key = recentKey(r)
        setHiddenRecent(x => new Set(x).add(key))
        try {
          const res = await call('deleteHistory', { title: r.question, datasourceId: ds.id, ...(recordScope(r) ? scopeFields(recordScope(r)) : { queryScope: null, ...(isSls ? { slsScope: null } : {}) }) })
          notify(fmt(t, 'ask.deletedN', { n: res.deleted }), 'ok')
        } catch (e) { notifyError(e); setHiddenRecent(x => { const n = new Set(x); n.delete(key); return n }) }
      }
      const currentScope = useRef(scopeKey)
      currentScope.current = scopeKey
      const run = async (confirmScan = false) => {
        if (!ready || currentScope.current !== scopeKey) return
        const forId = ds.id
        setRunning(true); setError(null)
        try {
          const r = await call('runQuery', { sql, datasourceId: forId, ...scopeFields(queryScope), title: '', confirmScan })
          if (currentScope.current === scopeKey) setResult(r)
        } catch (e) {
          if (e.code === 'nl2sql/scan-guard' && currentScope.current === scopeKey && await confirmDialog({ title: t('sql.confirmScan'), message: e.message })) { setRunning(false); return run(true) }
          if (currentScope.current === scopeKey) setError(e.message)
        }
        setRunning(false)
      }
      const explain = async () => {
        if (!ready) return
        setRunning(true); setError(null)
        try { const p = await call('explain', { sql, datasourceId: ds.id, ...scopeFields(queryScope) }); if (currentScope.current === scopeKey) setPlan(p) } catch (e) { if (currentScope.current === scopeKey) setError(e.message) }
        setRunning(false)
      }
      const submit = () => { if (ds && presetReady && question.trim()) { ask(question.trim()); setQuestion('') } }
      const [uploading, setUploading] = useState(false)
      const tableCount = ds?.tableCount ?? data?.tableCount
      const sourceHint = !ds ? t('ask.hint') : !ready
        ? t(logsOpen ? 'logs.range' : isSls ? (sqlOpen ? 'ask.slsSqlScope' : 'ask.slsChoose') : (sqlOpen ? 'scope.sqlRequired' : 'scope.choose'))
        : isSls || override ? '' : fmt(t, !ds.schemaAnalyzedAt ? 'ask.heroSubNoSchema' : tableCount ? 'ask.heroSub' : 'ask.heroSubShort', { name: ds.name, tables: tableCount })
      const placeholder = ds?.type === 'sls' ? t('ask.slsPlaceholder') : t('ask.placeholder')
      return h('div', null,
        h('div', { className: 'n2s-ask-head' },
          h('div', { className: 'n2s-seg', role: 'group', 'aria-label': t('tab.ask'), style: { maxWidth: '100%' } },
            h('button', { type: 'button', 'aria-pressed': !sqlOpen && !logsOpen, onClick: () => setMode('ask') }, Icon.spark(14), t('ask.natural')),
            h('button', { type: 'button', 'aria-pressed': sqlOpen, disabled: !ds, onClick: () => setMode('sql') }, Icon.code(14), t('ask.sql')),
            isSls && h('button', { type: 'button', 'aria-pressed': logsOpen, onClick: () => setMode('logs') }, Icon.logs(14), t('logs.search'))),
          ds && h('div', { className: 'n2s-row', style: { minWidth: 0, gap: 4 } },
            h('span', { className: 'n2s-small n2s-muted' }, t('sls.scope')),
            h(QueryScopePicker, { key: ds.id, t, ds, scope: queryScope, onApply: changeScope, onClear: override ? () => changeScope(null) : undefined, disabled: running })),
          sourceHint && h('span', { className: `n2s-small n2s-muted${isSls ? '' : ' n2s-ellipsis'}`, title: sourceHint }, sourceHint)),
        uploading && h(UploadDialog, { t, datasources, onClose: () => setUploading(false), onDone: async (res) => { await call('setCurrent', { id: res.datasourceId }).catch(() => {}); await refreshDatasources(); notify(t('up.askHint'), 'ok', 5000) } }),
        logsOpen ? h(LogSearch, { key: scopeKey, t, ds, queryScope, ready }) : sqlOpen && ds ? h('div', { className: 'n2s-direct' },
          h('div', { className: 'n2s-sqlbox' },
            h('textarea', { 'aria-label': t('ask.sql'), value: sql, onChange: e => setSql(e.target.value), placeholder: 'SELECT …', spellCheck: false, onKeyDown: (e) => { if (e.key === 'Enter' && (e.metaKey || e.ctrlKey) && sql.trim() && !running) run() } }),
            h('div', { className: 'n2s-sqlbar' },
              h('span', { className: 'n2s-faint n2s-small n2s-grow' }, h('kbd', { className: 'n2s-kbd' }, '⌘'), ' ', h('kbd', { className: 'n2s-kbd' }, '↵'), ' ', t('ask.run'), ' · ', t('ask.readonly')),
              h('button', { type: 'button', className: 'n2s-btn small', disabled: !sql.trim() || running || !ready, onClick: explain }, t('sql.explain')),
              h('button', { type: 'button', className: 'n2s-btn small primary', disabled: !sql.trim() || running || !ready, onClick: () => run(false) }, running ? h('span', { className: 'n2s-spin' }) : null, t('ask.run')))),
          error && h('div', { className: 'n2s-notice err', style: { marginTop: 10 } }, error),
          plan && h('div', { className: 'n2s-card', style: { marginTop: 12 } },
            h('div', { className: 'n2s-row', style: { marginBottom: 10 } }, h('span', { className: 'n2s-h2', style: { margin: 0 } }, t('sql.plan')), h('span', { className: 'n2s-grow' }), h('button', { type: 'button', className: 'n2s-iconbtn', 'aria-label': t('ds.close'), onClick: () => setPlan(null) }, Icon.close())),
            h(PlanTable, { plan: plan.plan, t })),
          result && h('div', { className: 'n2s-card', style: { marginTop: 12 } }, h(ResultView, { result, t, hideSql: true }))) : h(React.Fragment, null,
          h('div', { className: 'n2s-askbox' },
            h('textarea', {
              'aria-label': placeholder, placeholder, value: question, rows: 3, disabled: !ds,
              onChange: e => setQuestion(e.target.value),
              onKeyDown: (e) => { if (e.key === 'Enter' && !e.shiftKey && !e.nativeEvent.isComposing) { e.preventDefault(); submit() } },
            }),
            h('div', { className: 'n2s-askbar' },
              h('button', { type: 'button', className: 'n2s-btn small ghost', onClick: () => setUploading(true), title: t('up.askLink'), 'aria-label': t('up.askLink') }, Icon.up(13), h('span', { className: 'n2s-hide-narrow' }, t('up.short'))),
              h('span', { className: 'n2s-faint n2s-small n2s-grow n2s-hide-narrow', style: { textAlign: 'right' } }, h('kbd', { className: 'n2s-kbd' }, '↵'), ' ', t('ask.enterHint'), '  ', h('kbd', { className: 'n2s-kbd' }, '⇧ ↵'), ' ', t('ask.newline')),
              h('span', { className: 'n2s-grow n2s-show-narrow' }),
              h('button', { type: 'button', className: 'n2s-btn primary', disabled: !question.trim() || !presetReady || !ds, onClick: submit }, t('ask.start'), Icon.arrow(14)))),
          ready && h(Onboarding, { key: scopeKey, t, ds, onNavigate, onAsk: ask, examples, queryScope }),
          ...extend.askPanels.map((C, k) => h(C, { key: `ap${k}`, t, ds, onAsk: ask, onNavigate, ...scopeFields(queryScope) })),
          ds && h(React.Fragment, null,
            h('div', { className: 'n2s-sectlabel' }, t('ask.try'), h('span', { className: 'n2s-grow' }),
              canShuffle && h('button', { type: 'button', className: 'n2s-link n2s-small n2s-shuffle', disabled: sugg.loading, 'aria-label': t('ask.shuffle'), onClick: () => setExOffset(data?.nextOffset ?? 0) },
                h('span', { className: sugg.loading ? 'n2s-spinning' : undefined, 'aria-hidden': true }, Icon.refresh(12)), t('ask.shuffle'))),
            !data && sugg.loading ? h('div', { className: 'n2s-examples' }, [0, 1, 2].map(i => h('div', { key: i, className: 'n2s-skel', style: { height: 44 } }))) :
              h('div', { className: 'n2s-examples' }, examples.map(q => h('button', { key: q, type: 'button', className: 'n2s-example', disabled: !ds, onClick: () => ask(q) }, h('span', { className: 'n2s-ico' }, Icon.spark(14)), h('span', null, q)))),
            recent.length > 0 && h(React.Fragment, null,
              h('div', { className: 'n2s-sectlabel' }, h('button', { type: 'button', className: 'n2s-link n2s-small', 'aria-expanded': recentOpen, onClick: () => setRecentOpen(v => !v) }, t('ask.recent'), Icon.chev(10)), h('span', { className: 'n2s-grow' }), h('button', { type: 'button', className: 'n2s-link n2s-small', onClick: () => onNavigate({ tab: 'history' }) }, t('ask.allHistory'))),
              recentOpen && h('div', { className: 'n2s-recent' }, recent.map(r => h('div', { key: recentKey(r), className: 'n2s-recent-row' },
                h('span', { className: `n2s-dot ${r.status === 'error' ? 'err' : r.status === 'blocked' ? 'warn' : ''}`, 'aria-hidden': true }),
                h('span', { className: 'n2s-grow n2s-ellipsis', title: r.question }, r.question),
                scopePath(recordScope(r)) && h('span', { className: 'n2s-muted n2s-small n2s-ellipsis', title: scopeSummary(t, recordScope(r)), style: { maxWidth: '30%' } }, scopePath(recordScope(r))),
                h('span', { className: 'n2s-faint n2s-small n2s-hide-narrow' }, relTime(t, r.at)),
                h('button', { type: 'button', className: 'n2s-btn small ghost', onClick: () => r.sessionId ? fbCtx.openSession?.(r.sessionId) : askAgain(r) }, t(r.sessionId ? 'ask.openSession' : 'ask.askAgain')),
                h(Dropdown, { label: `${t('result.more')} · ${r.question}`, trigger: { content: Icon.more() }, items: [
                  r.sessionId && { label: t('ask.askAgain'), onClick: () => askAgain(r) },
                  { label: t('ask.deleteRecent'), icon: Icon.trash(14), danger: true, onClick: () => removeRecent(r) },
                ] }))))))))
    }

    /** "3 分钟前" style relative time in the UI language; future or older than a week → the date. */
    function relTime(t, at) {
      if (!at) return ''
      const d = (Date.now() - at) / 1000
      if (d < -60) return new Date(at).toLocaleDateString(uiLocale())
      if (d < 60) return t('time.justNow')
      if (d < 3600) return fmt(t, 'time.minAgo', { n: Math.floor(d / 60) })
      if (d < 86400) return fmt(t, 'time.hourAgo', { n: Math.floor(d / 3600) })
      if (d < 86400 * 7) return fmt(t, 'time.dayAgo', { n: Math.floor(d / 86400) })
      return new Date(at).toLocaleDateString(uiLocale())
    }

    function PlanTable({ plan }) {
      if (!plan?.length) return null
      const cols = Object.keys(plan[0])
      return h('div', { className: 'n2s-table-wrap' }, h('table', { className: 'n2s-table' },
        h('thead', null, h('tr', null, cols.map(c => h('th', { key: c }, c)))),
        h('tbody', null, plan.map((r, i) => h('tr', { key: i }, cols.map(c => {
          const v = r[c]
          const warn = c === 'type' && String(v).toUpperCase() === 'ALL'
          return h('td', { key: c, className: v === null ? 'null' : undefined, style: warn ? { color: 'var(--dsw-alias-state-warn-primary)', fontWeight: 600 } : undefined }, v === null ? 'NULL' : String(v))
        }))))))
    }
