// ABOUTME: Tests for the Lightning address queries whose rules are about what must survive.
// ABOUTME: Runs against a real SQLite database with the full migration chain applied.

import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { applyMigrations, asD1, createSqlite, createSqliteD1, sqliteAvailable, type SqliteDb } from './sqlite-test-helpers'
import { deleteLightningRegistrationForPubkey } from './lightning'

const MINT = 'https://mint.example.com'
const OWNER = 'a'.repeat(64)
const OTHER = 'b'.repeat(64)

describe.skipIf(!sqliteAvailable())('deleteLightningRegistrationForPubkey', () => {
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

  const quotes = () => sqlite.prepare(
    'SELECT quote_id, pubkey, comment, collected_at FROM lightning_mint_quotes ORDER BY quote_id'
  ).all()

  beforeEach(() => {
    ;({ db, sqlite } = createSqliteD1())
  })

  afterEach(() => sqlite.close())

  it('removes the registration and claimed quotes, and keeps unclaimed ones without their comments', async () => {
    seedWallet(OWNER)
    seedQuote('claimed', OWNER, 500)
    seedQuote('maybe-paid', OWNER, null)

    await deleteLightningRegistrationForPubkey(db, OWNER)

    expect(sqlite.prepare('SELECT COUNT(*) AS n FROM lightning_wallets').get()).toEqual({ n: 0 })
    expect(quotes()).toEqual([{ quote_id: 'maybe-paid', pubkey: OWNER, comment: null, collected_at: null }])
  })

  it('leaves every other account untouched', async () => {
    seedWallet(OWNER)
    seedWallet(OTHER)
    seedQuote('theirs-claimed', OTHER, 500)
    seedQuote('theirs-open', OTHER, null)

    await deleteLightningRegistrationForPubkey(db, OWNER)

    expect(sqlite.prepare('SELECT pubkey FROM lightning_wallets').all()).toEqual([{ pubkey: OTHER }])
    expect(quotes()).toEqual([
      { quote_id: 'theirs-claimed', pubkey: OTHER, comment: 'thanks for the loop', collected_at: 500 },
      { quote_id: 'theirs-open', pubkey: OTHER, comment: 'thanks for the loop', collected_at: null },
    ])
  })

  it('fails with a recognizable error when the tables do not exist yet', async () => {
    const bare = createSqlite()
    applyMigrations(bare, { stopBefore: '0019' })
    // The account-deletion route relies on this wording to tell "not migrated yet" from a real failure.
    await expect(deleteLightningRegistrationForPubkey(asD1(bare), OWNER)).rejects.toThrow(/no such table: lightning_/)
    bare.close()
  })
})
