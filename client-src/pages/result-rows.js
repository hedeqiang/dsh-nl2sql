    // Result workspace · log and JSON views share the caller's filtered row order.
    function logColumns(result) {
      const names = (result?.columns ?? []).map(c => String(c.name).trim().toLowerCase().replace(/[\s_.@-]/g, ''))
      const index = aliases => {
        for (const alias of aliases) {
          const i = names.indexOf(alias)
          if (i !== -1) return i
        }
        return -1
      }
      const time = index(['time', 'timestamp', 'eventtime', 'logtime', 'createdat', 'createtime', 'datetime', 'ts', '时间', '时间戳', '日志时间', '事件时间', '创建时间'])
      const level = index(['level', 'loglevel', 'severity', 'severitytext', 'lvl', '等级', '级别', '日志等级', '日志级别', '严重性'])
      const message = index(['content', 'message', 'msg', 'log', 'body', 'logmessage', 'logcontent', 'text', '消息', '内容', '日志', '日志内容', '日志消息', '消息内容'])
      const pod = index(['tag:podname', 'podname', 'pod'])
      const trace = index(['traceid', 'requestid', 'correlationid'])
      return time < 0 && message < 0 ? null : { time, level, message, pod, trace, bodyJson: index(['bodyjson']) }
    }

    // Strip only a recognized application header. Preserve pipes in the message.
    function logFocus(text) {
      const header = /^(?:\d{4}-\d\d-\d\d[ T]\d\d:\d\d:\d\d(?:[.,]\d+)?|<time>)\s*\|\s*(?:ERROR?|WARN(?:ING)?|DEBUG|INFO|TRACE|FATAL)\s*\|\s*([a-f\d]{32}|<id>|-)\s*\|[^|\n]{0,120}\|[^|\n]{0,120}\|\s*([^|\n]{1,180}?)\s+-\s+(?=\S)/i.exec(text)
      const message = header ? text.slice(header[0].length) : text
      const id = header && /^[a-f\d]{32}$/i.test(header[1]) ? header[1] : ''
      const location = header?.[2]?.trim() || ''
      const details = message.match(/^([^\n]{1,140}?[:：])\s*token=\[REDACTED\][,，]\s*network=([^,，\n]+)[,，]\s*platform=([^,，\n]+)[,，]\s*error=(\S[\s\S]*)$/i)
      const body = details ? `${details[1]} ${details[4]} · network=${details[2]} · platform=${details[3]}` : message
      const [time, level] = header ? header[0].split(/\s*\|\s*/, 2) : []
      return { body, id, location, time, level }
    }

    function workspaceUtc(value) {
      if (value == null || value === '') return '—'
      const raw = String(value).trim()
      let date
      if (/^-?\d{1,10}(\.\d+)?$/.test(raw)) date = new Date(Number(raw) * 1000)
      else if (/^-?\d{13}(?:\d{3}){0,2}$/.test(raw)) date = new Date(Number(raw.slice(0, raw.startsWith('-') ? 14 : 13)))
      else if (/^\d{4}-\d\d-\d\d[ T]\d\d:\d\d.*(?:Z|[+-]\d\d:?\d\d)$/i.test(raw)) date = new Date(raw.replace(' ', 'T'))
      if (!date || !Number.isFinite(date.getTime())) return String(value)
      return date.toISOString().replace('T', ' ').replace(/(?:\.000)?Z$/, ' UTC')
    }

    function WorkspaceRows({ t, result, mode, expandFirst = false }) {
      const { rows, columns } = result
      const [expanded, setExpanded] = useState(expandFirst ? rows[0] : null)
      const [jsonRow, setJsonRow] = useState(null)
      const [notice, setNotice] = useState('')
      const logs = mode === 'logs' && logColumns(result)
      useEffect(() => {
        if (!notice) return
        const timer = setTimeout(() => setNotice(''), 1800)
        return () => clearTimeout(timer)
      }, [notice])

      // Never parse numeric strings. Object keys cannot represent duplicate SQL aliases.
      const duplicate = new Set(columns.map(c => c.name)).size !== columns.length
      const record = row => duplicate
        ? columns.map(({ name }, i) => ({ name, value: row[i] }))
        : Object.fromEntries(columns.map(({ name }, i) => [name, row[i]]))
      const json = value => JSON.stringify(value, (_, v) => typeof v === 'bigint' ? String(v) : v, 2)
      const display = v => v == null ? 'null' : typeof v === 'object' ? json(v) : String(v)
      const copy = async value => {
        try {
          await navigator.clipboard.writeText(json(value))
          setNotice(t('wr.copied'))
        } catch { setNotice(t('wr.copyFailed')) }
      }
      const button = (label, onClick, disabled) => h('button', { type: 'button', className: 'n2s-btn', onClick, disabled }, label)
      const logRow = (row, i) => {
        const open = expanded === row
        const message = row[logs.message]
        const focused = result.logSearch || (recordScope(result)?.logstore && logs.message >= 0)
        const missing = focused && (message == null || !String(message).trim())
        const focus = focused && !missing ? logFocus(display(message)) : null
        const time = result.logSearch && Number.isFinite(row[logs.time]) ? logTime(row[logs.time]) : workspaceUtc(row[logs.time] ?? focus?.time)
        const level = String(row[logs.level] || focus?.level || '').trim()
        const tone = /^(error|erro|err|fatal|critical|panic|错误|严重|致命)$/i.test(level) ? 'err'
          : /^(warn|warning|警告|告警)$/i.test(level) ? 'warn' : /^(info|information|信息)$/i.test(level) ? 'ok' : 'muted'
        let preview = missing ? t('logs.noBody') : focus?.body ?? message ?? columns.flatMap((c, j) => j === logs.time || j === logs.level ? [] : [`${c.name}=${display(row[j])}`]).join('  ')
        const savedJson = row[logs.bodyJson]
        const text = typeof (savedJson || preview) === 'string' ? (savedJson || preview).trim() : ''
        let formatted
        if (logs.message >= 0 && text.length <= 16384 && /[}\]]$/.test(text)) {
          let attempts = 0
          for (const { index: start } of text.matchAll(/\{(?=\s*["}])|\[(?=\s*(?:["{\[\d\]-]|true|false|null))/g)) {
            if (++attempts > 6) break
            try {
              const parsed = JSON.parse(text.slice(start), (_key, v, ctx) => typeof v === 'number' && Number.isInteger(v) && !Number.isSafeInteger(v) && ctx?.source ? ctx.source : v)
              formatted = json(parsed)
              const summary = [parsed.error?.message, parsed.error, parsed.message, parsed.msg, parsed.reason, parsed.cause, parsed.content].find(v => typeof v === 'string' && v.trim())
              const prefix = savedJson ? (/^\s*(?:\{|\[(?![A-Za-z]))/.test(preview) && /[}\]]\s*$/.test(preview) ? '' : preview) : text.slice(0, start).trimEnd()
              preview = prefix ? (summary && !String(prefix).includes(summary) ? `${prefix} ${summary}` : prefix)
                : summary || (Array.isArray(parsed) ? `[${parsed.length}]` : Object.keys(parsed).slice(0, 5).join(' · ') || '{}')
              break
            } catch { /* A leading process tag like [123] can precede JSON. */ }
          }
        }
        const fields = focused ? [
          [t('logs.message'), preview, true], [t('logs.location'), focus?.location],
          [t('logs.id'), row[logs.trace] || focus?.id], ['Pod', row[logs.pod]],
        ].filter(([, v]) => v != null && !['', '-', 'null', '[REDACTED]'].includes(String(v).trim())) : null
        const copyLabel = t('wr.copyRow')
        return h('div', { key: i, className: 'n2s-wr-row' },
          h('button', { type: 'button', className: 'n2s-wr-toggle', 'aria-expanded': open, onClick: () => { setJsonRow(null); setExpanded(open ? null : row) } },
            Icon.chev(14),
            h('span', { className: 'n2s-wr-meta' },
              time !== '—' && h('span', { className: 'n2s-mono', title: time }, time),
              level && level !== 'UNKNOWN' && h('span', { className: 'n2s-wr-level', title: level, style: { color: `var(--n2s-${tone})` } }, level)),
            h('span', { className: `n2s-wr-preview${missing ? ' n2s-muted' : ''}` }, display(preview) || '—')),
          h('div', { className: 'n2s-row' }, formatted && h('button', { type: 'button', className: 'n2s-btn small n2s-wr-json-toggle', title: t('logs.preview'), 'aria-label': t('logs.preview'), 'aria-expanded': open && jsonRow === row,
            onClick: () => { const close = open && jsonRow === row; setExpanded(close ? null : row); setJsonRow(close ? null : row) } }, t('logs.previewShort')),
            h('button', { type: 'button', className: 'n2s-iconbtn', title: copyLabel, 'aria-label': copyLabel, onClick: () => copy(record(row)) }, Icon.copy())),
          open && h('dl', { className: 'n2s-wr-fields' }, (fields ?? columns.map(({ name }, j) => [name, row[j], j === logs.message])).map(([name, value, body], j) => h(React.Fragment, { key: j },
            h('dt', null, name), h('dd', { className: body ? 'n2s-wr-body' : undefined },
              body && formatted ? display(preview) : display(value),
              body && formatted && h('details', { open: jsonRow === row, onToggle: e => { if (e.currentTarget.open) setJsonRow(row); else setJsonRow(prev => prev === row ? null : prev) } },
                h('summary', null, t('logs.preview')), h('pre', { className: 'n2s-wr-json' }, formatted)))))))
      }
      return h('section', { className: 'n2s-wr-view' },
        h('style', null, `
.n2s-wr-view{min-width:0;font-size:13px;container-type:inline-size}
.n2s-wr-bar{display:flex;align-items:center;flex-wrap:wrap;gap:8px;padding:8px 0;color:var(--n2s-muted);font-size:12px}
.n2s-wr-bar [role=status]{margin-left:auto}
.n2s-wr-bar .n2s-btn{height:28px;padding:0 9px;font-size:12px}
.n2s-wr-row{display:grid;grid-template-columns:minmax(0,1fr) auto;align-items:center;border-top:1px solid var(--n2s-line);padding-right:6px}
.n2s-wr-row:hover{background:var(--n2s-hover)}
.n2s-wr-toggle{display:grid;grid-template-columns:14px auto minmax(0,1fr);gap:10px;align-items:start;text-align:left;background:none;border:0;padding:12px 10px;font:inherit;line-height:1.6;color:inherit;cursor:pointer}
.n2s-wr-toggle>svg{margin-top:3px;color:var(--n2s-muted);transform:rotate(-90deg)}
.n2s-wr-toggle[aria-expanded=true]>svg{transform:none}
.n2s-wr-meta{display:flex;align-items:center;gap:8px;color:var(--n2s-muted);font-variant-numeric:tabular-nums;white-space:nowrap}
.n2s-wr-meta .n2s-mono{width:23ch;white-space:normal;overflow-wrap:anywhere;line-height:1.4}
.n2s-wr-level{width:64px;box-sizing:border-box;text-align:center;overflow:hidden;text-overflow:ellipsis;border-radius:5px;padding:1px 5px;font-size:11px;font-weight:600;background:color-mix(in srgb,currentColor 11%,transparent)}
.n2s-wr-preview{font:12.5px/1.6 ui-monospace,monospace;display:-webkit-box;-webkit-line-clamp:2;-webkit-box-orient:vertical;overflow:hidden;overflow-wrap:anywhere;white-space:pre-wrap}
.n2s-wr-fields,.n2s-wr-json{margin:0 0 10px;padding:12px 16px;background:var(--n2s-fill);border-radius:8px;white-space:pre-wrap;overflow-wrap:anywhere;font:12px/1.65 ui-monospace,monospace;user-select:text}
.n2s-wr-fields{grid-column:1/-1;display:grid;grid-template-columns:minmax(0,22%) minmax(0,1fr);gap:6px 16px;margin-left:34px}
.n2s-wr-fields dt{color:var(--n2s-muted)}.n2s-wr-fields dd{margin:0}
.n2s-wr-body{font-size:13px;line-height:1.7;max-height:44dvh;overflow:auto;overscroll-behavior:contain}
@container (width < 620px){.n2s-wr-toggle{grid-template-columns:14px minmax(0,1fr);row-gap:4px}.n2s-wr-preview{grid-column:2}.n2s-wr-meta{flex-wrap:wrap;white-space:normal}.n2s-wr-fields{margin-left:0}}
`),
        (!logs || notice) && h('div', { className: 'n2s-wr-bar' },
          h('span', { role: 'status' }, notice),
          !logs && button(t('wr.copyPage'), () => copy(rows.map(record)), !rows.length)),
        logs ? rows.map(logRow) : h('pre', { className: 'n2s-wr-json' }, json(rows.map(record))))
    }
