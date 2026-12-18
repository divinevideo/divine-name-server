// ABOUTME: Tests for Lightning address lookup, invoice callback, wallet registration and quote collection.
// ABOUTME: Drives the real worker against a real migrated SQLite database with signed NIP-98 requests.

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import worker from '../index'
import { createExecutionContext } from '../db/test-helpers'
import {
  applyMigrations, asD1, createSqlite, createSqliteD1, seedUsername, sqliteAvailable, type SqliteDb,
} from '../db/sqlite-test-helpers'
import { createTestSigner, nip98Header, type TestSigner } from '../middleware/nip98-test-helpers'
import { buildInvoice } from '../utils/lightning-test-helpers'

// Importing the worker pulls in the cron path; keep its network code out of these tests.
vi.mock('../utils/fastly-sync', () => ({
  syncUsernameToFastly: vi.fn().mockResolvedValue({ success: true }),
  syncAndVerifyUsername: vi.fn().mockResolvedValue({ success: true, verified: true }),
  deleteUsernameFromFastly: vi.fn().mockResolvedValue({ success: true }),
  syncBatch: vi.fn().mockResolvedValue({ synced: 0, deleted: 0, failed: 0, errors: [], successes: [], failures: [] }),
  parseRelayHints: vi.fn().mockReturnValue([]),
}))

const MINT = 'https://mint.example.com'
const ACCOUNT_STATUS_URL = 'https://relay.divine.video/api/admin/users/status'
const ACCOUNT_STATUS_TOKEN = 'test-account-status-token'
const TOKEN_UNSET_LOG = 'Lightning addresses are off: ACCOUNT_STATUS_BATCH_TOKEN is unset or blank'
// x coordinates of the generator point and of 2G: two distinct valid x-only keys.
const WALLET_KEY = '79be667ef9dcbbac55a06295ce870b07029bfcdb2dce28d959f2815b16f81798'
const OTHER_WALLET_KEY = 'c6047f9441ed7d6d3045406e95c07cd85c778e4b8cef3ca7abac09b95c709ee5'
const API = 'https://names.divine.video/api/lightning'
// 21 sats, payable for ten minutes from its timestamp.
const INVOICE = buildInvoice({ amount: '210n', timestamp: 1_800_000_000, expirySeconds: 600 })
const ctx = createExecutionContext()

type Env = Record<string, unknown>

