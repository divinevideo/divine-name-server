// ABOUTME: Username API endpoints for claiming, checking, looking up, and reserving usernames
// ABOUTME: Public endpoints: GET /check/:name, GET /lookup/:name, GET /by-pubkey/:pubkey, POST /reserve, GET /confirm
// ABOUTME: Authenticated: POST /claim, POST /release (NIP-98 auth - works for both custodial and non-custodial users)

import { Hono, type Context } from 'hono'
import { cors } from 'hono/cors'
import { verifyNip98Event } from '../middleware/nip98'
import { validateUsername, canonicalizeUsernameOrNull, validateRelays, UsernameValidationError, RelayValidationError } from '../utils/validation'
import {
  getUsernameByName,
  getUsernameByPubkey,
  claimUsername,
  revokeUsernameByPubkey,
  countRecentReservationsByEmail,
  createReservation,
  getReservationByToken,
  confirmReservation,
  findSpentProofs,
  storeSpentProofs,
  enqueueFastlySyncTask,
  getLatestReleaseAttemptByPubkey,
  getReleaseAttemptById,
  prepareReleaseAttempt,
  rollbackReleaseAttempt,
} from '../db/queries'
import { removeLightningDataForDeletedAccount } from '../db/lightning'
import { syncAndVerifyUsername, deleteUsernameFromFastly, parseRelayHints } from '../utils/fastly-sync'
import { sendReservationConfirmationEmail } from '../utils/email'
import {
  parseCashuToken,
  validateMintAllowlist,
  sumProofAmounts,
  getProofSecrets,
  hashCashuToken,
  CashuValidationError
} from '../utils/cashu'
import { getRegistrationPrice } from '../utils/pricing'
import { reconcileUsernameFastly } from '../utils/username-fastly-reconcile'
import { resolveUsernameBlock, type BlockEnv } from '../utils/name-block'

type Bindings = {
  DB: D1Database
  FASTLY_API_TOKEN?: string
  FASTLY_STORE_ID?: string
  SENDGRID_API_KEY?: string
  ALLOWED_MINTS?: string
  NAME_PRICE_JSON?: string
  INVITE_FAUCET_URL?: string
} & BlockEnv

const username = new Hono<{ Bindings: Bindings }>()

// CORS for browser clients (e.g. the Flutter web app at app.divine.video).
// Without an OPTIONS/preflight response, the browser blocks the cross-origin
// POST /claim (Authorization + JSON body is a preflighted request), surfacing
// as "Failed to claim username" on web while native works. See #4199.
// `hono/cors` uses headers.set(), so the manual ACAO:* on some GET responses
// is not duplicated.
username.use('*', cors({
  origin: '*',
  allowMethods: ['GET', 'POST', 'OPTIONS'],
  allowHeaders: ['Authorization', 'Content-Type'],
  maxAge: 86400,
}))

