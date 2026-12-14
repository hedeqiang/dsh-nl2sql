import { assert, summary, test } from '../lib/assert.mjs'
import { parseLogRecord, redactLogText } from '../../service/log-content.js'

await test('SLS time, content precedence and Kubernetes labels', () => {
  const row = { __time__: '1700000001', content: '[ERRO] payment refused', message: 'other', '__tag__:_pod_name_': 'api-abc-123', _pod_name_: 'pod', __source__: '10.0.0.7' }
  const log = parseLogRecord(row)
  assert.equal(log.time, 1700000001)
  assert.equal(log.pod, 'api-abc-123')
  assert.equal(log.level, 'ERROR')
  assert.equal(log.field, 'content')
  assert.equal(log.content, '[ERRO] payment refused')
  assert.doesNotMatch(log.source, /10\.0\.0\.7/)
  assert.equal(row.__source__, '10.0.0.7')
})

await test('handle nested JSON, millisecond and ISO timestamps, container wrappers', () => {
  const payload = { level: 'error', msg: 'invoice timeout', timestamp: 1700000000123 }
  const log = parseLogRecord({ content: JSON.stringify({ log: JSON.stringify(payload) }), kubernetes: { pod_name: 'api-01' } })
  assert.equal(log.content, 'invoice timeout')
  assert.equal(log.field, 'content')
  assert.equal(log.level, 'ERROR')
  assert.equal(log.time, 1700000000)
  assert.equal(log.pod, 'api-01')
  const raw = parseLogRecord({ __raw__: JSON.stringify({ '@timestamp': '2026-01-01T00:00:00Z', fields: { Message: 'request failed', LOG_LEVEL: 'Warning' } }) })
  assert.equal(raw.time, 1767225600)
  assert.equal(raw.field, '__raw__')
  assert.equal(raw.level, 'WARN')
  assert.equal(raw.content, 'request failed')
  assert.equal(parseLogRecord({ content: ' ', msg: 'ERROR: disk issue' }).field, 'msg')
  assert.equal(parseLogRecord({ __time__: 0, log: payload }).time, 0)
})

await test('JSON body preview keeps nested data, hides secrets and excludes collection fields', () => {
  const record = parseLogRecord({ content: JSON.stringify({ message: 'timeout', detail: [{ password: 'fakevalue', code: 503 }], token: 'unsafe' }), collector: 'ignored' })
  assert.equal(record.content, 'timeout')
  assert.equal(JSON.parse(record.bodyJson).detail[0].code, 503)
  assert.doesNotMatch(record.bodyJson, /fakevalue|unsafe|ignored/)
})

await test('prefixed JSON is parsed before text redaction and preserves large identifiers', () => {
  const r = parseLogRecord({ content: '2026-12-14 19:18:00 | ERROR | [worker] response: {"order":9007199254740993123,"token":"remove-me","detail":{"code":400}}' })
  assert.equal(r.level, 'ERROR')
  assert.deepEqual(JSON.parse(r.bodyJson), { order: '9007199254740993123', token: '[REDACTED]', detail: { code: 400 } })
  assert.doesNotMatch(JSON.stringify(r), /remove-me/)
  assert.equal(parseLogRecord({ content: '[INFO] response: {bad json}' }).bodyJson, undefined)
  assert.ok(parseLogRecord({ content: '[INFO] result: [{"code":400}]' }).bodyJson)
  assert.equal(parseLogRecord({ content: '[123] response: {"code":400}' }).bodyJson, '{"code":400}')
})

await test('explicit and leading levels win over quoted errors', () => {
  const cases = [
    ['INFO received ERROR from upstream', 'INFO'],
    ['[info] backend error count=2', 'INFO'],
    ['2026-01-01 01:02:03,456 | WARNING | error: invalid', 'WARN'],
    ['2026-01-02T03:04:05Z stdout F ERROR connection reset', 'ERROR'],
    ['\x1b[31mERRO[0002]\x1b[0m rejected', 'ERROR'],
    ['time="2026-01-01T00:00:00Z" level=error msg="failure"', 'ERROR'],
    ['not an error', 'UNKNOWN'], ['customer_error code=3', 'UNKNOWN'],
    ['response contains\nERROR in stack', 'UNKNOWN'], ['[DEBUG] ERROR retries=3', 'DEBUG'],
  ]
  for (const [message, level] of cases) assert.equal(parseLogRecord({ message }).level, level, message)
  assert.equal(parseLogRecord({ level: 'INFO', content: '[ERROR] body' }).level, 'INFO')
  assert.equal(parseLogRecord({ log: '{"msg":"ERROR: downstream", "level":"info"}' }).level, 'INFO')
})

