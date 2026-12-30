// ABOUTME: Check the SQL actually sent to D1 against the migrated SQLite schema.
// ABOUTME: Looking up one owner must not walk every active username.

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { allocateImportedName } from '../utils/import-name-allocation'
import { assignUsername, claimUsername, getUsernameByName, getUsernameByPubkey, restoreUsername } from './queries'
import { createSqliteD1, seedUsername, sqliteAvailable, type SqliteDb } from './sqlite-test-helpers'

describe.skipIf(!sqliteAvailable())('username ownership by public key', () => {
  const key = 'ab'.repeat(32)
  let db: D1Database
  let sqlite: SqliteDb

  beforeEach(() => {
    ;({ db, sqlite } = createSqliteD1())
    seedUsername(sqlite, { name: 'previous', pubkey: key, status: 'revoked' })
    seedUsername(sqlite, { name: 'current', pubkey: key.toUpperCase() })
    seedUsername(sqlite, { name: 'pending', pubkey: 'c'.repeat(64), status: 'pending-release' })
    vi.spyOn(db, 'prepare')
  })
  afterEach(() => sqlite.close())

  function ownerSearches() {
    return vi.mocked(db.prepare).mock.calls.flatMap(([sql]) => {
      const plan = sqlite.prepare(`EXPLAIN QUERY PLAN ${sql}`).all() as { detail: string }[]
      return plan.filter(row => /SEARCH usernames USING (?:COVERING )?INDEX idx_usernames_pubkey_owned/.test(row.detail))
    })
  }

  it('finds mixed-case keys and excludes pending releases and missing keys', async () => {
    expect((await getUsernameByPubkey(db, key))?.name).toBe('current')
    expect(await getUsernameByPubkey(db, 'c'.repeat(64))).toBeNull()
    expect(await getUsernameByPubkey(db, 'd'.repeat(64))).toBeNull()
    expect(ownerSearches()).toHaveLength(3)
  })

  it('targets the current owner when claiming a replacement', async () => {
    await claimUsername(db, 'alice', 'alice', key, null)
    expect((await getUsernameByName(db, 'current'))?.status).toBe('revoked')
    expect((await getUsernameByName(db, 'alice'))?.pubkey).toBe(key)
    expect(ownerSearches()).toHaveLength(1)
  })

  it('targets the current owner when assigning a replacement', async () => {
    await assignUsername(db, 'alice', 'alice', key, 'admin', null)
    expect((await getUsernameByName(db, 'current'))?.status).toBe('revoked')
    expect((await getUsernameByName(db, 'alice'))?.pubkey).toBe(key)
    expect(ownerSearches()).toHaveLength(1)
  })

  it('indexes both the lookup and release when restoring a name', async () => {
    const result = await restoreUsername(db, 'previous', key, null, null)
    expect(result?.releasedUsernameCanonical).toBe('current')
    expect(ownerSearches()).toHaveLength(2)
  })

  it('indexes both the import lookup and its insert guard', async () => {
    const name = { display: 'alice', canonical: 'alice' }
    const result = await allocateImportedName(db, name, 'd'.repeat(64), [], {}, 100)
    expect(result).toMatchObject({ kind: 'assigned', created: true })
    expect(ownerSearches()).toHaveLength(2)
  })
})