// Public endpoint: check username availability (no auth required)
// Used by Flutter app and web clients before attempting to claim
username.get('/check/:name', async (c) => {
  try {
    const name = c.req.param('name')

    // Validate username format
    let usernameData: { display: string; canonical: string }
    try {
      usernameData = validateUsername(name)
    } catch (error) {
      if (error instanceof UsernameValidationError) {
        return c.json({
          ok: true,
          available: false,
          name,
          code: 'invalid_format',
          reason: error.message
        }, 200, { 'Access-Control-Allow-Origin': '*' })
      }
      throw error
    }

    // Check if already exists
    const existing = await getUsernameByName(c.env.DB, usernameData.canonical)

    // Check if reserved word. A name someone is actively holding is taken, not
    // reserved: nip05.ts keeps resolving it either way, and answering 'reserved'
    // here would also withhold the owning pubkey clients use to tell "taken by
    // me" from "taken by someone else".
    const heldByOwner = existing?.status === 'active' && !!existing.pubkey
    if (!heldByOwner) {
      // Availability and reservation share the versioned verdict cache and
      // the database's global judgment-call budget, not a per-IP allowance.
      const block = await resolveUsernameBlock(c.env.DB, usernameData.canonical, c.env)
      if (block.kind === 'reserved') {
        return c.json({
          ok: true,
          available: false,
          name: usernameData.display,
          canonical: usernameData.canonical,
          code: 'reserved',
          reason: 'Username is reserved'
        }, 200, { 'Access-Control-Allow-Origin': '*' })
      }
      if (block.kind === 'unavailable') {
        return c.json({
          ok: true,
          available: false,
          name: usernameData.display,
          canonical: usernameData.canonical,
          code: 'unavailable',
          reason: 'Username cannot be checked right now'
        }, 200, { 'Access-Control-Allow-Origin': '*' })
      }
    }

    if (existing) {
      // Expired pending-confirmation reservations are treated as available
      const now = Math.floor(Date.now() / 1000)
      if (existing.status === 'pending-confirmation' && existing.reservation_expires_at && existing.reservation_expires_at < now) {
        return c.json({
          ok: true,
          available: true,
          name: usernameData.display,
          canonical: usernameData.canonical
        }, 200, { 'Access-Control-Allow-Origin': '*' })
      }

      if (existing.status === 'pending-release' || existing.status === 'held') {
        return c.json({
          ok: true,
          available: false,
          name: usernameData.display,
          canonical: usernameData.canonical,
          code: 'taken',
          reason: 'Username is already taken'
        }, 200, { 'Access-Control-Allow-Origin': '*' })
      }

      const codeMap: Record<string, string> = {
        active: 'taken',
        reserved: 'reserved',
        burned: 'burned',
        'pending-confirmation': 'pending_confirmation',
      }

      const reason = existing.status === 'active'
        ? 'Username is already taken'
        : existing.status === 'reserved'
        ? 'Username is reserved'
        : existing.status === 'burned'
        ? 'Username is permanently unavailable'
        : existing.status === 'pending-confirmation'
        ? 'Username is pending email confirmation'
        : 'Username is unavailable'

      return c.json({
        ok: true,
        available: existing.status === 'revoked', // Revoked usernames can be recycled
        name: usernameData.display,
        canonical: usernameData.canonical,
        status: existing.status,
        code: existing.status === 'revoked' ? undefined : codeMap[existing.status] || 'unavailable',
        reason: existing.status === 'revoked' ? undefined : reason,
        // Include owning pubkey for active names so clients can distinguish
        // "taken by me" (admin-assigned) from "taken by someone else".
        // Pubkeys are already public via NIP-05 resolution.
        ...(existing.status === 'active' && existing.pubkey ? { pubkey: existing.pubkey.toLowerCase() } : {})
      }, 200, { 'Access-Control-Allow-Origin': '*' })
    }

    // Username is available
    return c.json({
      ok: true,
      available: true,
      name: usernameData.display,
      canonical: usernameData.canonical
    }, 200, { 'Access-Control-Allow-Origin': '*' })

  } catch (error) {
    console.error('Check error:', error)
    return c.json({ ok: false, error: 'Internal server error' }, 500)
  }
})

// Public endpoint: look up active edge-routing metadata for a username (no auth required)
// Tries the canonical form, then the name as given, then a dotless alias for dotted names.
username.get('/lookup/:name', async (c) => {
  try {
    const rawName = c.req.param('name').trim()
    const notFound = () => c.json({ ok: false, error: 'Not found' }, 404, { 'Cache-Control': 'no-store' })
    // IDNA maps these separators to dots. Reject them before single-label conversion.
    if (!rawName || rawName.length > 253 || /[\s\x00-\x1f\x7f\u3002\uff0e\uff61]/.test(rawName)) {
      return notFound()
    }

    // Claim rules describe new names, not every stored row: older rules and
    // imports allowed names such as 'ab--cd' or 'cool_dude'. Try the canonical
    // form first, then the name as given, as /.well-known/webfinger does.
    const canonical = canonicalizeUsernameOrNull(rawName)
    let existing = canonical ? await getUsernameByName(c.env.DB, canonical) : null
    if (!existing && canonical !== rawName) {
      existing = await getUsernameByName(c.env.DB, rawName)
    }

    // Even a non-active exact match takes precedence over a dotless alias. Only
    // well-formed dotted names get one: imports also stored names such as
    // 'first..last' or a name cut off at a dot, which match exactly or not at all.
    if (!existing && rawName.includes('.') && /^[a-zA-Z0-9_-]+(?:\.[a-zA-Z0-9_-]+)*$/.test(rawName)) {
      existing = await getUsernameByName(c.env.DB, rawName.toLowerCase().replace(/\./g, ''))
    }

    if (!existing || existing.status !== 'active' || !existing.pubkey) return notFound()

    // Only expose ATProto DID when state is 'ready' (matches /.well-known/atproto-did);
    // never leak pending, failed, or disabled provisioning state/DIDs.
    const atprotoReady = existing.atproto_state === 'ready' && Boolean(existing.atproto_did)

    return c.json(
      {
        // The matched row's handle, as webfinger.ts builds it, not the requested spelling.
        username_canonical: existing.username_canonical || existing.name,
        pubkey: existing.pubkey.toLowerCase(),
        relays: parseRelayHints(existing.relays),
        status: 'active',
        atproto_did: atprotoReady ? existing.atproto_did : null,
        atproto_state: atprotoReady ? 'ready' : null,
      },
      200,
      {
        'Cache-Control': 'public, max-age=60',
      }
    )
  } catch (error) {
    console.error('Lookup error:', error)
    return c.json({ ok: false, error: 'Internal server error' }, 500, { 'Cache-Control': 'no-store' })
  }
})

