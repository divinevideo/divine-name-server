// ABOUTME: Lightning addresses (name@divine.video) that pay into the recipient's own Cashu wallet.
// ABOUTME: Public: GET /.well-known/lnurlp/:name, GET /api/lightning/callback/:name. NIP-98: /api/lightning/wallet, /api/lightning/quotes.

import { Hono, type Context } from 'hono'
import { cors } from 'hono/cors'
import { verifyNip98Event } from '../middleware/nip98'
import { getUsernameByPubkey } from '../db/queries'
import {
  countMintQuotesSince,
  countPayableOpenMintQuotes,
  deleteLightningWallet,
  findUniqueLightningUsername,
  getLightningWallet,
  insertMintQuoteForActiveRegistration,
  listMintQuotes,
  markMintQuotesCollected,
  upsertLightningWalletForActiveUsername,
  type LightningMintQuote,
  type LightningWallet,
  type MintQuoteCursor,
  type MintQuoteRef,
} from '../db/lightning'
import { isVerifiedMinor } from '../db/verified-minors'
import {
  AccountStatusConfigError,
  checkAccountEnforcementStatus,
  parseAccountStatusConfig,
  type AccountStatusConfig,
} from '../utils/account-status'
import {
  LightningConfigError,
  MintRequestError,
  normalizeMintUrl,
  parseAllowedMints,
  parseWalletPubkey,
  requestLockedMintQuote,
} from '../utils/lightning'
import { canonicalizeUsernameOrNull } from '../utils/validation'

export type LightningBindings = {
  DB: D1Database
  // Comma-separated mints this deployment will request invoices from. Unset or
  // empty turns the whole feature off: lookups 404 and registration is refused.
  LIGHTNING_ALLOWED_MINTS?: string
  // Domain after the @ in an address. The lookup document is served on this
  // domain's /.well-known/lnurlp/ path.
  LIGHTNING_ADDRESS_DOMAIN?: string
  // Origin that reaches this Worker's /api routes, used for the callback URL.
  // Defaults to the origin the lookup request arrived on. That is right when
  // whatever forwards the lookup here sends this Worker's own host name; set
  // it explicitly otherwise.
  LIGHTNING_CALLBACK_BASE_URL?: string
  // Largest single payment accepted, in sats.
  LIGHTNING_MAX_SENDABLE_SATS?: string
  // Funnelcake read-only batch account-status endpoint and bearer token.
  // Both are required alongside LIGHTNING_ALLOWED_MINTS so suspended, banned,
  // or age-review-closed accounts never resolve or register Lightning addresses.
  ACCOUNT_STATUS_BATCH_URL?: string
  ACCOUNT_STATUS_BATCH_TOKEN?: string
  // Rate limits on the invoice callback, per client address and per client
  // address for one recipient. Optional: without them only the per-recipient
  // limits below apply.
  LIGHTNING_CALLBACK_IP_LIMITER?: RateLimiter
  LIGHTNING_CALLBACK_RECIPIENT_LIMITER?: RateLimiter
}

/** The part of Cloudflare's rate limiting binding this code uses. */
type RateLimiter = { limit(options: { key: string }): Promise<{ success: boolean }> }

type Ctx = Context<{ Bindings: LightningBindings }>

const DEFAULT_ADDRESS_DOMAIN = 'divine.video'
const DEFAULT_MAX_SENDABLE_SATS = 100_000
const MIN_SENDABLE_SATS = 1
const COMMENT_MAX_LENGTH = 140
// Invoices one recipient can be issued in a rolling hour, across all callers.
// Each one is a request to a third-party mint made on an anonymous caller's
// behalf. Set above what a single client address is allowed for one recipient
// (see wrangler.toml), so one address cannot use up a recipient's allowance.
const MAX_QUOTES_PER_HOUR = 400
// Unclaimed, still-payable quotes one recipient can have at once.
const MAX_PAYABLE_OPEN_QUOTES = 500
// Longest username the claim rules allow; bounds the lookup of names they would reject.
const MAX_NAME_LENGTH = 63
const QUOTE_LIST_LIMIT = 200
const COLLECT_BATCH_LIMIT = 200

const PUBLIC_HEADERS = { 'Access-Control-Allow-Origin': '*' }

/** LNURL's error shape (LUD-06). Wallets show `reason` to the payer. */
function lnurlError(c: Ctx, status: 400 | 404 | 429 | 502, reason: string) {
  return c.json({ status: 'ERROR', reason }, status, { ...PUBLIC_HEADERS, 'Cache-Control': 'no-store' })
}

