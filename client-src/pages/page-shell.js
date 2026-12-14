    // ---------------------------------------------------------- page shell
    // Everyday tabs on top; administration lives behind one "管理" tab with
    // a left-hand section nav. The current location is kept in the URL hash-free
    // local state and remembered per browser (localStorage) so a refresh lands
    // where the user was.

    const PRIMARY_TABS = ['ask', 'results', 'dashboard', 'schema', 'knowledge', 'history']
    const BASE_ADMIN_SECTIONS = ['sources', 'members', 'automation', 'push', 'settings']
    // Feature sections (extend.adminSections) go before 设置.
    const adminSections = () => [...BASE_ADMIN_SECTIONS.slice(0, -1), ...extend.adminSections.map(x => x.id), 'settings']
    // Nav groups: feature sections are grouped by purpose so the list stays scannable.
    const NAV_GROUP_OF = { sources: 'core', members: 'core', automation: 'core', push: 'core', health: 'insight', reconcile: 'insight', goals: 'insight', digests: 'insight', milestones: 'insight', subscriptions: 'insight', bitable: 'connect', mcp: 'connect', settings: 'end' }
    const navGroupOf = (k) => NAV_GROUP_OF[k] ?? extend.adminSections.find(x => x.id === k)?.group ?? 'insight'
    const NAV_GROUP_ORDER = ['core', 'insight', 'connect', 'end']
    const NAV_KEY = 'nl2sql:nav'

    function loadNav() {
      try { const v = JSON.parse(localStorage.getItem(NAV_KEY) ?? 'null'); if (v && (PRIMARY_TABS.includes(v.tab) || v.tab === 'admin')) return v } catch {}
      return { tab: 'ask', section: 'sources', sub: null }
    }

    const AdminIcons = {
      sources: () => Icon.db(15),
      members: () => svg(15, [h('circle', { key: 1, cx: 6, cy: 5.5, r: 2.5 }), h('path', { key: 2, d: 'M1.5 13.5c.6-2.4 2.3-3.8 4.5-3.8s3.9 1.4 4.5 3.8M11 3.2a2.4 2.4 0 0 1 0 4.6M12.6 9.9c1 .6 1.7 1.8 2 3.6' })]),
      automation: () => svg(15, [h('circle', { key: 1, cx: 8, cy: 8.5, r: 5.5 }), h('path', { key: 2, d: 'M8 5.5v3l2 1.5M6 1.5h4' })]),
      push: () => Icon.send(15),
      settings: () => svg(15, [h('path', { key: 1, d: 'M2.5 4.5h7M12.5 4.5h1M2.5 11.5h1M6.5 11.5h7' }), h('circle', { key: 2, cx: 11, cy: 4.5, r: 1.5 }), h('circle', { key: 3, cx: 5, cy: 11.5, r: 1.5 })]),
    }

    function AdminArea({ t, ctx, section, sub, onNavigate, ds, datasources, onBrowse }) {
      const counts = useAsync(() => Promise.all([call('listAlerts').catch(() => []), call('listReports').catch(() => []), call('listChannels').catch(() => []), call('listUsers').catch(() => [])]), [section], [])
      const [alerts, reports, channels, users] = counts.value ?? []
      const badge = { sources: datasources.length, members: users?.length, automation: (alerts?.length ?? 0) + (reports?.length ?? 0), push: channels?.length }
      const firing = (alerts ?? []).filter(a => a.state === 'firing').length
      const autoSub = sub === 'reports' ? 'reports' : 'alerts'
      return h('div', { className: 'n2s-admin' },
        h('nav', { className: 'n2s-adminnav', 'aria-label': t('tab.admin') },
          NAV_GROUP_ORDER.flatMap(g => {
            const keys = adminSections().filter(k => navGroupOf(k) === g)
            if (!keys.length) return []
            return [g !== 'core' && g !== 'end' && h('div', { key: `g:${g}`, className: 'n2s-adminnav-group', role: 'presentation' }, t(`admin.group.${g}`)), g === 'end' && h('div', { key: 'g:end', className: 'n2s-adminnav-sep', role: 'presentation' }), ...keys.map(k => h('button', { key: k, type: 'button', className: 'n2s-adminnav-item', 'aria-current': section === k ? 'page' : undefined, onClick: () => onNavigate({ section: k, sub: null }) },
            h('span', { className: 'ico', 'aria-hidden': true }, (AdminIcons[k] ?? extend.adminSections.find(x => x.id === k)?.icon ?? (() => Icon.chart(15)))()),
            h('span', { className: 'n2s-grow' }, extend.adminSections.find(x => x.id === k)?.label(t) ?? t(`admin.${k}`)),
            k === 'automation' && firing > 0 ? h('span', { className: 'n2s-navbadge err', title: t('al.firing') }, firing) : badge[k] ? h('span', { className: 'n2s-navbadge' }, badge[k]) : null))].filter(Boolean)
          })),
        h('div', { className: 'n2s-adminbody' },
          section === 'sources' ? h(SourcesTab, { t, datasources, onBrowse }) :
          section === 'members' ? h(MembersTab, { t, datasources }) :
          section === 'automation' ? h(React.Fragment, null,
            h('div', { className: 'n2s-seg', role: 'tablist', style: { marginBottom: 16 } },
              ['alerts', 'reports'].map(k => h('button', { key: k, type: 'button', role: 'tab', 'aria-selected': autoSub === k, 'aria-pressed': autoSub === k, onClick: () => onNavigate({ section, sub: k }) }, t(`tab.${k}`),
                k === 'alerts' && alerts?.length ? h('span', { className: 'n2s-faint', style: { marginLeft: 6 } }, alerts.length) : null,
                k === 'reports' && reports?.length ? h('span', { className: 'n2s-faint', style: { marginLeft: 6 } }, reports.length) : null))),
            autoSub === 'alerts' ? h(AlertsTab, { t, ds, datasources }) : h(ReportsTab, { t, ds, datasources, onOpenSession: (id) => ctx.uiWorkspace.openSession(id), onOpenSchedules: () => ctx.layout.selectPanel('schedules') })) :
          section === 'push' ? h(PushTab, { t }) :
          extend.adminSections.some(x => x.id === section) ? h(extend.adminSections.find(x => x.id === section).Component, { t, ds, datasources, onNavigate }) :
          h(SettingsPage, { t, datasources, onNavigate })))
    }

    function makePage(ctx) {
      return function Nl2SqlPage() {
        const t = useMemo(() => ctx.locale.bind(NS), [])
        const localeSnap = useSyncExternalStore(ctx.locale.subscribe.bind(ctx.locale), () => ctx.locale.getSnapshot(), () => ctx.locale.getSnapshot())
        setUiLang(localeSnap)
        const { datasources, loaded, error } = useStore(s => s)
        const [nav, setNavState] = useState(loadNav)
        const setNav = useCallback((patch) => setNavState(n => { const next = { ...n, ...patch }; try { localStorage.setItem(NAV_KEY, JSON.stringify(next)) } catch {} return next }), [])
        // Leaving 管理 → 设置 with unsaved settings asks first (SettingsPage sets fbCtx.settingsDirty).
        const navRef = useRef(nav)
        navRef.current = nav
        const guardedNav = useCallback(async (patch) => {
          const cur = navRef.current
          const next = { ...cur, ...patch }
          const inSettings = cur.tab === 'admin' && cur.section === 'settings'
          const leaving = inSettings && (next.tab !== 'admin' || next.section !== 'settings')
          if (leaving && fbCtx.settingsDirty) {
            const ok = await confirmDialog({ title: t('set.leaveTitle'), message: t('set.leaveMsg'), confirmLabel: t('set.leaveOk'), danger: true })
            if (!ok) return false
            fbCtx.settingsDirty = false
          }
          setNav(patch)
          return true
        }, [])
        useEffect(() => { refreshDatasources() }, [])
        const ds = datasources.find(d => d.current) ?? datasources[0]
        const needsSource = loaded && datasources.length === 0 && ['schema', 'knowledge'].includes(nav.tab)
        // Tab navigation keeps the page selection without moving a running chat.
        const pageScopes = useRef(new Map())
        const pageKey = d => JSON.stringify([d?.id, d?.type, d?.host, d?.port, d?.user, d?.updatedAt])
        const initialScope = pageScopes.current.get(pageKey(ds))
        const rememberScope = scope => {
          if (scope) pageScopes.current.set(pageKey(ds), scope)
          else pageScopes.current.delete(pageKey(ds))
        }
        const onBrowse = async (connection, scope) => {
          if (connection.id !== ds?.id) {
            await call('setCurrent', { id: connection.id })
            await refreshDatasources()
            const current = store.get()
            if (current.error || !current.datasources.some(d => d.id === connection.id && d.current)) throw new Error(current.error || t('scope.switchFailed'))
          }
          pageScopes.current.set(pageKey(connection), scope)
          await guardedNav({ tab: 'ask' })
        }
        const ask = useCallback((question, queryScope) => {
          if (!ds) return
          const scope = queryScope ?? initialScope ?? (ds.type === 'sls' ? slsPickerScope(ds) : undefined)
          const pending = addPendingAsk(ds.id, question, scope)
          // The first turn may start before the composer can bind its new session.
          const prefix = ds.type === 'sls' ? `[SLS ${JSON.stringify({ datasource: ds.id, ...scope })}]` : `[queryScope ${JSON.stringify({ datasource: ds.id, queryScope: scope })}]`
          const prompt = scope && (ds.type === 'sls' || JSON.stringify(scope) !== JSON.stringify(scopeDefaults(ds))) ? `${prefix}\n${question}` : question
          try {
            const r = ctx.uiWorkspace.startSession(undefined, { agentPreset: PRESET, prompt, whenDraftExists: 'replace' })
            // Hosts that return the new session id (directly or as a promise) pin the ask to it.
            const adopt = (id) => { if (typeof id === 'string' && id) pending.sessionId = id }
            if (r && typeof r.then === 'function') r.then(adopt, () => {}); else adopt(r)
          } catch (e) {
            const i = pendingAsks.indexOf(pending); if (i >= 0) pendingAsks.splice(i, 1)
            notifyError(e)
          }
        }, [ds, initialScope])
        fbCtx.openSession = (id) => ctx.uiWorkspace.openSession(id)
        fbCtx.navigate = (patch) => { guardedNav(patch) }
        const tabs = [...PRIMARY_TABS, 'admin']
        const onTabKey = (e) => {
          if (e.key !== 'ArrowRight' && e.key !== 'ArrowLeft') return
          const i = tabs.indexOf(nav.tab)
          const next = tabs[(i + (e.key === 'ArrowRight' ? 1 : tabs.length - 1)) % tabs.length]
          guardedNav({ tab: next }).then(ok => { if (ok) setTimeout(() => document.getElementById(`n2s-tab-${next}`)?.focus(), 0) })
        }
        const tabBtn = (k) => h('button', { key: k, type: 'button', role: 'tab', id: `n2s-tab-${k}`, className: `n2s-tab${k === 'admin' ? ' admin' : ''}`, tabIndex: nav.tab === k ? 0 : -1, 'aria-selected': nav.tab === k, onClick: () => { guardedNav({ tab: k }) } },
          k === 'admin' && AdminIcons.settings(), t(`tab.${k}`))
        const status = ds?.lastTestOk == null ? 'off' : ds.lastTestOk ? '' : 'err'
        const showPicker = datasources.length > 0 && !['admin', 'results', 'history'].includes(nav.tab)
        return h('div', { className: 'n2s-page' },
          h('div', { className: 'n2s-scroll' }, h('div', { className: `n2s-content${['admin', 'results'].includes(nav.tab) ? ' wide' : ''}` },
            h('div', { className: 'n2s-top' },
              h('div', { className: 'n2s-heading' },
                h('h1', null, t('page.title')),
                h('span', { className: 'n2s-grow' }),
                showPicker && h('label', { className: 'n2s-dspill', title: ds ? sourceLocation(t, ds) : '' },
                  h('span', { className: `n2s-dot ${status}` }),
                  h('span', { className: 'name' }, ds?.name ?? '—'),
                  ds && h('span', { className: 'meta' }, typeLabel(t, ds.type)),
                  Icon.chev(10),
                  h('select', { 'aria-label': t('ds.select'), value: ds?.id ?? '', onChange: async (e) => { const id = e.target.value; try { await call('setCurrent', { id }) } catch (err) { notifyError(err) } refreshDatasources() } },
                    datasources.map(d => h('option', { key: d.id, value: d.id }, [d.name, typeLabel(t, d.type), d.type === 'sls' ? slsDefaultLocation(t, d) : d.type !== 'sqlite' && d.database].filter(Boolean).join(' · ')))))),
              h('div', { className: 'n2s-tabs', role: 'tablist', 'aria-label': t('page.title'), onKeyDown: onTabKey }, PRIMARY_TABS.map(tabBtn), h('span', { className: 'n2s-grow' }), tabBtn('admin'))),
            h('div', { className: 'n2s-body', role: 'tabpanel', 'aria-labelledby': `n2s-tab-${nav.tab}` },
              error && h('div', { className: 'n2s-notice err', style: { marginBottom: 12 } }, error),
              !loaded ? h('div', { style: { display: 'grid', gap: 12 } }, h('div', { className: 'n2s-skel', style: { height: 120 } }), h('div', { className: 'n2s-skel', style: { height: 60 } })) :
                needsSource ? h(EmptySourceHint, { t, onGo: () => guardedNav({ tab: 'admin', section: 'sources' }) }) :
                nav.tab === 'ask' ? h(AskTab, { t, ds, initialScope, rememberScope, datasources, onAsk: ask, presetReady: true, onNavigate: guardedNav }) :
                nav.tab === 'schema' ? h(SchemaTab, { key: JSON.stringify([ds.id, initialScope]), t, ds, initialScope, rememberScope, onAskTable: (tb, scope) => ask(fmt(t, 'ask.tablePrompt', { name: tb.name, comment: paren(tb.comment) }), scope) }) :
                nav.tab === 'knowledge' ? h(KnowledgeTab, { key: `kb:${ds?.id ?? ''}`, t, ds, initialScope, rememberScope }) :
                nav.tab === 'results' ? h(ResultWorkspace, { t, datasources, onHistory: () => guardedNav({ tab: 'history' }) }) :
                nav.tab === 'history' ? h(HistoryTab, { t, datasources, onOpenSession: (id) => ctx.uiWorkspace.openSession(id) }) :
                nav.tab === 'dashboard' ? h(DashboardTab, { t, ds, datasources }) :
                h(AdminArea, { t, ctx, section: adminSections().includes(nav.section) ? nav.section : 'sources', sub: nav.sub, onNavigate: guardedNav, ds, datasources, onBrowse })))))
      }
    }

    function EmptySourceHint({ t, onGo }) {
      return h('div', { className: 'n2s-empty' },
        h('h3', null, t('ds.empty')),
        h('div', null, t('ds.emptyHint')),
        h('button', { type: 'button', className: 'n2s-btn primary', onClick: onGo }, t('ds.goAdd')))
    }

    function typeLabel(t, type) {
      return type === 'sqlite' || type === 'sls' ? t(`type.${type}`) : (TYPE_LABEL[type] ?? type)
    }
