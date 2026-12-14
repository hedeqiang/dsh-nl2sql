    // Local chart choices are derived from the visible rows. Never rewrite the
    // snapshot, its SQL, or the rows used for export and sharing.
    function workspaceFields(result) {
      const dimensions = [], metrics = []
      const { columns, rows } = result
      const names = columns.map(c => c.name)
      columns.forEach(({ name, kind, masked }, i) => {
        if (masked || !name || names.indexOf(name) !== names.lastIndexOf(name)) return
        const values = rows.map(r => r[i]).filter(v => v != null && String(v).trim() !== '')
        if (!values.length) return
        const epoch = /^(?:__time__|timestamp|ts|event_time)$/i.test(name) && values.every(v => /^\d{10}(?:\d{3})?$/.test(String(v)))
        const time = epoch || kind === 'time' || values.every(v => /^\d{4}-\d{2}(?:-\d{2})?(?:[ T]\d\d:\d\d.*)?$/.test(String(v)))
        const identifier = /(?:^|_)(?:id|uuid|code|no)$|编号$|订单号$/i.test(name)
        const numeric = values.every(v => (typeof v === 'number' || (typeof v === 'string' && /^-?\d+(?:\.\d+)?$/.test(v.trim()))) && Number.isFinite(Number(v)) && Math.abs(Number(v)) <= Number.MAX_SAFE_INTEGER)
        const category = /^(?:status|type|level|state|platform|状态|类别|等级)$/i.test(name)
        const measure = numeric && !identifier && !time && !category && (kind === 'number' || /(?:^|_)(?:n|cnt|count|sum|total|amount|qty|price|orders|volume|revenue|sales)(?:_|$)|金额|笔数|数量|次数/i.test(name))
        const field = { name, i, time, epoch }
        if (measure) metrics.push(field)
        else if (!identifier && !/^(?:message|content|log|msg|日志内容)$/i.test(name) && (time || values.every(v => String(v).length <= 100))) dimensions.push(field)
      })
      const hint = result.chart?.x ?? result.suggestedChart?.x
      const priority = f => f.time ? 0 : f.name === hint ? 1 : 2
      dimensions.sort((a, b) => priority(a) - priority(b))
      return { dimensions, metrics }
    }

    function workspacePlot(result, fields, choice) {
      const { dimensions, metrics } = fields
      const { rows } = result
      if (!rows.length || !metrics.length) return null
      const x = dimensions.find(f => f.name === choice.x) ?? dimensions[0]
      const metric = metrics.find(f => f.name === choice.y) ?? metrics[0]
      const multi = metrics.length > 1 && metrics.length <= 4
      if (rows.length === 1 && !(x?.time && result.minuteSeries?.minutes > 1)) {
        const y = choice.y && choice.y !== '*' ? [metric.name] : metrics.map(f => f.name)
        return { type: 'kpi', types: ['kpi'], chart: { type: 'kpi', y }, data: result, all: metrics.length > 1, y: y.length === 1 ? y[0] : '*' }
      }
      if (!x && metrics.length < 2) return null
      if (!x || (choice.type === 'scatter' && metrics.length >= 2)) {
        const horizontal = metrics.find(f => f.name === choice.scatterX) ?? metrics[0]
        const vertical = metrics.find(f => f.name === choice.scatterY && f !== horizontal) ?? metrics.find(f => f !== horizontal)
        const points = rows.filter(r => [r[horizontal.i], r[vertical.i]].every(v => v != null && String(v).trim() !== ''))
        const regular = x && workspacePlot(result, fields, { ...choice, type: 'auto' })
        return { type: 'scatter', types: [...(regular?.types ?? []), 'scatter'], recommended: regular?.recommended, chart: { type: 'scatter', x: horizontal.name, y: [vertical.name] },
          data: { ...result, rows: points }, x: horizontal.name, y: vertical.name }
      }
      const labels = new Set(rows.map(r => String(r[x.i] ?? 'NULL')))
      const repeated = labels.size !== rows.length
      // A duplicate (dimension, series) would be overwritten by a pivot.
      // Offer only lossless groupings; aggregation requires an explicit choice.
      const groups = repeated ? dimensions.filter(f => f !== x && new Set(rows.map(r => r[f.i])).size <= 20 &&
        new Set(rows.map(r => JSON.stringify([String(r[x.i] ?? 'NULL'), String(r[f.i] ?? 'NULL')]))).size === rows.length) : []
      const group = groups.find(f => f.name === choice.group) ?? groups[0]
      const aggregate = repeated && !group
      const many = multi && !repeated && (choice.y === '*' || (!choice.y && x.time && result.chart?.y?.length === metrics.length))
      let data = rows
      if (aggregate && choice.reduce) {
        const buckets = new Map()
        for (const row of rows) {
          const key = String(row[x.i] ?? 'NULL')
          if (!buckets.has(key)) buckets.set(key, { row, sum: 0, n: 0 })
          const b = buckets.get(key), v = row[metric.i]
          if (v != null && String(v).trim()) { b.n++; b.sum += Number(v) }
        }
        data = [...buckets.values()].map(({ row, sum, n }) => {
          const next = row.slice()
          next[metric.i] = n ? (choice.reduce === 'avg' ? sum / n : sum) : null
          return next
        })
      }
      if (x.time) {
        const stamp = v => /^\d+$/.test(String(v)) ? Number(v) : Date.parse(v)
        data = [...data].sort((a, b) => stamp(a[x.i]) - stamp(b[x.i]))
        if (x.epoch) data = data.map(row => {
          const copy = row.slice()
          const raw = copy[x.i]
          if (raw != null && raw !== '') copy[x.i] = new Date(Number(raw) * (String(raw).length === 10 ? 1000 : 1)).toISOString().slice(0, 19).replace('T', ' ') + ' UTC'
          return copy
        })
      }
      const values = data.map(r => r[metric.i])
      const pie = !x.time && !group && !many && labels.size >= 2 && labels.size <= 8 &&
        values.every(v => v != null && String(v).trim() && Number(v) >= 0) && values.some(v => Number(v) > 0)
      const longLabels = [...labels].some(s => s.length > 12)
      const share = /(?:share|proportion|占比|份额)/i.test(metric.name) || (metrics.length === 1 && labels.size <= 5 && /^(?:n|cnt|count|orders|笔数|数量|次数)$/i.test(metric.name))
      const recommended = x.time ? (labels.size >= 3 ? 'line' : 'bar') :
        (longLabels || labels.size > 8) ? 'barh' : pie && share ? 'pie' : 'bar'
      const types = ['bar', 'barh']
      if (x.time && labels.size > 1) types.push('line', 'area')
      if (pie) types.push('pie')
      if (group && values.every(v => v == null || Number(v) >= 0)) types.push('stacked')
      const type = types.includes(choice.type) ? choice.type : recommended
      const y = many ? metrics.map(f => f.name) : [metric.name]
      return { type, types, recommended, x: x.name, y: many ? '*' : metric.name, groups, group, aggregate, all: multi && !repeated,
        chart: { type, x: x.name, y, ...(group ? { series: group.name } : {}) }, data: { ...result, rows: data } }
    }

    function WorkspaceChart({ t, result, choice, onChange }) {
      const fields = useMemo(() => workspaceFields(result), [result])
      const plot = useMemo(() => workspacePlot(result, fields, choice), [result, fields, choice])
      if (!plot) return h('div', { className: 'n2s-work-empty' }, t('ws.noPlot'))
      const { metrics, dimensions } = fields
      const scatter = plot.type === 'scatter'
      const update = patch => onChange(prev => ({ ...prev, ...patch }))
      const picker = (key, value, options, change) => h('label', { className: 'n2s-plot-picker' }, t(key),
        h('select', { className: 'n2s-select', 'aria-label': t(key), value, onChange: e => change(e.target.value) },
          options.map(([id, text]) => h('option', { key: id, value: id }, text))))
      const opts = list => list.map(f => [f.name, f.name])
      const types = [
        ...(plot.recommended ? ['auto'] : []), ...plot.types, ...(!scatter && plot.type !== 'kpi' && metrics.length >= 2 ? ['scatter'] : [])]
      return h('div', { className: 'n2s-plot' },
        h('div', { className: 'n2s-plot-controls' },
          picker('result.chartType', types.includes(choice.type) ? choice.type : types[0], types.map(k => [k, k === 'auto' && plot.recommended ? `${t('chart.auto')} · ${t(`chart.${plot.recommended}`)}` : t(`chart.${k}`)]),
            type => update({ type })),
          plot.x && picker(scatter ? 'ws.xAxis' : 'ws.dimension', plot.x, opts(scatter ? metrics : dimensions), name => update(scatter ? { scatterX: name } : { x: name, group: '', reduce: '', type: 'auto' })),
          picker(scatter ? 'ws.yAxis' : 'ws.measure', plot.y, [...(plot.all ? [['*', t('ws.allMeasures')]] : []), ...opts(metrics.filter(f => !scatter || f.name !== plot.x))], y => update(scatter ? { scatterY: y } : { y, reduce: '' })),
          plot.group && picker('ws.series', plot.group.name, opts(plot.groups), group => update({ group })),
          plot.aggregate && picker('ws.reduce', choice.reduce || '', [['', t('ws.chooseReduce')], ['sum', t('ws.sum')], ['avg', t('ws.avg')]], reduce => update({ reduce }))),
        plot.aggregate && !choice.reduce ? h('div', { className: 'n2s-work-empty' }, t('ws.repeat')) :
          plot.type === 'kpi' ? h(Kpis, { result: plot.data, chart: plot.chart }) :
          !plot.data.rows.length ? h('div', { className: 'n2s-work-empty' }, t('ws.noPlot')) :
          h(EChart, { result: plot.data, chart: plot.chart, t }))
    }
