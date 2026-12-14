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
      const message = index(['message', 'msg', 'content', 'log', 'body', 'logmessage', 'logcontent', 'text', '消息', '内容', '日志', '日志内容', '日志消息', '消息内容'])
      return time < 0 && message < 0 ? null : { time, level, message }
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

    function WorkspaceRows({ t, result, mode }) {
      const { rows, columns } = result
      const [expanded, setExpanded] = useState(null)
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
        const level = String(row[logs.level] ?? '').trim()
        const tone = /^(error|err|fatal|critical|panic|错误|严重|致命)$/i.test(level) ? 'err'
          : /^(warn|warning|警告|告警)$/i.test(level) ? 'warn' : /^(info|information|信息)$/i.test(level) ? 'ok' : 'muted'
        const preview = row[logs.message] ?? columns.flatMap((c, j) => j === logs.time || j === logs.level ? [] : [`${c.name}=${display(row[j])}`]).join('  ')
        const copyLabel = t('wr.copyRow')
        return h('div', { key: i, className: 'n2s-wr-row' },
          h('button', { type: 'button', className: 'n2s-wr-toggle', 'aria-expanded': open, onClick: () => setExpanded(open ? null : row) },
            Icon.chev(14),
            h('span', { className: 'n2s-wr-meta' },
              logs.time >= 0 && h('span', { className: 'n2s-mono', title: workspaceUtc(row[logs.time]) }, workspaceUtc(row[logs.time])),
              logs.level >= 0 && h('span', { className: 'n2s-wr-level', title: level, style: { color: `var(--n2s-${tone})` } }, level || '—')),
            h('span', { className: 'n2s-wr-preview' }, display(preview) || '—')),
          h('button', { type: 'button', className: 'n2s-iconbtn', title: copyLabel, 'aria-label': copyLabel, onClick: () => copy(record(row)) }, Icon.copy()),
          open && h('dl', { className: 'n2s-wr-fields' }, columns.map(({ name }, j) => h(React.Fragment, { key: j },
            h('dt', null, name), h('dd', null, display(row[j]))))))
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
@container (width < 620px){.n2s-wr-toggle{grid-template-columns:14px minmax(0,1fr);row-gap:4px}.n2s-wr-preview{grid-column:2}.n2s-wr-meta{flex-wrap:wrap;white-space:normal}.n2s-wr-fields{margin-left:0}}
`),
        (!logs || notice) && h('div', { className: 'n2s-wr-bar' },
          h('span', { role: 'status' }, notice),
          !logs && button(t('wr.copyPage'), () => copy(rows.map(record)), !rows.length)),
        logs ? rows.map(logRow) : h('pre', { className: 'n2s-wr-json' }, json(rows.map(record))))
    }
