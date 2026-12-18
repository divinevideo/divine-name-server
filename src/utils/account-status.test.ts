// ABOUTME: Unit tests for Funnelcake account enforcement status configuration and client behavior.
// ABOUTME: Covers strict URL/token validation, redirect refusal, fail-closed parsing, and wrangler.toml wiring.

import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import {
  AccountStatusConfigError,
  checkAccountEnforcementStatus,
  normalizeAccountStatusUrl,
  parseAccountStatusConfig,
} from './account-status'

const STATUS_URL = 'https://relay.divine.video/api/admin/users/status'
const STATUS_TOKEN = 'test-batch-status-token'
const PUBKEY = 'a'.repeat(64)

describe('account enforcement status config', () => {
  it('normalizes valid https URLs and strips trailing slashes', () => {
    expect(normalizeAccountStatusUrl('  HTTPS://Relay.Divine.Video:443/api/admin/users/status/  '))
      .toBe(STATUS_URL)
    expect(normalizeAccountStatusUrl('https://relay.divine.video'))
      .toBe('https://relay.divine.video/')
  })

  it.each([
    ['empty string', ''],
    ['non-string', 42],
    ['plain http', 'http://relay.divine.video/api/admin/users/status'],
    ['missing double slash', 'https:relay.divine.video/api/admin/users/status'],
    ['extra leading slash', 'https:///relay.divine.video/api/admin/users/status'],
    ['backslash in URL', 'https://relay.divine.video\\api/admin/users/status'],
    ['backslash in path', 'https://relay.divine.video/api\\admin/users/status'],
    ['embedded tab', 'https://relay.divine.video/api/\tadmin/users/status'],
    ['embedded newline', 'https://relay.divine.video/api/\nadmin/users/status'],
    ['embedded space', 'https://relay.divine.video/api/ admin/users/status'],
    ['dot-segment path', 'https://relay.divine.video/api/admin/../users/status'],
    ['trailing dot segment', 'https://relay.divine.video/api/admin/users/status/.'],
    ['empty userinfo marker', 'https://@relay.divine.video/api/admin/users/status'],
    ['credentials in URL', 'https://user:pass@relay.divine.video/api/admin/users/status'],
    ['query string', 'https://relay.divine.video/api/admin/users/status?foo=1'],
    ['empty query marker', 'https://relay.divine.video/api/admin/users/status?'],
    ['fragment', 'https://relay.divine.video/api/admin/users/status#frag'],
    ['empty fragment marker', 'https://relay.divine.video/api/admin/users/status#'],
    ['garbage URL', 'not-a-url'],
  ])('rejects %s', (_label, value) => {
    expect(normalizeAccountStatusUrl(value)).toBeNull()
  })

  it('returns null when token is unset or blank and URL is valid or absent', () => {
    expect(parseAccountStatusConfig(undefined, undefined)).toBeNull()
    expect(parseAccountStatusConfig('', '')).toBeNull()
    expect(parseAccountStatusConfig(STATUS_URL, undefined)).toBeNull()
    expect(parseAccountStatusConfig(STATUS_URL, '   ')).toBeNull()
  })

  it('parses a valid URL and trims outer whitespace on the token', () => {
    expect(parseAccountStatusConfig(`${STATUS_URL}/`, `  ${STATUS_TOKEN}\n`)).toEqual({
      url: STATUS_URL,
      token: STATUS_TOKEN,
    })
  })

  it('throws AccountStatusConfigError with a fixed message when URL is malformed or contains credentials', () => {
    const credentialedUrl = 'https://ops:super-secret-password@relay.divine.video/api/admin/users/status'
    for (const [url, token] of [
      ['http://relay.divine.video/api/admin/users/status', STATUS_TOKEN],
      ['http://relay.divine.video/api/admin/users/status', undefined],
      [credentialedUrl, STATUS_TOKEN],
    ] as const) {
      let caught: unknown
      try {
        parseAccountStatusConfig(url, token)
      } catch (error) {
        caught = error
      }
      expect(caught).toBeInstanceOf(AccountStatusConfigError)
      expect((caught as Error).message).toBe('Invalid ACCOUNT_STATUS_BATCH_URL')
      expect((caught as Error).message).not.toContain('super-secret-password')
      expect((caught as Error).message).not.toContain(url)
    }
  })

  it('throws AccountStatusConfigError when token is set without URL', () => {
    expect(() => parseAccountStatusConfig(undefined, STATUS_TOKEN)).toThrow(AccountStatusConfigError)
    expect(() => parseAccountStatusConfig('  ', STATUS_TOKEN)).toThrow(AccountStatusConfigError)
  })

  it.each([
    ['internal space', 'token with space'],
    ['internal newline', 'line1\nline2'],
    ['control character', 'bad\x00token'],
    ['non-ASCII character', 'tökën'],
  ])('throws AccountStatusConfigError without leaking a token with %s', (_label, badToken) => {
    let caught: unknown
    try {
      parseAccountStatusConfig(STATUS_URL, badToken)
    } catch (error) {
      caught = error
    }
    expect(caught).toBeInstanceOf(AccountStatusConfigError)
    expect((caught as Error).message).not.toContain(badToken)
  })

  it('checks in ACCOUNT_STATUS_BATCH_URL under [vars] in wrangler.toml without checking in a token', () => {
    const config = readFileSync(fileURLToPath(new URL('../../wrangler.toml', import.meta.url)), 'utf8')
    const varsSection = config.split(/^\[vars\]\r?\n/m)[1]?.split(/^\[/m)[0] ?? ''
    const url = varsSection.match(/^ACCOUNT_STATUS_BATCH_URL\s*=\s*"([^"]+)"/m)?.[1]
    expect(url).toBe(STATUS_URL)
    expect(normalizeAccountStatusUrl(url)).toBe(STATUS_URL)
    expect(config.match(/^ACCOUNT_STATUS_BATCH_TOKEN\s*=/m)).toBeNull()
  })
})

