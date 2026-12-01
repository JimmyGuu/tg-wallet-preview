const ZATS_PER_ZEC = 100_000_000n

export function zecTextToZatoshis(text: string): bigint {
  const trimmed = text.trim()
  if (!/^\d+(\.\d{1,8})?$/.test(trimmed)) {
    throw new Error('Enter a ZEC amount with at most 8 decimal places')
  }
  const [whole, frac = ''] = trimmed.split('.')
  const zats = BigInt(whole) * ZATS_PER_ZEC + BigInt((frac + '00000000').slice(0, 8))
  if (zats <= 0n) throw new Error('Amount must be greater than zero')
  return zats
}

export function formatZatoshiAsZec(zats: bigint): string {
  const negative = zats < 0n
  const abs = negative ? -zats : zats
  const whole = abs / ZATS_PER_ZEC
  const frac = (abs % ZATS_PER_ZEC).toString().padStart(8, '0')
  return `${negative ? '-' : ''}${whole.toString()}.${frac} ZEC`
}
