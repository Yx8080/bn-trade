export const defaultLeadPortfolios: readonly { id: string; name: string }[]
export function isBinancePortfolioId(id: unknown): id is string
export function okxLeadCode(id: unknown): string | undefined
export function parseOkxLeadId(input: string): string | undefined
export function okxLeadUrl(id: string): string | undefined
export type LeadSource = 'binance' | 'okx' | 'hyperliquid'
export type LeadMailMode = 'open-close' | 'all'
export function leadSource(id: unknown): LeadSource | undefined
export function isLeadMailMode(mode: unknown): mode is LeadMailMode
export function defaultLeadMailMode(source?: LeadSource): LeadMailMode
export function hyperliquidAddress(id: unknown): string | undefined
export function parseHyperliquidId(input: string): string | undefined
export function hyperliquidWalletUrl(address: string): string
export function hyperliquidFillAction(fill: { direction: string; start: number; quantity: number; side: 'A' | 'B' }): string
export function monitorUnderlying(source: LeadSource, position: { symbol: string; baseAsset?: string }): string
export function binancePerpetual(symbol: string): { underlying: string; quote: 'USDT' | 'USDC' } | undefined