describe('checkAccountEnforcementStatus', () => {
  const config = { url: STATUS_URL, token: STATUS_TOKEN }
  let fetchMock: ReturnType<typeof vi.fn>
  let errorSpy: ReturnType<typeof vi.spyOn>

  beforeEach(() => {
    fetchMock = vi.fn()
    vi.stubGlobal('fetch', fetchMock)
    errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {})
  })

  afterEach(() => {
    errorSpy.mockRestore()
    vi.unstubAllGlobals()
  })

  it.each(['active', 'suspended', 'banned'] as const)(
    'returns %s and sends the exact bearer-authenticated POST request without following redirects',
    async (status) => {
      fetchMock.mockResolvedValueOnce(
        new Response(JSON.stringify({ statuses: { [PUBKEY]: status } }), { status: 200 })
      )

      const result = await checkAccountEnforcementStatus(config, PUBKEY.toUpperCase())

      expect(result).toBe(status)
      expect(fetchMock).toHaveBeenCalledTimes(1)
      const [url, init] = fetchMock.mock.calls[0]
      expect(url).toBe(STATUS_URL)
      expect(init.method).toBe('POST')
      expect(init.redirect).toBe('manual')
      expect(init.headers).toEqual({
        Authorization: `Bearer ${STATUS_TOKEN}`,
        'Content-Type': 'application/json',
        Accept: 'application/json',
      })
      expect(JSON.parse(init.body)).toEqual({ pubkeys: [PUBKEY] })
      expect(init.signal).toBeInstanceOf(AbortSignal)
    }
  )

  it('rejects malformed pubkeys without making a network request', async () => {
    expect(await checkAccountEnforcementStatus(config, 'not-a-pubkey')).toBe('unavailable')
    expect(await checkAccountEnforcementStatus(config, 'a'.repeat(63))).toBe('unavailable')
    expect(fetchMock).not.toHaveBeenCalled()
  })

  it.each([
    ['HTTP 302 redirect', new Response(null, { status: 302, headers: { Location: 'https://evil.example/' } })],
    ['HTTP 401 unauthorized', new Response(JSON.stringify({ error: 'Invalid bearer token' }), { status: 401 })],
    ['HTTP 500 server error', new Response('boom', { status: 500 })],
    ['HTTP 204 no content', new Response(null, { status: 204 })],
    ['unreadable JSON', new Response('not-json', { status: 200 })],
    ['JSON null', new Response('null', { status: 200 })],
    ['JSON array', new Response('[]', { status: 200 })],
    ['missing statuses object', new Response(JSON.stringify({}), { status: 200 })],
    ['non-object statuses field', new Response(JSON.stringify({ statuses: ['active'] }), { status: 200 })],
    ['missing pubkey entry', new Response(JSON.stringify({ statuses: { ['b'.repeat(64)]: 'active' } }), { status: 200 })],
    ['unknown status string', new Response(JSON.stringify({ statuses: { [PUBKEY]: 'probation' } }), { status: 200 })],
    ['uppercase status string', new Response(JSON.stringify({ statuses: { [PUBKEY]: 'ACTIVE' } }), { status: 200 })],
    ['non-string status', new Response(JSON.stringify({ statuses: { [PUBKEY]: null } }), { status: 200 })],
  ])('fails closed as unavailable on %s', async (_label, response) => {
    fetchMock.mockResolvedValueOnce(response)
    expect(await checkAccountEnforcementStatus(config, PUBKEY)).toBe('unavailable')
  })

  it('fails closed on transport errors and logs only fixed error categories', async () => {
    const timeoutErr = new Error('sensitive-upstream-detail-https://user:pass@host')
    timeoutErr.name = 'TimeoutError'
    fetchMock.mockRejectedValueOnce(timeoutErr)
    expect(await checkAccountEnforcementStatus(config, PUBKEY)).toBe('unavailable')
    expect(errorSpy).toHaveBeenCalledWith('Account enforcement status request failed (TimeoutError)')

    errorSpy.mockClear()
    const customErr = new Error('another-secret-detail')
    customErr.name = 'CustomSecretErrorName'
    fetchMock.mockRejectedValueOnce(customErr)
    expect(await checkAccountEnforcementStatus(config, PUBKEY)).toBe('unavailable')
    expect(errorSpy).toHaveBeenCalledWith('Account enforcement status request failed (TransportError)')

    const logged = errorSpy.mock.calls.flat().join(' ')
    expect(logged).not.toContain(STATUS_TOKEN)
    expect(logged).not.toContain('CustomSecretErrorName')
    expect(logged).not.toContain('another-secret-detail')
  })
})
