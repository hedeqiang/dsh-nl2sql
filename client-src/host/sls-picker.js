    // Project and Logstore are a pair. Never carry the default store to a different project.
    function slsPickerScope(ds, scope) {
      const project = scope?.project ?? ds.database ?? ''
      const logstore = scope?.logstore ?? (project && project === ds.database ? ds.logstore : '') ?? ''
      return { project, logstore, lookbackMinutes: scope?.lookbackMinutes ?? ds.lookbackMinutes ?? 60 }
    }

    function slsWindowLabel(t, minutes) {
      const unit = minutes % 1440 === 0 ? 1440 : minutes % 60 === 0 ? 60 : 1
      return fmt(t, unit === 1440 ? 'sls.days' : unit === 60 ? 'sls.hours' : 'sls.minutes', { n: minutes / unit })
    }

    // Browser-only shortcuts, scoped by connection and parent project. Store names only.
    function slsShortcuts(ds, project) {
      const key = 'nl2sql:sls:' + JSON.stringify([ds.id, ds.host, project ?? null])
      const read = kind => {
        try {
          const names = JSON.parse(localStorage.getItem(`${key}:${kind}`) || '[]')
          if (Array.isArray(names)) return names.filter(n => typeof n === 'string' && n)
        } catch {}
        return []
      }
      const write = (kind, names) => {
        try { localStorage.setItem(`${key}:${kind}`, JSON.stringify(names)) } catch {}
      }
      return { read, write, remember: name => write('recent', [name, ...read('recent').filter(n => n !== name)].slice(0, 5)) }
    }

    function SlsResourceList({ t, ds, sessionId, project, value, input, onChange, onPick, busy, pending }) {
      const label = project === undefined ? 'Project' : 'Logstore'
      const blocked = project === ''
      const saved = useMemo(() => slsShortcuts(ds, project), [ds.id, ds.host, project])
      const [stars, setStars] = useState(() => saved.read('favorites'))
      const [recent] = useState(() => saved.read('recent'))
      const [filter, setFilter] = useState('')
      const [active, setActive] = useState(-1)
      const list = useRef(null)
      const resources = useAsync(() => {
        if (blocked || pending) return []
        return sessionId ? call('discoverSls', { sessionId, datasourceId: ds.id, project })
          : call('listSlsResources', { id: ds.id, database: project })
      }, [ds.id, sessionId, project, pending])
      const groups = useMemo(() => {
        // A session may see fewer resources than the account that saved a shortcut.
        const allowed = new Set(resources.value ?? [])
        const seen = new Set()
        const take = names => names.filter(name => {
          if (!allowed.has(name) || seen.has(name) || !name.toLowerCase().includes(filter)) return false
          seen.add(name)
          return true
        })
        return [['favorites', take(stars)], ['recent', take(recent)], ['all', take(resources.value ?? [])]]
      }, [stars, recent, resources.value, filter])
      const visible = groups.flatMap(([, names]) => names)
      const pick = name => { setFilter(''); setActive(-1); onPick(name) }
      const toggle = name => {
        const next = stars.includes(name) ? stars.filter(n => n !== name) : [name, ...stars]
        saved.write('favorites', next); setStars(next); setActive(-1)
      }
      const keyDown = e => {
        if (e.nativeEvent.isComposing) return
        if (e.key === 'Enter') {
          e.preventDefault()
          const name = visible[active] ?? value.trim()
          if (name) pick(name)
        } else if (visible.length && (e.key === 'ArrowDown' || e.key === 'ArrowUp')) {
          e.preventDefault()
          const next = e.key === 'ArrowDown' ? (active + 1) % visible.length : active <= 0 ? visible.length - 1 : active - 1
          setActive(next)
          list.current?.querySelectorAll('.n2s-scope-row')[next]?.scrollIntoView?.({ block: 'nearest' })
        }
      }
      let index = 0
      return h('div', { className: 'n2s-scope-column' },
        h('div', { className: 'n2s-row' }, h('strong', { className: 'n2s-grow' }, label),
          h('button', { type: 'button', className: 'n2s-iconbtn', disabled: busy || blocked || pending || resources.loading,
            title: `${t('ds.slsRefresh')} ${label}`, 'aria-label': `${t('ds.slsRefresh')} ${label}`, onClick: resources.reload }, Icon.refresh())),
        h('input', { ref: input, type: 'search', className: 'n2s-input', disabled: busy || blocked, 'aria-label': label,
          autoComplete: 'off', spellCheck: false, placeholder: blocked ? t('ds.slsProjectFirst') : t('sls.search'), value,
          onKeyDown: keyDown, onFocus: e => e.target.select(), onChange: e => {
            onChange(e.target.value); setFilter(e.target.value.trim().toLowerCase()); setActive(-1)
          } }),
        h('div', { className: 'n2s-scope-list', ref: list },
          !blocked && groups.map(([kind, names]) => names.length > 0 && h('div', { key: kind },
            h('div', { className: 'n2s-scope-caption' }, t(`sls.${kind}`), ` · ${names.length}`),
            names.map(name => {
              const starred = stars.includes(name)
              const action = t(starred ? 'sls.unstar' : 'sls.star')
              const highlighted = active === index++
              return h('div', { key: name, className: `n2s-scope-row${highlighted ? ' active' : ''}` },
                h('button', { type: 'button', className: 'n2s-scope-option', disabled: busy, title: name, 'aria-pressed': value === name,
                  onClick: () => pick(name) }, h('span', { className: 'n2s-ellipsis n2s-grow' }, name), value === name && Icon.check()),
                h('button', { type: 'button', className: 'n2s-iconbtn', disabled: busy, title: action, 'aria-label': `${action} ${name}`,
                  'aria-pressed': starred, onClick: () => toggle(name) }, starred ? '★' : '☆'))
            }))),
          !blocked && (resources.loading || resources.error || !visible.length) && h('div', { role: 'status', className: 'n2s-scope-caption' },
            pending || resources.loading ? t('pre.loading') : resources.error ? t('sls.manual') : t(filter ? 'ds.slsNoMatch' : 'ds.slsEmpty'))))
    }

    function SlsScopeEditor({ t, ds, sessionId, scope, onApply, onClear, onClose, applyLabel }) {
      const [project, setProject] = useState(scope.project)
      const [logstore, setLogstore] = useState(scope.logstore)
      const [minutes, setMinutes] = useState(String(scope.lookbackMinutes))
      const [error, setError] = useState('')
      const [busy, run] = useBusy()
      const [parent, setParent] = useState(scope.project)
      const target = useRef(null)
      const name = project.trim()
      const lookbackMinutes = Number(minutes)
      const valid = Number.isInteger(lookbackMinutes) && lookbackMinutes >= 1 && lookbackMinutes <= 43200
      // Selecting a project loads immediately. A manually typed name waits for a pause.
      useEffect(() => {
        if (name === parent) return
        const timer = setTimeout(() => setParent(name), 400)
        return () => clearTimeout(timer)
      }, [name, parent])
      const changeProject = next => {
        if (next.trim() !== name) { setLogstore(''); setParent('') }
        setProject(next); setError('')
      }
      const changeStore = next => { setLogstore(next); setError('') }
      const submit = clear => run(async () => {
        setError('')
        try {
          if (clear) await onClear()
          else {
            await onApply({ project: name, logstore: logstore.trim(), lookbackMinutes })
            slsShortcuts(ds).remember(name)
            slsShortcuts(ds, name).remember(logstore.trim())
          }
          onClose()
        } catch (e) { setError(e.message) }
      })
      const inFlight = useRef(false)
      inFlight.current = busy
      const dismiss = () => { if (!inFlight.current) onClose() }
      return h(Modal, { label: t('sls.scope'), width: 640, className: 'n2s-scope-modal', onClose: dismiss },
        h('div', { className: 'n2s-scope-editor', onKeyDown: e => {
          if (e.key === 'Escape') { e.stopPropagation(); dismiss() }
        } },
          h('div', { className: 'n2s-row' }, h('strong', { className: 'n2s-modal-title' }, t('sls.scope')),
            h('span', { className: 'n2s-grow n2s-muted n2s-ellipsis' }, ds.name),
            h('button', { type: 'button', className: 'n2s-iconbtn n2s-modal-x', disabled: busy, onClick: dismiss, 'aria-label': t('ds.close') }, Icon.close(17))),
          h('div', { className: 'n2s-scope-columns' },
            h(SlsResourceList, { t, ds, sessionId, value: project, busy, onChange: changeProject, onPick: next => {
              changeProject(next); setParent(next)
              requestAnimationFrame(() => target.current?.focus())
            } }),
            h(SlsResourceList, { key: name, t, ds, sessionId, project: name, pending: parent !== name, input: target, value: logstore, busy, onChange: changeStore, onPick: changeStore })),
          h('div', { className: 'n2s-row', role: 'group', 'aria-label': t('sls.range') },
            h('strong', null, t('sls.range')),
            h('div', { className: 'n2s-seg' }, [15, 60, 360, 1440, 10080].map(n => h('button', { type: 'button', key: n, disabled: busy,
              'aria-pressed': lookbackMinutes === n, onClick: () => { setMinutes(String(n)); setError('') } }, slsWindowLabel(t, n))))),
          h('div', { className: 'n2s-row' }, h('label', { className: 'n2s-row n2s-muted' }, t('sls.custom'),
            h('input', { className: 'n2s-input', type: 'number', min: 1, max: 43200, step: 1, disabled: busy, 'aria-invalid': !valid,
              value: minutes, onChange: e => { setMinutes(e.target.value); setError('') } })),
            !valid && h('span', { role: 'alert', className: 'n2s-small' }, t('sls.valid'))),
          error && h('div', { role: 'alert', className: 'n2s-notice err' }, error),
          h('div', { className: 'n2s-row' },
            onClear && h('button', { type: 'button', className: 'n2s-btn ghost', disabled: busy, onClick: () => submit(true) }, t('sls.clear')),
            h('span', { className: 'n2s-grow' }), h('button', { type: 'button', className: 'n2s-btn ghost', disabled: busy, onClick: dismiss }, t('ds.cancel')),
            h('button', { type: 'button', className: 'n2s-btn primary', disabled: busy || !name || !logstore.trim() || !valid,
              onClick: () => submit(false) }, busy && h('span', { className: 'n2s-spin' }), applyLabel || t('sls.apply')))))
    }

    function SlsScopePicker({ t, ds, sessionId, scope, onApply, onClear, applyLabel, disabled, triggerLabel }) {
      const [open, setOpen] = useState(false)
      const current = slsPickerScope(ds, scope)
      const { project, logstore, lookbackMinutes } = current
      const label = [project, logstore || t('sls.pick'), slsWindowLabel(t, lookbackMinutes)].filter(Boolean).join(' / ')
      return h(React.Fragment, null,
        h('style', null, `
.n2s-composer.n2s-scope-trigger:not(.n2s-composer-results){max-width:clamp(144px,27vw,340px);min-width:40px;gap:4px}
.n2s-scope-trigger .scope-part{min-width:0;flex:0 1 auto}.n2s-scope-trigger .scope-time{font-size:11px;flex:none}
.n2s-scope-modal{--n2s-radius-sm:8px;--n2s-radius:12px;container:slsEditor / inline-size}
.n2s-scope-editor{display:grid;gap:14px;grid-template-columns:minmax(0,1fr);font-size:13px}
.n2s-scope-columns{display:grid;grid-template-columns:repeat(2,minmax(0,1fr));gap:14px}
.n2s-scope-column{display:grid;gap:6px;min-width:0;grid-template-columns:minmax(0,1fr)}
.n2s-scope-list{overflow:auto;overscroll-behavior:contain;height:clamp(132px,31dvh,270px);border-radius:8px;border:1px solid var(--n2s-line);padding:4px}
.n2s-scope-caption{padding:6px;color:var(--n2s-muted);font-size:12px;overflow-wrap:anywhere}
.n2s-scope-row,.n2s-scope-option{display:flex;align-items:center;min-width:0;gap:4px;border-radius:6px}
.n2s-scope-row:hover,.n2s-scope-row.active,.n2s-scope-row:has(.n2s-scope-option[aria-pressed=true]){background:var(--n2s-hover)}
.n2s-scope-option{padding:6px 7px;background:transparent;border:0;color:inherit;text-align:left;cursor:pointer;flex:1;font:inherit}
.n2s-scope-row .n2s-iconbtn{font-size:16px}.n2s-scope-option[aria-pressed=true]{font-weight:600}
.n2s-scope-modal input[type=number]{width:98px}.n2s-scope-modal [role=alert]{color:var(--n2s-err)}
@container slsEditor (width < 440px){.n2s-scope-columns{grid-template-columns:minmax(0,1fr);gap:8px}.n2s-scope-list{height:clamp(72px,16dvh,128px)}.n2s-scope-editor{gap:9px}}
.n2s-page .n2s-composer.n2s-scope-trigger:not(.n2s-composer-results){max-width:100%;height:auto;min-height:28px;flex-wrap:wrap;text-align:left;background:var(--n2s-fill)}
.n2s-page .n2s-scope-trigger .scope-part{white-space:normal;overflow-wrap:anywhere}
@media (width < 860px){.n2s-scope-compact .scope-time{display:none}}
@media (width < 540px){.n2s-composer.n2s-scope-compact:not(.n2s-composer-results){max-width:135px}}
`),
        triggerLabel ? h('button', { type: 'button', className: 'n2s-btn small n2s-browse', disabled, 'aria-haspopup': 'dialog', 'aria-expanded': open,
          onClick: () => setOpen(true) }, triggerLabel) : h('button', { type: 'button', className: `n2s-composer n2s-scope-trigger${sessionId ? ' n2s-scope-compact' : ''}`, title: label, disabled, 'aria-label': `${t('sls.scope')} · ${label}`,
          'aria-expanded': open, 'aria-haspopup': 'dialog', onClick: () => setOpen(true) },
          Icon.logs(14), project && h('span', { className: 'scope-part scope-project' }, project),
          project && h('span', { className: 'scope-project' }, '/'), h('span', { className: 'scope-part' }, logstore || t('sls.pick')),
          h('span', { className: 'scope-time' }, slsWindowLabel(t, lookbackMinutes)), Icon.chev(11)),
        open && h(SlsScopeEditor, { key: JSON.stringify([ds.id, project, logstore, lookbackMinutes]), t, ds, sessionId, scope: current, onApply, onClear, applyLabel, onClose: () => setOpen(false) }))
    }
