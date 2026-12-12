// ABOUTME: Helpers for Lightning addresses that pay into a user's own Cashu wallet.
// ABOUTME: Mint URL rules, wallet key checks, invoice amount parsing, and locked mint quotes (NUT-20).

import { Point } from '@noble/secp256k1'

/** A misconfigured deployment, as opposed to a bad request. */
export class LightningConfigError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'LightningConfigError'
  }
}

/** The mint could not be reached, or answered with something we will not pass on. */
export class MintRequestError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'MintRequestError'
  }
}

/** How long one request to a mint may take before the payer is told to retry. */
const MINT_REQUEST_TIMEOUT_MS = 8000

/**
 * Canonical form of a mint URL, or null when it is not one we will talk to.
 *
 * A query, fragment or credentials is refused rather than stripped: two clients
 * that strip differently would disagree about which mint a URL names. The path
 * keeps its case because `/Bitcoin` and `/bitcoin` are different mints.
 */
export function normalizeMintUrl(input: unknown): string | null {
  if (typeof input !== 'string') return null
  const trimmed = input.trim()
  if (!trimmed) return null

  let url: URL
  try {
    url = new URL(trimmed)
  } catch {
    return null
  }

  if (url.protocol !== 'https:') return null
  if (url.username || url.password) return null
  if (url.search || trimmed.includes('?')) return null
  if (url.hash || trimmed.includes('#')) return null

  // `URL` already lowercases the host and drops the default port.
  return `https://${url.host}${url.pathname.replace(/\/+$/, '')}`
}

/**
 * Mints this deployment will create quotes on, from a comma-separated variable.
 *
 * Empty means the feature is off. A bad entry throws instead of being dropped,
 * so a typo cannot quietly shrink the list to nothing.
 */
export function parseAllowedMints(value: string | undefined): string[] {
  if (!value || !value.trim()) return []
  return value
    .split(',')
    .map(entry => entry.trim())
    .filter(Boolean)
    .map(entry => {
      const normalized = normalizeMintUrl(entry)
      if (!normalized) throw new LightningConfigError(`Invalid mint URL in allowlist: ${entry}`)
      return normalized
    })
}

/**
 * The wallet's ecash-locking key in x-only form, or null when it cannot be used.
 *
 * About half of all 64-character hex strings are not the x coordinate of any
 * curve point, and a quote locked to one of those can never be redeemed. The
 * account's own identity key is refused because a wallet key must be separate
 * from it.
 */
export function parseWalletPubkey(input: unknown, identityPubkey: string): string | null {
  if (typeof input !== 'string') return null
  const hex = input.trim().toLowerCase()

  let xOnly: string
  if (/^[0-9a-f]{64}$/.test(hex)) {
    xOnly = hex
  } else if (/^0[23][0-9a-f]{64}$/.test(hex)) {
    xOnly = hex.slice(2)
  } else {
    return null
  }

  if (xOnly === identityPubkey.toLowerCase()) return null

  try {
    Point.fromHex(`02${xOnly}`)
  } catch {
    return null
  }
  return xOnly
}

/** Millisatoshis per unit for each BOLT11 amount multiplier, as [numerator, denominator]. */
const BOLT11_MULTIPLIERS: Record<string, [number, number]> = {
  m: [100_000_000, 1],
  u: [100_000, 1],
  n: [100, 1],
  p: [1, 10],
}

/**
 * Amount a BOLT11 invoice asks for, in millisatoshis, read from its prefix.
 * Null when the invoice names no amount or is not an invoice.
 */
export function bolt11AmountMsat(invoice: string): number | null {
  const lower = invoice.toLowerCase()
  const separator = lower.lastIndexOf('1')
  if (separator <= 0) return null

  const match = /^ln[a-z]+?(\d+)([munp])$/.exec(lower.slice(0, separator))
  if (!match) return null

  const [numerator, denominator] = BOLT11_MULTIPLIERS[match[2]]
  const scaled = Number(match[1]) * numerator
  if (!Number.isSafeInteger(scaled) || scaled % denominator !== 0) return null
  return scaled / denominator
}

