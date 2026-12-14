import { parseSelect } from '../analysis.js'

// Count(*) over an explicit, minute-aligned interval has a known denominator.
// Keep SQL rows intact for exports and reconciliation. Only charts and statistics
// use the completed timeline. Never synthesize measurements for AVG, rates or
// results shortened by a LIMIT, HAVING, truncation or ambiguous local clocks.
export function slsMinuteSeries(sql, rows, columns) {
  if (columns.length !== 2 || columns.some(c => c.masked) || !/date_format/i.test(sql)) return
  const q = parseSelect(sql, { dialect: 'sls' })
  if (q?.select.length !== 2 || q.having || q.limit || q.distinct || q.groupBy !== '1' || (q.orderBy && !/^1(?:\s+asc)?$/i.test(q.orderBy))) return
  if (!/^count\s*\(\s*\*\s*\)$/i.test(q.select[1].expr)) return
  const clock = q.select[0].expr.match(/^date_format\s*\(\s*from_unixtime\s*\(\s*"?__time__"?\s*,\s*'([A-Za-z0-9_+\-/]+)'\s*\)\s*,\s*'(%Y-%m-%d )?%H:%i'\s*\)$/)
  if (!clock || !q.where) return
  let from, to
  for (const term of q.where.split(/\s+and\s+/i)) {
    const m = term.match(/^"?__time__"?\s*(>=|<)\s*(\d{9,10})$/i)
    if (m?.[1] === '>=' && from == null) from = Number(m[2])
    else if (m?.[1] === '<' && to == null) to = Number(m[2])
    else if (!/^"?__line__"?\s*=\s*'[\w-]+'$/i.test(term)) return
  }
  const minutes = (to - from) / 60
  if (from % 60 || !Number.isInteger(minutes) || minutes < 1 || minutes > 1440 || rows.length > minutes) return
  const values = new Map(rows)
  if (values.size !== rows.length || rows.some(([, n]) => !Number.isSafeInteger(n) || n < 0)) return
  let format
  try {
    format = new Intl.DateTimeFormat('sv-SE', { timeZone: clock[1], year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hourCycle: 'h23' })
  } catch { return }
  const timeline = []
  for (let sec = from; sec < to; sec += 60) {
    const date = format.format(sec * 1000)
    const label = clock[2] ? date : date.slice(-5)
    timeline.push([label, values.get(label) ?? 0])
  }
  if (new Set(timeline.map(([label]) => label)).size !== minutes || timeline.filter(([label]) => values.has(label)).length !== rows.length) return
  const total = rows.reduce((sum, [, n]) => sum + n, 0)
  if (!Number.isSafeInteger(total)) return
  return { from, to, timeZone: clock[1], minutes, emptyMinutes: minutes - rows.length, total, perMinute: Number((total / minutes).toFixed(4)), timeline }
}