/** Allowed mints, or an empty list when the variable is unset or unusable. */
function allowedMints(c: Ctx): string[] {
  try {
    return parseAllowedMints(c.env.LIGHTNING_ALLOWED_MINTS)
  } catch (error) {
    // Fail closed: a typo in the allowlist disables the feature rather than widening it.
    if (error instanceof LightningConfigError) console.error('Lightning config error:', error.message)
    return []
  }
}

/** Account enforcement status config, or null when unset or unusable. */
function accountStatusConfig(c: Ctx, mints: string[]): AccountStatusConfig | null {
  try {
    const config = parseAccountStatusConfig(c.env.ACCOUNT_STATUS_BATCH_URL, c.env.ACCOUNT_STATUS_BATCH_TOKEN)
    // The URL is checked in, so once the allowlist is set the token is the only
    // switch still keeping receiving off. Say so instead of answering 404 silently.
    if (!config && mints.length > 0) console.error('Lightning addresses are off: ACCOUNT_STATUS_BATCH_TOKEN is unset or blank')
    return config
  } catch (error) {
    // Fail closed: a bad status-endpoint configuration disables receiving rather than skipping enforcement.
    if (error instanceof AccountStatusConfigError) console.error('Account status config error:', error.message)
    return null
  }
}

function addressDomain(c: Ctx): string {
  return (c.env.LIGHTNING_ADDRESS_DOMAIN || DEFAULT_ADDRESS_DOMAIN).toLowerCase()
}

function maxSendableSats(c: Ctx): number {
  const configured = Number(c.env.LIGHTNING_MAX_SENDABLE_SATS)
  return Number.isSafeInteger(configured) && configured >= MIN_SENDABLE_SATS ? configured : DEFAULT_MAX_SENDABLE_SATS
}

function callbackBase(c: Ctx): string {
  const configured = c.env.LIGHTNING_CALLBACK_BASE_URL?.trim().replace(/\/+$/, '')
  return configured || new URL(c.req.url).origin
}

type Recipient = { handle: string; usernameId: number; pubkey: string; wallet: LightningWallet }

/**
 * The one active account an address name refers to, or null when there is none
 * or more than one.
 *
 * Names are stored canonical, but imported older rows can hold characters
 * today's claim rules reject (underscores, dots) or a Unicode name that was
 * never converted to punycode. So a name is matched both in canonical form and
 * as given, against active accounts only. If that matches more than one, the
 * spelling is ambiguous and resolves to neither: a payment must not land in a
 * wallet the payer did not mean. Rows that are not active accounts (a
 * reservation, a released name) cannot make a name ambiguous.
 */
async function findUsernameForAddress(db: D1Database, rawName: string) {
  if (!rawName || rawName.length > MAX_NAME_LENGTH) return null
  return findUniqueLightningUsername(db, rawName, canonicalizeUsernameOrNull(rawName))
}

/** True unless the limiter says this key is over its limit. A limiter that fails does not block payments. */
async function withinRateLimit(limiter: RateLimiter | undefined, key: string): Promise<boolean> {
  if (!limiter) return true
  try {
    return (await limiter.limit({ key })).success
  } catch (error) {
    console.error('Lightning rate limiter failed:', error)
    return true
  }
}

/**
 * Whether the account may receive a payment now: not marked as a minor, and
 * active in Funnelcake. The mark is read first, from this service's own
 * database, so a marked account costs no Funnelcake call. Check again after
 * the network request in case the mark arrived while it was in flight.
 */
async function accountMayReceive(c: Ctx, statusConfig: AccountStatusConfig, pubkey: string): Promise<boolean> {
  if (await isVerifiedMinor(c.env.DB, pubkey)) return false
  if ((await checkAccountEnforcementStatus(statusConfig, pubkey)) !== 'active') return false
  return !(await isVerifiedMinor(c.env.DB, pubkey))
}

/**
 * The account behind an address and the wallet it registered, or null when the
 * address cannot take a payment right now. Every such case gets the same
 * response, so its body does not tell an unknown name from one without a wallet
 * or one whose account is suspended, banned or marked as a minor. Its timing
 * can: only a name with a wallet on an allowed mint waits for the
 * account-status call, so that 404 takes a round trip longer than the 404 for
 * an unknown name. Marking removes the registration, so a marked account
 * normally answers as one without a wallet.
 */
