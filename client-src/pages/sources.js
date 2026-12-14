    function FileTables({ t, ds }) {
      const list = useAsync(() => call('listFileTables', { datasourceId: ds.id }), [ds.id, ds.schemaAnalyzedAt], [ds.id])
      const tables = list.value ?? []
      if (!tables.length) return null
      return h('div', { className: 'n2s-chips', style: { marginTop: 6 } }, tables.map(tb => h('span', { key: tb.name, className: 'n2s-badge', title: `${tb.source ?? ''} · ${new Date(tb.updatedAt ?? tb.createdAt).toLocaleString()}` },
        `${tb.name} · ${formatCompact(tb.rows)}`,
        h('button', { type: 'button', className: 'n2s-iconbtn', style: { width: 16, height: 16 }, 'aria-label': `${t('ds.delete')} ${tb.name}`, onClick: async () => { if (await confirmDialog({ title: fmt(t, 'up.dropConfirm', { name: tb.name }), danger: true })) { try { await call('dropFileTable', { datasourceId: ds.id, table: tb.name }) } catch (e) { notifyError(e) } list.reload(); refreshDatasources() } } }, Icon.close(10)))))
    }

    function connectionSummary(t, type, info) {
      if (type === 'sls' && info.tableCount === 0) return `${t('ds.slsRegionOk')} ${info.latencyMs} ms`
      if ((type === 'mysql' || type === 'postgres') && info.tableCount === 0 && !info.database && info.warnings?.length) return `${t('scope.connectionOk')} ${info.latencyMs} ms`
      const engine = type === 'mysql' ? `MySQL ${info.version}` : info.version || typeLabel(t, type)
      const key = type === 'elasticsearch' ? 'ds.indexCount' : type === 'sls' ? 'ds.storeCount' : 'ds.tableCount'
      return fmt(t, 'ds.testOk', { version: engine, resources: fmt(t, key, { count: info.tableCount ?? '?' }), latency: info.latencyMs })
    }

    function slsScopePath(scope) {
      return [scope?.project, scope?.logstore].filter(Boolean).join(' / ')
    }

    function slsScopeSummary(t, scope) {
      const name = slsScopePath(scope)
      return name && scope.lookbackMinutes ? fmt(t, 'ask.slsScope', { name, minutes: scope.lookbackMinutes }) : name
    }

    function slsDefaultLocation(t, ds) {
      return [ds.database, ds.logstore || t('ds.slsDynamic')].filter(Boolean).join(' / ')
    }

    function sourceLocation(t, ds) {
      if (ds.type === 'sqlite') return t('up.localDesc')
      if (ds.type === 'sls') return [ds.host, slsDefaultLocation(t, ds)].filter(Boolean).join(' · ')
      return `${ds.host}:${ds.port}/${ds.database || t('scope.whenQuerying')}${ds.schemas ? ` (${ds.schemas})` : ''}`
    }

    function SourcesTab({ t, datasources, onBrowse }) {
      const [editing, setEditing] = useState(null)
      const [policyFor, setPolicyFor] = useState(null)
      const [tests, setTests] = useState({})
      const [upload, setUpload] = useState(null)
      if (policyFor) return h(PolicyEditor, { t, ds: policyFor, onDone: () => setPolicyFor(null), onCancel: () => setPolicyFor(null) })
      if (editing) return h(DatasourceForm, { t, initial: editing === 'new' ? null : editing, onDone: () => { setTests({}); setEditing(null) }, onCancel: () => setEditing(null) })
      const checking = Object.values(tests).some(r => r.busy)
      const included = datasources.map(d => tests[d.id]).filter(Boolean)
      const finished = included.filter(r => !r.busy)
      const test = async (targets) => {
        if (checking) return
        setTests(Object.fromEntries(targets.map(d => [d.id, { busy: true }])))
        // Two at a time keeps a slow tunnel from blocking checks on every other source.
        const queue = targets.slice()
        const worker = async () => {
          while (queue.length) {
            const { id } = queue.shift()
            const result = await call('testConnection', { id }).catch(e => ({ ok: false, error: e.message }))
            setTests(s => ({ ...s, [id]: result }))
          }
        }
        await Promise.all([worker(), worker()])
        await refreshDatasources()
      }
      return h('div', null,
        h(SectionHead, { title: t('tab.sources'), desc: t('ds.sectionDesc') },
          datasources.length > 0 && h('button', { type: 'button', className: 'n2s-btn', disabled: checking, onClick: () => test(datasources) }, checking ? h('span', { className: 'n2s-spin' }) : Icon.refresh(13), t('ds.checkAll')),
          h('button', { type: 'button', className: 'n2s-btn', onClick: () => setUpload({}) }, Icon.up(13), t('up.button')),
          h('button', { type: 'button', className: 'n2s-btn primary', onClick: () => setEditing('new') }, '+ ', t('ds.add'))),
        upload && h(UploadDialog, { t, datasources, initialTarget: upload.target, onClose: () => setUpload(null) }),
        datasources.length === 0 && h('div', { className: 'n2s-empty' }, h('h3', null, t('ds.none')), h('div', null, t('ds.noneHint')), h('button', { type: 'button', className: 'n2s-btn primary', onClick: () => setEditing('new') }, t('ds.add'))),
        included.length > 1 && h('div', { className: 'n2s-check-summary', role: 'status' },
          fmt(t, 'ds.checkSummary', { done: finished.length, total: included.length, ok: finished.filter(r => r.ok).length, failed: finished.filter(r => !r.ok).length })),
        datasources.length > 0 && h('div', { className: 'n2s-list2 n2s-sources' }, datasources.map(ds => {
          const tr = tests[ds.id]
          const policyOn = Boolean(ds.policy && (ds.policy.mode !== 'all' || ds.policy.hiddenColumns?.length || ds.policy.maskedColumns?.length))
          const browseKind = { sls: 'sls', sqlite: 'tables', elasticsearch: 'indices' }[ds.type] ?? 'databases'
          const ok = tr ? tr.ok : ds.lastTestOk
          const writable = (tr ?? ds).readOnlyGrant === false
          const [tone, label] = tr?.busy ? ['conn', 'ds.testing'] : ok === false ? ['err', 'ds.statusFail']
            : !ok ? ['', 'ds.unchecked'] : writable ? ['warn', 'ds.statusWrite'] : ['ok', 'ds.statusOk']
          const version = (tr?.version || ds.serverVersion || '').replace(/^(PostgreSQL|Elasticsearch|SQLite) /, '').split(' ')[0]
          return h('div', { key: ds.id, className: 'n2s-list2-row' },
            h(TypeTile, { type: ds.type ?? 'mysql' }),
            h('div', { className: 'n2s-grow', style: { minWidth: 0 } },
              h('div', { className: 'n2s-row', style: { gap: 6 } },
                h('span', { className: 'n2s-list2-title' }, ds.name),
                ds.current && h('span', { className: 'n2s-badge' }, t('ds.current')),
                ds.needsSecret && h('button', { type: 'button', className: 'n2s-badge warn', style: { border: 0, cursor: 'pointer' }, title: t('ds.needsSecretHint'), onClick: () => setEditing(ds) }, t('ds.needsSecret')),
                policyOn && h('span', { className: 'n2s-badge warn', title: t(`policy.mode.${ds.policy.mode}`) }, t('policy.badge')),
                ds.scopeGrants?.length > 0 && h('span', { className: 'n2s-badge', title: ds.scopeGrants.join('\n') }, `${t('scope.grants')} · ${ds.scopeGrants.length}`),
                ds.privacy && Object.keys(ds.privacy).length > 0 && h('span', { className: 'n2s-badge' }, t('ds.privacyCustom')),
                ds.ssh?.enabled && h('span', { className: 'n2s-badge' }, 'SSH')),
              h('div', { className: 'n2s-list2-sub', title: sourceLocation(t, ds) },
                [typeLabel(t, ds.type ?? 'mysql'), ds.type !== 'sls' && version, ds.type === 'sls' ? slsDefaultLocation(t, ds) : ds.type !== 'sqlite' && (scopePath(scopeDefaults(ds)) || t('scope.whenQuerying'))].filter(Boolean).join(' · ')),
              ds.type === 'sqlite' && h(FileTables, { t, ds }),
              ds.description && h('div', { className: 'n2s-list2-sub' }, ds.description),
              tr && !tr.busy && !tr.ok && h('div', { className: 'n2s-check-error', role: 'alert' }, tr.error)),
            h('div', { className: 'n2s-list2-side', role: 'status' },
              h('span', { className: `n2s-statusdot ${tone}` }, t(label)),
              tr?.ok ? h('span', { className: 'n2s-faint n2s-small', title: connectionSummary(t, ds.type, tr) }, `${tr.latencyMs} ms`) :
                !tr && ds.lastTestAt && h('span', { className: 'n2s-faint n2s-small', title: new Date(ds.lastTestAt).toLocaleString() }, relTime(t, ds.lastTestAt))),
            h('div', { className: 'n2s-row', style: { gap: 2, flexWrap: 'nowrap' } },
              onBrowse && h(QueryScopePicker, { key: ds.id, t, ds, disabled: checking || ds.needsSecret, triggerLabel: t(`scope.browse.${browseKind}`),
                applyLabel: t('scope.ask'), onApply: scope => onBrowse(ds, scope) }),
              h('button', { type: 'button', className: 'n2s-btn small', disabled: checking, onClick: () => test([ds]) }, tr?.busy ? h('span', { className: 'n2s-spin' }) : null, t('ds.test')),
              h(Dropdown, { label: t('result.more'), trigger: { content: Icon.more() }, items: [
                !ds.current && { label: t('ds.setCurrent'), icon: Icon.check(14), onClick: async () => { try { await call('setCurrent', { id: ds.id }) } catch (e) { notifyError(e) } refreshDatasources() } },
                ds.type === 'sqlite' && { label: t('up.addFile'), icon: Icon.up(14), onClick: () => setUpload({ target: ds.id }) },
                ds.type !== 'sqlite' && { label: t('ds.edit'), disabled: checking, icon: Icon.edit(14), onClick: () => setEditing(ds) },
                { label: t('policy.button'), icon: svg(14, [h('rect', { key: 1, x: 3.5, y: 7, width: 9, height: 6.5, rx: 1.4 }), h('path', { key: 2, d: 'M5.5 7V5a2.5 2.5 0 0 1 5 0v2' })]), onClick: () => setPolicyFor(ds) },
                { divider: true },
                { label: t('ds.delete'), disabled: checking, icon: Icon.trash(14), danger: true, onClick: async () => { if (!await confirmDialog({ title: fmt(t, 'ds.deleteConfirm', { name: ds.name }), danger: true })) return; await call('deleteDatasource', { id: ds.id }).catch(e => notifyError(e)); refreshDatasources() } },
              ] })))
        })))
    }

    function DatasourcePicker({ t, datasources, value, onChange }) {
      return h('select', { className: 'n2s-select', style: { width: 'auto', minWidth: 200 }, value: value ?? '', onChange: (e) => onChange(e.target.value), 'aria-label': t('ds.select') },
        datasources.map(ds => h('option', { key: ds.id, value: ds.id }, [ds.name, typeLabel(t, ds.type ?? 'mysql'), ds.type === 'sls' ? slsDefaultLocation(t, ds) : scopePath(scopeDefaults(ds)) || ds.database].filter(Boolean).join(' · '))))
    }

    function roleBadge(t, role) {
      const cls = role === 'fact' ? 'brand' : role === 'dimension' ? 'ok' : ''
      return h('span', { className: `n2s-badge ${cls}` }, t(`role.${role}`))
    }
