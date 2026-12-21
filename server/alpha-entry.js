// A breakout can be genuine and already too far from its original support.
// Compare contract prices in the same quote unit. The watch thresholds are
// screening defaults only, not execution prices or a maximum possible loss.
export const entryLimits = { distance: 3, contract4h: 10, alpha24h: 15 }

export function breakoutEntry(price, proof, contract4h, alpha24h) {
  if (!(price > 0 && proof?.level > 0)) return null
  const level = proof.level
  const low = proof.retest?.low > 0 ? proof.retest.low : level
  const reference = Math.min(level, low)
  const cap = reference * (1 + entryLimits.distance / 100)
  const reasons = []
  const distance = (price / reference - 1) * 100
  if (price > cap * (1 + Number.EPSILON)) {
    reasons.push('高于' + (reference === level ? '前高' : '回踩低点') + ' ' + distance.toFixed(2) + '%')
  }
  if (contract4h >= entryLimits.contract4h - 1e-10) reasons.push('合约 4h 已涨 ' + contract4h.toFixed(2) + '%')
  if (alpha24h >= entryLimits.alpha24h) reasons.push('Alpha 24h 已涨 ' + alpha24h.toFixed(2) + '%')
  return { level, low, cap, reference, distance, toLevel: (level / price - 1) * 100,
    contract4h: contract4h ?? null, alpha24h: alpha24h ?? null,
    complete: Number.isFinite(contract4h) && Number.isFinite(alpha24h),
    reasons, blocked: reasons.length > 0 }
}
