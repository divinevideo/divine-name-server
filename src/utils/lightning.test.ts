// ABOUTME: Tests for the Lightning address helpers: mint URL rules, wallet key checks,
// ABOUTME: invoice amount parsing, and the locked mint-quote request.

import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  LightningConfigError,
  MintRequestError,
  bolt11AmountMsat,
  fetchMintQuoteState,
  normalizeMintUrl,
  parseAllowedMints,
  parseWalletPubkey,
  requestLockedMintQuote,
} from './lightning'

// x coordinate of the secp256k1 generator point: a valid x-only key.
const VALID_X = '79be667ef9dcbbac55a06295ce870b07029bfcdb2dce28d959f2815b16f81798'
// 64 hex characters that are not the x coordinate of any curve point.
const OFF_CURVE_X = 'c'.repeat(64)
const IDENTITY = 'a'.repeat(64)
const MINT = 'https://mint.example.com'

afterEach(() => {
  vi.unstubAllGlobals()
})

describe('normalizeMintUrl', () => {
  it('lowercases the host and strips trailing slashes', () => {
    expect(normalizeMintUrl('https://Mint.Example.com/')).toBe('https://mint.example.com')
    expect(normalizeMintUrl('HTTPS://MINT.EXAMPLE.COM///')).toBe('https://mint.example.com')
  })

  it('keeps the path and its case, and a non-default port', () => {
    expect(normalizeMintUrl('https://mint.example.com/Bitcoin/')).toBe('https://mint.example.com/Bitcoin')
    expect(normalizeMintUrl('https://mint.example.com:8443/')).toBe('https://mint.example.com:8443')
  })

  it('drops the default https port and surrounding whitespace', () => {
    expect(normalizeMintUrl(' https://mint.example.com:443 ')).toBe('https://mint.example.com')
  })

  it.each([
    ['a query string', 'https://mint.example.com/?a=1'],
    ['a fragment', 'https://mint.example.com/Bitcoin#frag'],
    ['credentials', 'https://user:pw@mint.example.com'],
    ['plain http', 'http://mint.example.com'],
    ['a non-http scheme', 'wss://mint.example.com'],
    ['no scheme', 'mint.example.com'],
    ['an empty string', ''],
  ])('rejects a URL with %s', (_label, input) => {
    expect(normalizeMintUrl(input)).toBeNull()
  })
})

describe('parseAllowedMints', () => {
  it('returns an empty list when the variable is unset or blank', () => {
    expect(parseAllowedMints(undefined)).toEqual([])
    expect(parseAllowedMints('  ')).toEqual([])
  })

  it('normalizes each entry', () => {
    expect(parseAllowedMints('https://Mint.Example.com/, https://other.example.com/Bitcoin/')).toEqual([
      'https://mint.example.com',
      'https://other.example.com/Bitcoin',
    ])
  })

  it('throws on an entry that is not a usable mint URL, rather than silently dropping it', () => {
    expect(() => parseAllowedMints('https://mint.example.com,http://insecure.example.com')).toThrow(LightningConfigError)
  })
})

describe('parseWalletPubkey', () => {
  it('accepts a 64-character x-only key and lowercases it', () => {
    expect(parseWalletPubkey(VALID_X.toUpperCase(), IDENTITY)).toBe(VALID_X)
  })

  it('accepts a 66-character compressed key and stores its x-only form', () => {
    expect(parseWalletPubkey('02' + VALID_X, IDENTITY)).toBe(VALID_X)
    expect(parseWalletPubkey('03' + VALID_X, IDENTITY)).toBe(VALID_X)
  })

  it('rejects 64 hex characters that are not a point on the curve', () => {
    expect(parseWalletPubkey(OFF_CURVE_X, IDENTITY)).toBeNull()
  })

  it('rejects the account identity key, which must never lock ecash', () => {
    expect(parseWalletPubkey(VALID_X, VALID_X)).toBeNull()
  })

  it.each([
    ['a wrong length', VALID_X.slice(2)],
    ['a non-hex character', 'z' + VALID_X.slice(1)],
    ['an unknown prefix byte', '04' + VALID_X],
    ['a non-string', 42],
  ])('rejects a value with %s', (_label, input) => {
    expect(parseWalletPubkey(input, IDENTITY)).toBeNull()
  })
})

describe('bolt11AmountMsat', () => {
  it.each([
    ['lnbc210n1pexample', 21_000],
    ['lnbc21u1pexample', 2_100_000],
    ['lnbc1m1pexample', 100_000_000],
    ['lnbc10n1pexample', 1_000],
    ['lntb210n1pexample', 21_000],
    ['lnbcrt210n1pexample', 21_000],
    ['LNBC210N1PEXAMPLE', 21_000],
  ])('reads the amount of %s', (invoice, msat) => {
    expect(bolt11AmountMsat(invoice)).toBe(msat)
  })

  it('reads a pico-bitcoin amount that is a whole number of millisatoshis', () => {
    expect(bolt11AmountMsat('lnbc10p1pexample')).toBe(1)
  })

  it.each([
    ['an invoice with no amount', 'lnbc1pexample'],
    ['a pico-bitcoin amount finer than one millisatoshi', 'lnbc1p1pexample'],
    ['something that is not an invoice', 'not-an-invoice'],
    ['an empty string', ''],
  ])('returns null for %s', (_label, invoice) => {
    expect(bolt11AmountMsat(invoice)).toBeNull()
  })
})

