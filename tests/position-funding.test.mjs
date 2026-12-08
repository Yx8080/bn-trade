import assert from 'node:assert/strict'
import test from 'node:test'
import { estimateFunding, formatFundingCountdown, markPosition } from '../src/position-funding.ts'

test('funding transfers follow the current position direction in both position modes', () => {
  const funding = { markPrice: '1000', rate: '0.001', nextFundingTime: 1796126400000 }
  const long = { quantity: '2', positionSide: 'LONG' }
  const short = { quantity: '-3', positionSide: 'SHORT' }
  assert.equal(estimateFunding(long, funding), -2)
  assert.equal(estimateFunding(short, funding), 3)
  const negative = { ...funding, rate: '-0.001' }
  assert.equal(estimateFunding({ ...long, positionSide: 'BOTH' }, negative), 2)
  assert.equal(estimateFunding({ ...short, positionSide: 'BOTH' }, negative), -3)
  assert.equal(estimateFunding(long, { ...funding, rate: '0' }), 0)
})

test('the settlement countdown rounds up the remaining fraction of a second', () => {
  assert.equal(formatFundingCountdown(3608000, 1), '01:00:08')
  assert.equal(formatFundingCountdown(1000, 999), '00:00:01')
  assert.equal(formatFundingCountdown(1000, 1000), '00:00:00')
  assert.equal(formatFundingCountdown(1000, 2000), '00:00:00')
})

test('live mark updates the unrealized value and margin for each signed position', () => {
  const position = { symbol: 'BTCUSDT', positionSide: 'SHORT', quantity: '-2', entryPrice: '110',
    markPrice: '100', unrealizedPnl: '20', positionInitialMargin: '10' }
  assert.deepEqual(markPosition(position, '90'), { markPrice: '90', unrealizedPnl: 40, positionMargin: 9 })
  assert.deepEqual(markPosition({ ...position, positionSide: 'BOTH', quantity: '2' }, '120'),
    { markPrice: '120', unrealizedPnl: 20, positionMargin: 12 })
  assert.deepEqual(markPosition(position), { markPrice: '100', unrealizedPnl: 20, positionMargin: 10 })
})
