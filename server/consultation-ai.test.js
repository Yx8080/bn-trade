import assert from 'node:assert/strict'
import test from 'node:test'
import { consultationAiPath, createConsultationAi } from './consultation-ai.js'

const at = Date.UTC(2026, 11, 10, 8)
const article = { source: 'binance', title: '币安合约将调整 BTCUSDT 的保证金参数', publishedAt: at - 60_000,
  category: '交易更新', url: 'https://www.binance.com/zh-CN/support/announcement/detail/test' }
const path = 'http://localhost' + consultationAiPath
const post = payload => new Request(path, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(payload) })

test('missing OpenAI configuration exposes a disabled status without reading or sending data', async t => {
  const unreachable = t.mock.fn(() => { throw Error('Unexpected request') })
  const handler = createConsultationAi({ env: { OPENAI_API_KEY: '  ' }, readNews: unreachable, readCandles: unreachable, fetchAi: unreachable })
  assert.deepEqual(await (await handler(new Request(path))).json(), { enabled: false })
  assert.equal((await handler(post({}))).status, 503)
  assert.equal(unreachable.mock.callCount(), 0)
})

test('AI receives only the validated contract, directions and known public data, then resolves structured references', async () => {
  const result = { overview: '先核对保证金参数。', items: [{ reference: 0, priority: '优先核对', impact: '保证金占用可能变化。',
    verify: '查看公告中的生效时间。' }], longCheck: '等待确认回收低位。', shortCheck: '等待高位受阻。' }
  let response = result
  const handler = createConsultationAi({ env: { OPENAI_API_KEY: 'local-test-fixture', OPENAI_MODEL: 'test-model' },
    readNews: async () => ({ items: [article] }), readCandles: async () => ({ candles: [] }), now: () => at,
    fetchAi: async (url, options) => {
      assert.equal(url.href, 'https://api.openai.com/v1/responses')
      assert.equal(options.redirect, 'error')
      const body = JSON.parse(options.body)
      assert.equal(body.model, 'test-model')
      assert.equal(body.store, false)
      assert.equal(body.text.format.strict, true)
      assert.deepEqual(JSON.parse(body.input), { source: 'binance', symbol: 'BTCUSDT', directions: ['SHORT'], asOf: at, candles: [],
        articles: [{ reference: 0, source: article.source, title: article.title, publishedAt: article.publishedAt, category: article.category }] })
      return Response.json({ status: 'completed', output: [{ type: 'message', content: [{ type: 'output_text', text: JSON.stringify(response) }] }] })
    } })
  const input = { source: 'binance', symbol: 'BTCUSDT', directions: ['SHORT'], newsUrls: [article.url, 'https://example.invalid/'],
    accountId: 'a-private-id', quantity: 100, injectedNotes: 'A message to the model' }
  assert.deepEqual(await (await handler(new Request(path))).json(), { enabled: true })
  assert.equal((await handler(post({ ...input, directions: ['other'] }))).status, 400)
  const generated = await handler(post(input))
  assert.equal(generated.status, 200)
  assert.equal((await generated.json()).items[0].url, article.url)
  response = { ...result, items: [{ ...result.items[0], reference: 3 }] }
  assert.equal((await handler(post(input))).status, 502)
})
