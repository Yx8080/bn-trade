import assert from 'node:assert/strict'
import test from 'node:test'
import { summarizeRealizedPnl } from '../src/position-pnl.ts'

const close = (realizedPnl, quantity = '1') => ({ asset: 'USDT', realizedPnl, quantity, openedAt: 1 })
const funding = (scope, amounts) => ({ scope, amounts, since: 1, through: 2 })
const usdt = amount => ({ asset: 'USDT', amount })

test('realized PnL adds signed settlements exactly and keeps other assets separate', () => {
  const usdc = { asset: 'USDC', amount: '0.05' }
  assert.deepEqual(summarizeRealizedPnl(close('12.47023223'), funding('position', [usdt('2.99102521'), usdc]), false), {
    amounts: [usdt('15.46125744'), usdc], basis: 'position',
  })
  assert.deepEqual(summarizeRealizedPnl(close('0.100000000000000001'), funding('position', [usdt('-0.1')]), false), {
    amounts: [usdt('0.000000000000000001')], basis: 'position',
  })
  assert.deepEqual(summarizeRealizedPnl(close('0.1'), funding('position', [usdt('-0.1')]), false), {
    amounts: [usdt('0')], basis: 'position',
  })
})

test('a position without reductions shows settled funding or a confirmed zero', () => {
  assert.deepEqual(summarizeRealizedPnl(close('0', '0'), funding('position', [usdt('-0.3944874')]), false), {
    amounts: [usdt('-0.3944874')], basis: 'position',
  })
  assert.deepEqual(summarizeRealizedPnl(close('0', '0'), funding('symbolSinceOpen', []), true), {
    amounts: [usdt('0')], basis: 'position',
  })
})

test('contract funding since open is marked as a reference and is not applied to two hedge legs', () => {
  const sinceOpen = funding('symbolSinceOpen', [usdt('-2')])
  assert.deepEqual(summarizeRealizedPnl(close('5'), sinceOpen, false), { amounts: [usdt('3')], basis: 'contract' })
  assert.deepEqual(summarizeRealizedPnl(close('5'), sinceOpen, true), { amounts: [usdt('5')], basis: 'partialClose' })
})

test('realized PnL distinguishes incomplete data from confirmed zero', () => {
  const recent = funding('symbol', [usdt('4')])
  assert.equal(summarizeRealizedPnl(null, recent, false), null)
  assert.deepEqual(summarizeRealizedPnl(close('3'), recent, false), { amounts: [usdt('3')], basis: 'partialClose' })
  assert.deepEqual(summarizeRealizedPnl(close('0', '0'), null, false), { amounts: [usdt('0')], basis: 'partialClose' })
})