// Public endpoint: get username details by pubkey (no auth required)
// Useful for checking if a pubkey already has a username
username.get('/by-pubkey/:pubkey', async (c) => {
  try {
    const pubkey = c.req.param('pubkey')

    // Basic hex validation
    if (!/^[0-9a-f]{64}$/i.test(pubkey)) {
      return c.json({
        ok: false,
        error: 'Invalid pubkey format (expected 64 hex characters)'
      }, 400, { 'Access-Control-Allow-Origin': '*' })
    }

    const existing = await getUsernameByPubkey(c.env.DB, pubkey.toLowerCase())

    if (!existing) {
      return c.json({
        ok: true,
        found: false
      }, 200, { 'Access-Control-Allow-Origin': '*' })
    }

    return c.json({
      ok: true,
      found: true,
      name: existing.username_display || existing.name,
      canonical: existing.username_canonical || existing.name?.toLowerCase(),
      pubkey: existing.pubkey,
      profile_url: `https://${existing.username_canonical || existing.name?.toLowerCase()}.divine.video/`,
      nip05: {
        main_domain: `${existing.username_canonical || existing.name?.toLowerCase()}@divine.video`,
        underscore_subdomain: `_@${existing.username_canonical || existing.name?.toLowerCase()}.divine.video`,
        host_style: `@${existing.username_canonical || existing.name?.toLowerCase()}.divine.video`
      }
    }, 200, { 'Access-Control-Allow-Origin': '*' })

  } catch (error) {
    console.error('By-pubkey error:', error)
    return c.json({ ok: false, error: 'Internal server error' }, 500)
  }
})

