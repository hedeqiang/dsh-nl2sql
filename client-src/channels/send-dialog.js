    function shareCaption(t, result, fallbackTitle) {
      const scope = recordScope(result)
      return [result?.datasourceName, scope && scopeSummary(t, scope), result?.title || fallbackTitle || t('hist.untitled')].filter(Boolean).join(' · ')
    }

    // Freeze the selection and destination on open, even if a new result arrives.
    function ShareButton({ t, items = [], message, batch, disabled, onSent }) {
      const channels = useChannels()
      const target = channels.find(c => c.isDefault) ?? channels[0]
      const label = t(target?.platform === 'lark' ? 'im.pushLark' : 'im.share')
      const [draft, setDraft] = useState(null)
      const open = () => setDraft({
        channelId: target?.id, message, resultIds: items.map(r => r.resultId),
        title: message ? '' : batch ? fmt(t, 'ws.count', { n: items.length }) : items[0]?.title || t('tool.query'),
        captions: items.map(r => shareCaption(t, r)),
      })
      const hint = message ? `${label} · ${t('im.sendReply')}` : label
      return h(React.Fragment, null,
        h('button', { type: 'button', className: message ? 'n2s-reply-send' : 'n2s-btn small ghost n2s-share',
          'aria-haspopup': 'dialog', 'aria-label': hint, title: hint, 'data-action-ongoing': draft ? '' : undefined,
          disabled: disabled || (!message && (!items.length || items.length > 10)), onClick: open },
          Icon.send(14), h('span', null, label), batch && ` (${items.length})`),
        draft && h(SendDialog, { t, initial: draft, onClose: () => setDraft(null), onSent }))
    }

    /** Modal dialog sending a title, text and results to an IM channel. */
    function SendDialog({ t, initial, onClose, onSent }) {
      const channels = useChannels()
      const [form, setForm] = useState(() => ({ channelId: initial.channelId ?? '', title: initial.title ?? '', text: initial.text ?? '', includeSql: false, chartMode: '', attachFull: true }))
      const [resultIds, setResultIds] = useState(initial.resultIds ?? [])
      const [captions, setCaptions] = useState(initial.captions ?? [])
      const [total, setTotal] = useState(0)
      const [loading, setLoading] = useState(Boolean(initial.message))
      useEffect(() => {
        if (!initial.message) return
        call('previewAssistantMessage', initial.message).then((p) => {
          setForm(f => ({ ...f, text: p.text, title: f.title || (p.text.split('\n').map(l => l.replace(/^#+\s*|\*\*/g, '').trim()).find(Boolean) ?? '').slice(0, 60) }))
          setResultIds(p.resultIds)
          setTotal(p.total ?? p.resultIds.length)
          const byId = new Map((p.entries ?? []).map(entry => [entry.resultId, entry]))
          setCaptions(p.resultIds.map((id, i) => shareCaption(t, byId.get(id), p.titles?.[i])))
          setLoading(false)
        }, (e) => { setState({ error: e.message }); setLoading(false) })
      }, [])
      const [state, setState] = useState(null)
      const ref = useRef(null)
      useFocusTrap(ref)
      const closeTimer = useRef(null)
      useEffect(() => () => clearTimeout(closeTimer.current), [])
      const busyRef = useRef(false)
      busyRef.current = Boolean(state?.busy || state?.ok)
      const sent = useRef(false)
      const close = () => {
        if (busyRef.current && !sent.current) return
        clearTimeout(closeTimer.current)
        onClose()
        if (sent.current) onSent?.()
      }
      useEffect(() => {
        const def = channels.find(c => c.isDefault) ?? channels[0]
        if (def && !form.channelId) setForm(f => ({ ...f, channelId: def.id }))
      }, [channels.length])
      useEffect(() => {
        const prev = document.activeElement
        ref.current?.querySelector('select, textarea, input, button')?.focus()
        // Escape belongs to a confirm/prompt dialog on top, if any.
        const onKey = (e) => { if (e.key === 'Escape' && !feedbackStore.get().dialog) close() }
        document.addEventListener('keydown', onKey)
        return () => { document.removeEventListener('keydown', onKey); prev?.focus?.() }
      }, [])
      const send = async () => {
        if (busyRef.current) return
        busyRef.current = true
        setState({ busy: true })
        try {
          const res = initial.dashboard
            ? await call('sendDashboard', { dashboardId: initial.dashboardId, channelId: form.channelId, title: form.title, attachFull: form.attachFull, ...(form.chartMode ? { chartMode: form.chartMode } : {}) })
            : await call('sendToChannel', { channelId: form.channelId, title: form.title, text: form.text, resultIds, includeSql: form.includeSql, attachFull: form.attachFull, ...(form.chartMode ? { chartMode: form.chartMode } : {}), sessionId: initial.message?.sessionId })
          sent.current = true
          setState({ ok: `${fmt(t, 'im.sent', { channel: res.channel, images: res.images })}${res.files ? ` · ${t('im.sentFile')}` : ''}`, warn: res.warning })
          refreshChannels()
          if (ref.current && !res.warning) closeTimer.current = setTimeout(close, 1200)
        } catch (e) {
          setState({ error: e.message })
        }
      }
      const channel = channels.find(c => c.id === form.channelId)
      return ReactDOM.createPortal(h('div', { className: 'n2s-modal-backdrop', onMouseDown: (e) => { if (e.target === e.currentTarget) close() } },
        h('div', { ref, className: 'n2s-modal n2s-send-dialog', role: 'dialog', 'aria-modal': true, 'aria-label': t('im.sendTitle') },
          h('div', { className: 'n2s-row', style: { marginBottom: 12 } }, h('span', { style: { fontWeight: 500, fontSize: 15 } }, t('im.sendTitle')), h('span', { className: 'n2s-grow' }), h('button', { type: 'button', className: 'n2s-btn small ghost', 'aria-label': t('ds.close'), disabled: state?.busy, onClick: close }, '×')),
          channels.length === 0
            ? h('div', { className: 'n2s-empty' }, h('div', { className: 'n2s-muted' }, t('im.noChannel')))
            : h('div', { style: { display: 'grid', gap: 10 } },
              h('div', { className: 'n2s-field' }, h('label', { htmlFor: 'n2s-send-channel', className: 'n2s-flabel' }, t('im.channel')),
                h(ChannelPicker, { t, id: 'n2s-send-channel', value: form.channelId, onChange: (v) => setForm(f => ({ ...f, channelId: v, chartMode: '' })) })),
              h('label', { className: 'n2s-field' }, h('span', null, t('im.msgTitle')), h('input', { className: 'n2s-input', value: form.title, disabled: loading, onChange: e => setForm(f => ({ ...f, title: e.target.value })) })),
              !initial.dashboard && h('div', { className: 'n2s-field' }, h('span', null, t('im.text')),
                loading ? h('span', { className: 'n2s-spin n2s-muted' }) : h(MdEditor, { t, value: form.text, onChange: (v) => setForm(f => ({ ...f, text: v })) })),
              h('div', { className: 'n2s-muted n2s-small' }, initial.dashboard ? t('im.dashboardHint') : fmt(t, 'im.attach', { count: resultIds.length })),
              total > resultIds.length && h('div', { className: 'n2s-notice warn' }, fmt(t, 'im.replyLimit', { count: total })),
              captions.length > 0 && h('div', { className: 'n2s-share-review' },
                !initial.dashboard && h('strong', null, t('im.fullScope')),
                h('ol', null, captions.map((caption, i) => h('li', { key: i }, caption)))),
              (resultIds.length > 0 || initial.dashboard) && h('div', { className: 'n2s-row' },
                h('span', { className: 'n2s-small' }, t('im.chartMode')),
                channel?.capabilities?.charts === 'none' && h('span', { className: 'n2s-faint n2s-small' }, t('ch.tablesOnly')),
                h('div', { className: 'n2s-seg', role: 'group', 'aria-label': t('im.chartMode') }, ['', ...chartModesFor(channel?.capabilities, channel?.type)].map(v => h('button', { key: v || 'def', type: 'button', 'aria-pressed': form.chartMode === v, onClick: () => setForm(f => ({ ...f, chartMode: v })) }, t(v ? `im.cm.${v}` : 'im.cm.default'))))),
              !initial.dashboard && resultIds.length > 0 && h('label', { className: 'n2s-check' }, h('input', { type: 'checkbox', checked: form.includeSql, onChange: e => setForm(f => ({ ...f, includeSql: e.target.checked })) }), t('im.includeSql')),
              (resultIds.length > 0 || initial.dashboard) && h('div', { className: 'n2s-field' },
                channel?.capabilities?.files
                  ? h('label', { className: 'n2s-check' }, h('input', { type: 'checkbox', checked: form.attachFull, onChange: e => setForm(f => ({ ...f, attachFull: e.target.checked })) }), fmt(t, 'im.attachFull', { n: channel.capabilities.tableRows ?? 10 }))
                  : h('span', { className: 'n2s-faint n2s-small' }, fmt(t, 'im.rowsLimit', { n: channel?.capabilities?.tableRows ?? 10 })))),
          state?.error && h('div', { className: 'n2s-notice err', style: { marginTop: 10 } }, state.error),
          state?.ok && h('div', { className: 'n2s-notice ok', style: { marginTop: 10 } }, state.ok),
          state?.warn && h('div', { className: 'n2s-notice warn', style: { marginTop: 8 } }, state.warn),
          h('div', { className: 'n2s-row', style: { marginTop: 14, justifyContent: 'flex-end' } },
            h('button', { type: 'button', className: 'n2s-btn ghost', disabled: state?.busy, onClick: close }, t(state?.ok ? 'ds.close' : 'ds.cancel')),
            h('button', { type: 'button', className: 'n2s-btn primary', disabled: !channel || !form.title.trim() || state?.busy || !!state?.ok || loading, onClick: send }, state?.busy ? h('span', { className: 'n2s-spin' }) : null, t('im.send'))))), document.body)
    }