await test('redact credentials, headers, personal data and signed URLs in both output and templates', () => {
  const values = [
    'password="multi word sample" password=secretone appSecret=fakesecret accessKeyId=fakekeyid',
    'Authorization: Bearer testtoken', 'Cookie: user=someone; session=privatesession',
    '{"password":"one\\"quotedsecret", "api_key": "api-secret"}',
    '密码：口令内容，私钥=密钥内容 验证码:654321',
    'https://example.org/withdraw?signature=privatevalue&key=linktoken',
    'redis://user:dbpw@localhost:6379/0',
    '13800138000 +1-202-555-0118 client@example.org 192.168.1.99 2001:db8::abcd',
    'eyJabc.def.ghi', '-----BEGIN PRIVATE KEY-----\nprivateblob\n-----END PRIVATE KEY-----',
  ]
  const secret = /multi word sample|secretone|fakesecret|fakekeyid|testtoken|someone|privatesession|quotedsecret|api-secret|口令内容|密钥内容|654321|privatevalue|linktoken|dbpw|13800138000|202-555|client@example|192\.168|2001:db8|eyJabc|privateblob/
  for (const text of values) {
    assert.doesNotMatch(redactLogText(text), secret)
    const log = parseLogRecord({ content: `ERROR invalid request ${text}` })
    assert.doesNotMatch(JSON.stringify(log), secret)
    assert.match(log.content, /invalid request/)
  }
})

await test('same event and code group across networks, full messages remain separate', () => {
  const log = (network, platform, error) => parseLogRecord({ content: `2026-12-14 19:18:00 | ERROR | 1234567890abcdef1234567890abcdef | api/process | 19:18:00.543 | worker:callback:27 - Callback: token=example, network=${network}, platform=${platform}, error=${error}` })
  const a = log('a', 1, 301), b = log('b', 2, 301)
  assert.equal(a.template, 'Callback: error=301')
  assert.equal(a.template, b.template)
  assert.notEqual(a.content, b.content)
  assert.notEqual(a.template, log('a', 1, 302).template)
})

await test('template groups timestamps, trace ids, order numbers and durations but retains status and reason', () => {
  const a = parseLogRecord({ log: '2026-01-01 11:00:02 ERROR timeout 503 traceId=60dd5fef-5c00-4e0b-b585-d4960028d516 order_id=ab-123 elapsed=352ms' })
  const b = parseLogRecord({ log: '2026-05-20 09:40:28 ERROR timeout 503 traceId=62ca9b63-4cdf-44c3-9d9b-792ed48b06ba order_id=ef-987 elapsed=123ms' })
  assert.notEqual(a.content, b.content)
  assert.equal(a.template, b.template)
  assert.match(a.template, /timeout 503/)
  assert.notEqual(a.template, parseLogRecord({ log: b.content.replace('503', '401') }).template)
})

await test('no arbitrary row fallback; tolerate cycles, invalid JSON and large values', () => {
  const cyclic = { unknown: 'privatevalue' }
  cyclic.data = cyclic
  for (const row of [null, {}, cyclic, { __time__: 'bad', password: 'privatevalue' }]) {
    const log = parseLogRecord(row)
    assert.equal(log.field, null)
    assert.equal(log.time, null)
    assert.equal(log.content, '')
    assert.equal(log.template, '')
    assert.doesNotMatch(JSON.stringify(log), /privatevalue/)
  }
  const log = parseLogRecord({ content: '{broken json password="secretlong' + 'x'.repeat(1000000) })
  assert.doesNotMatch(log.content, /secretlong/)
  const long = parseLogRecord({ content: 'ERROR ' + 'a-'.repeat(1000000) })
  assert.ok(long.content.length <= 4096 && long.template.length <= 320)
})

summary('SLS content')