// Public endpoint: reserve a username with email confirmation (no Nostr auth required)
// Requires either a Cashu payment token or a valid invite code to prevent bot spam
// Rate limited to 5 reservations per email per hour
username.post('/reserve', async (c) => {
  try {
    const body = await c.req.json() as {
      name?: string
      email?: string
      cashu_token?: string
      invite_code?: string
    }
    const { name, email, cashu_token, invite_code } = body

    if (!name || typeof name !== 'string') {
      return c.json({ ok: false, error: 'name is required' }, 400, { 'Access-Control-Allow-Origin': '*' })
    }
    if (!email || typeof email !== 'string') {
      return c.json({ ok: false, error: 'email is required' }, 400, { 'Access-Control-Allow-Origin': '*' })
    }

    // Basic email format validation
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
      return c.json({ ok: false, error: 'Invalid email address' }, 400, { 'Access-Control-Allow-Origin': '*' })
    }

    // Validate username format
    let usernameData: { display: string; canonical: string }
    try {
      usernameData = validateUsername(name)
    } catch (error) {
      if (error instanceof UsernameValidationError) {
        return c.json({ ok: false, error: error.message }, 400, { 'Access-Control-Allow-Origin': '*' })
      }
      throw error
    }

    const { display: nameDisplay, canonical: nameCanonical } = usernameData

    // Check if name is already taken
    const existing = await getUsernameByName(c.env.DB, nameCanonical)
    if (existing) {
      const now = Math.floor(Date.now() / 1000)
      const isExpiredPending = existing.status === 'pending-confirmation'
        && existing.reservation_expires_at !== null
        && existing.reservation_expires_at < now

      if (!isExpiredPending) {
        if (existing.status === 'active') {
          return c.json({ ok: false, error: 'Username is already taken' }, 409, { 'Access-Control-Allow-Origin': '*' })
        }
        if (existing.status === 'reserved') {
          return c.json({ ok: false, error: 'Username is already reserved' }, 409, { 'Access-Control-Allow-Origin': '*' })
        }
        if (existing.status === 'burned') {
          return c.json({ ok: false, error: 'Username is permanently unavailable' }, 403, { 'Access-Control-Allow-Origin': '*' })
        }
        if (existing.status === 'pending-confirmation') {
          return c.json({ ok: false, error: 'Username is pending email confirmation' }, 409, { 'Access-Control-Allow-Origin': '*' })
        }
        if (existing.status !== 'revoked') {
          return c.json({ ok: false, error: 'Username is unavailable' }, 409, { 'Access-Control-Allow-Origin': '*' })
        }
      }
      // Expired pending-confirmation or revoked: allow re-reservation
    }

    // Rate limit: max 5 reservations per email per hour
    const oneHourAgo = Math.floor(Date.now() / 1000) - 3600
    const recentCount = await countRecentReservationsByEmail(c.env.DB, email, oneHourAgo)
    if (recentCount >= 5) {
      return c.json({ ok: false, error: 'Too many reservation attempts. Please try again later.' }, 429, { 'Access-Control-Allow-Origin': '*' })
    }

    // Require payment or invite code
    if (!cashu_token && !invite_code) {
      return c.json({ ok: false, error: 'Payment or invite code required' }, 403, { 'Access-Control-Allow-Origin': '*' })
    }

    // Invite redemption is one-way. Screen invite requests without judgment
    // before consuming the code; only a validated Cashu payment can spend a
    // paid judgment call from this public endpoint.
    let reservedBlock: Awaited<ReturnType<typeof resolveUsernameBlock>> | null = null
    if (invite_code) {
      reservedBlock = await resolveUsernameBlock(c.env.DB, nameCanonical, c.env, undefined, false)
      if (reservedBlock.kind === 'reserved') {
        return c.json({ ok: false, error: 'Username is reserved' }, 403, { 'Access-Control-Allow-Origin': '*' })
      }
      if (reservedBlock.kind === 'unavailable') {
        return c.json({ ok: false, error: 'Username cannot be checked right now', code: 'unavailable' }, 503, { 'Access-Control-Allow-Origin': '*' })
      }
    }

    let cashuProofData: Array<{ secret: string; amount: number }> | null = null
    let cashuTokenHash: string | null = null

    if (cashu_token) {
      // Parse and validate Cashu token format
      let parsed
      try {
        parsed = parseCashuToken(cashu_token)
      } catch (err) {
        if (err instanceof CashuValidationError) {
          return c.json({ ok: false, error: err.message }, 400, { 'Access-Control-Allow-Origin': '*' })
        }
        throw err
      }

      // Validate mint is in the allowlist
      const allowedMints = (c.env.ALLOWED_MINTS || '')
        .split(',')
        .map(m => m.trim())
        .filter(Boolean)
      try {
        validateMintAllowlist(parsed.tokens, allowedMints)
      } catch (err) {
        if (err instanceof CashuValidationError) {
          return c.json({ ok: false, error: err.message }, 403, { 'Access-Control-Allow-Origin': '*' })
        }
        throw err
      }

      // Validate total amount meets tiered price based on name length/premium status
      const totalAmount = sumProofAmounts(parsed.tokens)
      const minPrice = getRegistrationPrice(nameCanonical, c.env.NAME_PRICE_JSON)
      if (totalAmount < minPrice) {
        return c.json({
          ok: false,
          error: `Insufficient payment: ${totalAmount} sats provided, ${minPrice} sats required`
        }, 402, { 'Access-Control-Allow-Origin': '*' })
      }

      // Check for replayed proofs
      const secrets = getProofSecrets(parsed.tokens)
      const spentSecrets = await findSpentProofs(c.env.DB, secrets)
      if (spentSecrets.length > 0) {
        return c.json({ ok: false, error: 'Cashu proof has already been used' }, 409, { 'Access-Control-Allow-Origin': '*' })
      }

      cashuTokenHash = await hashCashuToken(cashu_token)
      cashuProofData = parsed.tokens.flatMap(t =>
        t.proofs.map(p => ({ secret: p.secret, amount: p.amount }))
      )

    } else if (invite_code) {
      if (!c.env.INVITE_FAUCET_URL) {
        return c.json({ ok: false, error: 'Invite code redemption not configured' }, 500, { 'Access-Control-Allow-Origin': '*' })
      }

      // Redeem invite code via the faucet service
      const faucetRes = await fetch(`${c.env.INVITE_FAUCET_URL}/api/invite/redeem`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ code: invite_code })
      })

      if (!faucetRes.ok) {
        return c.json({ ok: false, error: 'Invalid invite code' }, 403, { 'Access-Control-Allow-Origin': '*' })
      }
    }

    if (cashu_token) {
      reservedBlock = await resolveUsernameBlock(c.env.DB, nameCanonical, c.env)
      if (reservedBlock.kind === 'reserved') {
        return c.json({ ok: false, error: 'Username is reserved' }, 403, { 'Access-Control-Allow-Origin': '*' })
      }
      if (reservedBlock.kind === 'unavailable') {
        return c.json({ ok: false, error: 'Username cannot be checked right now', code: 'unavailable' }, 503, { 'Access-Control-Allow-Origin': '*' })
      }
    }

    // Consume validated proofs only after the block check succeeds.
    if (cashuProofData && cashuTokenHash) {
      const committed = await storeSpentProofs(c.env.DB, cashuProofData, cashuTokenHash, nameCanonical)
      if (!committed) {
        return c.json({ ok: false, error: 'Cashu proof has already been used' }, 409, { 'Access-Control-Allow-Origin': '*' })
      }
    }

    // Generate confirmation token and set expiry (48 hours)
    const token = crypto.randomUUID()
    const expiresAt = Math.floor(Date.now() / 1000) + (48 * 60 * 60)

    // Persist reservation
    await createReservation(c.env.DB, nameDisplay, nameCanonical, email, token, expiresAt)

    // Send confirmation email (if API key configured)
    if (c.env.SENDGRID_API_KEY) {
      const confirmationUrl = `https://names.divine.video/confirm?token=${token}`
      c.executionCtx.waitUntil(
        sendReservationConfirmationEmail(c.env.SENDGRID_API_KEY, email, nameDisplay, confirmationUrl)
          .catch(err => console.error('Failed to send confirmation email:', err))
      )
    } else {
      console.warn('SENDGRID_API_KEY not set - skipping confirmation email')
    }

    return c.json({
      ok: true,
      message: 'Reservation created. Check your email to confirm.',
      name: nameDisplay,
      canonical: nameCanonical
    }, 200, { 'Access-Control-Allow-Origin': '*' })

  } catch (error) {
    console.error('Reserve error:', error)
    return c.json({ ok: false, error: 'Internal server error' }, 500, { 'Access-Control-Allow-Origin': '*' })
  }
})

