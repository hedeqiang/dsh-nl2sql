/** Pure, bounded parsing of an SLS log record. Never use the entire row as a fallback. */
import { isIP } from 'node:net'

const SCAN = 16384
const MASK = '[REDACTED]'
const BODY = ['content', 'message', 'log', 'msg', '__raw__', '__raw_log__', 'body', 'text', 'raw', 'logmessage', 'log_content', '日志内容', '消息']
const WRAPPERS = ['fields', 'json', 'data', 'payload', 'record', '_source', 'event', 'error', 'exception']
const LEVEL = ['level', 'loglevel', 'log_level', 'severity', 'severitytext', 'severity_text', 'lvl', '等级', '级别', '日志级别']
const TIME = ['__time__', '@timestamp', 'timestamp', 'time', 'ts', 'event_time', 'datetime', '时间']
const POD = ['__tag__:_pod_name_', '__tag__:__pod_name__', '_pod_name_', 'pod_name', 'pod', 'kubernetes.pod_name', 'k8s.pod.name']
const SOURCE = ['__source__', 'source', '_source_', '__tag__:__hostname__', 'hostname', '__tag__:__path__']

const clip = (text, limit) => text.length <= limit ? text : text.slice(0, limit - 1) + '…'
const strip = text => text.slice(0, SCAN).replace(/\x1b\[[0-9;?]*[a-z]/gi, '').replace(/[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/g, '')

// Keep the optional key prefix bounded. Quoted values can contain spaces and
// escaped delimiters. Mask truncated quoted values to the end of the input.
const SECRET = /((?:\b(?:[\w-]{1,24}[-_])?(?:pass(?:word|wd|phrase)?|pwd|secret(?:key)?|(?:access|api|app|client|private|secret|sign|auth|security)[_-]?(?:key(?:[_-]?(?:id|secret))?|secret|token|code)|(?:refresh|id|session|bearer)[_-]?token|auth(?:orization)?|token|credentials?|cookie|session(?:id|_id)?|signature|sign|otp|pin|mnemonic|seed(?:[_-]?phrase)?|phone|mobile|email|address|wallet|id_card|card_number)\b|密码|口令|秘钥|密钥|令牌|签名|私钥|验证码|助记词|凭证|手机号?|电话|身份证号?|银行卡号?|邮箱|钱包地址)["']?\s*(?:[:=：]|是|为)\s*)(?:\[REDACTED\]|"(?:[^"\\]|\\[\s\S])*(?:"|\\?$)|'(?:[^'\\]|\\[\s\S])*(?:'|\\?$)|(?:Bearer\s+|Basic\s+)?[^\s,;&，；}\]]+)/gi

export function redactLogText(value) {
  if (value == null) return ''
  const text = strip(String(value))
    .replace(/-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?(?:-----END [A-Z ]*PRIVATE KEY-----|$)/g, MASK)
    .replace(/(\b(?:set-cookie|cookie|authorization)\s*:\s*)[^\r\n]+/gi, `$1${MASK}`)
    .replace(SECRET, `$1${MASK}`)
    .replace(/\\(["'])/g, '$1')
    .replace(SECRET, `$1${MASK}`)
    .replace(/(\b[a-z][\w+.-]{0,15}:\/\/)[^\s/@]+@/gi, `$1${MASK}@`)
    .replace(/https?:\/\/[^\s"'<>]+/gi, url => url.replace(/[?#].*$/, `?${MASK}`))
    .replace(/\b(?:Bearer|Basic)\s+[a-z\d+./_~=-]+/gi, MASK)
    .replace(/\b(?:eyJ[\w-]+\.[\w-]+\.[\w-]+|(?:LTAI|AKIA|ASIA)[A-Za-z0-9]{12,})\b/g, MASK)
    .replace(/(?<![a-z0-9._%+-])[a-z0-9._%+-]+@[a-z0-9.-]+\.[a-z]{2,}/gi, MASK)
    .replace(/\b(?:\d{1,3}\.){3}\d{1,3}\b/g, MASK)
    .replace(/[a-f0-9:]{2,}/gi, match => match.includes(':') && isIP(match) === 6 ? MASK : match)
    .replace(/(?<!\d)(?:\+?86[- ]?)?1[3-9]\d{9}(?!\d)|\+\d[\d ()-]{7,18}\d(?!\d)/g, MASK)
    .replace(/\b0x[\da-f]{40,}\b/gi, MASK)
  return clip(text, 4096)
}

function templateOf(content) {
  // Group on the event, keeping network, platform and trace details in the row.
  const message = content.replace(/^\d{4}-\d\d-\d\d[ T]\d\d:\d\d:\d\d(?:[.,]\d+)?\s*\|\s*(?:ERROR?|WARN(?:ING)?|DEBUG|INFO|TRACE|FATAL)\s*\|\s*(?:[a-f\d]{32}|-)\s*\|[^|\n]{0,120}\|[^|\n]{0,120}\|[^|\n]{1,180}?\s+-\s+(?=\S)/i, '')
  const event = message.replace(/^([^\n]{1,140}?[:：])\s*token=\[REDACTED\][,，]\s*network=[^,，\n]+[,，]\s*platform=[^,，\n]+[,，]\s*error=(\S[\s\S]*)$/i, '$1 error=$2')
  return clip(event
    .replace(/\b\d{4}[-/]\d\d[-/]\d\d(?:[ T]\d\d:\d\d:\d\d(?:[.,]\d+)?(?:Z|[+-]\d\d:?\d\d)?)?|\b\d\d:\d\d:\d\d(?:[.,]\d+)?/g, '<time>')
    .replace(/\b[\da-f]{8}(?:-[\da-f]{4}){3}-[\da-f]{12}\b|\b[\da-f]{16,}\b/gi, '<id>')
    .replace(/((?:\b(?:order|trace|request|span|task|transaction|trade|user|merchant|tx|txn|correlation)[_-]?(?:id|no|hash)|\bid|订单号|流水号|请求编号)["']?\s*[:=：]\s*["']?)[\w.-]+/gi, '$1<id>')
    .replace(/\b\d+(?:\.\d+)?\s?(ms|s|us|ns|秒|毫秒)(?![a-z])/gi, '<n>$1')
    .replace(/\d{6,}|\b\d+\.\d+\b/g, '<n>')
    .replace(/\s+/g, ' ').trim(), 320)
}

const aliases = new Map(Object.entries({
  ERR: 'ERROR', ERRO: 'ERROR', ERROR: 'ERROR', ERRORLEVEL: 'ERROR', 错误: 'ERROR',
  WARNING: 'WARN', WARN: 'WARN', WRN: 'WARN', 警告: 'WARN',
  INFO: 'INFO', INFORMATION: 'INFO', INF: 'INFO', 信息: 'INFO', DEBUG: 'DEBUG', DBG: 'DEBUG', TRACE: 'TRACE',
  FATAL: 'FATAL', PANIC: 'PANIC', CRITICAL: 'CRITICAL', CRIT: 'CRITICAL', NOTICE: 'NOTICE',
  10: 'TRACE', 20: 'DEBUG', 30: 'INFO', 40: 'WARN', 50: 'ERROR', 60: 'FATAL',
}))
const normalize = value => aliases.get(String(value ?? '').trim().toUpperCase())

function prefixLevel(text) {
  // Restrict matching to the header of the first line. The first level wins,
  // including when an INFO line quotes a downstream ERROR or stack trace.
  const header = text.slice(0, 384).split(/[\r\n]/, 1)[0]
  const match = /(?:^|[\s|[({,])(?:["']?(?:level|log_level|severity|lvl)["']?\s*[:=]\s*["']?)?(ERROR|ERRO|ERR|WARN(?:ING)?|WRN|INFO(?:RMATION)?|INF|DEBUG|DBG|TRACE|FATAL|PANIC|CRIT(?:ICAL)?|NOTICE|错误|警告|信息)(?=$|[\s|\]():,}\["'-])/i.exec(header)
  if (!match) return undefined
  const before = header.slice(0, match.index).trim()
  if (before && !/^(?:\[|\d{4}[-/]|\d\d:\d\d:|\d{10,}|[A-Z][a-z]{2}\s+\d)/.test(before) && !/level|severity|lvl/i.test(match[0])) return undefined
  return normalize(match[1])
}

function seconds(value) {
  if (value == null || value === '') return null
  const raw = String(value).slice(0, 64).trim()
  if (/^\d{1,19}(?:\.\d+)?$/.test(raw)) {
    const n = Number(raw)
    return Math.floor(n / (n >= 1e18 ? 1e9 : n >= 1e15 ? 1e6 : n >= 1e12 ? 1e3 : 1))
  }
  const ms = Date.parse(raw)
  return Number.isFinite(ms) ? Math.floor(ms / 1000) : null
}

// Keep a bounded, structurally valid preview of the body only. Never include
// the surrounding SLS envelope or copy unredacted nested fields into a result.
function parseBodyJson(text) {
  return JSON.parse(text, (_key, v, ctx) => typeof v === 'number' && Number.isInteger(v) && !Number.isSafeInteger(v) && ctx?.source ? ctx.source : v)
}

function jsonPreview(value) {
  let budget = 128
  function clean(v, depth) {
    if (depth > 6 || --budget < 0) return '…'
    if (Array.isArray(v)) return v.slice(0, 32).map(item => clean(item, depth + 1))
    if (v && typeof v === 'object') {
      const result = Object.create(null)
      for (const key of Object.keys(v).slice(0, 48)) {
        if (budget <= 0) break
        const secret = redactLogText(`${key}=probe`).includes(MASK) || /secret|password|credential|token|cookie|authorization|privatekey/i.test(key)
        result[redactLogText(key)] = secret ? MASK : clean(v[key], depth + 1)
      }
      return result
    }
    if (typeof v === 'string') {
      if (/^\s*[[{]/.test(v)) {
        try { return clean(parseBodyJson(v), depth + 1) } catch {}
      }
      return redactLogText(v)
    }
    if (typeof v === 'number' && redactLogText(v) !== String(v)) return MASK
    return v
  }
  const text = JSON.stringify(clean(value, 0))
  return text.length <= 8192 ? text : undefined
}

export function parseLogRecord(row) {
  let bodyJson
  let time = null, level, pod = '', source = '', content = '', field = null
  let budget = 32
  const seen = new Set()
  function visit(node, outerField, depth) {
    if (depth > 6 || --budget < 0 || node == null) return false
    if (typeof node === 'string') {
      const text = strip(node).trim()
      if (!text) return false
      if (text.startsWith('{') || text.startsWith('[')) {
        try {
          const parsed = parseBodyJson(text)
          if (outerField && !bodyJson) bodyJson = jsonPreview(parsed)
          if (visit(parsed, outerField, depth + 1)) return true
        } catch { /* plain log prefix */ }
      }
      if (!outerField) return false
      level ??= prefixLevel(text)
      field = outerField
      // An application header often precedes a JSON response. Extract before
      // text masking changes quoted values, and keep only a sanitized payload.
      if (!bodyJson && /[}\]]$/.test(text)) {
        let attempts = 0
        for (const { index: start } of text.matchAll(/\{(?=\s*["}])|\[(?=\s*(?:["{\[\d\]-]|true|false|null))/g)) {
          if (!start) continue
          if (++attempts > 6) break
          try {
            const payload = parseBodyJson(text.slice(start))
            bodyJson = jsonPreview(payload)
            if (bodyJson && !(Array.isArray(payload) && payload.every(v => v == null || typeof v !== 'object'))) {
              content = redactLogText(text.slice(0, start).trimEnd())
              return true
            }
            break
          } catch { /* Keep non-JSON text intact. */ }
        }
      }
      content = redactLogText(text)
      return true
    }
    if (typeof node !== 'object' || seen.has(node)) return false
    seen.add(node)
    if (Array.isArray(node)) return node.slice(0, 8).some(v => visit(v, outerField, depth + 1))
    const keys = new Map(Object.keys(node).slice(0, 128).filter(k => k.length <= 64).map(k => [k.toLowerCase(), k]))
    const actual = key => Object.hasOwn(node, key) ? key : keys.get(key)
    const take = list => {
      for (const key of list) {
        const k = actual(key)
        if (k == null) continue
        const v = node[k]
        if (typeof v === 'string' && v.slice(0, 512).trim()) return v.slice(0, 512)
        if (typeof v === 'number') return v
      }
    }
    time ??= seconds(take(TIME))
    level ??= normalize(take(LEVEL))
    pod ||= take(POD) || node.kubernetes?.pod_name || node.__tag__?._pod_name_ || ''
    source ||= take(SOURCE) || ''
    for (const key of [...BODY, ...WRAPPERS]) {
      const k = actual(key)
      if (k == null) continue
      if (visit(node[k], outerField || k, depth + 1)) return true
    }
    return false
  }
  visit(row, null, 0)
  return { time, level: level ?? 'UNKNOWN', content, pod: clip(redactLogText(pod), 192), source: clip(redactLogText(source), 192), template: templateOf(content), field, ...(bodyJson ? { bodyJson } : {}) }
}
