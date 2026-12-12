// ABOUTME: Tests for the hourly Lightning quote cleanup against a real migrated SQLite database.
// ABOUTME: The property under test: a quote that might hold a payment is never deleted.

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { createSqliteD1, sqliteAvailable, type SqliteDb } from '../db/sqlite-test-helpers'
import {
  COLLECTED_QUOTE_RETENTION_SECONDS,
  UNPAID_QUOTE_GRACE_SECONDS,
  pruneLightningQuotes,
} from './lightning-prune'

const MINT = 'https://mint.example.com'
const NOW = 2_000_000_000
const LONG_EXPIRED = NOW - UNPAID_QUOTE_GRACE_SECONDS - 100
const PUBKEY = 'a'.repeat(64)

describe.skipIf(!sqliteAvailable())('pruneLightningQuotes', () => {
  let db: D1Database
  let sqlite: SqliteDb
  let states: Record<string, unknown>
  let fetchMock: ReturnType<typeof vi.fn>

  function seed(row: {
    id: string; expiresAt?: number | null; createdAt?: number; collectedAt?: number | null
    checkedAt?: number | null; mint?: string
  }) {
    sqlite.prepare(
      `INSERT INTO lightning_mint_quotes
         (mint_url, quote_id, pubkey, wallet_pubkey, amount_sats, created_at, expires_at, collected_at, checked_at)
       VALUES (?, ?, ?, ?, 21, ?, ?, ?, ?)`
    ).run(
      row.mint ?? MINT, row.id, PUBKEY, 'b'.repeat(64), row.createdAt ?? LONG_EXPIRED - 600,
      row.expiresAt === undefined ? LONG_EXPIRED : row.expiresAt, row.collectedAt ?? null, row.checkedAt ?? null
    )
  }

  function rows(): Record<string, { collected_at: number | null; checked_at: number | null }> {
    const all = sqlite.prepare('SELECT quote_id, collected_at, checked_at FROM lightning_mint_quotes').all() as any[]
    return Object.fromEntries(all.map(row => [row.quote_id, { collected_at: row.collected_at, checked_at: row.checked_at }]))
  }

  const env = (mints: string | undefined = MINT) => ({ DB: db, LIGHTNING_ALLOWED_MINTS: mints })

  beforeEach(() => {
    ;({ db, sqlite } = createSqliteD1())
    states = {}
    fetchMock = vi.fn(async (url: string) => {
      const id = decodeURIComponent(url.split('/').pop() as string)
      const answer = states[id]
      if (answer === undefined) return new Response('not found', { status: 404 })
      if (answer instanceof Error) throw answer
      return new Response(JSON.stringify(answer))
    })
    vi.stubGlobal('fetch', fetchMock)
  })

  afterEach(() => {
    vi.unstubAllGlobals()
    sqlite.close()
  })

  it('deletes a quote the mint reports unpaid a day after its invoice expired', async () => {
    seed({ id: 'never-paid' })
    states['never-paid'] = { state: 'UNPAID' }

    const result = await pruneLightningQuotes(env(), NOW)

    expect(result).toEqual({ collectedDeleted: 0, unpaidDeleted: 1, markedIssued: 0, kept: 0 })
    expect(rows()).toEqual({})
  })

  it('keeps a paid quote that its owner has not claimed', async () => {
    seed({ id: 'paid-waiting' })
    states['paid-waiting'] = { state: 'PAID' }

    const result = await pruneLightningQuotes(env(), NOW)

    expect(result.kept).toBe(1)
    expect(rows()['paid-waiting']).toEqual({ collected_at: null, checked_at: NOW })
  })

  it('keeps a quote whose mint records a payment even when its state field says unpaid', async () => {
    seed({ id: 'amounts-win' })
    states['amounts-win'] = { state: 'UNPAID', amount_paid: 21, amount_issued: 0 }
    await pruneLightningQuotes(env(), NOW)
    expect(rows()['amounts-win']).toBeDefined()
  })

  it.each([
    ['does not know the quote', undefined],
    ['is unreachable', new TypeError('network down')],
    ['returns a state this code does not recognize', { state: 'PENDING' }],
  ])('keeps a quote when the mint %s', async (_label, answer) => {
    seed({ id: 'unknown' })
    if (answer !== undefined) states['unknown'] = answer

    const result = await pruneLightningQuotes(env(), NOW)

    expect(result.kept).toBe(1)
    expect(rows()['unknown']).toBeDefined()
  })

  it('keeps a quote, and moves on, when the mint answers with JSON that is not an object', async () => {
    seed({ id: 'null-answer', createdAt: 1 })
    seed({ id: 'never-paid', createdAt: 2 })
    states['null-answer'] = null
    states['never-paid'] = { state: 'UNPAID' }

    const result = await pruneLightningQuotes(env(), NOW)

    expect(result).toEqual({ collectedDeleted: 0, unpaidDeleted: 1, markedIssued: 0, kept: 1 })
    expect(rows()).toEqual({ 'null-answer': { collected_at: null, checked_at: NOW } })
  })

  it('keeps one quote whose check throws, sends it to the back of the queue, and still handles the rest', async () => {
    seed({ id: 'throws', createdAt: 1 })
    seed({ id: 'never-paid', createdAt: 2 })
    states['never-paid'] = { state: 'UNPAID' }
    const answer = fetchMock.getMockImplementation() as (url: string) => Promise<Response>
    fetchMock.mockImplementation(async (url: string) => {
      if (url.endsWith('/throws')) {
        // Stands in for any failure the state check does not anticipate.
        return { ok: true, json: async () => ({ get state(): string { throw new Error('unexpected') } }) }
      }
      return answer(url)
    })

    const result = await pruneLightningQuotes(env(), NOW)

    expect(result).toEqual({ collectedDeleted: 0, unpaidDeleted: 1, markedIssued: 0, kept: 1 })
    expect(rows()).toEqual({ throws: { collected_at: null, checked_at: NOW } })
  })

  it('marks a quote claimed when the mint has already issued its ecash', async () => {
    seed({ id: 'minted-unreported' })
    states['minted-unreported'] = { state: 'ISSUED' }

    const result = await pruneLightningQuotes(env(), NOW)

    expect(result.markedIssued).toBe(1)
    expect(rows()['minted-unreported'].collected_at).toBe(NOW)
  })

  it('does not ask the mint about a quote still inside the grace period', async () => {
    seed({ id: 'recently-expired', expiresAt: NOW - UNPAID_QUOTE_GRACE_SECONDS + 100 })
    seed({ id: 'not-expired', expiresAt: NOW + 600 })

    await pruneLightningQuotes(env(), NOW)

    expect(fetchMock).not.toHaveBeenCalled()
    expect(Object.keys(rows()).sort()).toEqual(['not-expired', 'recently-expired'])
  })

  it('ages a quote with no recorded expiry from its creation time', async () => {
    seed({ id: 'no-expiry-old', expiresAt: null, createdAt: LONG_EXPIRED })
    seed({ id: 'no-expiry-new', expiresAt: null, createdAt: NOW - 60 })
    states['no-expiry-old'] = { state: 'UNPAID' }

    await pruneLightningQuotes(env(), NOW)

    expect(Object.keys(rows())).toEqual(['no-expiry-new'])
  })

  it('never contacts a mint that is not on the allowlist, and keeps its quotes', async () => {
    seed({ id: 'delisted', mint: 'https://delisted.example.com' })
    states['delisted'] = { state: 'UNPAID' }

    const result = await pruneLightningQuotes(env(), NOW)

    expect(fetchMock).not.toHaveBeenCalled()
    expect(result.kept).toBe(1)
    expect(rows()['delisted']).toBeDefined()
  })

  it.each([
    ['unset', undefined],
    ['malformed', 'http://insecure.example.com'],
  ])('contacts no mint when the allowlist is %s', async (_label, mints) => {
    seed({ id: 'never-paid' })
    states['never-paid'] = { state: 'UNPAID' }

    await pruneLightningQuotes({ DB: db, LIGHTNING_ALLOWED_MINTS: mints }, NOW)

    expect(fetchMock).not.toHaveBeenCalled()
    expect(rows()['never-paid']).toBeDefined()
  })

  it('checks the least recently checked quotes first, so a stuck one cannot starve the rest', async () => {
    seed({ id: 'stuck-paid', checkedAt: NOW - 10, createdAt: 1 })
    seed({ id: 'fresh-unpaid', checkedAt: null, createdAt: 2 })
    states['stuck-paid'] = { state: 'PAID' }
    states['fresh-unpaid'] = { state: 'UNPAID' }

    await pruneLightningQuotes(env(), NOW, { limit: 1 })

    expect(Object.keys(rows())).toEqual(['stuck-paid'])
  })

  it('drops claimed quotes after the retention window and keeps newer ones', async () => {
    seed({ id: 'claimed-long-ago', collectedAt: NOW - COLLECTED_QUOTE_RETENTION_SECONDS - 1 })
    seed({ id: 'claimed-recently', collectedAt: NOW - 60 })

    const result = await pruneLightningQuotes(env(), NOW)

    expect(result.collectedDeleted).toBe(1)
    expect(Object.keys(rows())).toEqual(['claimed-recently'])
    expect(fetchMock).not.toHaveBeenCalled()
  })
})