async function resolveRecipient(
  c: Ctx,
  rawName: string,
  mints: string[],
  statusConfig: AccountStatusConfig | null
): Promise<Recipient | null> {
  if (mints.length === 0 || !statusConfig) return null

  const username = await findUsernameForAddress(c.env.DB, rawName)
  if (!username || username.status !== 'active' || !username.pubkey) return null

  // Registrations are keyed by the lowercase key NIP-98 verifies; older username
  // rows are not guaranteed to store theirs in lowercase.
  const pubkey = username.pubkey.toLowerCase()
  const wallet = await getLightningWallet(c.env.DB, pubkey)
  if (!wallet || !mints.includes(wallet.mint_url)) return null

  if (!(await accountMayReceive(c, statusConfig, pubkey))) return null

  return { handle: username.username_canonical || username.name, usernameId: username.id, pubkey, wallet }
}

async function lightningAddressFor(
  c: Ctx,
  pubkey: string,
  wallet: LightningWallet,
  options: { accountActive?: boolean; mints?: string[]; statusConfig?: AccountStatusConfig | null } = {}
): Promise<string | null> {
  const mints = options.mints ?? allowedMints(c)
  if (!mints.includes(wallet.mint_url)) return null

  const statusConfig = options.statusConfig !== undefined ? options.statusConfig : accountStatusConfig(c, mints)
  if (!statusConfig) return null

  const username = await getUsernameByPubkey(c.env.DB, pubkey)
  if (!username || username.status !== 'active') return null
  // Report an address only if paying it would reach this same account.
  const handle = username.username_canonical || username.name
  const resolved = await findUsernameForAddress(c.env.DB, handle)
  if (!resolved || resolved.id !== username.id) return null

  if (!options.accountActive && !(await accountMayReceive(c, statusConfig, pubkey))) return null

  return `${handle}@${addressDomain(c)}`
}

function accountRestricted(c: Ctx) {
  return c.json({
    ok: false,
    error: 'Account is not eligible to receive Lightning payments',
    code: 'account_restricted',
  }, 403)
}

function walletResponse(wallet: LightningWallet) {
  return { mint_url: wallet.mint_url, wallet_pubkey: wallet.wallet_pubkey, updated_at: wallet.updated_at }
}

function quoteResponse(quote: LightningMintQuote) {
  return {
    mint_url: quote.mint_url,
    quote_id: quote.quote_id,
    wallet_pubkey: quote.wallet_pubkey,
    amount_sats: quote.amount_sats,
    comment: quote.comment,
    created_at: quote.created_at,
    expires_at: quote.expires_at,
    collected_at: quote.collected_at,
  }
}

// A hosted (Keycast) signer stamps the event before a remote signing call that
// can take tens of seconds, so the default 60 s window rejects requests the
// account did make. The username routes allow 300 s for the same reason.
const NIP98_MAX_AGE_SECONDS = 300
// DELETE has no body for the signature to commit to, so a captured header
// could be replayed as it stands. It keeps the short window.
const NIP98_UNBOUND_WRITE_MAX_AGE_SECONDS = 60

/** Run a NIP-98-authenticated handler, turning an auth failure into a 401. */
async function authenticated(
  c: Ctx,
  options: { body?: string; requirePayload?: boolean; maxAgeSeconds?: number },
  handler: (pubkey: string) => Promise<Response>
): Promise<Response> {
  let pubkey: string
  try {
    pubkey = (await verifyNip98Event(
      c.req.raw.headers,
      c.req.method,
      new URL(c.req.url).toString(),
      options.body,
      options.maxAgeSeconds ?? NIP98_MAX_AGE_SECONDS,
      { requirePayload: options.requirePayload }
    )).toLowerCase()
  } catch (error) {
    if (error instanceof Error && error.name === 'Nip98Error') {
      return c.json({ ok: false, error: error.message }, 401)
    }
    throw error
  }
  return handler(pubkey)
}

/**
 * Opaque page marker for the quote list: where the previous page ended.
 * URL-safe base64 of UTF-8, so it survives a query string unescaped and cannot
 * fail on a stored id that is not Latin-1.
 */
function encodeCursor(quote: LightningMintQuote): string {
  const bytes = new TextEncoder().encode(JSON.stringify([quote.created_at, quote.quote_id, quote.mint_url]))
  let binary = ''
  for (const byte of bytes) binary += String.fromCharCode(byte)
  return btoa(binary).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '')
}