// Public endpoint: confirm a username reservation via email token
// Linked from the confirmation email sent by /reserve
username.get('/confirm', async (c) => {
  try {
    const token = c.req.query('token')

    if (!token) {
      return c.json({ ok: false, error: 'token is required' }, 400, { 'Access-Control-Allow-Origin': '*' })
    }

    const reservation = await getReservationByToken(c.env.DB, token)

    if (!reservation) {
      return c.json({ ok: false, error: 'Invalid or expired confirmation token' }, 404, { 'Access-Control-Allow-Origin': '*' })
    }

    if (reservation.confirmed_at !== null) {
      return c.json({ ok: false, error: 'This token has already been used' }, 409, { 'Access-Control-Allow-Origin': '*' })
    }

    const now = Math.floor(Date.now() / 1000)
    if (reservation.expires_at < now) {
      return c.json({ ok: false, error: 'Confirmation token has expired' }, 410, { 'Access-Control-Allow-Origin': '*' })
    }

    // Subscription expires 1 year from confirmation
    const subscriptionExpiresAt = now + (365 * 24 * 60 * 60)

    await confirmReservation(c.env.DB, token, reservation.username_canonical, subscriptionExpiresAt)

    return c.json({
      ok: true,
      message: 'Username reserved successfully.',
      canonical: reservation.username_canonical,
      subscription_expires_at: subscriptionExpiresAt
    }, 200, { 'Access-Control-Allow-Origin': '*' })

  } catch (error) {
    console.error('Confirm error:', error)
    return c.json({ ok: false, error: 'Internal server error' }, 500, { 'Access-Control-Allow-Origin': '*' })
  }
})

// Keycast remote-signer RPC + clock skew: mobile stamps created_at before
// sign_event, which can take tens of seconds. The default 60s NIP-98 window
// then 401s with "Event timestamp too old or in future" after a successful
// availability check. /release already used 300s for this; /claim is the
// same signer path. Replay is still bound to method, URL, and payload hash.
const KEYCAST_NIP98_MAX_AGE_SECONDS = 300
const RELEASE_ATTEMPT_ID_PATTERN = /^[A-Za-z0-9._~-]{16,128}$/

async function authenticateReleaseRequest(c: Context<{ Bindings: Bindings }>, bodyText: string): Promise<string> {
  return (await verifyNip98Event(
    c.req.raw.headers,
    c.req.method,
    new URL(c.req.url).toString(),
    bodyText,
    KEYCAST_NIP98_MAX_AGE_SECONDS
  )).toLowerCase()
}

function parseReleaseAttemptBody(bodyText: string): { name: string; attemptId: string } | null {
  let body: unknown
  try {
    body = JSON.parse(bodyText)
  } catch {
    return null
  }
  if (typeof body !== 'object' || body === null) return null
  const { name, attempt_id } = body as { name?: unknown; attempt_id?: unknown }
  if (typeof name !== 'string' || name.trim().length === 0) return null
  if (typeof attempt_id !== 'string' || !RELEASE_ATTEMPT_ID_PATTERN.test(attempt_id)) return null
  return { name, attemptId: attempt_id }
}

