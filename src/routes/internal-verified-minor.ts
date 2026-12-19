// ABOUTME: Service route relay-manager calls to mark an account as a minor here, or to lift the mark.
// ABOUTME: Keycast's /users/:pubkey/verified-minor verbs, under /api/internal, behind their own least-privilege token.

import { Hono } from 'hono'
import { requireServiceToken } from '../middleware/service-auth'
import { clearVerifiedMinor, markVerifiedMinor } from '../db/verified-minors'

type Bindings = {
  DB: D1Database
  VERIFIED_MINOR_SYNC_TOKEN?: string
}

const HEX_PUBKEY = /^[0-9a-f]{64}$/i

const internalVerifiedMinor = new Hono<{ Bindings: Bindings }>()
internalVerifiedMinor.use('/users/*', requireServiceToken('VERIFIED_MINOR_SYNC_TOKEN', 'Verified-minor sync'))

/** The account key from the path in lowercase, the form registrations are keyed by, or null. */
function pubkeyParam(value: string): string | null {
  return HEX_PUBKEY.test(value) ? value.toLowerCase() : null
}

// This code never logs the account key, which would make its logs a list of
// minors. Cloudflare's invocation logs, which wrangler.toml turns on, still
// record each request's URL, so they hold the key and any query string.
// The `actor` and `reason` query parameters relay-manager sends Keycast are
// accepted and ignored; a caller does not need to send them here.

internalVerifiedMinor.put('/users/:pubkey/verified-minor', async (c) => {
  const pubkey = pubkeyParam(c.req.param('pubkey'))
  if (!pubkey) return c.json({ ok: false, error: 'pubkey must be 64 hex characters' }, 400)
  try {
    const { registrationRemoved } = await markVerifiedMinor(c.env.DB, pubkey, Math.floor(Date.now() / 1000))
    return c.json({ ok: true, verified_minor: true, registration_removed: registrationRemoved })
  } catch (error) {
    // A missing verified_minors table (migration 0020 not applied) lands here
    // too: a failure, so relay-manager's projection retries until it is.
    console.error('Mark verified minor error:', error)
    return c.json({ ok: false, error: 'Internal server error' }, 500)
  }
})

internalVerifiedMinor.delete('/users/:pubkey/verified-minor', async (c) => {
  const pubkey = pubkeyParam(c.req.param('pubkey'))
  if (!pubkey) return c.json({ ok: false, error: 'pubkey must be 64 hex characters' }, 400)
  try {
    await clearVerifiedMinor(c.env.DB, pubkey)
    return c.json({ ok: true, verified_minor: false })
  } catch (error) {
    console.error('Clear verified minor error:', error)
    return c.json({ ok: false, error: 'Internal server error' }, 500)
  }
})

export default internalVerifiedMinor
