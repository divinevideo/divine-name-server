// ABOUTME: Tests for the record of accounts marked as minors and what marking removes.
// ABOUTME: Runs against a real SQLite database with the full migration chain applied.

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { applyMigrations, asD1, createSqlite, createSqliteD1, seedUsername, sqliteAvailable, type SqliteDb } from './sqlite-test-helpers'
import { insertMintQuoteForActiveRegistration, upsertLightningWalletForActiveUsername } from './lightning'
import { clearVerifiedMinor, isVerifiedMinor, markVerifiedMinor } from './verified-minors'

const MINT = 'https://mint.example.com'
const MINOR = 'a'.repeat(64)
const OTHER = 'b'.repeat(64)

describe.skipIf(!sqliteAvailable())('verified minors', () => {
  let db: D1Database
  let sqlite: SqliteDb

  function seedWallet(pubkey: string) {
    sqlite.prepare(
      'INSERT INTO lightning_wallets (pubkey, mint_url, wallet_pubkey, created_at, updated_at) VALUES (?, ?, ?, 1, 1)'
    ).run(pubkey, MINT, 'c'.repeat(64))
  }

  function seedQuote(id: string, pubkey: string, collectedAt: number | null) {
    sqlite.prepare(
      `INSERT INTO lightning_mint_quotes
         (mint_url, quote_id, pubkey, wallet_pubkey, amount_sats, comment, created_at, expires_at, collected_at)
       VALUES (?, ?, ?, ?, 21, 'thanks for the loop', 100, 700, ?)`
    ).run(MINT, id, pubkey, 'c'.repeat(64), collectedAt)
  }

  const wallets = () => sqlite.prepare('SELECT pubkey FROM lightning_wallets ORDER BY pubkey').all()
  const marks = () => sqlite.prepare('SELECT pubkey, marked_at FROM verified_minors ORDER BY pubkey').all()

  beforeEach(() => {
    ;({ db, sqlite } = createSqliteD1())
  })

  afterEach(() => sqlite.close())

  it('records the mark and removes that account\'s registration, and nobody else\'s', async () => {
    seedWallet(MINOR)
    seedWallet(OTHER)

    expect(await markVerifiedMinor(db, MINOR, 500)).toEqual({ registrationRemoved: true })

    expect(marks()).toEqual([{ pubkey: MINOR, marked_at: 500 }])
    expect(wallets()).toEqual([{ pubkey: OTHER }])
    expect(await isVerifiedMinor(db, MINOR)).toBe(true)
    expect(await isVerifiedMinor(db, OTHER)).toBe(false)
  })

  it('keeps every quote already issued, claimed or not, so the account can still collect its money', async () => {
    seedWallet(MINOR)
    seedQuote('claimed', MINOR, 400)
    seedQuote('maybe-paid', MINOR, null)

    await markVerifiedMinor(db, MINOR, 500)

    expect(sqlite.prepare('SELECT quote_id, comment, collected_at FROM lightning_mint_quotes ORDER BY quote_id').all()).toEqual([
      { quote_id: 'claimed', comment: 'thanks for the loop', collected_at: 400 },
      { quote_id: 'maybe-paid', comment: 'thanks for the loop', collected_at: null },
    ])
  })

  it('marks an account that has no registration, so it cannot register later', async () => {
    expect(await markVerifiedMinor(db, MINOR, 500)).toEqual({ registrationRemoved: false })
    expect(await isVerifiedMinor(db, MINOR)).toBe(true)
  })

  it('refuses a registration write even if eligibility was checked before the mark', async () => {
    seedUsername(sqlite, { name: 'minor', pubkey: MINOR })
    const { id } = sqlite.prepare('SELECT id FROM usernames WHERE pubkey = ?').get(MINOR) as { id: number }
    await markVerifiedMinor(db, MINOR, 500)

    const wallet = await upsertLightningWalletForActiveUsername(db, {
      pubkey: MINOR, usernameId: id, mintUrl: MINT, walletPubkey: 'c'.repeat(64),
    }, 501)

    expect(wallet).toBeNull()
    expect(wallets()).toEqual([])
  })

  it('refuses an invoice write for a marked account even with a stale registration', async () => {
    seedUsername(sqlite, { name: 'minor', pubkey: MINOR })
    const { id } = sqlite.prepare('SELECT id FROM usernames WHERE pubkey = ?').get(MINOR) as { id: number }
    seedWallet(MINOR)
    sqlite.prepare('INSERT INTO verified_minors (pubkey, marked_at) VALUES (?, 500)').run(MINOR)

    const stored = await insertMintQuoteForActiveRegistration(db, {
      mintUrl: MINT, quoteId: 'late-quote', pubkey: MINOR, usernameId: id,
      walletPubkey: 'c'.repeat(64), amountSats: 21, comment: null, expiresAt: 700,
    }, 501)

    expect(stored).toBe(false)
    expect(sqlite.prepare('SELECT quote_id FROM lightning_mint_quotes').all()).toEqual([])
  })

  it('leaves no registration when one is attempted while the mark is being recorded', async () => {
    // Another request can write after any statement or batch that runs on its
    // own, but not inside a batch. Attempt a registration at each of those
    // points; none may outlast the mark.
    seedUsername(sqlite, { name: 'minor', pubkey: MINOR })
    const { id } = sqlite.prepare('SELECT id FROM usernames WHERE pubkey = ?').get(MINOR) as { id: number }
    seedWallet(MINOR)
    const register = () => upsertLightningWalletForActiveUsername(db, {
      pubkey: MINOR, usernameId: id, mintUrl: MINT, walletPubkey: 'c'.repeat(64),
    }, 600)
    let running = false
    const attempts: Array<{ marked: boolean; registered: unknown }> = []
    // Two statements or batches in flight at once could be split by another
    // request in either order, so the wrapper refuses them instead of
    // modelling that.
    const alone = async <T>(execute: () => Promise<T>): Promise<T> => {
      if (running) throw new Error('mark statements must not run concurrently')
      running = true
      try {
        const result = await execute()
        attempts.push({ marked: marks().length > 0, registered: await register() })
        return result
      } finally {
        running = false
      }
    }
    // A batch is handed the statements it was built from, so nothing runs
    // between them.
    const unwrapped = new WeakMap<object, D1PreparedStatement>()
    const interleaved = {
      prepare: (sql: string) => ({
        bind: (...params: unknown[]) => {
          const statement = db.prepare(sql).bind(...params)
          const wrapped = {
            run: () => alone(() => statement.run()),
            first: () => alone(() => statement.first()),
            all: () => alone(() => statement.all()),
          }
          unwrapped.set(wrapped, statement)
          return wrapped
        },
      }),
      batch: (statements: D1PreparedStatement[]) => alone(() => db.batch(
        statements.map(statement => unwrapped.get(statement) ?? statement)
      )),
    } as unknown as D1Database

    await markVerifiedMinor(interleaved, MINOR, 500)

    // A registration made before the mark exists is fine: marking removes it.
    // Once the mark exists, every attempt must be refused.
    const afterMark = attempts.filter(attempt => attempt.marked)
    expect(afterMark.length).toBeGreaterThan(0)
    expect(afterMark.map(attempt => attempt.registered)).toEqual(afterMark.map(() => null))
    expect(wallets()).toEqual([])
    expect(marks()).toEqual([{ pubkey: MINOR, marked_at: 500 }])
  })

  it('keeps the first mark time when the same mark is sent again', async () => {
    await markVerifiedMinor(db, MINOR, 500)
    expect(await markVerifiedMinor(db, MINOR, 900)).toEqual({ registrationRemoved: false })
    expect(marks()).toEqual([{ pubkey: MINOR, marked_at: 500 }])
  })

  it('lifts the mark without bringing back the registration it removed', async () => {
    seedWallet(MINOR)
    await markVerifiedMinor(db, MINOR, 500)

    await clearVerifiedMinor(db, MINOR)

    expect(await isVerifiedMinor(db, MINOR)).toBe(false)
    expect(marks()).toEqual([])
    expect(wallets()).toEqual([])
  })

  it('treats lifting a mark that is not there as done', async () => {
    await expect(clearVerifiedMinor(db, MINOR)).resolves.toBeUndefined()
  })
})

describe.skipIf(!sqliteAvailable())('isVerifiedMinor before migration 0020', () => {
  afterEach(() => vi.restoreAllMocks())

  it('reports nothing marked, since no mark can be stored until the table exists', async () => {
    const errors = vi.spyOn(console, 'error').mockImplementation(() => {})
    const bare = createSqlite()
    applyMigrations(bare, { stopBefore: '0020' })

    await expect(isVerifiedMinor(asD1(bare), MINOR)).resolves.toBe(false)
    expect(errors).toHaveBeenCalledWith('verified_minors table is missing; apply migration 0020')
    bare.close()
  })

  it('throws any other failure, so a caller fails closed', async () => {
    const { db, sqlite } = createSqliteD1()
    sqlite.close()
    await expect(isVerifiedMinor(db, MINOR)).rejects.toThrow()
  })
})
