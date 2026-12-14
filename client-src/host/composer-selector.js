    // ------------------------------------------------ composer selector

    // A tool can be mounted more than once when scrolling through a conversation.
    // Invalidate the session index instead of incrementing a counter on mount.
    const resultListeners = new Set()
    function useResultSignal(sessionId, resultId) {
      useEffect(() => {
        if (resultId) for (const listener of resultListeners) listener(sessionId)
      }, [sessionId, resultId])
    }

    function useResultUpdates(sessionId, reload) {
      useEffect(() => {
        if (!reload) return
        let timer
        const refresh = id => {
          if (sessionId && id && id !== sessionId) return
          clearTimeout(timer)
          timer = setTimeout(reload, 80)
        }
        resultListeners.add(refresh)
        return () => { clearTimeout(timer); resultListeners.delete(refresh) }
      }, [sessionId, reload])
    }

    function ComposerResults({ t, sessionId, datasources }) {
      const [open, setOpen] = useState(false)
      const count = useAsync(async () => {
        const rows = await call('listHistory', { sessionId, resultsOnly: true, status: 'ok', limit: 1000, compact: true }, AbortSignal.timeout(10000))
        const n = rows.filter(r => r.sessionId === sessionId && r.resultId).length
        return n >= 1000 ? '1000+' : n
      }, [sessionId])
      useResultUpdates(sessionId, count.reload)
      if (count.value == null && !count.error && !open) return null
      const label = count.error ? t('ws.retry') : fmt(t, 'ws.count', { n: count.value ?? 0 })
      return h(React.Fragment, null,
        h('button', { type: 'button', className: 'n2s-composer n2s-composer-results', title: label, 'aria-label': label,
          'aria-haspopup': 'dialog', 'aria-expanded': open, disabled: !count.value && !count.error,
          onClick: () => count.error ? count.reload() : setOpen(true) },
          Icon.table(14), h('span', null, t('tab.results')), h('b', { 'aria-live': 'polite' }, count.error ? '!' : count.value)),
        open && h(ResultDialog, { t, sessionId, datasources, onClose: () => setOpen(false) }))
    }

    function makeComposerControl(ctx) {
      function DataComposer({ sessionId, livePreset }) {
        const t = useMemo(() => ctx.locale.bind(NS), [])
        setUiLang(useSyncExternalStore(ctx.locale.subscribe.bind(ctx.locale), () => ctx.locale.getSnapshot(), () => ctx.locale.getSnapshot()))
        const info = useSyncExternalStore(sessionInfoCache.subscribe, () => sessionInfoCache.get()[sessionId], () => sessionInfoCache.get()[sessionId])
        const datasources = useStore(s => s.datasources)
        const [open, setOpen] = useState(false)
        const anchor = useRef(null)
        const menu = useRef(null)
        useEffect(() => {
          setOpen(false)
          if (!sessionId) return
          let cancelled = false
          ;(async () => {
            const fresh = pendingAsks.length > 0 && !seenSessions.has(sessionId)
            seenSessions.add(sessionId)
            if (fresh) {
              // A session already bound to a data source, or running another preset, is not ours.
              const info = await call('sessionInfo', { sessionId }).catch(() => null)
              if (cancelled) return
              const candidate = info && !info.boundDatasourceId && (livePreset || info.preset === PRESET)
              const pending = candidate ? claimPendingAsk(sessionId) : null
              if (pending) {
                const { datasourceId } = pending
                const target = recordScope(pending)
                const bind = isLogScope(target) && target.project && target.logstore
                  ? call('setSlsScope', { sessionId, datasourceId, slsScope: target })
                  : target && (target.database || target.indices?.length || target.table)
                    ? call('setQueryScope', { sessionId, datasourceId, queryScope: target })
                    : call('bindSession', { sessionId, datasourceId })
                await bind.catch(notifyError)
              }
            }
            if (!cancelled) await loadSessionInfo(sessionId)
          })()
          const onScopeChange = event => {
            if (event.detail?.sessionId === sessionId) loadSessionInfo(sessionId)
          }
          window.addEventListener('n2s-scope-change', onScopeChange)
          return () => { cancelled = true; window.removeEventListener('n2s-scope-change', onScopeChange) }
        }, [sessionId])
        useEffect(() => {
          if (!open) return
          const onDown = (e) => { if (!menu.current?.contains(e.target) && !anchor.current?.contains(e.target)) setOpen(false) }
          const onKey = (e) => { if (e.key === 'Escape') { setOpen(false); anchor.current?.focus() } }
          document.addEventListener('mousedown', onDown)
          document.addEventListener('keydown', onKey)
          menu.current?.querySelector('button')?.focus()
          return () => { document.removeEventListener('mousedown', onDown); document.removeEventListener('keydown', onKey) }
        }, [open])
        const active = Boolean(sessionId && info && (livePreset || info.preset === PRESET))
        useEffect(() => {
          if (active && !store.get().loaded) refreshDatasources()
        }, [active, sessionId])
        if (!active) return null
        const results = h(ComposerResults, { key: sessionId, t, sessionId, datasources })
        const current = datasources.find(d => d.id === info.datasourceId)
        const updateScope = async target => {
          const payload = { sessionId, datasourceId: current.id }
          const next = current.type === 'sls' && target
            ? await call('setSlsScope', { ...payload, slsScope: target })
            : await call('setQueryScope', { ...payload, queryScope: target })
          sessionInfoCache.set({ [sessionId]: next })
        }
        const picker = current && h(QueryScopePicker, {
          key: `${sessionId}:${current.id}`, t, ds: current, sessionId, scope: recordScope(info),
          onApply: updateScope, onClear: () => updateScope(null),
        })
        const rect = anchor.current?.getBoundingClientRect()
        return h(React.Fragment, null,
          h('button', { ref: anchor, type: 'button', className: 'n2s-composer', title: t('composer.title'), 'aria-haspopup': 'menu', 'aria-expanded': open, onClick: () => setOpen(v => !v) },
            Icon.db(14), h('span', null, current ? current.name : t('composer.none')), Icon.chev(10)),
          picker,
          results,
          open && rect && ReactDOM.createPortal(h('div', {
            ref: menu, className: 'n2s-menu', role: 'menu',
            style: { left: Math.max(8, rect.left), bottom: Math.max(8, window.innerHeight - rect.top + 6) },
          }, datasources.length === 0 && h('div', { className: 'n2s-muted n2s-small', style: { padding: '6px 10px' } }, t('ds.none')),
          datasources.map(ds => h('button', {
            key: ds.id, type: 'button', role: 'menuitemradio', 'aria-checked': ds.id === info.datasourceId,
            onClick: async () => {
              setOpen(false)
              await call('bindSession', { sessionId, datasourceId: ds.id }).catch(e => notifyError(e))
              await loadSessionInfo(sessionId)
            },
          }, h('span', { className: 'check' }, ds.id === info.datasourceId ? Icon.check() : null), h('span', { className: 'n2s-grow n2s-ellipsis' }, ds.name), h('span', { className: 'n2s-muted n2s-small n2s-ellipsis' }, typeLabel(t, ds.type || 'mysql'))))), document.body))
      }
      function LiveComposer({ sessionId, useSessions }) {
        const preset = useSessions(state => state.byId[sessionId]?.projectionValues?.agentPreset)
        return preset === PRESET ? h(DataComposer, { key: sessionId, sessionId, livePreset: true }) : null
      }
      return function Nl2SqlComposerControl({ sessionId, useSessions }) {
        if (!sessionId) return null
        // New sessions can change preset without changing their id. Do not even
        // mount data hooks during selection or in an unrelated conversation.
        return useSessions ? h(LiveComposer, { sessionId, useSessions }) : h(DataComposer, { key: sessionId, sessionId })
      }
    }
