    // Keep connection defaults separate from explicit scopes on results and tasks.
    const recordScope = record => record?.queryScope ?? record?.slsScope
    const isLogScope = scope => scope?.project != null || scope?.logstore != null
    const scopeFields = scope => scope == null ? {} : { queryScope: scope, ...(isLogScope(scope) ? { slsScope: scope } : {}) }
    const scopeNames = text => [...new Set(String(text ?? '').split(/[,，\n]/).map(s => s.trim()).filter(Boolean))]

    function scopeDefaults(ds, scope) {
      if (!ds) return scope
      if (ds.type === 'sls') return slsPickerScope(ds, scope)
      if (scope != null) return scope
      if (ds.type === 'sqlite') return {}
      if (ds.type === 'elasticsearch') return { indices: scopeNames(ds.database || '*') }
      if (!ds.type && !ds.database) return undefined
      const schemas = ds.type === 'postgres' ? String(ds.schemas ?? '').split(/[,\s]+/).filter(Boolean) : []
      return { database: ds.database || '', ...(schemas.length === 1 ? { schema: schemas[0] } : schemas.length ? { schemas } : {}) }
    }

    function scopePath(scope) {
      if (!scope) return ''
      if (isLogScope(scope)) return slsScopePath(scope)
      if (scope.indices) return scope.indices.join(', ')
      if (scope.database) return [scope.database, scope.schema || scope.schemas?.join(', ')].filter(Boolean).join(' / ')
      return scope.table || ''
    }

    function scopeSummary(t, scope) {
      if (isLogScope(scope)) return slsScopeSummary(t, scope)
      return [scopePath(scope), scope?.timeField, scope?.lookbackMinutes && slsWindowLabel(t, scope.lookbackMinutes)].filter(Boolean).join(' · ')
    }

    function scopeReady(ds, scope) {
      if (!ds) return false
      const target = scopeDefaults(ds, scope)
      switch (ds.type) {
        case 'mysql': case 'postgres': return Boolean(target.database?.trim())
        case 'sls': return Boolean(target.project?.trim() && target.logstore?.trim())
        case 'elasticsearch': return Boolean(target.indices?.length && target.indices.length <= 100 && target.indices.every(n => n.trim()) &&
          ((!target.timeField && target.lookbackMinutes == null) || (target.timeField?.trim() && Number.isInteger(target.lookbackMinutes) && target.lookbackMinutes >= 1 && target.lookbackMinutes <= 43200)))
        default: return true
      }
    }

    function scopeShortcuts(ds, kind, database) {
      // Namespace by connection identity and PG parent. Only names currently
      // returned by discovery can appear in the shortcut lists.
      return slsShortcuts(ds, JSON.stringify([ds.type || 'mysql', ds.port, ds.user, kind, database]))
    }

    function ResourceChoices({ t, ds, sessionId, kind, database, selected, onPick, multi, pending, busy, onType, input }) {
      const disabled = busy || (kind === 'schemas' && !database)
      const list = useAsync(() => (kind === 'schemas' && !database) || pending ? [] :
        call('discoverResources', { datasourceId: ds.id, sessionId, kind, database }), [ds.id, sessionId, kind, database, pending])
      const saved = useMemo(() => scopeShortcuts(ds, kind, database), [ds.id, kind, database])
      const [stars, setStars] = useState(() => saved.read('favorites'))
      const [recent] = useState(() => saved.read('recent'))
      const [filter, setFilter] = useState('')
      const [active, setActive] = useState(-1)
      const box = useRef(null)
      const groups = useMemo(() => {
        const allowed = new Set(list.value ?? [])
        const needle = filter.toLowerCase().trim()
        const take = names => names.filter(n => allowed.delete(n) && n.toLowerCase().includes(needle))
        return [['favorites', take(stars)], ['recent', take(recent)], ['all', take(list.value ?? [])]]
      }, [list.value, stars, recent, filter])
      const visible = groups.flatMap(([, names]) => names)
      const pick = (name, toggle = false) => { setActive(-1); setFilter(''); onPick(name, toggle) }
      const toggleFavorite = name => {
        const next = stars.includes(name) ? stars.filter(n => n !== name) : [name, ...stars]
        setStars(next); saved.write('favorites', next); setActive(-1)
      }
      const keyDown = e => {
        if (e.nativeEvent.isComposing) return
        if (e.key === 'Enter') {
          e.preventDefault()
          const name = visible[active] ?? e.target.value.trim()
          if (name) pick(name)
        } else if (visible.length && (e.key === 'ArrowDown' || e.key === 'ArrowUp')) {
          e.preventDefault()
          const next = e.key === 'ArrowDown' ? (active + 1) % visible.length : active <= 0 ? visible.length - 1 : active - 1
          setActive(next)
          box.current?.querySelectorAll('.n2s-resource-row .n2s-resource-option')[next]?.scrollIntoView?.({ block: 'nearest' })
        }
      }
      const label = t(`scope.${kind}`)
      const status = pending || list.loading ? t('pre.loading') : list.error ? t('scope.manual') : filter ? t('ds.slsNoMatch') : t('ds.slsEmpty')
      let cursor = 0
      return h('div', { className: `n2s-resource-column n2s-resource-${kind}` },
        h('div', { className: 'n2s-row' }, h('strong', { className: 'n2s-grow' }, label),
          h('button', { type: 'button', className: 'n2s-iconbtn', 'aria-label': `${t('ds.slsRefresh')} ${label}`, title: t('ds.slsRefresh'), disabled: disabled || pending || list.loading,
            onClick: () => { setActive(-1); list.reload() } }, Icon.refresh())),
        h('div', { className: 'n2s-resource-search' },
          h('input', { ref: input, type: 'search', className: 'n2s-input', autoComplete: 'off', spellCheck: false, disabled,
            placeholder: kind === 'schemas' && !database ? t('scope.databaseFirst') : multi ? t('scope.enterNames') : t('sls.search'),
            'aria-label': label, value: multi ? filter : selected, onKeyDown: keyDown, onFocus: e => e.target.select(),
            onChange: e => { setActive(-1); setFilter(e.target.value); onType(e.target.value) } }),
          multi && h('button', { type: 'button', className: 'n2s-btn small', disabled: disabled || !filter.trim(), onClick: () => pick(filter) }, t('scope.add'))),
        h('div', { className: 'n2s-resource-list', ref: box },
          (kind === 'schemas' || kind === 'tables') && h('button', { type: 'button', className: 'n2s-resource-option', 'aria-pressed': !selected, disabled,
            onClick: () => pick('') }, kind === 'schemas' ? t('scope.defaultSchemas') : t('scope.allTables'), !selected && Icon.check()),
          groups.map(([section, names]) => names.length > 0 && h('div', { key: section },
            h('div', { className: 'n2s-resource-note' }, t(`sls.${section}`), ` · ${names.length}`),
            names.map(name => {
              const checked = multi ? selected.includes(name) : selected === name
              const starred = stars.includes(name)
              const title = `${t(starred ? 'sls.unstar' : 'sls.star')} ${name}`
              return h('div', { className: `n2s-resource-row${active === cursor++ ? ' active' : ''}`, key: name },
                h('button', { type: 'button', className: 'n2s-resource-option', 'aria-pressed': checked, title: name, disabled, onClick: () => pick(name, true) },
                  h('span', { className: 'n2s-grow n2s-ellipsis' }, name), checked && Icon.check()),
                h('button', { type: 'button', className: 'n2s-iconbtn', 'aria-label': title, title, 'aria-pressed': starred, disabled, onClick: () => toggleFavorite(name) }, starred ? '★' : '☆'))
            }))),
          !disabled && (pending || list.loading || list.error || !visible.length) && h('div', { role: 'status', className: 'n2s-resource-note' }, status)))
    }

    function QueryScopeEditor({ t, ds, sessionId, scope, onApply, onClear, onClose, applyLabel }) {
      const pg = ds.type === 'postgres', es = ds.type === 'elasticsearch', sqlite = ds.type === 'sqlite'
      const [database, setDatabase] = useState(scope.database ?? '')
      const [parent, setParent] = useState(database)
      const [schema, setSchema] = useState(scope.schema ?? '')
      const [preservedSchemas, setPreservedSchemas] = useState(scope.schemas)
      const chooseSchema = name => { setPreservedSchemas(undefined); setSchema(name) }
      const [table, setTable] = useState(scope.table ?? '')
      const [kind, setKind] = useState('indices')
      const [indices, setIndices] = useState(scope.indices ?? [])
      const [draft, setDraft] = useState('')
      const [minutes, setMinutes] = useState(String(scope.lookbackMinutes ?? 60))
      const [timed, setTimed] = useState(Boolean(scope.lookbackMinutes))
      const [timeField, setTimeField] = useState(scope.timeField || '@timestamp')
      const [error, setError] = useState('')
      const [busy, run] = useBusy()
      const schemaInput = useRef(null)
      const db = database.trim()
      const target = es ? { indices, ...(timed ? { timeField: timeField.trim(), lookbackMinutes: Number(minutes) } : {}) } :
        sqlite ? (table.trim() ? { table: table.trim() } : {}) : { database: db, ...(pg && schema.trim() ? { schema: schema.trim() } : preservedSchemas ? { schemas: preservedSchemas } : {}) }
      const ready = (sqlite || (es ? !draft.trim() : !!db)) && scopeReady(ds, target)
      useEffect(() => {
        if (!pg || db === parent) return
        const timer = setTimeout(() => setParent(db), 350)
        return () => clearTimeout(timer)
      }, [pg, db, parent])
      const changeDatabase = value => {
        if (db !== value.trim()) { chooseSchema(''); setParent('') }
        setDatabase(value); setError('')
      }
      const toggleIndex = (name, toggle) => {
        setDraft(''); setError('')
        const names = scopeNames(name)
        if (toggle && names.length === 1 && indices.includes(names[0])) setIndices(indices.filter(n => n !== names[0]))
        else if (names.includes('*')) setIndices(['*'])
        else if (names.length) setIndices([...new Set([...indices.filter(i => i !== '*'), ...names])])
      }
      const submit = reset => run(async () => {
        setError('')
        try {
          if (reset) await onClear()
          else {
            await onApply(target)
            if (db) scopeShortcuts(ds, 'databases').remember(db)
            if (target.schema) scopeShortcuts(ds, 'schemas', db).remember(target.schema)
            if (target.table) scopeShortcuts(ds, 'tables').remember(target.table)
            if (es) for (const name of indices.slice(-5)) for (const group of ['indices', 'aliases']) scopeShortcuts(ds, group).remember(name)
          }
          onClose()
        } catch (e) { setError(e.message) }
      })
      const saving = useRef(false)
      saving.current = busy
      const dismiss = () => { if (!saving.current) onClose() }
      const common = { t, ds, sessionId, busy }
      return h(Modal, { label: t('sls.scope'), className: 'n2s-query-scope-modal', onClose: dismiss, width: pg ? 640 : 480 },
        h('style', null, `
.n2s-query-scope-modal{--n2s-radius-sm:8px;--n2s-radius:12px;container:scopePicker / inline-size}
.n2s-query-editor,.n2s-resource-column,.n2s-resource-columns{display:grid;gap:12px;grid-template-columns:minmax(0,1fr);min-width:0;font-size:13px}
.n2s-resource-columns.pair{grid-template-columns:repeat(2,minmax(0,1fr))}.n2s-resource-column{gap:6px}
.n2s-resource-search,.n2s-resource-row,.n2s-resource-option{display:flex;align-items:center;min-width:0;gap:6px}
.n2s-resource-option,.n2s-index-chip{font:inherit;color:inherit;border:0;cursor:pointer;border-radius:6px;background:transparent;padding:7px;flex:1;text-align:left}
.n2s-resource-row:hover,.n2s-resource-row.active,.n2s-resource-option[aria-pressed=true],.n2s-index-chip{background:var(--n2s-fill)}
.n2s-resource-option[aria-pressed=true]{font-weight:550}.n2s-resource-row .n2s-iconbtn{font-size:16px}
.n2s-resource-list{overflow:auto;overscroll-behavior:contain;height:clamp(120px,30dvh,264px);border:1px solid var(--n2s-line);border-radius:8px;padding:4px}
.n2s-resource-note{padding:7px;color:var(--n2s-muted);font-size:12px;overflow-wrap:anywhere}
.n2s-index-selection{display:flex;gap:4px;align-items:center;flex-wrap:wrap;max-height:84px;overflow:auto}
.n2s-index-chip{flex:0 1 auto;display:flex;align-items:center;gap:6px;max-width:100%;padding:4px 7px;font-size:12px}
.n2s-query-editor .n2s-field{min-width:100px;flex:1}.n2s-query-editor .n2s-row{min-width:0}
@container scopePicker (width < 425px){.n2s-resource-columns.pair{grid-template-columns:minmax(0,1fr)}.n2s-resource-columns.pair .n2s-resource-list{height:clamp(76px,14dvh,132px)}}`),
          h('div', { className: 'n2s-query-editor', onKeyDown: e => { if (e.key === 'Escape') { e.stopPropagation(); dismiss() } } },
            h('div', { className: 'n2s-row' }, h('strong', { className: 'n2s-modal-title' }, t('sls.scope')),
              h('span', { className: 'n2s-grow n2s-ellipsis n2s-muted' }, ds.name),
              h('button', { type: 'button', className: 'n2s-iconbtn n2s-modal-x', 'aria-label': t('ds.close'), disabled: busy, onClick: dismiss }, Icon.close(16))),
            es && h('div', { className: 'n2s-row' }, h('div', { className: 'n2s-seg' }, ['indices', 'aliases'].map(k =>
              h('button', { type: 'button', key: k, 'aria-pressed': k === kind, disabled: busy, onClick: () => { if (kind !== k) { setKind(k); setDraft('') } } }, t(`scope.${k}`)))),
              h('span', { className: 'n2s-grow n2s-muted' }, fmt(t, 'scope.selected', { n: indices.length })),
              h('button', { type: 'button', className: 'n2s-btn small ghost', disabled: busy || !indices.length, onClick: () => setIndices([]) }, t('scope.clear'))),
            es && indices.length > 0 && h('div', { className: 'n2s-index-selection' }, indices.map(i => h('button', { type: 'button', key: i,
              className: 'n2s-index-chip', disabled: busy, 'aria-label': fmt(t, 'scope.remove', { name: i }), onClick: () => setIndices(indices.filter(x => x !== i)) }, h('span', { className: 'n2s-ellipsis' }, i), Icon.close(12)))),
            h('div', { className: `n2s-resource-columns${pg ? ' pair' : ''}` },
              es ? h(ResourceChoices, { ...common, key: kind, kind, multi: true, selected: indices, onType: setDraft, onPick: toggleIndex }) :
              sqlite ? h(ResourceChoices, { ...common, kind: 'tables', selected: table, onType: setTable, onPick: setTable }) :
              h(ResourceChoices, { ...common, kind: 'databases', selected: database, onType: changeDatabase, onPick: value => {
                changeDatabase(value); setParent(value); if (pg) requestAnimationFrame(() => schemaInput.current?.focus())
              } }),
              pg && h(ResourceChoices, { ...common, key: db, kind: 'schemas', database: db, selected: schema, pending: db !== parent, input: schemaInput, onType: chooseSchema, onPick: chooseSchema })),
            pg && preservedSchemas?.length > 0 && h('div', { className: 'n2s-resource-note' }, preservedSchemas.join(', ')),
            es && h('div', { className: 'n2s-row' },
              h('label', { className: 'n2s-field' }, h('span', null, t('sls.range')),
                h('select', { className: 'n2s-select', disabled: busy, value: !timed ? '' : ['15','60','360','1440','10080'].includes(minutes) ? minutes : 'custom',
                  onChange: e => { setTimed(Boolean(e.target.value)); setMinutes(e.target.value === 'custom' ? '30' : e.target.value) } },
                  h('option', { value: '' }, t('scope.unspecified')), [15, 60, 360, 1440, 10080].map(n => h('option', { key: n, value: n }, slsWindowLabel(t, n))), h('option', { value: 'custom' }, t('sls.custom')))),
              timed && h(React.Fragment, null,
                h('label', { className: 'n2s-field' }, h('span', null, t('scope.timeField')), h('input', { className: 'n2s-input', disabled: busy, value: timeField, onChange: e => setTimeField(e.target.value) })),
                h('label', { className: 'n2s-field' }, h('span', null, t('sls.custom')), h('input', { className: 'n2s-input', disabled: busy, type: 'number', min: 1, max: 43200, step: 1, value: minutes, onChange: e => setMinutes(e.target.value) })))),
            es && indices.length > 100 && h('span', { className: 'n2s-small', role: 'alert' }, t('scope.limit')),
            es && timed && (!timeField.trim() || !Number.isInteger(Number(minutes)) || Number(minutes) < 1 || Number(minutes) > 43200) &&
              h('span', { className: 'n2s-small', role: 'alert' }, t(timeField.trim() ? 'sls.valid' : 'scope.fieldRequired')),
            error && h('div', { role: 'alert', className: 'n2s-notice err' }, error),
            h('div', { className: 'n2s-row' }, onClear && h('button', { type: 'button', className: 'n2s-btn ghost', disabled: busy, onClick: () => submit(true) }, t('scope.reset')),
              h('span', { className: 'n2s-grow' }), h('button', { type: 'button', className: 'n2s-btn ghost', disabled: busy, onClick: dismiss }, t('ds.cancel')),
              h('button', { type: 'button', className: 'n2s-btn primary', disabled: busy || !ready, onClick: () => submit(false) }, busy && h('span', { className: 'n2s-spin' }), applyLabel || t('sls.apply')))))
    }

    function QueryScopePicker({ t, ds, sessionId, scope, onApply, onClear, disabled, applyLabel, triggerLabel }) {
      const [open, setOpen] = useState(false)
      if (!ds) return null
      const current = scopeDefaults(ds, scope) ?? {}
      if (ds.type === 'sls') return h(SlsScopePicker, { key: `${sessionId}:${ds.id}`, t, ds, sessionId, scope: current, onApply, onClear, disabled, applyLabel, triggerLabel })
      const label = scopeSummary(t, current) || t(ds.type === 'sqlite' ? 'scope.allTables' : 'scope.pick')
      return h(React.Fragment, null,
        h('style', null, `
.n2s-composer.n2s-query-scope-trigger:not(.n2s-composer-results){max-width:clamp(124px,24vw,320px);min-width:44px}
.n2s-page .n2s-composer.n2s-query-scope-trigger:not(.n2s-composer-results){max-width:100%;height:auto;min-height:28px;text-align:left;background:var(--n2s-fill)}
.n2s-page .n2s-query-scope-trigger span{white-space:normal;overflow-wrap:anywhere}
@media (width < 540px){.n2s-composer.n2s-query-scope-trigger:not(.n2s-composer-results){max-width:117px}}`),
        triggerLabel ? h('button', { type: 'button', className: 'n2s-btn small n2s-browse', disabled, 'aria-haspopup': 'dialog', 'aria-expanded': open,
          onClick: () => setOpen(true) }, triggerLabel) : h('button', { type: 'button', className: 'n2s-composer n2s-query-scope-trigger', disabled, title: label, 'aria-label': `${t('sls.scope')} · ${label}`,
          'aria-expanded': open, 'aria-haspopup': 'dialog', onClick: () => setOpen(true) }, Icon.table(14), h('span', null, label), Icon.chev(11)),
        open && h(QueryScopeEditor, { key: JSON.stringify([sessionId, ds.id, current]), t, ds, sessionId, scope: current, onApply, onClear, applyLabel, onClose: () => setOpen(false) }))
    }