const BECH32_CHARSET = 'qpzry9x8gf2tvdw0s3jn54khce6mua7l'
/** BOLT11: an invoice with no expiry field expires after one hour. */
const BOLT11_DEFAULT_EXPIRY_SECONDS = 3600
const BOLT11_TIMESTAMP_GROUPS = 7
const BOLT11_SIGNATURE_GROUPS = 104
const BECH32_CHECKSUM_LENGTH = 6

function groupsToNumber(groups: number[]): number {
  return groups.reduce((value, group) => value * 32 + group, 0)
}

/**
 * Unix time after which a BOLT11 invoice can no longer be paid, read from the
 * invoice itself. Null when it cannot be read.
 *
 * The cleanup decides when an unpaid quote is safe to forget from this time, so
 * it comes from the invoice the payer actually holds, not only from what the
 * mint reports about it.
 */
export function bolt11ExpiresAt(invoice: string): number | null {
  const lower = invoice.toLowerCase()
  const separator = lower.lastIndexOf('1')
  if (separator <= 0) return null

  const data: number[] = []
  for (const char of lower.slice(separator + 1, lower.length - BECH32_CHECKSUM_LENGTH)) {
    const value = BECH32_CHARSET.indexOf(char)
    if (value === -1) return null
    data.push(value)
  }
  const fieldsEnd = data.length - BOLT11_SIGNATURE_GROUPS
  if (fieldsEnd < BOLT11_TIMESTAMP_GROUPS) return null

  const timestamp = groupsToNumber(data.slice(0, BOLT11_TIMESTAMP_GROUPS))
  let expiry: number | null = null
  let position = BOLT11_TIMESTAMP_GROUPS
  while (position + 3 <= fieldsEnd) {
    const length = data[position + 1] * 32 + data[position + 2]
    const end = position + 3 + length
    if (end > fieldsEnd) return null
    // BOLT11 puts the preferred field first, and payers ignore a repeat.
    if (BECH32_CHARSET[data[position]] === 'x' && expiry === null) {
      expiry = groupsToNumber(data.slice(position + 3, end))
    }
    position = end
  }
  if (position !== fieldsEnd) return null

  const expiresAt = timestamp + (expiry ?? BOLT11_DEFAULT_EXPIRY_SECONDS)
  return Number.isSafeInteger(expiresAt) ? expiresAt : null
}

async function mintFetch(url: string, init: RequestInit = {}): Promise<Response> {
  return fetch(url, {
    ...init,
    // Never follow a redirect: it could point this Worker at a host outside the
    // allowlist. Cloudflare's runtime rejects `redirect: 'error'`, so the 3xx is
    // returned as-is and callers treat any non-2xx answer as a failure.
    redirect: 'manual',
    signal: AbortSignal.timeout(MINT_REQUEST_TIMEOUT_MS),
  })
}

/**
 * Printable ASCII without spaces, at most 255 characters, and nothing that
 * would make the id name a different path when a wallet puts it in a request
 * to the mint. The member's wallet skips any other id, so an invoice for one
 * could be paid and never collected.
 */
