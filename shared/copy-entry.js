export const minimumEntrySeconds = 30
export const maximumEntrySeconds = 300
export const maximumSlippagePercent = 99.99
export const defaultLateEntry = Object.freeze({ maxDelaySeconds: 240, maxSlippagePercent: 0.5 })

export function isLateEntryConfig(value) {
  const { maxDelaySeconds, maxSlippagePercent } = value ?? {}
  return Number.isInteger(maxDelaySeconds) && maxDelaySeconds >= minimumEntrySeconds && maxDelaySeconds <= maximumEntrySeconds
    && Number.isFinite(maxSlippagePercent) && maxSlippagePercent >= 0 && maxSlippagePercent <= maximumSlippagePercent
    && Number(maxSlippagePercent.toFixed(2)) === maxSlippagePercent
}