function decodeCursor(value: string): MintQuoteCursor | null {
  try {
    if (!/^[A-Za-z0-9_-]+$/.test(value)) return null
    const binary = atob(value.replace(/-/g, '+').replace(/_/g, '/'))
    const bytes = Uint8Array.from(binary, char => char.charCodeAt(0))
    const parsed: unknown = JSON.parse(new TextDecoder('utf-8', { fatal: true, ignoreBOM: false }).decode(bytes))
    if (!Array.isArray(parsed) || parsed.length !== 3) return null
    const [createdAt, quoteId, mintUrl] = parsed
    if (!Number.isSafeInteger(createdAt) || typeof quoteId !== 'string' || typeof mintUrl !== 'string') return null
    return { createdAt, quoteId, mintUrl }
  } catch {
    return null
  }
}

function parseJsonObject(text: string): Record<string, unknown> | null {
  try {
    const value = JSON.parse(text)
    return value && typeof value === 'object' && !Array.isArray(value) ? value : null
  } catch {
    return null
  }
}

// ---------------------------------------------------------------------------
// Public lookup: GET /.well-known/lnurlp/:name (LUD-16)
// ---------------------------------------------------------------------------

export const lightningWellKnown = new Hono<{ Bindings: LightningBindings }>()

lightningWellKnown.get('/.well-known/lnurlp/:name', async (c) => {
  try {
    const mints = allowedMints(c)
    const recipient = await resolveRecipient(c, c.req.param('name'), mints, accountStatusConfig(c, mints))
    if (!recipient) return lnurlError(c, 404, 'This address cannot receive payments.')

    const identifier = `${recipient.handle}@${addressDomain(c)}`
    return c.json({
      tag: 'payRequest',
      callback: `${callbackBase(c)}/api/lightning/callback/${encodeURIComponent(recipient.handle)}`,
      minSendable: MIN_SENDABLE_SATS * 1000,
      maxSendable: maxSendableSats(c) * 1000,
      metadata: JSON.stringify([
        ['text/plain', `Sats for ${recipient.handle} on Divine`],
        ['text/identifier', identifier],
      ]),
      commentAllowed: COMMENT_MAX_LENGTH,
    }, 200, { ...PUBLIC_HEADERS, 'Cache-Control': 'no-store' })
  } catch (error) {
    console.error('Lightning address lookup error:', error)
    return c.json({ status: 'ERROR', reason: 'Internal server error' }, 500, { ...PUBLIC_HEADERS, 'Cache-Control': 'no-store' })
  }
})

// ---------------------------------------------------------------------------
// /api/lightning
// ---------------------------------------------------------------------------

export const lightningApi = new Hono<{ Bindings: LightningBindings }>()

lightningApi.use('*', cors({
  origin: '*',
  allowMethods: ['GET', 'PUT', 'POST', 'DELETE', 'OPTIONS'],
  allowHeaders: ['Authorization', 'Content-Type'],
  maxAge: 86400,
}))

