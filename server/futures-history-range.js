import { ApiError, invalidData } from '../worker/trading.js'

const day = 86_400_000
export const historyWeek = 7 * day
// Stay within Binance's three-calendar-month trade history window.
export const tradeLookback = 89 * day
const limit = 1000

export async function readHistoryRange(read, path, startTime, endTime, params = {}) {
  const rows = await read(path, { ...params, startTime, endTime, limit })
  if (!Array.isArray(rows) || rows.length > limit) throw invalidData()
  if (rows.length < limit) return rows
  if (startTime === endTime) {
    throw new ApiError(503, 'POSITION_HISTORY_INCOMPLETE', '币安返回的历史明细达到单次上限，暂时无法核实完整仓位历史。')
  }
  const midpoint = Math.floor((startTime + endTime) / 2)
  const older = await readHistoryRange(read, path, startTime, midpoint, params)
  return older.concat(await readHistoryRange(read, path, midpoint + 1, endTime, params))
}