username.post('/claim', async (c) => {
  try {
    // Read raw body text first (needed for NIP-98 payload verification)
    const bodyText = await c.req.text()

    // Verify NIP-98 authentication with payload.
    // Normalize the pubkey to lowercase so the owner comparison below, the
    // by-pubkey lookup, and storage stay case-consistent — otherwise a
    // same-owner re-claim with a differently-cased pubkey could 409. See #4199.
    const url = new URL(c.req.url)
    const pubkey = (await verifyNip98Event(
      c.req.raw.headers,
      'POST',
      url.toString(),
      bodyText,
      KEYCAST_NIP98_MAX_AGE_SECONDS
    )).toLowerCase()

    // Parse request body
    const body = JSON.parse(bodyText) as { name: string; relays?: string[] }
    const { name, relays = null } = body

    // Validate username format and get canonical version
    let usernameData: { display: string; canonical: string }
    try {
      usernameData = validateUsername(name)
    } catch (error) {
      if (error instanceof UsernameValidationError) {
        return c.json({ ok: false, error: error.message }, 400)
      }
      throw error
    }

    const { display: nameDisplay, canonical: nameCanonical } = usernameData

    // Validate relays if provided
    if (relays !== null) {
      try {
        validateRelays(relays)
      } catch (error) {
        if (error instanceof RelayValidationError) {
          return c.json({ ok: false, error: error.message }, 400)
        }
        throw error
      }
    }

    // Check if name exists (using canonical for lookup)
    const existing = await getUsernameByName(c.env.DB, nameCanonical)

    // Check if name is reserved (check canonical). Reserving a name stops new
    // people taking it; it does not take it off whoever already holds one.
    // Re-claiming your own name is the only path that writes relays, so a 403
    // here would freeze the owner's NIP-05 record on hints they can never
    // update. The allowance ends when they let the name go — a revoked row
    // falls through to the 403 like anyone else.
    const ownedByClaimant = existing?.status === 'active' && existing.pubkey?.toLowerCase() === pubkey
    if (!ownedByClaimant) {
      const claimBlock = await resolveUsernameBlock(c.env.DB, nameCanonical, c.env)
      if (claimBlock.kind === 'reserved') {
        return c.json({ ok: false, error: 'Username is reserved' }, 403)
      }
      if (claimBlock.kind === 'unavailable') {
        return c.json({ ok: false, error: 'Username cannot be checked right now', code: 'unavailable' }, 503)
      }
    }

    const releaseAttempt = await getLatestReleaseAttemptByPubkey(c.env.DB, pubkey)
    if (releaseAttempt?.state === 'pending') {
      return c.json({ ok: false, error: 'Username release is pending', code: 'release_pending' }, 409)
    }

    if (existing) {
      if (existing.status === 'active' && existing.pubkey?.toLowerCase() !== pubkey) {
        return c.json({ ok: false, error: 'That username is already taken' }, 409)
      }
      if (existing.status === 'reserved') {
        return c.json({ ok: false, error: 'Username is reserved' }, 403)
      }
      if (existing.status === 'burned') {
        return c.json({ ok: false, error: 'Username is permanently unavailable' }, 403)
      }
      if (existing.status === 'pending-confirmation') {
        return c.json({ ok: false, error: 'Username is pending email confirmation' }, 409)
      }
      if (existing.status !== 'revoked' && !(existing.status === 'active' && existing.pubkey?.toLowerCase() === pubkey)) {
        return c.json({ ok: false, error: 'Username is unavailable' }, 409)
      }
    }

    // Check if pubkey already has an active username
    const currentUsername = await getUsernameByPubkey(c.env.DB, pubkey)
    if (currentUsername) {
      const currentCanonical = currentUsername.username_canonical || currentUsername.name?.toLowerCase()
      if (currentCanonical && currentCanonical !== nameCanonical) {
        // User is claiming a new username, old one will be auto-revoked in D1.
        // Also delete the old entry from Fastly KV so it stops resolving.
        c.executionCtx.waitUntil(
          deleteUsernameFromFastly(c.env, currentCanonical).then(async (result) => {
            if (!result.success) {
              await enqueueFastlySyncTask(c.env.DB, {
                username: currentCanonical,
                action: 'delete',
              })
            }
          })
        )
      }
    }

    // Claim the username
    await claimUsername(c.env.DB, nameDisplay, nameCanonical, pubkey, relays)

    // Sync to Fastly KV with read-back verification (async, don't block response)
    c.executionCtx.waitUntil(
      syncAndVerifyUsername(c.env, nameCanonical, {
        pubkey,
        relays: relays || [],
        status: 'active',
        atproto_did: null,
        atproto_state: null,
      }).then(async (result) => {
        if (!result.success || !result.verified) {
          await enqueueFastlySyncTask(c.env.DB, {
            username: nameCanonical,
            action: 'sync',
            data: {
              pubkey,
              relays: relays || [],
              status: 'active',
              atproto_did: null,
              atproto_state: null,
            },
          })
        }
      })
    )

    // Return success response (use display name for URLs)
    return c.json({
      ok: true,
      name: nameDisplay,
      pubkey,
      profile_url: `https://${nameCanonical}.divine.video/`,
      nip05: {
        main_domain: `${nameCanonical}@divine.video`,
        underscore_subdomain: `_@${nameCanonical}.divine.video`,
        host_style: `@${nameCanonical}.divine.video`
      }
    })

  } catch (error) {
    if (error instanceof Error && error.name === 'Nip98Error') {
      return c.json({ ok: false, error: error.message }, 401)
    }
    if (error instanceof Error && error.message === 'USERNAME_NOT_CLAIMABLE') {
      return c.json({ ok: false, error: 'Username is unavailable' }, 409)
    }
    console.error('Claim error:', error)
    return c.json({ ok: false, error: 'Internal server error' }, 500)
  }
})