const QUOTE_ID_PATTERN = /^[\x21-\x7e]{1,255}$/
const QUOTE_ID_PATH_CHARACTERS = /[/?#%\\]/

function isUsableQuoteId(id: string): boolean {
  return QUOTE_ID_PATTERN.test(id) && !QUOTE_ID_PATH_CHARACTERS.test(id) && id !== '.' && id !== '..'
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

export interface LockedMintQuote {
  quoteId: string
  invoice: string
  /** Unix time after which the invoice can no longer be paid. */
  expiresAt: number
}

/**
 * Ask a mint for an invoice whose ecash only the holder of `walletPubkey` can claim.
 *
 * The lock is the point of the whole design: this Worker hands out the invoice
 * but must not be able to redeem it. A mint that ignores the `pubkey` field
 * returns a quote anyone with its id can mint, so a response that does not echo
 * the lock is refused, as is an invoice for a different amount than asked, or
 * one whose expiry cannot be read.
 */
export async function requestLockedMintQuote(
  mintUrl: string,
  walletPubkey: string,
  amountSats: number
): Promise<LockedMintQuote> {
  const lockKey = `02${walletPubkey}`

  let response: Response
  try {
    response = await mintFetch(`${mintUrl}/v1/mint/quote/bolt11`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ amount: amountSats, unit: 'sat', pubkey: lockKey }),
    })
  } catch {
    throw new MintRequestError('Mint could not be reached')
  }
  if (!response.ok) throw new MintRequestError(`Mint refused the quote request (${response.status})`)

  let body: { quote?: unknown; request?: unknown; expiry?: unknown; pubkey?: unknown }
  try {
    const parsed: unknown = await response.json()
    if (!isRecord(parsed)) throw new Error('not an object')
    body = parsed
  } catch {
    throw new MintRequestError('Mint returned an unreadable quote')
  }

  if (typeof body.quote !== 'string' || !body.quote) throw new MintRequestError('Mint returned no quote id')
  // The id is stored, listed to the recipient's app and placed in a URL path.
  // Mints issue short opaque tokens; anything else is not worth carrying.
  if (!isUsableQuoteId(body.quote)) throw new MintRequestError('Mint returned an unusable quote id')
  if (typeof body.request !== 'string' || !body.request) throw new MintRequestError('Mint returned no invoice')
  if (typeof body.pubkey !== 'string' || body.pubkey.toLowerCase() !== lockKey) {
    throw new MintRequestError('Mint did not lock the quote to the wallet key')
  }
  if (bolt11AmountMsat(body.request) !== amountSats * 1000) {
    throw new MintRequestError('Mint returned an invoice for a different amount')
  }

  const invoiceExpiresAt = bolt11ExpiresAt(body.request)
  if (invoiceExpiresAt === null) throw new MintRequestError('Mint returned an invoice with no readable expiry')
  // Whichever is later: a mint that reports an earlier time than the invoice
  // carries must not make a still-payable quote look safe to forget.
  const mintExpiresAt = typeof body.expiry === 'number' && Number.isFinite(body.expiry) ? Math.floor(body.expiry) : 0

  return {
    quoteId: body.quote,
    invoice: body.request,
    expiresAt: Math.max(invoiceExpiresAt, mintExpiresAt),
  }
}

export type MintQuoteState = 'UNPAID' | 'PAID' | 'ISSUED'

/**
 * Current state of a quote at its mint, or null when the mint gives no usable answer.
 *
 * Null must be read as "unknown": a caller deciding whether a row can be
 * discarded keeps it. Newer mints report amounts beside the state field, and a
 * recorded payment outranks a state that says unpaid.
 */
export async function fetchMintQuoteState(mintUrl: string, quoteId: string): Promise<MintQuoteState | null> {
  let body: { state?: unknown; amount_paid?: unknown; amount_issued?: unknown }
  try {
    const response = await mintFetch(`${mintUrl}/v1/mint/quote/bolt11/${encodeURIComponent(quoteId)}`)
    if (!response.ok) return null
    const parsed: unknown = await response.json()
    // JSON that is not an object (a mint answering `null`) is no answer at all.
    if (!isRecord(parsed)) return null
    body = parsed
  } catch {
    return null
  }

  // A state that says money moved is believed as it stands.
  if (body.state === 'ISSUED') return 'ISSUED'
  if (body.state === 'PAID') return 'PAID'
  // Past this point the answer can only be "unpaid", "paid by amount" or
  // unknown. An amount field that is present but not a number is one this code
  // cannot read, and treating it as zero could turn a paid quote into an unpaid one.
  for (const amount of [body.amount_paid, body.amount_issued]) {
    if (amount !== undefined && typeof amount !== 'number') return null
  }
  const paid = typeof body.amount_paid === 'number' ? body.amount_paid : 0
  const issued = typeof body.amount_issued === 'number' ? body.amount_issued : 0
  if (paid > 0) return issued >= paid ? 'ISSUED' : 'PAID'
  // Ecash issued with nothing paid contradicts itself. Unpaid quotes get
  // deleted, so a contradictory answer must not be read as one.
  if (issued > 0) return null
  if (body.state === 'UNPAID') return 'UNPAID'
  return null
}
