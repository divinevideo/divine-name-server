// ABOUTME: Tests for the service route relay-manager uses to mark and unmark accounts as minors.
// ABOUTME: Drives the real worker against a real migrated SQLite database.

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import worker from '../index'
import { createExecutionContext } from '../db/test-helpers'
import { applyMigrations, asD1, createSqlite, createSqliteD1, sqliteAvailable, type SqliteDb } from '../db/sqlite-test-helpers'

// Importing the worker pulls in the cron path; keep its network code out of these tests.
vi.mock('../utils/fastly-sync', () => ({
  syncUsernameToFastly: vi.fn().mockResolvedValue({ success: true }),
  syncAndVerifyUsername: vi.fn().mockResolvedValue({ success: true, verified: true }),
  deleteUsernameFromFastly: vi.fn().mockResolvedValue({ success: true }),
  syncBatch: vi.fn().mockResolvedValue({ synced: 0, deleted: 0, failed: 0, errors: [], successes: [], failures: [] }),
  parseRelayHints: vi.fn().mockReturnValue([]),
}))

const TOKEN = 'verified-minor-sync-token'
const MINOR = 'ab'.repeat(32)
const OTHER = 'cd'.repeat(32)
const MINT = 'https://mint.example.com'
const ctx = createExecutionContext()

describe.skipIf(!sqliteAvailable())('PUT and DELETE /api/internal/users/:pubkey/verified-minor', () => {
  let db: D1Database
  let sqlite: SqliteDb

  function env(overrides: Record<string, unknown> = {}): any {
    return {
      DB: db,
      ASSETS: { fetch: async () => new Response('not found', { status: 404 }) },
      VERIFIED_MINOR_SYNC_TOKEN: TOKEN,
      DELETION_COORDINATOR_TOKEN: 'deletion-coordinator-token',
      ...overrides,
    }
  }

  function call(method: 'PUT' | 'DELETE', pubkey: string, options: { token?: string | null; query?: string; e?: Record<string, unknown> } = {}) {
    const token = options.token === undefined ? TOKEN : options.token
    const headers: Record<string, string> = token === null ? {} : { Authorization: `Bearer ${token}` }
    const url = `https://names.divine.video/api/internal/users/${pubkey}/verified-minor${options.query ?? ''}`
    return worker.fetch(new Request(url, { method, headers }), env(options.e), ctx)
  }

  function seedWallet(pubkey: string) {
    sqlite.prepare(
      'INSERT INTO lightning_wallets (pubkey, mint_url, wallet_pubkey, created_at, updated_at) VALUES (?, ?, ?, 1, 1)'
    ).run(pubkey, MINT, 'e'.repeat(64))
  }

  const marked = () => sqlite.prepare('SELECT pubkey FROM verified_minors ORDER BY pubkey').all()
  const wallets = () => sqlite.prepare('SELECT pubkey FROM lightning_wallets ORDER BY pubkey').all()

  beforeEach(() => {
    ;({ db, sqlite } = createSqliteD1())
  })

  afterEach(() => {
    sqlite.close()
    vi.restoreAllMocks()
  })

  it('marks the account and removes its Lightning registration', async () => {
    seedWallet(MINOR)
    seedWallet(OTHER)

    const res = await call('PUT', MINOR)

    expect(res.status).toBe(200)
    expect(await res.json()).toEqual({ ok: true, verified_minor: true, registration_removed: true })
    expect(marked()).toEqual([{ pubkey: MINOR }])
    expect(wallets()).toEqual([{ pubkey: OTHER }])
  })

  it('stores the key in lowercase, the form registrations are keyed by', async () => {
    seedWallet(MINOR)

    const res = await call('PUT', MINOR.toUpperCase())

    expect(res.status).toBe(200)
    expect(marked()).toEqual([{ pubkey: MINOR }])
    expect(wallets()).toEqual([])
  })

  it('accepts the actor and reason that relay-manager sends Keycast, and stores neither', async () => {
    const res = await call('PUT', MINOR, { query: `?actor=${OTHER}&reason=age_review_approved` })

    expect(res.status).toBe(200)
    expect(sqlite.prepare('SELECT * FROM verified_minors').all()).toEqual([{ pubkey: MINOR, marked_at: expect.any(Number) }])
  })

  it('answers a repeated mark with success, so a retried projection settles', async () => {
    seedWallet(MINOR)
    await call('PUT', MINOR)

    const again = await call('PUT', MINOR)

    expect(again.status).toBe(200)
    expect(await again.json()).toEqual({ ok: true, verified_minor: true, registration_removed: false })
    expect(marked()).toEqual([{ pubkey: MINOR }])
  })

  it('lifts the mark, and lifting one that is not there is also a success', async () => {
    await call('PUT', MINOR)

    const cleared = await call('DELETE', MINOR)
    expect(cleared.status).toBe(200)
    expect(await cleared.json()).toEqual({ ok: true, verified_minor: false })
    expect(marked()).toEqual([])

    const again = await call('DELETE', MINOR)
    expect(again.status).toBe(200)
  })

  it('lifts a mark when the key arrives in uppercase', async () => {
    await call('PUT', MINOR)

    const cleared = await call('DELETE', MINOR.toUpperCase())

    expect(cleared.status).toBe(200)
    expect(marked()).toEqual([])
  })

  it.each([
    ['too short', 'ab'.repeat(31)],
    ['not hex', 'zz'.repeat(32)],
    ['an npub', 'npub1' + 'q'.repeat(58)],
  ])('refuses a key that is %s on either verb and changes nothing', async (_label, pubkey) => {
    sqlite.prepare('INSERT INTO verified_minors (pubkey, marked_at) VALUES (?, 1)').run(pubkey)

    for (const method of ['PUT', 'DELETE'] as const) {
      const res = await call(method, pubkey)
      expect(res.status).toBe(400)
      expect(await res.json()).toEqual({ ok: false, error: 'pubkey must be 64 hex characters' })
    }
    expect(marked()).toEqual([{ pubkey }])
  })

  it.each([
    ['no token', null],
    ['a wrong token', 'not-the-token'],
    ['the deletion coordinator\'s token', 'deletion-coordinator-token'],
  ])('refuses %s and changes nothing', async (_label, token) => {
    seedWallet(MINOR)

    for (const method of ['PUT', 'DELETE'] as const) {
      const res = await call(method, MINOR, { token })
      expect(res.status).toBe(401)
    }
    expect(marked()).toEqual([])
    expect(wallets()).toEqual([{ pubkey: MINOR }])
  })

  it('answers 503 on either verb until its token is configured', async () => {
    await call('PUT', MINOR)

    for (const method of ['PUT', 'DELETE'] as const) {
      const res = await call(method, MINOR, { e: { VERIFIED_MINOR_SYNC_TOKEN: undefined } })
      expect(res.status).toBe(503)
    }
    expect(marked()).toEqual([{ pubkey: MINOR }])
  })

  it('does not report success before migration 0020 has run, so relay-manager keeps retrying', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {})
    const bare = createSqlite()
    applyMigrations(bare, { stopBefore: '0020' })

    const res = await worker.fetch(
      new Request(`https://names.divine.video/api/internal/users/${MINOR}/verified-minor`, {
        method: 'PUT', headers: { Authorization: `Bearer ${TOKEN}` },
      }),
      env({ DB: asD1(bare) }),
      ctx
    )

    expect(res.status).toBe(500)
    expect(await res.json()).toEqual({ ok: false, error: 'Internal server error' })
    bare.close()
  })
})