// Public: the payer's wallet asks for an invoice (LUD-06 step 5).
lightningApi.get('/callback/:name', async (c) => {
  try {
    const mints = allowedMints(c)
    const statusConfig = accountStatusConfig(c, mints)
    if (mints.length === 0 || !statusConfig) {
      return lnurlError(c, 404, 'This address cannot receive payments.')
    }

    const amountParam = c.req.query('amount') ?? ''
    if (!/^\d{1,15}$/.test(amountParam)) return lnurlError(c, 400, 'amount is required, in millisatoshis.')
    const amountMsat = Number(amountParam)
    // A mint issues whole sats, so an invoice for anything finer cannot be matched to ecash.
    if (amountMsat % 1000 !== 0) return lnurlError(c, 400, 'amount must be a whole number of sats.')
    const amountSats = amountMsat / 1000
    if (amountSats < MIN_SENDABLE_SATS || amountSats > maxSendableSats(c)) {
      return lnurlError(c, 400, 'amount is outside the accepted range.')
    }

    const comment = c.req.query('comment') ?? ''
    if ([...comment].length > COMMENT_MAX_LENGTH) return lnurlError(c, 400, 'comment is too long.')

    // Check the per-client overall limit before DB and enforcement lookups so a
    // flooding client cannot amplify traffic against D1, Funnelcake, or mints.
    const client = c.req.header('CF-Connecting-IP') || 'unknown'
    if (!(await withinRateLimit(c.env.LIGHTNING_CALLBACK_IP_LIMITER, client))) {
      return lnurlError(c, 429, 'Too many invoices requested. Try again in a minute.')
    }

    const recipient = await resolveRecipient(c, c.req.param('name'), mints, statusConfig)
    if (!recipient) return lnurlError(c, 404, 'This address cannot receive payments.')

    // Per client address for this recipient, then the per-recipient limits
    // that hold whatever the caller's address.
    if (!(await withinRateLimit(c.env.LIGHTNING_CALLBACK_RECIPIENT_LIMITER, `${recipient.pubkey}:${client}`))) {
      return lnurlError(c, 429, 'Too many invoices requested. Try again in a minute.')
    }

    const now = Math.floor(Date.now() / 1000)
    if (
      await countMintQuotesSince(c.env.DB, recipient.pubkey, now - 3600) >= MAX_QUOTES_PER_HOUR ||
      await countPayableOpenMintQuotes(c.env.DB, recipient.pubkey, now) >= MAX_PAYABLE_OPEN_QUOTES
    ) {
      return lnurlError(c, 429, 'Too many invoices requested for this address. Try again later.')
    }

    let quote
    try {
      quote = await requestLockedMintQuote(recipient.wallet.mint_url, recipient.wallet.wallet_pubkey, amountSats)
    } catch (error) {
      if (!(error instanceof MintRequestError)) throw error
      console.error('Lightning mint quote failed:', error.message)
      return lnurlError(c, 502, 'Could not create an invoice right now. Try again shortly.')
    }

    // Recheck eligibility after the mint answers so a restriction or mark
    // taking effect while the mint was responding fails closed before storing
    // or returning the invoice.
    if (!(await accountMayReceive(c, statusConfig, recipient.pubkey))) {
      return lnurlError(c, 404, 'This address cannot receive payments.')
    }

    // Record before returning: an invoice the payer can pay but nobody can
    // find again would strand the payment at the mint.
    try {
      const stored = await insertMintQuoteForActiveRegistration(c.env.DB, {
        mintUrl: recipient.wallet.mint_url,
        quoteId: quote.quoteId,
        pubkey: recipient.pubkey,
        usernameId: recipient.usernameId,
        walletPubkey: recipient.wallet.wallet_pubkey,
        amountSats,
        comment: comment || null,
        expiresAt: quote.expiresAt,
      }, now)
      if (!stored) return lnurlError(c, 404, 'This address cannot receive payments.')
    } catch (error) {
      console.error('Lightning quote could not be recorded:', error)
      return lnurlError(c, 502, 'Could not create an invoice right now. Try again shortly.')
    }

    return c.json({ pr: quote.invoice, routes: [] }, 200, { ...PUBLIC_HEADERS, 'Cache-Control': 'no-store' })
  } catch (error) {
    console.error('Lightning callback error:', error)
    return c.json({ status: 'ERROR', reason: 'Internal server error' }, 500, { ...PUBLIC_HEADERS, 'Cache-Control': 'no-store' })
  }
})

// NIP-98: read back the caller's registration, so a client can tell whether the
// registered key is still the wallet key it holds.
lightningApi.get('/wallet', (c) => authenticated(c, {}, async (pubkey) => {
  const wallet = await getLightningWallet(c.env.DB, pubkey)
  if (!wallet) return c.json({ ok: false, error: 'No wallet registered' }, 404)
  return c.json({ ok: true, wallet: walletResponse(wallet), lightning_address: await lightningAddressFor(c, pubkey, wallet) })
}))

