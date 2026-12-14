    // SLS uses a full-text search request. Never send this form through runQuery.
    function LogSearch({ t, ds, queryScope, ready }) {
      const [level, setLevel] = useState('ERROR')
      const [keywords, setKeywords] = useState('')
      const [limit, setLimit] = useState('100')
      const [busy, run] = useBusy()
      const [result, setResult] = useState(null)
      const [error, setError] = useState('')
      const size = Number(limit)
      const valid = Number.isInteger(size) && size >= 1 && size <= 500
      const submit = e => {
        e.preventDefault()
        if (!ready || !valid || busy) return
        run(async () => {
          setResult(null); setError('')
          try {
            setResult(await call('searchLogs', { datasourceId: ds.id, queryScope, level, keywords: keywords.trim(), limit: size }))
          } catch (err) { setError(err.message) }
        })
      }
      return h('section', { className: 'n2s-log-search' },
        h('style', null, `
.n2s-log-search{container:work / inline-size;min-width:0}
.n2s-log-form{display:grid;align-items:end;gap:12px;grid-template-columns:130px minmax(160px,1fr) 100px auto}
.n2s-log-form .n2s-field{min-width:0;grid-template-columns:minmax(0,1fr)}
.n2s-log-form .n2s-btn{height:34px}
.n2s-log-search .n2s-work-detail{margin-top:14px;border:1px solid var(--n2s-line-2);border-radius:12px;overflow:hidden;background:var(--dsw-alias-bg-layer-1)}
.n2s-log-search .n2s-work-data{flex:auto;max-height:65dvh}
@container n2s-panel (width < 640px){.n2s-log-form{grid-template-columns:1fr 1fr}.n2s-log-form .n2s-log-terms,.n2s-log-form button{grid-column:1/-1}.n2s-log-terms{grid-row:1}}
`),
        h('form', { className: 'n2s-log-form n2s-card', onSubmit: submit },
          h('label', { className: 'n2s-field' }, h('span', null, t('logs.level')),
            h('select', { className: 'n2s-select', value: level, disabled: busy, onChange: e => setLevel(e.target.value) },
              ['', 'ERROR', 'WARN', 'INFO', 'DEBUG', 'TRACE', 'FATAL'].map(v => h('option', { key: v, value: v }, v || t('sls.all'))))),
          h('label', { className: 'n2s-field n2s-log-terms' }, h('span', null, t('logs.keywords')),
            h('input', { className: 'n2s-input', type: 'search', placeholder: t('logs.placeholder'), disabled: busy, autoComplete: 'off', spellCheck: false, value: keywords, onChange: e => setKeywords(e.target.value) })),
          h('label', { className: 'n2s-field' }, h('span', null, t('logs.limit')),
            h('input', { type: 'number', className: 'n2s-input', min: 1, max: 500, step: 1, value: limit, disabled: busy, 'aria-invalid': !valid, onChange: e => setLimit(e.target.value) })),
          h('button', { type: 'submit', className: 'n2s-btn primary', disabled: busy || !ready || !valid }, busy ? h('span', { className: 'n2s-spin' }) : Icon.search(14), t('logs.run'))),
        level && h('div', { className: 'n2s-muted n2s-small', style: { marginTop: 6 } }, t('logs.traceHint')),
        (!valid || error) && h('div', { className: 'n2s-notice err', role: 'alert', style: { marginTop: 8 } }, valid ? error : t('logs.invalid')),
        result && h(WorkspaceDetail, { key: result.resultId, t, result, entry: { name: ds.name, title: result.title || t('logs.search') } }))
    }

    function logTime(seconds) {
      const date = new Date(seconds * 1000)
      const pad = n => String(n).padStart(2, '0')
      const day = `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`
      return `${day} ${pad(date.getHours())}:${pad(date.getMinutes())}:${pad(date.getSeconds())}`
    }

    function logInterval(from, to, timeZone) {
      if (from == null || to == null) return ''
      const clock = timeZone ? new Intl.DateTimeFormat('sv-SE', { timeZone, year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', second: '2-digit', hourCycle: 'h23' }) : null
      const first = clock ? clock.format(from * 1000) : logTime(from), last = clock ? clock.format(to * 1000) : logTime(to)
      const zone = timeZone || new Date(from * 1000).toTimeString().match(/GMT[+-]\d{4}/)?.[0] || ''
      return `${first} – ${first.slice(0, 10) === last.slice(0, 10) ? last.slice(11) : last} ${zone}`
    }

    function LogExamples({ t, result, sessionId }) {
      const [sample, setSample] = useState(null)
      const [error, setError] = useState('')
      const [busy, run] = useBusy()
      const load = () => run(async () => {
        setError('')
        try {
          setSample(await call('searchLogs', { datasourceId: result.datasourceId, sessionId, queryScope: recordScope(result), ...result.logExample, limit: 100 }))
        } catch (e) { setError(e.message) }
      })
      return h('div', { className: 'n2s-log-examples' },
        !sample && h('button', { type: 'button', className: 'n2s-btn small', disabled: busy, onClick: load }, busy && h('span', { className: 'n2s-spin' }), t('logs.examples')),
        error && h('div', { className: 'n2s-notice err', role: 'alert' }, error),
        sample && h(WorkspaceDetail, { t, result: sample, entry: { title: sample.title, name: result.datasourceName } }))
    }

    function LogSampleSummary({ t, result, selected, onSelect }) {
      const sample = result.logSearch
      const trend = useMemo(() => ({ title: t('logs.trend'), rows: (sample.trend ?? []).map(b => [logTime(b.from), b.count]),
        columns: [{ name: 'time', kind: 'time' }, { name: 'hits', kind: 'number' }] }), [sample, t])
      const ranked = useMemo(() => {
        const col = result.columns.findIndex(c => c.name === 'template')
        const totals = new Map()
        for (const row of result.rows) {
          const value = row[col] && logFocus(row[col]).body
          if (value) totals.set(value, (totals.get(value) ?? 0) + 1)
        }
        return [...totals].sort((a, b) => b[1] - a[1]).slice(0, 10)
      }, [result])
      const range = logInterval(sample.from, sample.to)
      const span = logInterval(sample.sampleFirst, sample.sampleLast)
      const rank = ([value, count], i) => h('button', {
        key: value, type: 'button', title: value, 'aria-pressed': selected === value, onClick: () => onSelect(selected === value ? null : value),
      }, h('span', { className: 'n2s-muted' }, i + 1), h('span', { className: 'n2s-mono n2s-grow n2s-ellipsis' }, value), h('b', null, `${count} / ${result.rows.length}`))
      return h('div', { className: 'n2s-log-sample' },
        h('style', null, `
.n2s-log-sample{display:grid;gap:6px;min-width:0;padding:10px 12px;border-bottom:1px solid var(--n2s-line);font-size:12px;overflow-wrap:anywhere}
.n2s-log-sample summary{cursor:pointer;font-size:13px;font-weight:500}
.n2s-log-ranks{display:grid;grid-template-columns:minmax(0,1fr);gap:2px;max-height:min(200px,26dvh);overflow:auto;margin-top:6px}
.n2s-log-ranks button{font:inherit;display:flex;min-width:0;align-items:center;gap:10px;text-align:left;border:0;background:transparent;border-radius:6px;color:inherit;cursor:pointer;padding:6px 8px}
.n2s-log-ranks button:hover,.n2s-log-ranks button[aria-pressed=true]{background:var(--n2s-hover)}
.n2s-log-ranks b{font-variant-numeric:tabular-nums}
.n2s-log-active{background:var(--n2s-fill);border-radius:6px;padding:3px 8px}
`),
        h('div', { className: 'n2s-row' },
          h('strong', null, sample.matched == null ? t('logs.unknown') : fmt(t, 'logs.matched', { n: formatNumber(sample.matched) })),
          h('span', null, fmt(t, sample.level ? 'logs.sampleLevel' : 'logs.sample', { n: sample.scanned, rows: result.rows.length, level: sample.level }))),
        h('div', { className: 'n2s-muted' }, [sample.keywords, range].filter(Boolean).join(' · ')),
        span && result.truncated && h('div', { className: 'n2s-muted' }, fmt(t, 'logs.coverage', { span })),
        sample.scanned > 0 && !sample.withContent && h('div', { className: 'n2s-notice warn', role: 'status' }, t('logs.missing')),
        sample.withContent > 0 && sample.withContent < sample.scanned && h('span', { className: 'n2s-muted' }, fmt(t, 'logs.blank', { n: sample.scanned - sample.withContent })),
        !selected && ranked.length > 0 && h('div', { className: 'n2s-log-ranks' },
          h('strong', null, t('logs.templates')), ranked.slice(0, 3).map(rank),
          ranked.length > 3 && h('details', null, h('summary', null, t('logs.more')), ranked.slice(3).map((pair, i) => rank(pair, i + 3)))),
        trend.rows.length > 1 && h('details', null, h('summary', null, t('logs.trend')),
          h(EChart, { t, result: trend, chart: { type: 'bar', x: 'time', y: ['hits'] } })))
    }
