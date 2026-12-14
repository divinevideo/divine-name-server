// ABOUTME: Builds structurally valid BOLT11 invoices for tests, with a chosen amount, timestamp and expiry.
// ABOUTME: The signature and checksum are filler: the code under test reads fields and does not verify either.

const CHARSET = 'qpzry9x8gf2tvdw0s3jn54khce6mua7l'

function groups(value: number, count: number): number[] {
  const out: number[] = []
  for (let i = count - 1; i >= 0; i--) out.push(Math.floor(value / 32 ** i) % 32)
  return out
}

function tag(type: string, data: number[]): number[] {
  return [CHARSET.indexOf(type), ...groups(data.length, 2), ...data]
}

/**
 * An invoice for `amount` (the BOLT11 amount with its multiplier, such as `210n`
 * for 21 sats) created at `timestamp`. Omit `expirySeconds` to leave the expiry
 * field out, which BOLT11 defines as one hour. Pass a list to write several
 * expiry fields in that order.
 */
export function buildInvoice(options: {
  amount: string
  timestamp: number
  expirySeconds?: number | number[]
  prefix?: string
}): string {
  const data = [
    ...groups(options.timestamp, 7),
    ...tag('p', new Array(52).fill(0)),
    ...[options.expirySeconds ?? []].flat().flatMap(seconds =>
      tag('x', groups(seconds, Math.max(1, Math.ceil(Math.log2(seconds + 1) / 5))))),
    ...new Array(104).fill(0),
  ]
  return `${options.prefix ?? 'lnbc'}${options.amount}1${data.map(g => CHARSET[g]).join('')}qqqqqq`
}
