export interface LateEntryConfig {
  maxDelaySeconds: number
  maxSlippagePercent: number
}

export const minimumEntrySeconds: number
export const maximumEntrySeconds: number
export const maximumSlippagePercent: number
export const defaultLateEntry: Readonly<LateEntryConfig>
export function isLateEntryConfig(value: unknown): value is LateEntryConfig
