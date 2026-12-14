import { test, assert, summary } from '../lib/assert.mjs'
import { boot } from '../lib/harness.mjs'

const reply = (turn, id) => ({ type: 'assistant/message', data: { turn, message: { id, content: [{ type: 'text', text: id }] } } })
const tool = (turn, meta) => ({ type: 'tool/result', data: { turn, meta } })
const result = i => ({ resultId: `r-${i}`, title: `Query ${i}`, columns: [{ name: 'n' }], rowCount: 1 })
const session = { snapshotEvents: () => [
  { type: 'tool/call', data: { turn: 0, callId: 'unrelated', name: 'another_tool' } },
  { type: 'tool/result', data: { turn: 0, message: { toolCallId: 'unrelated' }, meta: result(99) } },
  { type: 'tool/result', data: { turn: 0, message: { isError: true }, meta: result(98) } },
  tool(0, result(0)), tool(0, { results: [result(0), result(1), { error: 'failed' }] }),
  tool(0, { ...result(2), hidden: true }), reply(0, 'first'),
  tool(1, { results: Array.from({ length: 11 }, (_, i) => result(i + 3)) }), reply(1, 'second'),
  reply(2, 'empty'), tool(undefined, result(14)), reply(undefined, 'unknown'),
  tool(3, { resultId: 'short' }), reply(3, 'metadata'),
] }
const app = await boot({ services: {
  agents: new Map([['live', { session }]]),
  sessionQuery: { readSession: async id => ({ events: id === 'archived' ? session.snapshotEvents() : [] }) },
} })
try {
  for (const sessionId of ['live', 'archived']) {
    await test(`reply results scoped by turn (${sessionId})`, async () => {
      const counts = await app.call('replyResultCounts', { sessionId })
      assert.deepEqual(counts, { first: 2, second: 11, empty: 0, metadata: 1 })
      const ids = await app.call('replyResultCounts', { sessionId, includeIds: true })
      assert.deepEqual(ids.first, ['r-0', 'r-1'])
      assert.deepEqual(ids.empty, [])
      const list = messageId => app.call('listReplyResults', { sessionId, messageId })
      const first = await list('first')
      assert.equal((await app.call('previewAssistantMessage', { sessionId, messageId: 'first' })).text, 'first')
      assert.deepEqual(first.map(r => r.resultId), ['r-0', 'r-1'])
      assert.equal(first[0].rows, 1)
      assert.equal((await list('second')).length, 11)
      for (const id of ['empty', 'unknown', 'missing']) assert.deepEqual(await list(id), [])
    })
  }
  await test('id-only events recover title, source and row count without leaking rows', async () => {
    app.service.results.set('short', { ...result(8), resultId: 'short', datasourceName: 'sample', rows: [[123]] })
    const p = { sessionId: 'live', messageId: 'metadata' }
    const [entry] = await app.call('listReplyResults', p)
    assert.equal(entry.title, 'Query 8')
    assert.equal(entry.datasourceName, 'sample')
    assert.equal(entry.rows, 1)
    assert.deepEqual(entry.fields, ['n'])
    assert.deepEqual((await app.call('previewAssistantMessage', p)).entries, [entry])
  })
  await test('reply preview caps attachments independently of the results viewer', async () => {
    for (let i = 0; i < 14; i++) app.service.results.set(`r-${i}`, result(i))
    const preview = messageId => app.call('previewAssistantMessage', { sessionId: 'live', messageId })
    assert.deepEqual((await preview('first')).resultIds, ['r-0', 'r-1'])
    const second = await preview('second')
    assert.equal(second.total, 11)
    assert.deepEqual(second.resultIds, Array.from({ length: 10 }, (_, i) => `r-${i + 4}`))
    assert.deepEqual((await preview('empty')).resultIds, [])
  })
} finally { await app.close() }
summary('reply results')
