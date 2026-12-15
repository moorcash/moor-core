/** Decimal input text to base units, without going through floating point. */
export function toUnits(text: string, decimals: number) {
  const [whole = '0', frac = ''] = text.trim().split('.');
  if (!/^\d*$/.test(whole) || !/^\d*$/.test(frac)) return 0n;
  return BigInt((whole || '0') + frac.slice(0, decimals).padEnd(decimals, '0'));
}

export const fromUnits = (v: bigint, decimals: number) => Number(v) / 10 ** decimals;
