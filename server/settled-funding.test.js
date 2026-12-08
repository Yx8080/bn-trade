import assert from 'node:assert/strict'
import test from 'node:test'
import { readSettledFunding } from './settled-funding.js'
import { historyWeek } from './futures-history-range.js'

test('funding ledger sums signed settlements by asset and keeps each verified opening cutoff', async () => {
  const through = 1_800_000_000_000
  const openedAt = through - 3_600_000
  const position = (symbol, positionSide, partialClose) => ({ symbol, positionSide, partialClose })
  const positions = [position('BTCUSDT', 'BOTH', { openedAt }), position('VANAUSDT', 'LONG', { openedAt }),
    position('VANAUSDT', 'SHORT', { openedAt: openedAt + 5 }), position('ETHUSDT', 'BOTH', null)]
  const row = (symbol, time, income, tranId, asset = 'USDT') => ({ symbol, incomeType: 'FUNDING_FEE', time, asset, income, tranId })
  const rows = [
    row('BTCUSDT', openedAt - 5, '100', '1'),
    row('BTCUSDT', openedAt + 10, '15.25000005', '2'),
    row('BTCUSDT', openedAt + 11, '-0.25', '3'),
    row('VANAUSDT', openedAt - 5, '3', '4'),
    row('VANAUSDT', openedAt + 1, '15.03', '5'),
    row('VANAUSDT', openedAt + 15, '-0.05', '6', 'USDC'),
  ]
  const amounts = await readSettledFunding(async (path, params) => {
    assert.equal(path, '/fapi/v1/income')
    assert.deepEqual(params, { incomeType: 'FUNDING_FEE', startTime: through - historyWeek, endTime: through, limit: 1000 })
    return rows
  }, positions, through)
  assert.deepEqual(amounts, [
    { scope: 'position', since: openedAt, through, amounts: [{ asset: 'USDT', amount: '15.00000005' }] },
    { scope: 'symbolSinceOpen', since: openedAt, through, amounts: [{ asset: 'USDT', amount: '15.03' }, { asset: 'USDC', amount: '-0.05' }] },
    { scope: 'symbolSinceOpen', since: openedAt + 5, through, amounts: [{ asset: 'USDC', amount: '-0.05' }] },
    { scope: 'symbol', since: through - historyWeek, through, amounts: [] },
  ])
})