// NIP-98: register or replace the mint and wallet key behind the caller's address.
lightningApi.put('/wallet', async (c) => {
  const body = await c.req.text()
  return authenticated(c, { body, requirePayload: true }, async (pubkey) => {
    const mints = allowedMints(c)
    const statusConfig = accountStatusConfig(c, mints)
    if (mints.length === 0 || !statusConfig) {
      return c.json({ ok: false, error: 'Lightning addresses are not enabled' }, 503)
    }

    const input = parseJsonObject(body)
    if (!input) return c.json({ ok: false, error: 'A JSON object body is required' }, 400)

    const mintUrl = normalizeMintUrl(input.mint_url)
    if (!mintUrl || !mints.includes(mintUrl)) {
      return c.json({ ok: false, error: 'mint_url must be one of the supported mints', code: 'mint_not_allowed' }, 400)
    }
    const walletPubkey = parseWalletPubkey(input.wallet_pubkey, pubkey)
    if (!walletPubkey) {
      return c.json({
        ok: false,
        error: 'wallet_pubkey must be a valid secp256k1 public key that is not the account key',
        code: 'invalid_wallet_pubkey',
      }, 400)
    }

    // No username, no address: a registration could never resolve, and nothing
    // would ever remove it, because account deletion starts from a username.
    const username = await getUsernameByPubkey(c.env.DB, pubkey)
    if (!username || username.status !== 'active') {
      return c.json({ ok: false, error: 'Claim a username before registering a wallet', code: 'no_active_username' }, 409)
    }

    // A mark is answered as a restriction is, so the reply adds nothing a
    // client has to learn to handle.
    if (await isVerifiedMinor(c.env.DB, pubkey)) return accountRestricted(c)

    const status = await checkAccountEnforcementStatus(statusConfig, pubkey)
    if (status === 'suspended' || status === 'banned') return accountRestricted(c)
    if (status !== 'active') {
      return c.json({
        ok: false,
        error: 'Could not verify account status right now. Try again shortly.',
        code: 'account_status_unavailable',
      }, 503)
    }

    const wallet = await upsertLightningWalletForActiveUsername(
      c.env.DB,
      { pubkey, usernameId: username.id, mintUrl, walletPubkey },
      Math.floor(Date.now() / 1000)
    )
    // Migration 0020 prevents the write itself if a mark arrived while the
    // account status was being checked. Distinguish that from a released name.
    if (!wallet) {
      if (await isVerifiedMinor(c.env.DB, pubkey)) return accountRestricted(c)
      return c.json({ ok: false, error: 'Claim a username before registering a wallet', code: 'no_active_username' }, 409)
    }
    const address = await lightningAddressFor(c, pubkey, wallet, { accountActive: true, mints, statusConfig })
    // A mark after a successful write atomically removes the registration.
    if (await isVerifiedMinor(c.env.DB, pubkey)) return accountRestricted(c)
    return c.json({
      ok: true,
      wallet: walletResponse(wallet),
      lightning_address: address,
    })
  })
})

// NIP-98: stop the caller's address resolving. Quotes already issued stay listed.
lightningApi.delete('/wallet', (c) => authenticated(c, { maxAgeSeconds: NIP98_UNBOUND_WRITE_MAX_AGE_SECONDS }, async (pubkey) => {
  const removed = await deleteLightningWallet(c.env.DB, pubkey)
  return c.json({ ok: true, removed })
}))

// NIP-98: quotes issued for the caller that its wallet has not yet claimed.
// Paged, so a run of unpaid invoices cannot hide a paid one behind the first page.
lightningApi.get('/quotes', (c) => authenticated(c, {}, async (pubkey) => {
  const cursorParam = c.req.query('cursor')
  const after = cursorParam ? decodeCursor(cursorParam) : undefined
  if (after === null) return c.json({ ok: false, error: 'cursor is not valid' }, 400)

  const quotes = await listMintQuotes(c.env.DB, pubkey, {
    includeCollected: c.req.query('state') === 'all',
    limit: QUOTE_LIST_LIMIT,
    after,
  })
  return c.json({
    ok: true,
    quotes: quotes.map(quoteResponse),
    next_cursor: quotes.length === QUOTE_LIST_LIMIT ? encodeCursor(quotes[quotes.length - 1]) : null,
  })
}))

// NIP-98: the caller's wallet reports quotes it has claimed, or found unpaid and expired.
lightningApi.post('/quotes/collected', async (c) => {
  const body = await c.req.text()
  return authenticated(c, { body, requirePayload: true }, async (pubkey) => {
    const input = parseJsonObject(body)
    const list = input?.quotes
    if (!Array.isArray(list) || list.length === 0 || list.length > COLLECT_BATCH_LIMIT) {
      return c.json({ ok: false, error: `quotes must list between 1 and ${COLLECT_BATCH_LIMIT} entries` }, 400)
    }

    const refs: MintQuoteRef[] = []
    for (const entry of list) {
      const mintUrl = normalizeMintUrl((entry as { mint_url?: unknown } | null)?.mint_url)
      const quoteId = (entry as { quote_id?: unknown } | null)?.quote_id
      if (!mintUrl || typeof quoteId !== 'string' || !quoteId) {
        return c.json({ ok: false, error: 'Each entry needs a mint_url and a quote_id' }, 400)
      }
      refs.push({ mintUrl, quoteId })
    }

    const updated = await markMintQuotesCollected(c.env.DB, pubkey, refs, Math.floor(Date.now() / 1000))
    return c.json({ ok: true, updated })
  })
})

lightningApi.onError((error, c) => {
  console.error('Lightning API error:', error)
  return c.json({ ok: false, error: 'Internal server error' }, 500)
})
