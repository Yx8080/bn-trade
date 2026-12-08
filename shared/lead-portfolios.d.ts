export const defaultLeadPortfolios: readonly { id: string; name: string }[]
export function isBinancePortfolioId(id: unknown): id is string
export function okxLeadCode(id: unknown): string | undefined
export function parseOkxLeadId(input: string): string | undefined
export function okxLeadUrl(id: string): string | undefined