describe.skipIf(!sqliteAvailable())('Lightning addresses', () => {
  let db: D1Database
  let sqlite: SqliteDb
  let alice: TestSigner
  let fetchMock: ReturnType<typeof vi.fn>
  let accountStatusHandler: (pubkeys: string[], init?: RequestInit) => Response | Promise<Response>
  let mintHandler: (url: string, init?: RequestInit) => Response | Promise<Response>

  function env(overrides: Env = {}): any {
    return {
      DB: db,
      ASSETS: { fetch: async () => new Response('not found', { status: 404 }) },
      LIGHTNING_ALLOWED_MINTS: MINT,
      LIGHTNING_CALLBACK_BASE_URL: 'https://names.divine.video',
      ACCOUNT_STATUS_BATCH_URL: ACCOUNT_STATUS_URL,
      ACCOUNT_STATUS_BATCH_TOKEN: ACCOUNT_STATUS_TOKEN,
      ...overrides,
    }
  }

  function seedWallet(pubkey: string, walletKey = WALLET_KEY, mint = MINT) {
    sqlite.prepare(
      'INSERT INTO lightning_wallets (pubkey, mint_url, wallet_pubkey, created_at, updated_at) VALUES (?, ?, ?, 100, 100)'
    ).run(pubkey, mint, walletKey)
  }

  function seedQuote(row: {
    quoteId: string; pubkey: string; createdAt?: number; collectedAt?: number | null; amount?: number
    expiresAt?: number; comment?: string | null
  }) {
    sqlite.prepare(
      `INSERT INTO lightning_mint_quotes
         (mint_url, quote_id, pubkey, wallet_pubkey, amount_sats, comment, created_at, expires_at, collected_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`
    ).run(
      MINT, row.quoteId, row.pubkey, WALLET_KEY, row.amount ?? 21, row.comment ?? null,
      row.createdAt ?? 1000, row.expiresAt ?? (row.createdAt ?? 1000) + 600, row.collectedAt ?? null
    )
  }

  function quoteRows(): Array<Record<string, unknown>> {
    return sqlite.prepare('SELECT * FROM lightning_mint_quotes ORDER BY created_at, quote_id').all() as Array<Record<string, unknown>>
  }

  function mintAnswers(quote: Record<string, unknown>, status = 200) {
    mintHandler = () => new Response(JSON.stringify(quote), { status })
  }

  function accountStatusAnswers(status: 'active' | 'suspended' | 'banned' | Record<string, unknown>) {
    accountStatusHandler = (pubkeys) => {
      const statuses = typeof status === 'string'
        ? Object.fromEntries(pubkeys.map(pubkey => [pubkey, status]))
        : status
      return new Response(JSON.stringify({ statuses }), { status: 200 })
    }
  }

  function mintCalls() {
    return fetchMock.mock.calls.filter(([url]) => String(url).startsWith(MINT))
  }

  function statusCalls() {
    return fetchMock.mock.calls.filter(([url]) => String(url) === ACCOUNT_STATUS_URL)
  }

  const goodQuote = (id = 'quote-1') => ({
    quote: id, request: INVOICE, state: 'UNPAID', expiry: 1_800_000_600, pubkey: '02' + WALLET_KEY,
  })

  async function get(url: string, e: Env = {}) {
    return worker.fetch(new Request(url), env(e), ctx)
  }

  async function signed(
    signer: TestSigner,
    method: string,
    url: string,
    body?: unknown,
    options: { omitPayloadTag?: boolean; e?: Env } = {}
  ) {
    const text = body === undefined ? undefined : JSON.stringify(body)
    const headers: Record<string, string> = {
      Authorization: await nip98Header(signer, method, url, { body: text, omitPayloadTag: options.omitPayloadTag }),
    }
    if (text !== undefined) headers['Content-Type'] = 'application/json'
    return worker.fetch(new Request(url, { method, headers, body: text }), env(options.e), ctx)
  }

  beforeEach(() => {
    ;({ db, sqlite } = createSqliteD1())
    alice = createTestSigner()
    seedUsername(sqlite, { name: 'alice', pubkey: alice.pubkey })
    accountStatusAnswers('active')
    mintHandler = () => Promise.reject(new Error('unexpected mint call'))
    fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url
      if (url === ACCOUNT_STATUS_URL) {
        const parsed = JSON.parse(String(init?.body ?? '{}')) as { pubkeys?: string[] }
        return accountStatusHandler(parsed.pubkeys ?? [], init)
      }
      if (url.startsWith(MINT)) {
        return mintHandler(url, init)
      }
      throw new Error(`unexpected network call: ${url}`)
    })
    vi.stubGlobal('fetch', fetchMock)
  })

  afterEach(() => {
    vi.unstubAllGlobals()
    sqlite.close()
  })

  describe('GET /.well-known/lnurlp/:name', () => {
    it('describes how to pay a registered, active username', async () => {
      seedWallet(alice.pubkey)

      const res = await get('https://divine.video/.well-known/lnurlp/alice')

      expect(res.status).toBe(200)
      expect(res.headers.get('Access-Control-Allow-Origin')).toBe('*')
      expect(res.headers.get('Cache-Control')).toBe('no-store')
      const doc = await res.json() as any
      expect(doc.tag).toBe('payRequest')
      expect(doc.callback).toBe('https://names.divine.video/api/lightning/callback/alice')
      expect(doc.minSendable).toBe(1000)
      expect(doc.maxSendable).toBe(100_000_000)
      expect(doc.commentAllowed).toBe(140)
      const metadata = JSON.parse(doc.metadata)
      expect(metadata).toContainEqual(['text/identifier', 'alice@divine.video'])
      expect(metadata.find((entry: unknown[]) => entry[0] === 'text/plain')?.[1]).toEqual(expect.any(String))
      // No zap-receipt support: the document must not claim it.
      expect(doc.allowsNostr).toBeUndefined()
    })

    it('resolves a name whose stored account key is not lowercase', async () => {
      const bob = createTestSigner()
      seedUsername(sqlite, { name: 'bob', pubkey: bob.pubkey.toUpperCase() })
      seedWallet(bob.pubkey)
      expect((await get('https://divine.video/.well-known/lnurlp/bob')).status).toBe(200)
    })

    it.each(['legacy_name', 'first.last'])(
      'resolves %s, an older name today\'s claim rules would reject, at the address the wallet API reports',
      async (name) => {
        const owner = createTestSigner()
        seedUsername(sqlite, { name, pubkey: owner.pubkey })

        const put = await signed(owner, 'PUT', `${API}/wallet`, { mint_url: MINT, wallet_pubkey: WALLET_KEY })
        const address = ((await put.json()) as any).lightning_address
        expect(address).toBe(`${name}@divine.video`)

        const lookup = await get(`https://divine.video/.well-known/lnurlp/${address.split('@')[0]}`)
        expect(lookup.status).toBe(200)
        const doc = await lookup.json() as any
        expect(JSON.parse(doc.metadata)).toContainEqual(['text/identifier', address])

        mintAnswers(goodQuote(`quote-${name}`))
        const callback = await get(`${doc.callback}?amount=21000`)
        expect(callback.status).toBe(200)
        expect(quoteRows().map(row => row.pubkey)).toEqual([owner.pubkey])
      }
    )

    it('does not query the database for a name longer than any username can be', async () => {
      const prepare = vi.spyOn(db, 'prepare')
      const res = await get(`https://divine.video/.well-known/lnurlp/${'a_'.repeat(200)}`)
      expect(res.status).toBe(404)
      expect(prepare).not.toHaveBeenCalled()
    })

    describe('when one spelling could name two accounts', () => {
      // An older row stores a Unicode name literally; another account holds the
      // punycode form of the same name. Both exist without conflict in the table.
      let legacy: TestSigner
      let punycode: TestSigner

      beforeEach(() => {
        legacy = createTestSigner()
        punycode = createTestSigner()
        seedUsername(sqlite, { name: 'bücher', pubkey: legacy.pubkey })
        seedUsername(sqlite, { name: 'xn--bcher-kva', pubkey: punycode.pubkey })
        seedWallet(legacy.pubkey, WALLET_KEY)
        seedWallet(punycode.pubkey, OTHER_WALLET_KEY)
      })

      it('refuses the ambiguous spelling instead of paying either account', async () => {
        const lookup = await get(`https://divine.video/.well-known/lnurlp/${encodeURIComponent('bücher')}`)
        expect(lookup.status).toBe(404)

        const callback = await get(`${API}/callback/${encodeURIComponent('bücher')}?amount=21000`)
        expect(callback.status).toBe(404)
        expect(fetchMock).not.toHaveBeenCalled()
      })

      it('still resolves the unambiguous punycode spelling to its own account', async () => {
        mintAnswers({ ...goodQuote('quote-puny'), pubkey: '02' + OTHER_WALLET_KEY })
        const res = await get(`${API}/callback/xn--bcher-kva?amount=21000`)
        expect(res.status).toBe(200)
        expect(quoteRows().map(row => row.pubkey)).toEqual([punycode.pubkey])
      })

      it('is not made ambiguous by a row that is not an active account', async () => {
        // The other row keeps its owner's key but is no longer an active account
        // (released, revoked, or still only a reservation). It must not switch
        // off the older account's address.
        sqlite.prepare("UPDATE usernames SET status = 'revoked' WHERE name = 'xn--bcher-kva'").run()

        const lookup = await get(`https://divine.video/.well-known/lnurlp/${encodeURIComponent('bücher')}`)
        expect(lookup.status).toBe(200)
        const forLegacy = await (await signed(legacy, 'GET', `${API}/wallet`)).json() as any
        expect(forLegacy.lightning_address).toBe('bücher@divine.video')
        expect((await get('https://divine.video/.well-known/lnurlp/xn--bcher-kva')).status).toBe(404)
      })

      it('reports an address only to the account that address would pay', async () => {
        const forLegacy = await (await signed(legacy, 'GET', `${API}/wallet`)).json() as any
        const forPunycode = await (await signed(punycode, 'GET', `${API}/wallet`)).json() as any
        expect(forLegacy.lightning_address).toBeNull()
        expect(forPunycode.lightning_address).toBe('xn--bcher-kva@divine.video')
      })
    })

    it('refuses a spelling that matches two active accounts through a single form of the name', async () => {
      // Two older rows that differ only in the case of a non-ASCII letter.
      const upper = createTestSigner()
      const lower = createTestSigner()
      seedUsername(sqlite, { name: 'Über', canonical: 'Über', pubkey: upper.pubkey })
      seedUsername(sqlite, { name: 'über', canonical: 'über', pubkey: lower.pubkey })
      seedWallet(upper.pubkey, WALLET_KEY)
      seedWallet(lower.pubkey, OTHER_WALLET_KEY)

      expect((await get(`https://divine.video/.well-known/lnurlp/${encodeURIComponent('Über')}`)).status).toBe(404)
      const forUpper = await (await signed(upper, 'GET', `${API}/wallet`)).json() as any
      expect(forUpper.lightning_address).toBeNull()
    })

    it('answers on the names host and for a mixed-case name', async () => {
      seedWallet(alice.pubkey)
      const res = await get('https://names.divine.video/.well-known/lnurlp/Alice')
      expect(res.status).toBe(200)
      expect((await res.json() as any).callback).toBe('https://names.divine.video/api/lightning/callback/alice')
    })

    it('falls back to the request origin for the callback and honors a configured maximum', async () => {
      seedWallet(alice.pubkey)
      const res = await get('https://names.divine.video/.well-known/lnurlp/alice', {
        LIGHTNING_CALLBACK_BASE_URL: undefined,
        LIGHTNING_MAX_SENDABLE_SATS: '5000',
      })
      const doc = await res.json() as any
      expect(doc.callback).toBe('https://names.divine.video/api/lightning/callback/alice')
      expect(doc.maxSendable).toBe(5_000_000)
    })

    it.each([
      ['the feature is off', { LIGHTNING_ALLOWED_MINTS: '' }, true],
      ['the mint allowlist is malformed', { LIGHTNING_ALLOWED_MINTS: 'http://insecure.example.com' }, true],
      ['the wallet is on a mint that is no longer allowed', { LIGHTNING_ALLOWED_MINTS: 'https://other.example.com' }, true],
      ['the account has no wallet registered', {}, false],
    ])('returns an LNURL error when %s', async (_label, overrides, withWallet) => {
      if (withWallet) seedWallet(alice.pubkey)
      const res = await get('https://divine.video/.well-known/lnurlp/alice', overrides as Env)
      expect(res.status).toBe(404)
      expect(await res.json()).toEqual({ status: 'ERROR', reason: expect.any(String) })
    })

    it('returns an LNURL error for an unknown name', async () => {
      const res = await get('https://divine.video/.well-known/lnurlp/nobody')
      expect(res.status).toBe(404)
      expect((await res.json() as any).status).toBe('ERROR')
    })

    // Each owner has a wallet registered, so only the name's status can refuse it.
    it.each(['held', 'revoked', 'pending-release'])('returns an LNURL error for a %s name', async (status) => {
      const owner = createTestSigner()
      seedUsername(sqlite, { name: 'inactivename', pubkey: owner.pubkey, status })
      seedWallet(owner.pubkey)
      const res = await get('https://divine.video/.well-known/lnurlp/inactivename')
      expect(res.status).toBe(404)
      expect((await res.json() as any).status).toBe('ERROR')
    })
  })

  describe('GET /api/lightning/callback/:name', () => {
    beforeEach(() => seedWallet(alice.pubkey))

    it('returns an invoice locked to the wallet key and records the quote', async () => {
      mintAnswers(goodQuote())

      const res = await get(`${API}/callback/alice?amount=21000&comment=nice%20loop`)

      expect(res.status).toBe(200)
      expect(res.headers.get('Access-Control-Allow-Origin')).toBe('*')
      expect(res.headers.get('Cache-Control')).toBe('no-store')
      expect(await res.json()).toEqual({ pr: INVOICE, routes: [] })

      const [url, init] = mintCalls()[0]
      expect(url).toBe(`${MINT}/v1/mint/quote/bolt11`)
      expect(init.redirect).toBe('manual')
      expect(JSON.parse(init.body)).toEqual({ amount: 21, unit: 'sat', pubkey: '02' + WALLET_KEY })

      expect(quoteRows()).toEqual([expect.objectContaining({
        mint_url: MINT, quote_id: 'quote-1', pubkey: alice.pubkey, wallet_pubkey: WALLET_KEY,
        amount_sats: 21, comment: 'nice loop', expires_at: 1_800_000_600, collected_at: null,
      })])
    })

    it('does not send the payer comment to the mint', async () => {
      mintAnswers(goodQuote())
      await get(`${API}/callback/alice?amount=21000&comment=private%20note`)
      expect(mintCalls()[0][1].body).not.toContain('private note')
    })

    it('does not store or return a quote if the wallet is unregistered before the mint replies', async () => {
      mintHandler = async () => {
        const removed = await signed(alice, 'DELETE', `${API}/wallet`)
        expect(removed.status).toBe(200)
        return Response.json(goodQuote())
      }

      const res = await get(`${API}/callback/alice?amount=21000`)

      expect(res.status).toBe(404)
      expect(await res.json()).toMatchObject({ status: 'ERROR' })
      expect(quoteRows()).toEqual([])
    })

    it.each([
      ['is released', `UPDATE usernames SET status = 'pending-release' WHERE username_canonical = 'alice'`],
      ['passes to another account', `UPDATE usernames SET pubkey = '${'b'.repeat(64)}' WHERE username_canonical = 'alice'`],
    ])('does not store or return a quote if the name %s before the mint replies', async (_label, change) => {
      mintHandler = async () => {
        sqlite.exec(change)
        return Response.json(goodQuote())
      }

      const res = await get(`${API}/callback/alice?amount=21000`)

      expect(res.status).toBe(404)
      expect(quoteRows()).toEqual([])
    })

    it.each([
      ['is missing', ''],
      ['is not a number', '?amount=abc'],
      ['is not a whole number of sats', '?amount=21500'],
      ['is below the minimum', '?amount=0'],
      ['is above the maximum', '?amount=100001000'],
      ['is negative', '?amount=-21000'],
    ])('refuses an amount that %s without calling the mint', async (_label, query) => {
      const res = await get(`${API}/callback/alice${query}`)
      expect(res.status).toBe(400)
      expect((await res.json() as any).status).toBe('ERROR')
      expect(fetchMock).not.toHaveBeenCalled()
      expect(quoteRows()).toEqual([])
    })

    it('refuses a comment longer than the advertised limit', async () => {
      const res = await get(`${API}/callback/alice?amount=21000&comment=${'x'.repeat(141)}`)
      expect(res.status).toBe(400)
      expect(fetchMock).not.toHaveBeenCalled()
    })

    it('returns no invoice and records nothing when the mint does not lock the quote', async () => {
      mintAnswers({ ...goodQuote(), pubkey: null })

      const res = await get(`${API}/callback/alice?amount=21000`)

      expect(res.status).toBe(502)
      const body = await res.json() as any
      expect(body.status).toBe('ERROR')
      expect(body.pr).toBeUndefined()
      expect(quoteRows()).toEqual([])
    })

    it('records the invoice\'s own expiry when the mint reports an earlier one or none', async () => {
      for (const [id, expiry] of [['early', 1_800_000_060], ['absent', null]] as const) {
        mintAnswers({ ...goodQuote(id), expiry })
        expect((await get(`${API}/callback/alice?amount=21000`)).status).toBe(200)
      }
      expect(quoteRows().map(row => row.expires_at)).toEqual([1_800_000_600, 1_800_000_600])
    })

    it('returns no invoice and records nothing when the mint answers with a redirect', async () => {
      mintHandler = () => new Response(null, { status: 302, headers: { Location: 'https://elsewhere.example.com/' } })

      const res = await get(`${API}/callback/alice?amount=21000`)

      expect(res.status).toBe(502)
      expect(mintCalls()).toHaveLength(1)
      expect(quoteRows()).toEqual([])
    })

    it('returns no invoice when the quote cannot be recorded', async () => {
      seedQuote({ quoteId: 'quote-1', pubkey: alice.pubkey })
      mintAnswers(goodQuote('quote-1'))

      const res = await get(`${API}/callback/alice?amount=21000`)

      expect(res.status).toBe(502)
      expect((await res.json() as any).pr).toBeUndefined()
    })

    it('returns an LNURL error, not a server error, when the mint answers with JSON null', async () => {
      mintHandler = () => new Response('null')
      const res = await get(`${API}/callback/alice?amount=21000`)
      expect(res.status).toBe(502)
      expect((await res.json() as any).status).toBe('ERROR')
      expect(quoteRows()).toEqual([])
    })

    it('returns an LNURL error when the mint is unreachable', async () => {
      const res = await get(`${API}/callback/alice?amount=21000`)
      expect(res.status).toBe(502)
      expect((await res.json() as any).status).toBe('ERROR')
    })

    it('stops issuing invoices for a recipient after 400 in an hour', async () => {
      const now = Math.floor(Date.now() / 1000)
      for (let i = 0; i < 400; i++) {
        seedQuote({ quoteId: `recent-${i}`, pubkey: alice.pubkey, createdAt: now - 60, collectedAt: now - 30 })
      }

      const res = await get(`${API}/callback/alice?amount=21000`)

      expect(res.status).toBe(429)
      expect((await res.json() as any).status).toBe('ERROR')
      expect(mintCalls()).toEqual([])
    })

    it('still issues the 400th invoice of the hour', async () => {
      const now = Math.floor(Date.now() / 1000)
      for (let i = 0; i < 399; i++) {
        seedQuote({ quoteId: `recent-${i}`, pubkey: alice.pubkey, createdAt: now - 60, collectedAt: now - 30 })
      }
      mintAnswers(goodQuote())
      expect((await get(`${API}/callback/alice?amount=21000`)).status).toBe(200)
    })

    it('does not count invoices older than an hour toward the limit', async () => {
      const now = Math.floor(Date.now() / 1000)
      for (let i = 0; i < 400; i++) {
        seedQuote({ quoteId: `old-${i}`, pubkey: alice.pubkey, createdAt: now - 7200, collectedAt: now - 7000 })
      }
      mintAnswers(goodQuote())
      expect((await get(`${API}/callback/alice?amount=21000`)).status).toBe(200)
    })

    it('stops issuing invoices while a recipient has 500 unclaimed ones that can still be paid', async () => {
      const now = Math.floor(Date.now() / 1000)
      // Older than the hourly window, so only the open-quote limit is in play.
      for (let i = 0; i < 500; i++) {
        seedQuote({ quoteId: `open-${i}`, pubkey: alice.pubkey, createdAt: now - 7200, expiresAt: now + 600 })
      }
      const res = await get(`${API}/callback/alice?amount=21000`)
      expect(res.status).toBe(429)
      expect(mintCalls()).toEqual([])
    })

    it('is not blocked by unclaimed invoices that have expired', async () => {
      const now = Math.floor(Date.now() / 1000)
      for (let i = 0; i < 600; i++) {
        seedQuote({ quoteId: `dead-${i}`, pubkey: alice.pubkey, createdAt: now - 7200, expiresAt: now - 3600 })
      }
      mintAnswers(goodQuote())
      expect((await get(`${API}/callback/alice?amount=21000`)).status).toBe(200)
    })

    describe('per-client rate limits', () => {
      const limiter = (success: boolean) => ({ limit: vi.fn().mockResolvedValue({ success }) })
      const callback = (e: Env, ip = '203.0.113.7') => worker.fetch(
        new Request(`${API}/callback/alice?amount=21000`, { headers: { 'CF-Connecting-IP': ip } }), env(e), ctx
      )

      it('refuses a client address that is over its overall limit, before any mint request', async () => {
        const ipLimiter = limiter(false)
        const res = await callback({ LIGHTNING_CALLBACK_IP_LIMITER: ipLimiter })

        expect(res.status).toBe(429)
        expect((await res.json() as any).status).toBe('ERROR')
        expect(ipLimiter.limit).toHaveBeenCalledExactlyOnceWith({ key: '203.0.113.7' })
        expect(fetchMock).not.toHaveBeenCalled()
        expect(quoteRows()).toEqual([])
      })

      it('refuses a client address that is over its limit for this recipient', async () => {
        const recipientLimiter = limiter(false)
        const res = await callback({
          LIGHTNING_CALLBACK_IP_LIMITER: limiter(true),
          LIGHTNING_CALLBACK_RECIPIENT_LIMITER: recipientLimiter,
        })

        expect(res.status).toBe(429)
        expect(recipientLimiter.limit).toHaveBeenCalledExactlyOnceWith({ key: `${alice.pubkey}:203.0.113.7` })
        expect(mintCalls()).toEqual([])
      })

      it('issues the invoice when both limits allow it', async () => {
        mintAnswers(goodQuote())
        const res = await callback({
          LIGHTNING_CALLBACK_IP_LIMITER: limiter(true),
          LIGHTNING_CALLBACK_RECIPIENT_LIMITER: limiter(true),
        })
        expect(res.status).toBe(200)
      })

      it('does not spend a limit on a request it would refuse anyway', async () => {
        const ipLimiter = limiter(true)
        const res = await worker.fetch(
          new Request(`${API}/callback/alice?amount=21500`, { headers: { 'CF-Connecting-IP': '203.0.113.7' } }),
          env({ LIGHTNING_CALLBACK_IP_LIMITER: ipLimiter }), ctx
        )
        expect(res.status).toBe(400)
        expect(ipLimiter.limit).not.toHaveBeenCalled()
      })

      it('keeps issuing invoices when the limiter itself fails', async () => {
        mintAnswers(goodQuote())
        const broken = { limit: vi.fn().mockRejectedValue(new Error('limiter unavailable')) }
        const res = await callback({ LIGHTNING_CALLBACK_IP_LIMITER: broken })
        expect(res.status).toBe(200)
      })
    })

    it('returns an LNURL error for a name with no wallet, and when the feature is off', async () => {
      seedUsername(sqlite, { name: 'bob', pubkey: createTestSigner().pubkey })
      expect((await get(`${API}/callback/bob?amount=21000`)).status).toBe(404)
      expect((await get(`${API}/callback/alice?amount=21000`, { LIGHTNING_ALLOWED_MINTS: '' })).status).toBe(404)
      expect(fetchMock).not.toHaveBeenCalled()
    })
  })

  describe('PUT /api/lightning/wallet', () => {
    const url = `${API}/wallet`

    it('registers a wallet and reports the resulting address', async () => {
      const res = await signed(alice, 'PUT', url, { mint_url: 'https://Mint.Example.com/', wallet_pubkey: '03' + WALLET_KEY })

      expect(res.status).toBe(200)
      expect(await res.json()).toEqual({
        ok: true,
        wallet: { mint_url: MINT, wallet_pubkey: WALLET_KEY, updated_at: expect.any(Number) },
        lightning_address: 'alice@divine.video',
      })
      expect(sqlite.prepare('SELECT mint_url, wallet_pubkey FROM lightning_wallets WHERE pubkey = ?').get(alice.pubkey))
        .toEqual({ mint_url: MINT, wallet_pubkey: WALLET_KEY })
    })

    it('refuses an account with no active username, and stores nothing for it', async () => {
      const stranger = createTestSigner()
      const res = await signed(stranger, 'PUT', url, { mint_url: MINT, wallet_pubkey: WALLET_KEY })
      expect(res.status).toBe(409)
      expect((await res.json() as any).code).toBe('no_active_username')
      expect(sqlite.prepare('SELECT COUNT(*) AS n FROM lightning_wallets').get()).toEqual({ n: 0 })
    })

    it('accepts a signature made up to five minutes ago, as a hosted signer can produce', async () => {
      const body = JSON.stringify({ mint_url: MINT, wallet_pubkey: WALLET_KEY })
      const send = async (ageSeconds: number) => worker.fetch(new Request(url, {
        method: 'PUT', body,
        headers: { Authorization: await nip98Header(alice, 'PUT', url, { body, createdAt: Math.floor(Date.now() / 1000) - ageSeconds }) },
      }), env(), ctx)

      expect((await send(240)).status).toBe(200)
      expect((await send(400)).status).toBe(401)
    })

    it('replaces an earlier registration', async () => {
      seedWallet(alice.pubkey)
      const res = await signed(alice, 'PUT', url, { mint_url: MINT, wallet_pubkey: OTHER_WALLET_KEY })
      expect(res.status).toBe(200)
      expect((sqlite.prepare('SELECT wallet_pubkey FROM lightning_wallets WHERE pubkey = ?').get(alice.pubkey) as any).wallet_pubkey)
        .toBe(OTHER_WALLET_KEY)
    })

    it('rejects a request with no signature', async () => {
      const res = await worker.fetch(new Request(url, {
        method: 'PUT', body: JSON.stringify({ mint_url: MINT, wallet_pubkey: WALLET_KEY }),
      }), env(), ctx)
      expect(res.status).toBe(401)
    })

    it('rejects a signature that does not commit to the body', async () => {
      const res = await signed(alice, 'PUT', url, { mint_url: MINT, wallet_pubkey: WALLET_KEY }, { omitPayloadTag: true })
      expect(res.status).toBe(401)
      expect(sqlite.prepare('SELECT COUNT(*) AS n FROM lightning_wallets').get()).toEqual({ n: 0 })
    })

    it.each([
      ['a key that is not a point on the curve', { mint_url: MINT, wallet_pubkey: 'c'.repeat(64) }],
      ['a mint that is not allowed', { mint_url: 'https://elsewhere.example.com', wallet_pubkey: WALLET_KEY }],
      ['a mint URL with a query string', { mint_url: `${MINT}/?x=1`, wallet_pubkey: WALLET_KEY }],
      ['a missing key', { mint_url: MINT }],
    ])('rejects %s', async (_label, body) => {
      const res = await signed(alice, 'PUT', url, body)
      expect(res.status).toBe(400)
      expect(sqlite.prepare('SELECT COUNT(*) AS n FROM lightning_wallets').get()).toEqual({ n: 0 })
    })

    it('rejects the account identity key as a wallet key', async () => {
      const res = await signed(alice, 'PUT', url, { mint_url: MINT, wallet_pubkey: alice.pubkey })
      expect(res.status).toBe(400)
    })

    it('refuses registration while the feature is off', async () => {
      const res = await signed(alice, 'PUT', url, { mint_url: MINT, wallet_pubkey: WALLET_KEY }, {
        e: { LIGHTNING_ALLOWED_MINTS: '' },
      })
      expect(res.status).toBe(503)
    })
  })

  describe('GET and DELETE /api/lightning/wallet', () => {
    const url = `${API}/wallet`

    it('reads back the registered mint and key', async () => {
      seedWallet(alice.pubkey)
      const res = await signed(alice, 'GET', url)
      expect(res.status).toBe(200)
      expect(await res.json()).toEqual({
        ok: true,
        wallet: { mint_url: MINT, wallet_pubkey: WALLET_KEY, updated_at: 100 },
        lightning_address: 'alice@divine.video',
      })
    })

    it('returns 404 when nothing is registered', async () => {
      expect((await signed(alice, 'GET', url)).status).toBe(404)
    })

    it('removes the registration but keeps issued quotes claimable', async () => {
      seedWallet(alice.pubkey)
      seedQuote({ quoteId: 'paid-earlier', pubkey: alice.pubkey })

      const res = await signed(alice, 'DELETE', url)

      expect(res.status).toBe(200)
      expect(sqlite.prepare('SELECT COUNT(*) AS n FROM lightning_wallets').get()).toEqual({ n: 0 })
      expect(quoteRows()).toHaveLength(1)
      expect((await get('https://divine.video/.well-known/lnurlp/alice')).status).toBe(404)
    })

    it('gives the unbound DELETE only a one-minute window', async () => {
      seedWallet(alice.pubkey)
      const stale = await nip98Header(alice, 'DELETE', url, { createdAt: Math.floor(Date.now() / 1000) - 120 })
      const res = await worker.fetch(new Request(url, { method: 'DELETE', headers: { Authorization: stale } }), env(), ctx)
      expect(res.status).toBe(401)
      expect(sqlite.prepare('SELECT COUNT(*) AS n FROM lightning_wallets').get()).toEqual({ n: 1 })
    })

    it('requires a signature', async () => {
      expect((await worker.fetch(new Request(url), env(), ctx)).status).toBe(401)
      expect((await worker.fetch(new Request(url, { method: 'DELETE' }), env(), ctx)).status).toBe(401)
    })
  })

  describe('quote collection', () => {
    let bob: TestSigner

    beforeEach(() => {
      bob = createTestSigner()
      seedQuote({ quoteId: 'a-open-1', pubkey: alice.pubkey, createdAt: 1000 })
      seedQuote({ quoteId: 'a-open-2', pubkey: alice.pubkey, createdAt: 2000, amount: 100 })
      seedQuote({ quoteId: 'a-done', pubkey: alice.pubkey, createdAt: 1500, collectedAt: 1600 })
      seedQuote({ quoteId: 'b-open', pubkey: bob.pubkey, createdAt: 1200 })
    })

    it('lists only the caller\'s unclaimed quotes, oldest first', async () => {
      const res = await signed(alice, 'GET', `${API}/quotes`)

      expect(res.status).toBe(200)
      const body = await res.json() as any
      expect(body.ok).toBe(true)
      expect(body.next_cursor).toBeNull()
      expect(body.quotes).toEqual([
        {
          mint_url: MINT, quote_id: 'a-open-1', wallet_pubkey: WALLET_KEY, amount_sats: 21,
          comment: null, created_at: 1000, expires_at: 1600, collected_at: null,
        },
        {
          mint_url: MINT, quote_id: 'a-open-2', wallet_pubkey: WALLET_KEY, amount_sats: 100,
          comment: null, created_at: 2000, expires_at: 2600, collected_at: null,
        },
      ])
    })

    it('includes claimed quotes when asked for all of them', async () => {
      const res = await signed(alice, 'GET', `${API}/quotes?state=all`)
      const ids = ((await res.json()) as any).quotes.map((quote: any) => quote.quote_id)
      expect(ids).toEqual(['a-open-1', 'a-done', 'a-open-2'])
    })

    it('pages through more quotes than one response holds, without skipping or repeating any', async () => {
      const carol = createTestSigner()
      // 450 quotes, many sharing a creation second, so the page boundary falls inside a tie.
      for (let i = 0; i < 450; i++) {
        seedQuote({ quoteId: `c-${String(i).padStart(3, '0')}`, pubkey: carol.pubkey, createdAt: 5000 + Math.floor(i / 7) })
      }

      const seen: string[] = []
      const cursors: string[] = []
      let cursor: string | null = null
      let pages = 0
      do {
        const url: string = `${API}/quotes${cursor ? `?cursor=${encodeURIComponent(cursor)}` : ''}`
        const body = await (await signed(carol, 'GET', url)).json() as any
        seen.push(...body.quotes.map((quote: any) => quote.quote_id))
        cursor = body.next_cursor
        if (cursor) cursors.push(cursor)
        pages += 1
      } while (cursor && pages < 10)

      expect(pages).toBe(3)
      expect(cursors.every(value => /^[A-Za-z0-9_-]+$/.test(value))).toBe(true)
      expect(seen).toHaveLength(450)
      expect(new Set(seen).size).toBe(450)
      expect(seen).toEqual([...seen].sort())
    })

    it('still pages when the row at a page boundary has a quote id outside Latin-1', async () => {
      const dave = createTestSigner()
      // Sorts last among 200 rows sharing a creation time, so it becomes the cursor.
      for (let i = 0; i < 199; i++) seedQuote({ quoteId: `d-${String(i).padStart(3, '0')}`, pubkey: dave.pubkey, createdAt: 7000 })
      seedQuote({ quoteId: 'z-✓-日本', pubkey: dave.pubkey, createdAt: 7000 })
      seedQuote({ quoteId: 'paid-after-the-boundary', pubkey: dave.pubkey, createdAt: 7001 })

      const first = await signed(dave, 'GET', `${API}/quotes`)
      expect(first.status).toBe(200)
      const firstBody = await first.json() as any
      expect(firstBody.quotes).toHaveLength(200)
      expect(firstBody.quotes[199].quote_id).toBe('z-✓-日本')

      // Deliberately not URL-encoded: the cursor must survive being pasted into a query as-is.
      const second = await signed(dave, 'GET', `${API}/quotes?cursor=${firstBody.next_cursor}`)
      expect(second.status).toBe(200)
      expect(((await second.json()) as any).quotes.map((quote: any) => quote.quote_id)).toEqual(['paid-after-the-boundary'])
    })

    const b64url = (text: string) => btoa(text).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '')

    it.each([
      ['characters outside the cursor alphabet', 'not a cursor!'],
      ['base64 of text that is not JSON', b64url('not json')],
      ['a JSON object', b64url('{"created_at":1}')],
      ['an array of the wrong length', b64url('[1,"q"]')],
      ['a fractional timestamp', b64url('[1.5,"q","https://mint.example.com"]')],
      ['a timestamp that is a string', b64url('["1","q","https://mint.example.com"]')],
      ['a numeric quote id', b64url('[1,2,"https://mint.example.com"]')],
      ['bytes that are not UTF-8', 'gICA'],
      ['base64 of impossible length', 'A'],
    ])('rejects a cursor with %s', async (_label, cursor) => {
      const res = await signed(alice, 'GET', `${API}/quotes?cursor=${encodeURIComponent(cursor)}`)
      expect(res.status).toBe(400)
    })

    it('accepts a well-formed cursor that points past every row', async () => {
      const cursor = b64url('[9999999999,"zzz","https://mint.example.com"]')
      const res = await signed(alice, 'GET', `${API}/quotes?cursor=${cursor}`)
      expect(res.status).toBe(200)
      expect(((await res.json()) as any).quotes).toEqual([])
    })

    it('marks the caller\'s quotes claimed and leaves everyone else\'s alone', async () => {
      const res = await signed(alice, 'POST', `${API}/quotes/collected`, {
        quotes: [
          { mint_url: MINT, quote_id: 'a-open-1' },
          { mint_url: MINT, quote_id: 'b-open' },
          { mint_url: MINT, quote_id: 'no-such-quote' },
        ],
      })

      expect(res.status).toBe(200)
      expect(await res.json()).toEqual({ ok: true, updated: 1 })
      const rows = Object.fromEntries(quoteRows().map(row => [row.quote_id, row.collected_at]))
      expect(rows['a-open-1']).toEqual(expect.any(Number))
      expect(rows['a-open-2']).toBeNull()
      expect(rows['b-open']).toBeNull()
      // A claimed quote is kept, not deleted, so a mistaken report can be recovered from.
      expect(quoteRows()).toHaveLength(4)
    })

    it('is safe to repeat', async () => {
      const body = { quotes: [{ mint_url: MINT, quote_id: 'a-open-1' }] }
      await signed(alice, 'POST', `${API}/quotes/collected`, body)
      const again = await signed(alice, 'POST', `${API}/quotes/collected`, body)
      expect(await again.json()).toEqual({ ok: true, updated: 0 })
    })

    it('requires a signature that commits to the body', async () => {
      const body = { quotes: [{ mint_url: MINT, quote_id: 'a-open-1' }] }
      const res = await signed(alice, 'POST', `${API}/quotes/collected`, body, { omitPayloadTag: true })
      expect(res.status).toBe(401)
      expect(quoteRows().find(row => row.quote_id === 'a-open-1')?.collected_at).toBeNull()
    })

    it.each([
      ['no list', {}],
      ['an empty list', { quotes: [] }],
      ['an entry without a quote id', { quotes: [{ mint_url: MINT }] }],
      ['more than 200 entries', { quotes: Array.from({ length: 201 }, (_, i) => ({ mint_url: MINT, quote_id: `q${i}` })) }],
    ])('rejects %s', async (_label, body) => {
      expect((await signed(alice, 'POST', `${API}/quotes/collected`, body)).status).toBe(400)
    })

    it('requires a signature to list quotes', async () => {
      expect((await worker.fetch(new Request(`${API}/quotes`), env(), ctx)).status).toBe(401)
    })
  })

  describe('account enforcement status', () => {
    it.each(['suspended', 'banned'] as const)(
      'stops resolving /.well-known/lnurlp/:name and /api/lightning/callback/:name when the account is %s',
      async (status) => {
        seedWallet(alice.pubkey)
        accountStatusAnswers(status)

        const lookup = await get('https://divine.video/.well-known/lnurlp/alice')
        expect(lookup.status).toBe(404)
        expect(lookup.headers.get('Cache-Control')).toBe('no-store')
        expect(await lookup.json()).toEqual({ status: 'ERROR', reason: expect.any(String) })

        const callback = await get(`${API}/callback/alice?amount=21000`)
        expect(callback.status).toBe(404)
        expect(callback.headers.get('Cache-Control')).toBe('no-store')
        expect(await callback.json()).toEqual({ status: 'ERROR', reason: expect.any(String) })
        expect(mintCalls()).toEqual([])
        expect(quoteRows()).toEqual([])
      }
    )

    it('resumes resolving immediately once enforcement is lifted back to active', async () => {
      seedWallet(alice.pubkey)
      accountStatusAnswers('suspended')
      expect((await get('https://divine.video/.well-known/lnurlp/alice')).status).toBe(404)

      accountStatusAnswers('active')
      const lookup = await get('https://divine.video/.well-known/lnurlp/alice')
      expect(lookup.status).toBe(200)
      expect(lookup.headers.get('Cache-Control')).toBe('no-store')
    })

    it.each([
      ['becomes banned while the mint is answering', () => accountStatusAnswers('banned')],
      ['becomes suspended while the mint is answering', () => accountStatusAnswers('suspended')],
      ['cannot be re-verified after the mint answers', () => {
        accountStatusHandler = () => new Response('down', { status: 503 })
      }],
    ])('does not store or return an invoice if the account %s', async (_label, flipStatus) => {
      seedWallet(alice.pubkey)
      mintHandler = () => {
        flipStatus()
        return Response.json(goodQuote())
      }

      const res = await get(`${API}/callback/alice?amount=21000`)

      expect(res.status).toBe(404)
      expect(res.headers.get('Cache-Control')).toBe('no-store')
      const body = await res.json() as any
      expect(body).toEqual({ status: 'ERROR', reason: expect.any(String) })
      expect(body.pr).toBeUndefined()
      expect(statusCalls()).toHaveLength(2)
      expect(mintCalls()).toHaveLength(1)
      expect(quoteRows()).toEqual([])
    })

    it('does not log credentials when ACCOUNT_STATUS_BATCH_URL is malformed', async () => {
      seedWallet(alice.pubkey)
      const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {})
      try {
        const res = await get('https://divine.video/.well-known/lnurlp/alice', {
          ACCOUNT_STATUS_BATCH_URL: 'https://user:secret-cred@relay.divine.video/api/admin/users/status',
        })
        expect(res.status).toBe(404)
        expect(errorSpy).toHaveBeenCalledWith('Account status config error:', 'Invalid ACCOUNT_STATUS_BATCH_URL')
        expect(errorSpy.mock.calls.flat().join(' ')).not.toContain('secret-cred')
        // A malformed setting is logged as itself, not as a missing token.
        expect(errorSpy.mock.calls.filter(call => call[0] === TOKEN_UNSET_LOG)).toEqual([])
      } finally {
        errorSpy.mockRestore()
      }
    })

    it.each([
      ['unset', undefined],
      ['blank', '   '],
    ])('logs why receiving is off when the mint allowlist is set but ACCOUNT_STATUS_BATCH_TOKEN is %s', async (_label, token) => {
      seedWallet(alice.pubkey)
      const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {})
      try {
        const noToken = { ACCOUNT_STATUS_BATCH_TOKEN: token }
        expect((await get('https://divine.video/.well-known/lnurlp/alice', noToken)).status).toBe(404)
        expect((await get(`${API}/callback/alice?amount=21000`, noToken)).status).toBe(404)
        const put = await signed(alice, 'PUT', `${API}/wallet`, { mint_url: MINT, wallet_pubkey: WALLET_KEY }, { e: noToken })
        expect(put.status).toBe(503)
        const wallet = await signed(alice, 'GET', `${API}/wallet`, undefined, { e: noToken })
        expect((await wallet.json() as any).lightning_address).toBeNull()

        const logged = errorSpy.mock.calls.filter(call => call[0] === TOKEN_UNSET_LOG)
        expect(logged).toHaveLength(4)
      } finally {
        errorSpy.mockRestore()
      }
    })

    it('does not log a missing ACCOUNT_STATUS_BATCH_TOKEN when the token is set or the mint allowlist is unset', async () => {
      seedWallet(alice.pubkey)
      const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {})
      try {
        expect((await get('https://divine.video/.well-known/lnurlp/alice')).status).toBe(200)
        const put = await signed(alice, 'PUT', `${API}/wallet`, { mint_url: MINT, wallet_pubkey: WALLET_KEY })
        expect(put.status).toBe(200)
        const wallet = await signed(alice, 'GET', `${API}/wallet`)
        expect((await wallet.json() as any).lightning_address).toBe('alice@divine.video')

        const off = { LIGHTNING_ALLOWED_MINTS: '', ACCOUNT_STATUS_BATCH_TOKEN: undefined }
        expect((await get('https://divine.video/.well-known/lnurlp/alice', off)).status).toBe(404)
        expect((await get(`${API}/callback/alice?amount=21000`, off)).status).toBe(404)
        expect(errorSpy.mock.calls.filter(call => call[0] === TOKEN_UNSET_LOG)).toEqual([])
      } finally {
        errorSpy.mockRestore()
      }
    })

    it.each([
      ['released and deleted during the status lookup', true, () => {
        sqlite.prepare("UPDATE usernames SET status = 'held', pubkey = NULL WHERE username_canonical = 'alice'").run()
        sqlite.prepare('DELETE FROM lightning_wallets WHERE pubkey = ?').run(alice.pubkey)
      }, undefined],
      ['released during initial registration status lookup', false, () => {
        sqlite.prepare("UPDATE usernames SET status = 'pending-release' WHERE username_canonical = 'alice'").run()
      }, undefined],
      ['reassigned to another pubkey during the status lookup', true, () => {
        sqlite.prepare(`UPDATE usernames SET pubkey = '${'b'.repeat(64)}' WHERE username_canonical = 'alice'`).run()
      }, WALLET_KEY],
    ])('refuses PUT /api/lightning/wallet with 409 no_active_username if the username is %s', async (_label, hadWallet, mutateDuringLookup, expectedKey) => {
      if (hadWallet) seedWallet(alice.pubkey, WALLET_KEY)
      accountStatusHandler = (pubkeys) => {
        mutateDuringLookup()
        return new Response(
          JSON.stringify({ statuses: Object.fromEntries(pubkeys.map(p => [p, 'active'])) }),
          { status: 200 }
        )
      }

      const res = await signed(alice, 'PUT', `${API}/wallet`, { mint_url: MINT, wallet_pubkey: OTHER_WALLET_KEY })

      expect(res.status).toBe(409)
      expect(await res.json()).toMatchObject({ ok: false, code: 'no_active_username' })
      const row = sqlite.prepare('SELECT wallet_pubkey FROM lightning_wallets WHERE pubkey = ?').get(alice.pubkey) as any
      expect(row?.wallet_pubkey).toBe(expectedKey)
    })

    it.each([
      ['Funnelcake returns 500', () => new Response('boom', { status: 500 })],
      ['Funnelcake is unreachable', () => Promise.reject(new Error('network error'))],
      ['Funnelcake omits the pubkey', () => new Response(JSON.stringify({ statuses: {} }), { status: 200 })],
      ['Funnelcake returns an unknown status', () => new Response(JSON.stringify({ statuses: { [alice.pubkey]: 'unknown' } }), { status: 200 })],
    ])('fails closed on lookup and callback when %s', async (_label, handler) => {
      seedWallet(alice.pubkey)
      accountStatusHandler = () => handler()

      const lookup = await get('https://divine.video/.well-known/lnurlp/alice')
      expect(lookup.status).toBe(404)
      expect(lookup.headers.get('Cache-Control')).toBe('no-store')

      const callback = await get(`${API}/callback/alice?amount=21000`)
      expect(callback.status).toBe(404)
      expect(callback.headers.get('Cache-Control')).toBe('no-store')
      expect(mintCalls()).toEqual([])
      expect(quoteRows()).toEqual([])
    })

    it.each([
      ['ACCOUNT_STATUS_BATCH_TOKEN is unset', { ACCOUNT_STATUS_BATCH_TOKEN: undefined }],
      ['ACCOUNT_STATUS_BATCH_URL is unset', { ACCOUNT_STATUS_BATCH_URL: undefined }],
      ['ACCOUNT_STATUS_BATCH_URL is not https', { ACCOUNT_STATUS_BATCH_URL: 'http://relay.divine.video/api/admin/users/status' }],
    ])('fails closed without calling Funnelcake when %s', async (_label, overrides) => {
      seedWallet(alice.pubkey)
      expect((await get('https://divine.video/.well-known/lnurlp/alice', overrides as Env)).status).toBe(404)
      expect((await get(`${API}/callback/alice?amount=21000`, overrides as Env)).status).toBe(404)
      const put = await signed(alice, 'PUT', `${API}/wallet`, { mint_url: MINT, wallet_pubkey: WALLET_KEY }, { e: overrides as Env })
      expect(put.status).toBe(503)
      expect(fetchMock).not.toHaveBeenCalled()
    })

    it('does not call Funnelcake for unknown names or accounts without a wallet', async () => {
      expect((await get('https://divine.video/.well-known/lnurlp/nobody')).status).toBe(404)
      expect((await get('https://divine.video/.well-known/lnurlp/alice')).status).toBe(404)
      expect((await get(`${API}/callback/alice?amount=21000`)).status).toBe(404)
      expect(statusCalls()).toEqual([])
    })

    it('returns 404 (not 429) on callback for a restricted account even when quote caps or recipient limits are hit', async () => {
      seedWallet(alice.pubkey)
      const now = Math.floor(Date.now() / 1000)
      for (let i = 0; i < 500; i++) {
        seedQuote({ quoteId: `open-${i}`, pubkey: alice.pubkey, createdAt: now - 7200, expiresAt: now + 600 })
      }
      accountStatusAnswers('banned')
      const recipientLimiter = { limit: vi.fn().mockResolvedValue({ success: false }) }

      const res = await get(`${API}/callback/alice?amount=21000`, {
        LIGHTNING_CALLBACK_RECIPIENT_LIMITER: recipientLimiter,
      })

      expect(res.status).toBe(404)
      expect(recipientLimiter.limit).not.toHaveBeenCalled()
      expect(mintCalls()).toEqual([])
    })

    it('returns 400 on invalid callback amount without calling Funnelcake for a restricted account', async () => {
      seedWallet(alice.pubkey)
      accountStatusAnswers('banned')
      const res = await get(`${API}/callback/alice?amount=21500`)
      expect(res.status).toBe(400)
      expect(fetchMock).not.toHaveBeenCalled()
    })

    it.each(['suspended', 'banned'] as const)(
      'refuses PUT /api/lightning/wallet with 403 account_restricted when the account is %s',
      async (status) => {
        accountStatusAnswers(status)
        const res = await signed(alice, 'PUT', `${API}/wallet`, { mint_url: MINT, wallet_pubkey: WALLET_KEY })
        expect(res.status).toBe(403)
        expect(await res.json()).toMatchObject({ ok: false, code: 'account_restricted' })
        expect(sqlite.prepare('SELECT COUNT(*) AS n FROM lightning_wallets').get()).toEqual({ n: 0 })
      }
    )

    it('leaves an existing wallet registration untouched when a restricted account calls PUT /api/lightning/wallet', async () => {
      seedWallet(alice.pubkey, WALLET_KEY)
      accountStatusAnswers('suspended')
      const res = await signed(alice, 'PUT', `${API}/wallet`, { mint_url: MINT, wallet_pubkey: OTHER_WALLET_KEY })
      expect(res.status).toBe(403)
      expect(await res.json()).toMatchObject({ ok: false, code: 'account_restricted' })
      expect(sqlite.prepare('SELECT wallet_pubkey FROM lightning_wallets WHERE pubkey = ?').get(alice.pubkey))
        .toEqual({ wallet_pubkey: WALLET_KEY })
    })

    it('refuses PUT /api/lightning/wallet with 503 account_status_unavailable when Funnelcake fails', async () => {
      accountStatusHandler = () => new Response('down', { status: 503 })
      const res = await signed(alice, 'PUT', `${API}/wallet`, { mint_url: MINT, wallet_pubkey: WALLET_KEY })
      expect(res.status).toBe(503)
      expect(await res.json()).toMatchObject({ ok: false, code: 'account_status_unavailable' })
      expect(sqlite.prepare('SELECT COUNT(*) AS n FROM lightning_wallets').get()).toEqual({ n: 0 })
    })

    it('checks enforcement status only once on a successful PUT /api/lightning/wallet', async () => {
      const res = await signed(alice, 'PUT', `${API}/wallet`, { mint_url: MINT, wallet_pubkey: WALLET_KEY })
      expect(res.status).toBe(200)
      expect((await res.json() as any).lightning_address).toBe('alice@divine.video')
      expect(statusCalls()).toHaveLength(1)
    })

    it.each([
      ['suspended', () => accountStatusAnswers('suspended'), {}],
      ['banned', () => accountStatusAnswers('banned'), {}],
      ['Funnelcake is down', () => { accountStatusHandler = () => new Response('down', { status: 503 }) }, {}],
      ['status token is unset', () => {}, { ACCOUNT_STATUS_BATCH_TOKEN: undefined }],
      ['mint is no longer allowed', () => {}, { LIGHTNING_ALLOWED_MINTS: 'https://other.example.com' }],
    ])('still returns the registered wallet on GET /api/lightning/wallet with lightning_address: null when %s', async (_label, setup, overrides) => {
      seedWallet(alice.pubkey)
      setup()
      const res = await signed(alice, 'GET', `${API}/wallet`, undefined, { e: overrides as Env })
      expect(res.status).toBe(200)
      expect(await res.json()).toEqual({
        ok: true,
        wallet: { mint_url: MINT, wallet_pubkey: WALLET_KEY, updated_at: 100 },
        lightning_address: null,
      })
    })

    it('keeps DELETE /wallet, GET /quotes, and POST /quotes/collected unrestricted without calling Funnelcake', async () => {
      seedWallet(alice.pubkey)
      seedQuote({ quoteId: 'pending-withdrawal', pubkey: alice.pubkey })
      accountStatusHandler = () => Promise.reject(new Error('should not be called'))

      const listed = await signed(alice, 'GET', `${API}/quotes`, undefined, { e: { ACCOUNT_STATUS_BATCH_TOKEN: undefined } })
      expect(listed.status).toBe(200)
      expect(((await listed.json()) as any).quotes.map((q: any) => q.quote_id)).toEqual(['pending-withdrawal'])

      const collected = await signed(alice, 'POST', `${API}/quotes/collected`, {
        quotes: [{ mint_url: MINT, quote_id: 'pending-withdrawal' }],
      }, { e: { ACCOUNT_STATUS_BATCH_TOKEN: undefined } })
      expect(collected.status).toBe(200)
      expect(await collected.json()).toEqual({ ok: true, updated: 1 })

      const removed = await signed(alice, 'DELETE', `${API}/wallet`, undefined, { e: { ACCOUNT_STATUS_BATCH_TOKEN: undefined } })
      expect(removed.status).toBe(200)
      expect(await removed.json()).toEqual({ ok: true, removed: true })

      expect(statusCalls()).toEqual([])
    })
  })

  describe('accounts marked as minors', () => {
    const SYNC_TOKEN = 'verified-minor-sync-token'

    /** Record only the mark, leaving any registration in place, as no route does on its own. */
    function markOnly(pubkey: string) {
      sqlite.prepare('INSERT INTO verified_minors (pubkey, marked_at) VALUES (?, 1)').run(pubkey)
    }

    function syncMark(method: 'PUT' | 'DELETE', pubkey: string) {
      return worker.fetch(new Request(`https://names.divine.video/api/internal/users/${pubkey}/verified-minor`, {
        method, headers: { Authorization: `Bearer ${SYNC_TOKEN}` },
      }), env({ VERIFIED_MINOR_SYNC_TOKEN: SYNC_TOKEN }), ctx)
    }

    const walletCount = () => sqlite.prepare('SELECT COUNT(*) AS n FROM lightning_wallets').get()

    it('neither resolves the address nor issues an invoice, even while a registration is still stored', async () => {
      seedWallet(alice.pubkey)
      markOnly(alice.pubkey)

      const lookup = await get('https://divine.video/.well-known/lnurlp/alice')
      expect(lookup.status).toBe(404)
      expect(lookup.headers.get('Cache-Control')).toBe('no-store')
      expect(await lookup.json()).toEqual({ status: 'ERROR', reason: 'This address cannot receive payments.' })

      const callback = await get(`${API}/callback/alice?amount=21000`)
      expect(callback.status).toBe(404)
      expect(await callback.json()).toEqual({ status: 'ERROR', reason: 'This address cannot receive payments.' })

      expect(statusCalls()).toEqual([])
      expect(mintCalls()).toEqual([])
      expect(quoteRows()).toEqual([])
    })

    it('refuses a lookup when the mark lands while Funnelcake is answering', async () => {
      seedWallet(alice.pubkey)
      accountStatusHandler = async (pubkeys) => {
        expect((await syncMark('PUT', alice.pubkey)).status).toBe(200)
        return Response.json({ statuses: Object.fromEntries(pubkeys.map(pubkey => [pubkey, 'active'])) })
      }

      const res = await get('https://divine.video/.well-known/lnurlp/alice')

      expect(res.status).toBe(404)
      expect(res.headers.get('Cache-Control')).toBe('no-store')
    })

    it('does not store or return an invoice if the mark lands while the mint is answering', async () => {
      seedWallet(alice.pubkey)
      mintHandler = () => {
        markOnly(alice.pubkey)
        return Response.json(goodQuote())
      }

      const res = await get(`${API}/callback/alice?amount=21000`)

      expect(res.status).toBe(404)
      expect(await res.json()).toEqual({ status: 'ERROR', reason: 'This address cannot receive payments.' })
      expect(mintCalls()).toHaveLength(1)
      expect(quoteRows()).toEqual([])
    })

    it('refuses registration as for a restricted account, without asking Funnelcake, and stores nothing', async () => {
      markOnly(alice.pubkey)

      const res = await signed(alice, 'PUT', `${API}/wallet`, { mint_url: MINT, wallet_pubkey: WALLET_KEY })

      expect(res.status).toBe(403)
      expect(await res.json()).toEqual({
        ok: false,
        error: 'Account is not eligible to receive Lightning payments',
        code: 'account_restricted',
      })
      expect(walletCount()).toEqual({ n: 0 })
      expect(statusCalls()).toEqual([])
    })

    it('refuses a registration whose write lands after the account was marked', async () => {
      // The mark arrives while Funnelcake is answering: after the route's first
      // look at the mark, before its write.
      accountStatusHandler = async (pubkeys) => {
        expect((await syncMark('PUT', alice.pubkey)).status).toBe(200)
        return Response.json({ statuses: Object.fromEntries(pubkeys.map(pubkey => [pubkey, 'active'])) })
      }

      const res = await signed(alice, 'PUT', `${API}/wallet`, { mint_url: MINT, wallet_pubkey: WALLET_KEY })

      expect(res.status).toBe(403)
      expect(await res.json()).toMatchObject({ ok: false, code: 'account_restricted' })
      expect(walletCount()).toEqual({ n: 0 })
    })

    it('refuses a registration when the mark lands just after its write', async () => {
      // The write succeeds, then the mark arrives and removes it before the
      // route replies, so the reply must not report a registration.
      const marksAfterWrite = {
        prepare(sql: string) {
          const statement = db.prepare(sql)
          if (!sql.includes('INSERT INTO lightning_wallets')) return statement
          return {
            bind: (...params: unknown[]) => ({
              first: async () => {
                const row = await statement.bind(...params).first()
                const mark = await syncMark('PUT', alice.pubkey)
                expect(await mark.json()).toMatchObject({ ok: true, registration_removed: true })
                return row
              },
            }),
          }
        },
        batch: (statements: D1PreparedStatement[]) => db.batch(statements),
      }

      const res = await signed(alice, 'PUT', `${API}/wallet`, { mint_url: MINT, wallet_pubkey: WALLET_KEY }, {
        e: { DB: marksAfterWrite },
      })

      expect(res.status).toBe(403)
      expect(await res.json()).toMatchObject({ ok: false, code: 'account_restricted' })
      expect(walletCount()).toEqual({ n: 0 })
    })

    it('reports no address on GET /api/lightning/wallet, without asking Funnelcake', async () => {
      seedWallet(alice.pubkey)
      markOnly(alice.pubkey)

      const res = await signed(alice, 'GET', `${API}/wallet`)

      expect(res.status).toBe(200)
      expect(await res.json()).toEqual({
        ok: true,
        wallet: { mint_url: MINT, wallet_pubkey: WALLET_KEY, updated_at: 100 },
        lightning_address: null,
      })
      expect(statusCalls()).toEqual([])
    })

    it('keeps DELETE /wallet, GET /quotes and POST /quotes/collected open, so no payment is stranded', async () => {
      seedWallet(alice.pubkey)
      seedQuote({ quoteId: 'paid-before-the-mark', pubkey: alice.pubkey })
      markOnly(alice.pubkey)

      const listed = await signed(alice, 'GET', `${API}/quotes`)
      expect(listed.status).toBe(200)
      expect(((await listed.json()) as any).quotes.map((q: any) => q.quote_id)).toEqual(['paid-before-the-mark'])

      const collected = await signed(alice, 'POST', `${API}/quotes/collected`, {
        quotes: [{ mint_url: MINT, quote_id: 'paid-before-the-mark' }],
      })
      expect(collected.status).toBe(200)
      expect(await collected.json()).toEqual({ ok: true, updated: 1 })

      const removed = await signed(alice, 'DELETE', `${API}/wallet`)
      expect(removed.status).toBe(200)
      expect(await removed.json()).toEqual({ ok: true, removed: true })
    })

    it('stops the address when marked, and lets the account register again once the mark is lifted', async () => {
      seedWallet(alice.pubkey)
      expect((await get('https://divine.video/.well-known/lnurlp/alice')).status).toBe(200)

      expect((await syncMark('PUT', alice.pubkey)).status).toBe(200)
      expect((await get('https://divine.video/.well-known/lnurlp/alice')).status).toBe(404)
      const refused = await signed(alice, 'PUT', `${API}/wallet`, { mint_url: MINT, wallet_pubkey: WALLET_KEY })
      expect(refused.status).toBe(403)

      expect((await syncMark('DELETE', alice.pubkey)).status).toBe(200)
      // Lifting the mark does not restore the removed registration.
      expect((await get('https://divine.video/.well-known/lnurlp/alice')).status).toBe(404)
      const registered = await signed(alice, 'PUT', `${API}/wallet`, { mint_url: MINT, wallet_pubkey: WALLET_KEY })
      expect(registered.status).toBe(200)
      expect((await registered.json() as any).lightning_address).toBe('alice@divine.video')
      expect((await get('https://divine.video/.well-known/lnurlp/alice')).status).toBe(200)
    })

    it('leaves other accounts unaffected', async () => {
      const bob = createTestSigner()
      seedUsername(sqlite, { name: 'bob', pubkey: bob.pubkey })
      seedWallet(bob.pubkey)
      markOnly(alice.pubkey)

      expect((await get('https://divine.video/.well-known/lnurlp/bob')).status).toBe(200)
      const registered = await signed(bob, 'PUT', `${API}/wallet`, { mint_url: MINT, wallet_pubkey: OTHER_WALLET_KEY })
      expect(registered.status).toBe(200)
    })

    it('keeps receiving working for everyone before migration 0020 has run', async () => {
      const errors = vi.spyOn(console, 'error').mockImplementation(() => {})
      sqlite.close()
      sqlite = createSqlite()
      applyMigrations(sqlite, { stopBefore: '0020' })
      db = asD1(sqlite)
      seedUsername(sqlite, { name: 'alice', pubkey: alice.pubkey })

      const registered = await signed(alice, 'PUT', `${API}/wallet`, { mint_url: MINT, wallet_pubkey: WALLET_KEY })
      expect(registered.status).toBe(200)
      expect((await registered.json() as any).lightning_address).toBe('alice@divine.video')
      expect((await get('https://divine.video/.well-known/lnurlp/alice')).status).toBe(200)
      mintAnswers(goodQuote())
      const invoice = await get(`${API}/callback/alice?amount=21000`)
      expect(invoice.status).toBe(200)
      expect(await invoice.json()).toEqual({ pr: INVOICE, routes: [] })
      expect(errors).toHaveBeenCalledWith('verified_minors table is missing; apply migration 0020')
      errors.mockRestore()
    })
  })

  // TODO(#78): delete this block with the legacy endpoint.
  describe('legacy account deletion (POST /api/username/release)', () => {
    const RELEASE = 'https://names.divine.video/api/username/release'

    function lightningRowsFor(pubkey: string) {
      return {
        wallets: (sqlite.prepare('SELECT COUNT(*) AS n FROM lightning_wallets WHERE pubkey = ?').get(pubkey) as any).n,
        quotes: (sqlite.prepare('SELECT COUNT(*) AS n FROM lightning_mint_quotes WHERE pubkey = ?').get(pubkey) as any).n,
      }
    }

    function statusOf(name: string) {
      return (sqlite.prepare('SELECT status FROM usernames WHERE username_canonical = ?').get(name) as any).status
    }

    it('removes the account\'s registration and claimed quotes, keeps its unclaimed ones, and touches nobody else\'s', async () => {
      const bob = createTestSigner()
      seedUsername(sqlite, { name: 'bob', pubkey: bob.pubkey })
      seedWallet(alice.pubkey)
      seedWallet(bob.pubkey)
      seedQuote({ quoteId: 'unclaimed', pubkey: alice.pubkey })
      seedQuote({ quoteId: 'claimed', pubkey: alice.pubkey, collectedAt: 2000 })
      seedQuote({ quoteId: 'bobs', pubkey: bob.pubkey })

      const res = await signed(alice, 'POST', RELEASE, { name: 'alice' })

      expect(res.status).toBe(200)
      expect(await res.json()).toMatchObject({ released: true, status: 'burned' })
      expect(statusOf('alice')).toBe('burned')
      expect(lightningRowsFor(alice.pubkey)).toEqual({ wallets: 0, quotes: 1 })
      expect(quoteRows().filter(row => row.pubkey === alice.pubkey).map(row => row.quote_id)).toEqual(['unclaimed'])
      expect(lightningRowsFor(bob.pubkey)).toEqual({ wallets: 1, quotes: 1 })

      // The deleted account's key can still find the payment that may be waiting.
      const listed = await signed(alice, 'GET', `${API}/quotes`)
      expect(((await listed.json()) as any).quotes.map((quote: any) => quote.quote_id)).toEqual(['unclaimed'])
    })

    it('leaves the name active when Lightning data cannot be removed, so a retry removes both', async () => {
      seedWallet(alice.pubkey)
      seedQuote({ quoteId: 'unclaimed', pubkey: alice.pubkey })
      sqlite.exec('ALTER TABLE lightning_mint_quotes RENAME TO lightning_mint_quotes_away')

      const failed = await signed(alice, 'POST', RELEASE, { name: 'alice' })

      expect(failed.status).toBe(500)
      expect(statusOf('alice')).toBe('active')

      sqlite.exec('ALTER TABLE lightning_mint_quotes_away RENAME TO lightning_mint_quotes')
      const retried = await signed(alice, 'POST', RELEASE, { name: 'alice' })

      expect(retried.status).toBe(200)
      expect(statusOf('alice')).toBe('burned')
      expect(lightningRowsFor(alice.pubkey)).toEqual({ wallets: 0, quotes: 1 })
    })

    it('leaves Lightning data alone when the caller names a username it does not own', async () => {
      seedWallet(alice.pubkey)
      seedQuote({ quoteId: 'unclaimed', pubkey: alice.pubkey })

      const res = await signed(alice, 'POST', RELEASE, { name: 'someone-else' })

      expect(res.status).toBe(403)
      expect(lightningRowsFor(alice.pubkey)).toEqual({ wallets: 1, quotes: 1 })
    })
  })

  it('answers a browser preflight for the signed endpoints', async () => {
    const res = await worker.fetch(new Request(`${API}/wallet`, {
      method: 'OPTIONS',
      headers: {
        Origin: 'https://divine.video',
        'Access-Control-Request-Method': 'PUT',
        'Access-Control-Request-Headers': 'authorization,content-type',
      },
    }), env(), ctx)
    expect(res.status).toBe(204)
    expect(res.headers.get('Access-Control-Allow-Origin')).toBe('*')
    expect(res.headers.get('Access-Control-Allow-Methods')).toContain('PUT')
  })
})