username.post('/release/prepare', async (c) => {
  try {
    const bodyText = await c.req.text()
    const pubkey = await authenticateReleaseRequest(c, bodyText)
    const body = parseReleaseAttemptBody(bodyText)
    if (!body) return c.json({ ok: false, error: 'name and a valid attempt_id are required' }, 400)

    const requested = body.name.trim().toLowerCase()
    const owned = await getUsernameByPubkey(c.env.DB, pubkey)
    let latest = null
    if (!owned) {
      latest = await getLatestReleaseAttemptByPubkey(c.env.DB, pubkey)
      if (latest?.state === 'pending' && latest.attempt_id !== body.attemptId) {
        return c.json({ ok: false, error: 'A different release attempt is already pending', code: 'attempt_conflict' }, 409)
      }
    }
    const canonical = (owned?.username_canonical || owned?.name || latest?.username_canonical || requested).toLowerCase()
    const display = (owned?.username_display || owned?.name || '').toLowerCase()
    if (requested !== canonical && (!owned || requested !== display)) {
      return c.json({ ok: false, error: 'You do not own that username' }, 403)
    }

    const now = Math.floor(Date.now() / 1000)
    const result = await prepareReleaseAttempt(c.env.DB, pubkey, canonical, body.attemptId, now + 72 * 60 * 60, now)
    if (result.outcome === 'conflict') {
      return c.json({ ok: false, error: 'Release attempt conflicts with existing state', code: 'attempt_conflict' }, 409)
    }
    if (result.outcome === 'not_found') {
      return c.json({ ok: false, error: 'No eligible active username found', code: 'not_eligible' }, 409)
    }
    await reconcileUsernameFastly(c.env, canonical)
    return c.json({
      ok: true,
      attempt_id: result.attempt.attempt_id,
      name: result.username.username_display || result.username.name,
      state: result.attempt.state,
      expires_at: result.attempt.expires_at,
    })
  } catch (error) {
    if (error instanceof Error && error.name === 'Nip98Error') return c.json({ ok: false, error: error.message }, 401)
    console.error('Prepare release error:', error)
    return c.json({ ok: false, error: 'Internal server error' }, 500)
  }
})

username.get('/release/attempt', async (c) => {
  try {
    const pubkey = await authenticateReleaseRequest(c, '')
    const attempt = await getLatestReleaseAttemptByPubkey(c.env.DB, pubkey)
    if (!attempt) return c.json({ ok: true, found: false })
    return c.json({
      ok: true,
      found: true,
      attempt_id: attempt.attempt_id,
      name: attempt.username_canonical,
      state: attempt.state,
      created_at: attempt.created_at,
      expires_at: attempt.expires_at,
    })
  } catch (error) {
    if (error instanceof Error && error.name === 'Nip98Error') return c.json({ ok: false, error: error.message }, 401)
    console.error('Release attempt lookup error:', error)
    return c.json({ ok: false, error: 'Internal server error' }, 500)
  }
})

username.post('/release/rollback', async (c) => {
  try {
    const bodyText = await c.req.text()
    const pubkey = await authenticateReleaseRequest(c, bodyText)
    const body = parseReleaseAttemptBody(bodyText)
    if (!body) return c.json({ ok: false, error: 'name and a valid attempt_id are required' }, 400)
    const requested = body.name.trim().toLowerCase()
    const attempt = await getReleaseAttemptById(c.env.DB, body.attemptId)
    const canonical = attempt?.username_canonical || requested
    if (attempt && attempt.pubkey.toLowerCase() === pubkey && requested !== canonical) {
      const stored = await getUsernameByName(c.env.DB, canonical)
      const display = (stored?.username_display || stored?.name || '').toLowerCase()
      if (requested !== display) return c.json({ ok: false, error: 'Release attempt conflicts with existing state', code: 'attempt_conflict' }, 409)
    }
    const result = await rollbackReleaseAttempt(c.env.DB, pubkey, canonical, body.attemptId)
    if (result.outcome === 'not_found') return c.json({ ok: false, error: 'Release attempt not found' }, 404)
    if (result.outcome === 'conflict') {
      const code = result.attempt?.state === 'finalized' ? 'already_finalized' : 'attempt_conflict'
      return c.json({ ok: false, error: 'Release attempt cannot be rolled back', code }, 409)
    }
    await reconcileUsernameFastly(c.env, canonical)
    return c.json({ ok: true, attempt_id: result.attempt.attempt_id, name: canonical, state: result.attempt.state })
  } catch (error) {
    if (error instanceof Error && error.name === 'Nip98Error') return c.json({ ok: false, error: error.message }, 401)
    console.error('Rollback release error:', error)
    return c.json({ ok: false, error: 'Internal server error' }, 500)
  }
})