describe('requestLockedMintQuote', () => {
  function stubMint(response: unknown, init: { status?: number } = {}) {
    const fetchMock = vi.fn().mockResolvedValue(
      new Response(JSON.stringify(response), { status: init.status ?? 200 })
    )
    vi.stubGlobal('fetch', fetchMock)
    return fetchMock
  }

  const goodQuote = {
    quote: 'quote-id-1',
    request: 'lnbc210n1pexample',
    state: 'UNPAID',
    expiry: 1_800_000_000,
    pubkey: '02' + VALID_X,
  }

  it('asks the mint for a quote locked to 02 + the wallet key, and does not follow redirects', async () => {
    const fetchMock = stubMint(goodQuote)

    const quote = await requestLockedMintQuote(MINT, VALID_X, 21)

    expect(quote).toEqual({ quoteId: 'quote-id-1', invoice: 'lnbc210n1pexample', expiresAt: 1_800_000_000 })
    const [url, init] = fetchMock.mock.calls[0]
    expect(url).toBe('https://mint.example.com/v1/mint/quote/bolt11')
    expect(init.method).toBe('POST')
    expect(init.redirect).toBe('error')
    expect(JSON.parse(init.body)).toEqual({ amount: 21, unit: 'sat', pubkey: '02' + VALID_X })
  })

  it('refuses a quote the mint did not lock to the wallet key', async () => {
    stubMint({ ...goodQuote, pubkey: undefined })
    await expect(requestLockedMintQuote(MINT, VALID_X, 21)).rejects.toThrow(MintRequestError)
  })

  it('refuses a quote locked to a different key', async () => {
    stubMint({ ...goodQuote, pubkey: '02' + 'f'.repeat(64) })
    await expect(requestLockedMintQuote(MINT, VALID_X, 21)).rejects.toThrow(MintRequestError)
  })

  it('refuses an invoice whose amount differs from the amount requested', async () => {
    stubMint({ ...goodQuote, request: 'lnbc220n1pexample' })
    await expect(requestLockedMintQuote(MINT, VALID_X, 21)).rejects.toThrow(MintRequestError)
  })

  it('refuses a response with no quote id', async () => {
    stubMint({ ...goodQuote, quote: '' })
    await expect(requestLockedMintQuote(MINT, VALID_X, 21)).rejects.toThrow(MintRequestError)
  })

  it('reports a mint error status as a failed request', async () => {
    stubMint({ detail: 'nope' }, { status: 500 })
    await expect(requestLockedMintQuote(MINT, VALID_X, 21)).rejects.toThrow(MintRequestError)
  })

  it('reports a network failure as a failed request', async () => {
    vi.stubGlobal('fetch', vi.fn().mockRejectedValue(new TypeError('network down')))
    await expect(requestLockedMintQuote(MINT, VALID_X, 21)).rejects.toThrow(MintRequestError)
  })

  it('treats a missing expiry as unknown rather than failing', async () => {
    stubMint({ ...goodQuote, expiry: null })
    const quote = await requestLockedMintQuote(MINT, VALID_X, 21)
    expect(quote.expiresAt).toBeNull()
  })
})

describe('fetchMintQuoteState', () => {
  it('reads the state of a quote from the mint', async () => {
    const fetchMock = vi.fn().mockResolvedValue(new Response(JSON.stringify({ quote: 'q1', state: 'UNPAID' })))
    vi.stubGlobal('fetch', fetchMock)

    expect(await fetchMintQuoteState(MINT, 'q 1/x')).toBe('UNPAID')
    expect(fetchMock.mock.calls[0][0]).toBe('https://mint.example.com/v1/mint/quote/bolt11/q%201%2Fx')
    expect(fetchMock.mock.calls[0][1].redirect).toBe('error')
  })

  it.each(['PAID', 'ISSUED'])('passes through %s', async (state) => {
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(new Response(JSON.stringify({ state }))))
    expect(await fetchMintQuoteState(MINT, 'q1')).toBe(state)
  })

  it('reports paid when the mint records a paid amount, whatever the state field says', async () => {
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(
      new Response(JSON.stringify({ state: 'UNPAID', amount_paid: 21, amount_issued: 0 }))
    ))
    expect(await fetchMintQuoteState(MINT, 'q1')).toBe('PAID')
  })

  it('returns null when the mint cannot answer, so the caller keeps the row', async () => {
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(new Response('gone', { status: 404 })))
    expect(await fetchMintQuoteState(MINT, 'q1')).toBeNull()

    vi.stubGlobal('fetch', vi.fn().mockRejectedValue(new TypeError('network down')))
    expect(await fetchMintQuoteState(MINT, 'q1')).toBeNull()

    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(new Response(JSON.stringify({ state: 'WEIRD' }))))
    expect(await fetchMintQuoteState(MINT, 'q1')).toBeNull()
  })
})
