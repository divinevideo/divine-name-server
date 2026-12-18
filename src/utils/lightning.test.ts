// ABOUTME: Tests for the Lightning address helpers: mint URL rules, wallet key checks,
// ABOUTME: invoice amount parsing, and the locked mint-quote request.

import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  LightningConfigError,
  MintRequestError,
  bolt11AmountMsat,
  bolt11ExpiresAt,
  fetchMintQuoteState,
  normalizeMintUrl,
  parseAllowedMints,
  parseWalletPubkey,
  requestLockedMintQuote,
} from './lightning'
import { buildInvoice } from './lightning-test-helpers'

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

  it('parses the checked-in wrangler.toml [vars] default allowlist cleanly', () => {
    const config = readFileSync(fileURLToPath(new URL('../../wrangler.toml', import.meta.url)), 'utf8')
    const varsSection = config.split(/^\[vars\]\r?\n/m)[1]?.split(/^\[/m)[0] ?? ''
    const raw = varsSection.match(/^LIGHTNING_ALLOWED_MINTS\s*=\s*"([^"]+)"/m)?.[1]
    expect(raw).toBe('https://mint.minibits.cash/Bitcoin')
    expect(parseAllowedMints(raw)).toEqual(['https://mint.minibits.cash/Bitcoin'])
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

describe('bolt11ExpiresAt', () => {
  it('adds the invoice expiry field to its timestamp', () => {
    expect(bolt11ExpiresAt(buildInvoice({ amount: '210n', timestamp: 1_700_000_000, expirySeconds: 600 })))
      .toBe(1_700_000_600)
    expect(bolt11ExpiresAt(buildInvoice({ amount: '210n', timestamp: 1_700_000_000, expirySeconds: 172_800 })))
      .toBe(1_700_172_800)
  })

  it('uses the first expiry field when an invoice carries more than one, as payers do', () => {
    expect(bolt11ExpiresAt(buildInvoice({ amount: '210n', timestamp: 1_700_000_000, expirySeconds: [259_200, 60] })))
      .toBe(1_700_259_200)
    expect(bolt11ExpiresAt(buildInvoice({ amount: '210n', timestamp: 1_700_000_000, expirySeconds: [60, 259_200] })))
      .toBe(1_700_000_060)
  })

  it('uses one hour when the invoice has no expiry field', () => {
    expect(bolt11ExpiresAt(buildInvoice({ amount: '210n', timestamp: 1_700_000_000 }))).toBe(1_700_003_600)
  })

  it('reads the worked example from the BOLT11 specification', () => {
    // "Please send $3 for a cup of coffee to the same peer, within one minute".
    const invoice = 'lnbc2500u1pvjluezsp5zyg3zyg3zyg3zyg3zyg3zyg3zyg3zyg3zyg3zyg3zyg3zyg3zygspp5qqqsyqcyq5rqwzqfqqqsyqcyq5rqwzqfqqqsyqcyq5rqwzqfqypqdq5xysxxatsyp3k7enxv4jsxqzpu9qrsgquk0rl77nj30yxdy8j9vdx85fkpmdla2087ne0xh8nhedh8w27kyke0lp53ut353s06fv3qfegext0eh0ymjpf39tuven09sam30g4vgpfna3rh'
    expect(bolt11ExpiresAt(invoice)).toBe(1496314658 + 60)
    expect(bolt11AmountMsat(invoice)).toBe(250_000_000)
  })

  it.each([
    ['text that is not an invoice', 'not-an-invoice'],
    ['an invoice too short to hold a timestamp and signature', 'lnbc210n1pexample'],
    ['a character outside the bech32 alphabet', buildInvoice({ amount: '210n', timestamp: 1_700_000_000 }).replace(/q/, 'b')],
    ['an empty string', ''],
  ])('returns null for %s', (_label, invoice) => {
    expect(bolt11ExpiresAt(invoice)).toBeNull()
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

  const INVOICE = buildInvoice({ amount: '210n', timestamp: 1_800_000_000, expirySeconds: 600 })
  const goodQuote = {
    quote: 'quote-id-1',
    request: INVOICE,
    state: 'UNPAID',
    expiry: 1_800_000_600,
    pubkey: '02' + VALID_X,
  }

  it('asks the mint for a quote locked to 02 + the wallet key, and does not follow redirects', async () => {
    const fetchMock = stubMint(goodQuote)

    const quote = await requestLockedMintQuote(MINT, VALID_X, 21)

    expect(quote).toEqual({ quoteId: 'quote-id-1', invoice: INVOICE, expiresAt: 1_800_000_600 })
    const [url, init] = fetchMock.mock.calls[0]
    expect(url).toBe('https://mint.example.com/v1/mint/quote/bolt11')
    expect(init.method).toBe('POST')
    // 'manual', not 'error': Cloudflare's runtime throws on 'error'.
    expect(init.redirect).toBe('manual')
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
    stubMint({ ...goodQuote, request: buildInvoice({ amount: '220n', timestamp: 1_800_000_000, expirySeconds: 600 }) })
    await expect(requestLockedMintQuote(MINT, VALID_X, 21)).rejects.toThrow(MintRequestError)
  })

  it('refuses a response with no quote id', async () => {
    stubMint({ ...goodQuote, quote: '' })
    await expect(requestLockedMintQuote(MINT, VALID_X, 21)).rejects.toThrow(MintRequestError)
  })

  it.each([
    ['a space', 'quote id'],
    ['a control character', 'quote\nid'],
    ['a character outside ASCII', 'quote-✓'],
    ['more than 255 characters', 'q'.repeat(256)],
    ['a slash', 'quote/id'],
    ['a question mark', 'quote?id'],
    ['a hash', 'quote#id'],
    ['a percent sign', 'quote%2Fid'],
    ['a backslash', 'quote\\id'],
    ['only a dot', '.'],
    ['only two dots', '..'],
  ])('refuses a quote id containing %s', async (_label, quote) => {
    stubMint({ ...goodQuote, quote })
    await expect(requestLockedMintQuote(MINT, VALID_X, 21)).rejects.toThrow(MintRequestError)
  })

  it('accepts the quote id shapes mints use', async () => {
    for (const quote of ['3f2504e0-4f89-11d3-9a0c-0305e82c3301', 'TLnQ2Xb_-kqZ8v1w', 'q.1...2', 'q'.repeat(255)]) {
      stubMint({ ...goodQuote, quote })
      expect((await requestLockedMintQuote(MINT, VALID_X, 21)).quoteId).toBe(quote)
    }
  })

  it.each([
    ['null', 'null'],
    ['a string', '"quote"'],
    ['an array', '[]'],
  ])('reports a JSON body that is %s as a failed request', async (_label, json) => {
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(new Response(json)))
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

  it('refuses a redirect instead of following it', async () => {
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(
      new Response(null, { status: 302, headers: { Location: 'https://elsewhere.example.com/v1/mint/quote/bolt11' } })
    ))
    await expect(requestLockedMintQuote(MINT, VALID_X, 21)).rejects.toThrow(MintRequestError)
  })

  it('takes the expiry from the invoice when the mint reports none', async () => {
    stubMint({ ...goodQuote, expiry: null })
    expect((await requestLockedMintQuote(MINT, VALID_X, 21)).expiresAt).toBe(1_800_000_600)
  })

  it('keeps the later time when the mint reports an earlier expiry than the invoice carries', async () => {
    stubMint({ ...goodQuote, expiry: 1_800_000_060 })
    expect((await requestLockedMintQuote(MINT, VALID_X, 21)).expiresAt).toBe(1_800_000_600)
  })

  it('keeps the later time when the mint reports a later expiry than the invoice carries', async () => {
    stubMint({ ...goodQuote, expiry: 1_800_009_999 })
    expect((await requestLockedMintQuote(MINT, VALID_X, 21)).expiresAt).toBe(1_800_009_999)
  })

  it('refuses an invoice whose expiry cannot be read', async () => {
    stubMint({ ...goodQuote, request: 'lnbc210n1pexample' })
    await expect(requestLockedMintQuote(MINT, VALID_X, 21)).rejects.toThrow(MintRequestError)
  })
})

describe('fetchMintQuoteState', () => {
  it('reads the state of a quote from the mint', async () => {
    const fetchMock = vi.fn().mockResolvedValue(new Response(JSON.stringify({ quote: 'q1', state: 'UNPAID' })))
    vi.stubGlobal('fetch', fetchMock)

    expect(await fetchMintQuoteState(MINT, 'q 1/x')).toBe('UNPAID')
    expect(fetchMock.mock.calls[0][0]).toBe('https://mint.example.com/v1/mint/quote/bolt11/q%201%2Fx')
    expect(fetchMock.mock.calls[0][1].redirect).toBe('manual')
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

  it.each([
    ['ISSUED', { state: 'ISSUED', amount_paid: null }],
    ['PAID', { state: 'PAID', amount_paid: '21', amount_issued: 'none' }],
  ])('believes an explicit %s state even when the amounts beside it are unreadable', async (state, body) => {
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(new Response(JSON.stringify(body))))
    expect(await fetchMintQuoteState(MINT, 'q1')).toBe(state)
  })

  it('reads amounts as issued when everything paid has been issued', async () => {
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(
      new Response(JSON.stringify({ state: 'UNPAID', amount_paid: 21, amount_issued: 21 }))
    ))
    expect(await fetchMintQuoteState(MINT, 'q1')).toBe('ISSUED')
  })

  it.each([
    ['a paid amount that is a string', { state: 'UNPAID', amount_paid: '21' }],
    ['an issued amount that is a string', { state: 'UNPAID', amount_paid: 0, amount_issued: '0' }],
    ['a paid amount that is null', { state: 'UNPAID', amount_paid: null }],
    ['an issued amount with no paid amount', { state: 'UNPAID', amount_issued: 21 }],
    ['an issued amount with a paid amount of zero', { state: 'UNPAID', amount_paid: 0, amount_issued: 21 }],
  ])('returns null for %s rather than reading it as unpaid', async (_label, body) => {
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(new Response(JSON.stringify(body))))
    expect(await fetchMintQuoteState(MINT, 'q1')).toBeNull()
  })

  it('returns null when the mint cannot answer, so the caller keeps the row', async () => {
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(new Response('gone', { status: 404 })))
    expect(await fetchMintQuoteState(MINT, 'q1')).toBeNull()

    vi.stubGlobal('fetch', vi.fn().mockRejectedValue(new TypeError('network down')))
    expect(await fetchMintQuoteState(MINT, 'q1')).toBeNull()

    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(
      new Response(null, { status: 307, headers: { Location: 'https://elsewhere.example.com/' } })
    ))
    expect(await fetchMintQuoteState(MINT, 'q1')).toBeNull()

    for (const json of ['null', '"UNPAID"', '[]', '42']) {
      vi.stubGlobal('fetch', vi.fn().mockResolvedValue(new Response(json)))
      expect(await fetchMintQuoteState(MINT, 'q1')).toBeNull()
    }

    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(new Response(JSON.stringify({ state: 'WEIRD' }))))
    expect(await fetchMintQuoteState(MINT, 'q1')).toBeNull()
  })
})