// TODO(#78): Remove this immediate-burn compatibility endpoint after clients
// migrate to the recoverable release lifecycle above.
username.post('/release', async (c) => {
  try {
    // Read raw body text first (needed for NIP-98 payload verification)
    const bodyText = await c.req.text()

    const url = new URL(c.req.url)
    // Same 300s NIP-98 window as /claim (KEYCAST_NIP98_MAX_AGE_SECONDS).
    // For vine-import users /release is often their first-ever NIP-98 call.
    // Safe to widen: /release is idempotent (re-burning is a no-op) and
    // self-scoped (only the signer's own active name).
    // Lowercase for parity with /claim; getUsernameByPubkey compares
    // case-insensitively, so this is defensive normalization.
    const pubkey = (
      await verifyNip98Event(
        c.req.raw.headers,
        'POST',
        url.toString(),
        bodyText,
        KEYCAST_NIP98_MAX_AGE_SECONDS
      )
    ).toLowerCase()

    let body: unknown
    try {
      body = JSON.parse(bodyText)
    } catch {
      return c.json({ ok: false, error: 'Invalid JSON body' }, 400)
    }
    if (typeof body !== 'object' || body === null) {
      return c.json({ ok: false, error: 'Invalid JSON body' }, 400)
    }
    const { name } = body as { name?: unknown }
    if (typeof name !== 'string' || name.length === 0) {
      return c.json({ ok: false, error: 'name is required' }, 400)
    }

    // Resolve ownership against the caller's stored row. Do NOT run claim-time
    // character validation on /release: legacy vine-import names (underscores,
    // dots, Unicode) were stored before today's rules and must still be
    // burnable. One active name per pubkey (partial unique index on pubkey,
    // status='active').
    const owned = await getUsernameByPubkey(c.env.DB, pubkey)
    if (!owned) {
      // Nothing active to release (e.g. already burned). Idempotent no-op.
      return c.json({ ok: true, released: false, reason: 'no_active_name' })
    }
    const ownedCanonical = (
      owned.username_canonical ||
      owned.name ||
      ''
    ).toLowerCase()
    const ownedName = (owned.name || '').toLowerCase()
    const requested = name.trim().toLowerCase()
    // Confirm the caller means their own name, matching either the stored
    // canonical or the stored display (both case-insensitively) so the client
    // may send either form.
    if (requested !== ownedCanonical && requested !== ownedName) {
      return c.json({ ok: false, error: 'You do not own that username' }, 403)
    }

    // This burn is account deletion for clients still on it, so the account's
    // Lightning address registration goes too, as at finalize; quotes it has
    // not claimed are kept. It goes first: once the name is burned a retry ends
    // at no_active_name above and never gets here.
    await removeLightningDataForDeletedAccount(c.env.DB, pubkey)

    // Burn the caller's own row, scoped by pubkey (NOT the shared
    // revokeUsername, whose `OR name = ?` could collaterally burn a different
    // user's globally-unique row in the legacy name != canonical regime).
    // Permanent; recyclable=0 blocks re-registration.
    await revokeUsernameByPubkey(c.env.DB, pubkey, ownedCanonical, true)

    // Delete from Fastly so the burned name stops resolving at the edge.
    c.executionCtx.waitUntil(
      deleteUsernameFromFastly(c.env, ownedCanonical).then(async (result) => {
        if (!result.success) {
          await enqueueFastlySyncTask(c.env.DB, {
            username: ownedCanonical,
            action: 'delete',
          })
        }
      })
    )

    return c.json({
      ok: true,
      released: true,
      name: owned.username_display || owned.name,
      status: 'burned',
    })
  } catch (error) {
    if (error instanceof Error && error.name === 'Nip98Error') {
      return c.json({ ok: false, error: error.message }, 401)
    }
    console.error('Release error:', error)
    return c.json({ ok: false, error: 'Internal server error' }, 500)
  }
})

export default username
