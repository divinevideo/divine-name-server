// ABOUTME: Checks account enforcement state against Funnelcake's read-only batch status endpoint.
// ABOUTME: Fails closed on missing config, transport errors, non-200 replies, or unrecognized states.

/** A misconfigured account-status binding, as opposed to a transient lookup failure. */
export class AccountStatusConfigError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'AccountStatusConfigError'
  }
}

export interface AccountStatusConfig {
  url: string
  token: string
}

/**
 * Enforcement state for an account pubkey.
 *
 * Only `active` permits receiving Lightning payments. `suspended` covers
 * suspensions and self-deactivations; `banned` covers bans and age-review
 * closures; `unavailable` means status could not be confirmed and callers must
 * fail closed.
 */
export type AccountEnforcementStatus = 'active' | 'suspended' | 'banned' | 'unavailable'

/** Bound each status check so a stalled upstream fails closed promptly. */
const ACCOUNT_STATUS_TIMEOUT_MS = 4000

const HEX_PUBKEY_PATTERN = /^[0-9a-f]{64}$/
const PRINTABLE_TOKEN_PATTERN = /^[\x21-\x7e]+$/

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

/**
 * Canonical form of the Funnelcake batch account-status endpoint URL, or null
 * when invalid. Only plain `https://` URLs without credentials, query strings,
 * or fragments are accepted.
 */
export function normalizeAccountStatusUrl(input: unknown): string | null {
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

  const path = url.pathname.replace(/\/+$/, '') || '/'
  return `https://${url.host}${path}`
}

/**
 * Parse the batch account-status URL and bearer token bindings.
 *
 * Returns `null` when enforcement checking is not yet enabled (token unset or
 * blank with a valid or absent URL). Throws `AccountStatusConfigError` when a
 * configured URL or token is malformed, or when a token is configured without
 * an endpoint URL, so misconfigurations surface in logs and still fail closed.
 */
export function parseAccountStatusConfig(
  urlValue: string | undefined,
  tokenValue: string | undefined
): AccountStatusConfig | null {
  const rawUrl = urlValue?.trim() ?? ''
  const rawToken = tokenValue?.trim() ?? ''

  let normalizedUrl: string | null = null
  if (rawUrl) {
    normalizedUrl = normalizeAccountStatusUrl(rawUrl)
    if (!normalizedUrl) {
      throw new AccountStatusConfigError('Invalid ACCOUNT_STATUS_BATCH_URL')
    }
  }

  if (!rawToken) return null

  if (!PRINTABLE_TOKEN_PATTERN.test(rawToken)) {
    throw new AccountStatusConfigError('Invalid ACCOUNT_STATUS_BATCH_TOKEN')
  }

  if (!normalizedUrl) {
    throw new AccountStatusConfigError('ACCOUNT_STATUS_BATCH_URL must be set when ACCOUNT_STATUS_BATCH_TOKEN is configured')
  }

  return { url: normalizedUrl, token: rawToken }
}

/**
 * Look up one pubkey's current enforcement status from Funnelcake's read-only
 * batch status endpoint (`POST /api/admin/users/status`).
 *
 * Never follows redirects (so the bearer token cannot be forwarded to another
 * host) and returns `'unavailable'` on any non-200 status, transport error,
 * timeout, malformed JSON, missing pubkey entry, or unrecognized status value.
 */
export async function checkAccountEnforcementStatus(
  config: AccountStatusConfig,
  pubkey: string
): Promise<AccountEnforcementStatus> {
  const normalizedPubkey = pubkey.trim().toLowerCase()
  if (!HEX_PUBKEY_PATTERN.test(normalizedPubkey)) return 'unavailable'

  let response: Response
  try {
    response = await fetch(config.url, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${config.token}`,
        'Content-Type': 'application/json',
        Accept: 'application/json',
      },
      body: JSON.stringify({ pubkeys: [normalizedPubkey] }),
      // Never follow redirects when sending a bearer token. Cloudflare rejects
      // `redirect: 'error'`, so `manual` returns 3xx as-is and the status === 200
      // check below rejects it.
      redirect: 'manual',
      signal: AbortSignal.timeout(ACCOUNT_STATUS_TIMEOUT_MS),
    })
  } catch (error) {
    const category = error instanceof Error && error.name ? error.name : 'UnknownError'
    console.error(`Account enforcement status request failed (${category})`)
    return 'unavailable'
  }

  if (response.status !== 200) {
    await response.body?.cancel().catch(() => {})
    console.error(`Account enforcement status endpoint returned HTTP ${response.status}`)
    return 'unavailable'
  }

  let parsed: unknown
  try {
    parsed = await response.json()
  } catch {
    console.error('Account enforcement status endpoint returned unreadable JSON')
    return 'unavailable'
  }

  if (!isRecord(parsed) || !Object.prototype.hasOwnProperty.call(parsed, 'statuses')) {
    return 'unavailable'
  }

  const statuses = parsed.statuses
  if (!isRecord(statuses) || !Object.prototype.hasOwnProperty.call(statuses, normalizedPubkey)) {
    return 'unavailable'
  }

  const status = statuses[normalizedPubkey]
  if (status === 'active' || status === 'suspended' || status === 'banned') {
    return status
  }

  return 'unavailable'
}
