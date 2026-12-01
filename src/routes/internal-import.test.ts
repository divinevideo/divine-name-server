import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import internalImport from './internal-import'
import { finalizeReleaseAttempt, prepareReleaseAttempt } from '../db/queries'
import { createSqliteD1, seedUsername, sqliteAvailable, type SqliteDb } from '../db/sqlite-test-helpers'
import { reconcileUsernameFastly } from '../utils/username-fastly-reconcile'
import { putBlockVerdict } from '../db/block-verdicts'
import { JUDGMENT_POLICY } from '../utils/judgment'
import { resolveUsernameBlock, type BlockEnv } from '../utils/name-block'

vi.mock('../utils/username-fastly-reconcile', () => ({ reconcileUsernameFastly: vi.fn().mockResolvedValue(undefined) }))
// Pass-through, so a test can see which spelling of the name gets classified.
vi.mock('../utils/name-block', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../utils/name-block')>()
  return { ...actual, resolveUsernameBlock: vi.fn(actual.resolveUsernameBlock) }
})

describe.skipIf(!sqliteAvailable())('ownership-checked import', () => {
  let db: D1Database
  let sqlite: SqliteDb
  const pubkey = 'a'.repeat(64)
  beforeEach(() => {
    ;({ db, sqlite } = createSqliteD1())
    vi.clearAllMocks()
  })
  afterEach(() => sqlite.close())
  function request(body: unknown, token: string | null = 'import-test', configured = true, env: BlockEnv = {}, database: D1Database = db) {
    return internalImport.request('/username/import', {
      method: 'POST', headers: token ? { Authorization: `Bearer ${token}` } : {}, body: JSON.stringify(body),
    }, { DB: database, USERNAME_IMPORT_TOKEN: configured ? 'import-test' : undefined, ...env })
  }
  function importAs(name: string, env: BlockEnv = {}) {
    return request({ name, pubkey }, 'import-test', true, env)
  }
  function reserve(word: string, scope: 'whole' | 'token', category = 'slur') {
    sqlite.prepare('INSERT INTO reserved_words (word, category, created_at, match_scope) VALUES (?, ?, 1, ?)').run(word, category, scope)
  }
  function judgment() {
    const run = vi.fn(async () => ({ model: 'clef', answers: { meant: { type: 'noul', noul: 0.9 } } }))
    return { AI: { run }, JUDGMENT_BLOCK_MIN: '0.5', run }
  }
  const rowCount = () => (sqlite.prepare('SELECT COUNT(*) AS n FROM usernames').get() as { n: number }).n

  it('allocates an unassigned reservation to the restored creator', async () => {
    seedUsername(sqlite, { name: 'alice', status: 'reserved' })
    const response = await request({ name: 'alice', pubkey, allocate: true })
    expect(response.status).toBe(201)
    expect(await response.json()).toMatchObject({ ok: true, name: 'alice' })
    expect(sqlite.prepare('SELECT status,pubkey,claim_source FROM usernames').get())
      .toEqual({ status: 'active', pubkey, claim_source: 'vine-import' })
  })

  it('allocates a stable alternative when another creator owns the requested name', async () => {
    const previous = 'b'.repeat(64)
    seedUsername(sqlite, { name: 'alice', pubkey: previous })
    const first = await request({ name: 'alice', pubkey, allocate: true })
    expect(first.status).toBe(201)
    expect(await first.json()).toMatchObject({ ok: true, name: 'alice-aaaaaaaaaaaa' })
    expect(sqlite.prepare("SELECT pubkey FROM usernames WHERE name='alice'").get()).toEqual({ pubkey: previous })
    const replay = await request({ name: 'alice', pubkey, allocate: true })
    expect(replay.status).toBe(201)
    expect(await replay.json()).toMatchObject({ name: 'alice-aaaaaaaaaaaa' })
    expect(rowCount()).toBe(2)
  })

  it('returns the name this pubkey already owns rather than allocating another', async () => {
    seedUsername(sqlite, { name: 'already-owned', pubkey })
    const response = await request({ name: 'alice', pubkey, allocate: true })
    expect(response.status).toBe(201)
    expect(await response.json()).toMatchObject({ name: 'already-owned' })
    expect(rowCount()).toBe(1)
  })

  it('does not consume an email-backed reservation when allocating an alternative', async () => {
    seedUsername(sqlite, { name: 'alice', status: 'reserved' })
    sqlite.prepare("UPDATE usernames SET reservation_email='synthetic@example.test' WHERE name='alice'").run()
    const response = await request({ name: 'alice', pubkey, allocate: true })
    expect(response.status).toBe(201)
    expect(await response.json()).toMatchObject({ name: 'alice-aaaaaaaaaaaa' })
    expect(sqlite.prepare("SELECT status,pubkey,reservation_email FROM usernames WHERE name='alice'").get())
      .toEqual({ status: 'reserved', pubkey: null, reservation_email: 'synthetic@example.test' })
  })

  describe('opt-in allocation safeguards', () => {
    const allocate = (name: string, env: BlockEnv = {}) => request({ name, pubkey, allocate: true }, 'import-test', true, env)

    it.each([undefined, 'reserved', 'active'])('blocks hate-related terms even with an existing %s row', async status => {
      if (status) seedUsername(sqlite, { name: 'kkk', status, pubkey: status === 'active' ? pubkey : null })
      const before = sqlite.prepare('SELECT * FROM usernames').all()
      const { run, ...env } = judgment()
      for (const name of ['kkk', 'KKK', 'my-kkk']) {
        const response = await allocate(name, env)
        expect(response.status).toBe(409)
        expect(await response.json()).toMatchObject({ code: 'reserved', category: 'offensive' })
      }
      expect(sqlite.prepare('SELECT * FROM usernames').all()).toEqual(before)
      expect(run).not.toHaveBeenCalled()
      expect(reconcileUsernameFastly).not.toHaveBeenCalled()
    })

    it.each(['active', 'reserved', 'held', 'burned', 'revoked', 'pending-release'])('preserves another pubkey on a %s row', async status => {
      seedUsername(sqlite, { name: 'alice', status, pubkey: 'b'.repeat(64) })
      const before = sqlite.prepare("SELECT * FROM usernames WHERE name='alice'").get()
      const response = await allocate('alice')
      expect(response.status).toBe(201)
      expect(await response.json()).toMatchObject({ name: 'alice-aaaaaaaaaaaa' })
      expect(sqlite.prepare("SELECT * FROM usernames WHERE name='alice'").get()).toEqual(before)
    })

    it('keeps deleted and pending-release identities out of allocation', async () => {
      seedUsername(sqlite, { name: 'alice', pubkey })
      const attemptId = 'allocation-delete-attempt'
      await prepareReleaseAttempt(db, pubkey, 'alice', attemptId, Math.floor(Date.now() / 1000) + 3600)
      expect((await allocate('new-name')).status).toBe(409)
      await finalizeReleaseAttempt(db, attemptId, 'deletion-coordinator')
      const response = await allocate('new-name')
      expect(response.status).toBe(409)
      expect(await response.json()).toMatchObject({ code: 'taken' })
      expect(rowCount()).toBe(1)
      expect(reconcileUsernameFastly).not.toHaveBeenCalled()
    })

    it('checks policy on a previously assigned alternative', async () => {
      seedUsername(sqlite, { name: 'already-owned', pubkey })
      reserve('already-owned', 'whole')
      const response = await allocate('alice')
      expect(response.status).toBe(409)
      expect(await response.json()).toMatchObject({ code: 'reserved', category: 'slur' })
      expect(rowCount()).toBe(1)
    })

    it('never spends the judgment budget to allocate an ambiguous name', async () => {
      reserve('zxqword', 'token')
      seedUsername(sqlite, { name: 'zxqwordextra', status: 'reserved' })
      const { run, ...env } = judgment()
      const response = await allocate('zxqwordextra', env)
      expect(response.status).toBe(409)
      expect(await response.json()).toMatchObject({ code: 'unavailable' })
      expect(sqlite.prepare('SELECT status,pubkey FROM usernames').get()).toEqual({ status: 'reserved', pubkey: null })
      expect(run).not.toHaveBeenCalled()
    })

    it('uses the next alternative on collision and bounds exhaustion', async () => {
      seedUsername(sqlite, { name: 'alice', pubkey: 'b'.repeat(64) })
      seedUsername(sqlite, { name: 'alice-aaaaaaaaaaaa', status: 'held' })
      const response = await allocate('alice')
      expect(response.status).toBe(201)
      expect(await response.json()).toMatchObject({ name: 'alice-aaaaaaaaaaaa-2' })
    })

    it('returns unavailable when all bounded alternatives are occupied', async () => {
      seedUsername(sqlite, { name: 'alice', status: 'held' })
      for (let i = 0; i < 8; i++) seedUsername(sqlite, { name: `alice-aaaaaaaaaaaa${i ? `-${i + 1}` : ''}`, status: 'held' })
      const before = sqlite.prepare('SELECT * FROM usernames').all()
      const response = await allocate('alice')
      expect(response.status).toBe(409)
      expect(await response.json()).toMatchObject({ code: 'unavailable' })
      expect(sqlite.prepare('SELECT * FROM usernames').all()).toEqual(before)
    })

    it('does not assign a generated alternative blocked by policy', async () => {
      seedUsername(sqlite, { name: 'alice', status: 'held' })
      reserve('alice-aaaaaaaaaaaa', 'whole')
      const response = await allocate('alice')
      expect(response.status).toBe(201)
      expect(await response.json()).toMatchObject({ name: 'alice-aaaaaaaaaaaa-2' })
    })

    it.each(['a'.repeat(63), 'Café'])('uses a valid DNS label for a collision on %s', async name => {
      const { canonical } = (await import('../utils/validation')).validateUsername(name)
      seedUsername(sqlite, { name: canonical, status: 'held' })
      const response = await allocate(name)
      expect(response.status).toBe(201)
      const answer = await response.json() as { name: string }
      expect(answer.name.length).toBeLessThanOrEqual(63)
      expect(new URL(`https://${answer.name}.test`).hostname).toBe(`${answer.name}.test`)
      expect(answer.name).toMatch(/-aaaaaaaaaaaa$/)
    })

    it('reuses a concurrent assignment for the same pubkey without another name', async () => {
      const results = await Promise.all(['alice', 'bob'].map(name => allocate(name)))
      expect(results.map(response => response.status)).toEqual([201, 201])
      expect((await results[0].json() as { name: string }).name).toBe((await results[1].json() as { name: string }).name)
      expect(rowCount()).toBe(1)
    })

    it('serializes two reservation activations for one pubkey without a constraint error', async () => {
      seedUsername(sqlite, { name: 'alice', status: 'reserved' })
      seedUsername(sqlite, { name: 'bob', status: 'reserved' })
      const results = await Promise.all(['alice', 'bob'].map(name => allocate(name)))
      expect(results.map(response => response.status)).toEqual([201, 201])
      expect((await results[0].json() as { name: string }).name).toBe((await results[1].json() as { name: string }).name)
      expect(sqlite.prepare("SELECT COUNT(*) AS n FROM usernames WHERE status='active'").get()).toEqual({ n: 1 })
      expect(sqlite.prepare("SELECT COUNT(*) AS n FROM usernames WHERE status='reserved'").get()).toEqual({ n: 1 })
    })

    it('honors an exact policy block added after the allocation policy read', async () => {
      const racing: D1Database = Object.create(db)
      racing.prepare = (sql: string) => {
        if (sql.includes('INSERT INTO usernames')) reserve('zxqracer', 'whole')
        return db.prepare(sql)
      }
      const response = await request({ name: 'zxqracer', pubkey, allocate: true }, 'import-test', true, {}, racing)
      expect(response.status).toBe(409)
      expect(await response.json()).toMatchObject({ code: 'reserved', category: 'slur' })
      expect(rowCount()).toBe(0)
    })
  })

  // The import has to refuse whatever a self-service claim refuses as reserved,
  // without spending the judgment budget that live sign-ups share.
  describe('reserved-word rules', () => {
    it('refuses a token-scoped term inside a longer name', async () => {
      reserve('zxqword', 'token')
      const res = await importAs('aa-zxqword')
      expect(res.status).toBe(409)
      expect(await res.json()).toMatchObject({ ok: false, code: 'reserved', category: 'slur' })
      expect(rowCount()).toBe(0)
      expect(reconcileUsernameFastly).not.toHaveBeenCalled()
    })
    // The label is trimmed: production categories are free text and at least
    // one stored row carries a trailing space.
    it('reports the category of the refusing term with surrounding whitespace trimmed', async () => {
      reserve('zxqword', 'token', 'Foul Language ')
      const res = await importAs('aa-zxqword')
      expect(res.status).toBe(409)
      expect(await res.json()).toMatchObject({ ok: false, code: 'reserved', category: 'Foul Language' })
    })
    // Mixed case: classification has to read the canonical form, not the display.
    it('classifies the canonical form of a mixed-case name', async () => {
      reserve('zxqword', 'token')
      const res = await importAs('AA-ZxqWord')
      expect(res.status).toBe(409)
      expect(await res.json()).toMatchObject({ ok: false, code: 'reserved' })
      expect(rowCount()).toBe(0)
    })
    // Lowercasing the display matches canonical for ASCII only. A Unicode name's
    // canonical is punycode, and that is the spelling a claim classifies.
    it('classifies the punycode canonical of a Unicode name', async () => {
      expect((await importAs('Café')).status).toBe(201)
      const canonical = (sqlite.prepare('SELECT username_canonical AS c FROM usernames').get() as { c: string }).c
      expect(canonical).toMatch(/^xn--/)
      expect(resolveUsernameBlock).toHaveBeenCalledWith(expect.anything(), canonical, expect.anything(), expect.anything(), false)
    })
    it('refuses a digit-for-letter respelling of a reserved word', async () => {
      reserve('zxqword', 'whole')
      const res = await importAs('zxqw0rd')
      expect(res.status).toBe(409)
      expect(await res.json()).toMatchObject({ ok: false, code: 'reserved' })
      expect(rowCount()).toBe(0)
    })
    it('refuses an exact reserved match', async () => {
      const res = await importAs('admin')
      expect(res.status).toBe(409)
      expect(await res.json()).toMatchObject({ ok: false, code: 'reserved', category: 'system' })
      expect(rowCount()).toBe(0)
    })
    it('refuses an ambiguous name it cannot confirm clear, without calling the judgment model', async () => {
      reserve('zxqword', 'token')
      const { run, ...env } = judgment()
      const res = await importAs('zxqwordextra', env)
      expect(res.status).toBe(409)
      expect(await res.json()).toMatchObject({ ok: false, code: 'unavailable' })
      expect(run).not.toHaveBeenCalled()
      expect(rowCount()).toBe(0)
    })
    // Another pubkey's row would make the insert answer taken; the check has
    // to refuse first, and the insert must not run.
    it('reports unavailable ahead of taken for a name another pubkey holds', async () => {
      seedUsername(sqlite, { name: 'zxqwordextra', pubkey: 'b'.repeat(64) })
      reserve('zxqword', 'token')
      const { run, ...env } = judgment()
      const guarded: D1Database = Object.create(db)
      guarded.prepare = (sql: string) => {
        if (sql.includes('INSERT INTO usernames')) throw new Error('insert ran after an unavailable verdict')
        return db.prepare(sql)
      }
      const res = await request({ name: 'zxqwordextra', pubkey }, 'import-test', true, env, guarded)
      expect(res.status).toBe(409)
      expect(await res.json()).toMatchObject({ ok: false, code: 'unavailable' })
      expect(run).not.toHaveBeenCalled()
    })
    it('follows a cached verdict for an ambiguous name', async () => {
      reserve('zxqword', 'token')
      const { run, ...env } = judgment()
      await putBlockVerdict(db, 'zxqwordextra', 1, `${JUDGMENT_POLICY}:0.5`, 'blocked', 1, 0.9)
      await putBlockVerdict(db, 'zxqwordother', 1, `${JUDGMENT_POLICY}:0.5`, 'clear', 1, 0.1)
      const blocked = await importAs('zxqwordextra', env)
      expect(blocked.status).toBe(409)
      expect(await blocked.json()).toMatchObject({ ok: false, code: 'reserved', category: 'slur' })
      expect((await importAs('zxqwordother', env)).status).toBe(201)
      expect(run).not.toHaveBeenCalled()
    })
    // The verdict is keyed by threshold, so a malformed one has no key to read.
    it('refuses an ambiguous name as unavailable under a malformed threshold, even with a cached clear verdict', async () => {
      reserve('zxqword', 'token')
      const { run, ...env } = judgment()
      await putBlockVerdict(db, 'zxqwordother', 1, `${JUDGMENT_POLICY}:0.5`, 'clear', 1, 0.1)
      const res = await importAs('zxqwordother', { ...env, JUDGMENT_BLOCK_MIN: 'oops' })
      expect(res.status).toBe(409)
      expect(await res.json()).toMatchObject({ ok: false, code: 'unavailable' })
      expect(rowCount()).toBe(0)
      expect(run).not.toHaveBeenCalled()
    })
    // Same as claims: with no judgment configured, only scoped hits block.
    it('imports an ambiguous name when judgment is not configured', async () => {
      reserve('zxqword', 'token')
      expect((await importAs('zxqwordextra')).status).toBe(201)
    })
    it('imports a clean name unchanged', async () => {
      reserve('zxqword', 'token')
      const { run, ...env } = judgment()
      const res = await importAs('plainname', env)
      expect(res.status).toBe(201)
      expect(await res.json()).toEqual({ ok: true, name: 'plainname', claim_source: 'vine-import' })
      expect(run).not.toHaveBeenCalled()
    })
    // A term added after classification read the list is still caught by the
    // insert's own exact-match guard, and is still reported as reserved.
    it('reports reserved when the insert guard catches a term added mid-request', async () => {
      const racing: D1Database = Object.create(db)
      racing.prepare = (sql: string) => {
        if (sql.includes('INSERT INTO usernames')) reserve('zxqracer', 'whole')
        return db.prepare(sql)
      }
      // Mixed case: the lookup has to use the canonical form, not the display.
      const res = await request({ name: 'ZxqRacer', pubkey }, 'import-test', true, {}, racing)
      expect(res.status).toBe(409)
      expect(await res.json()).toMatchObject({ ok: false, code: 'reserved', category: 'slur' })
      expect(rowCount()).toBe(0)
    })
  })
  // Same rule as claims: blocking a name stops new people taking it, not the
  // active owner. Their replay is the ordinary replay refusal.
  describe('active owner replaying a name blocked since', () => {
    it('reports the replay as taken, not reserved', async () => {
      expect((await importAs('zxqword')).status).toBe(201)
      reserve('zxqword', 'whole')
      const res = await importAs('zxqword')
      expect(res.status).toBe(409)
      expect(await res.json()).toMatchObject({ ok: false, code: 'taken' })
    })
    it('reports taken where the check would answer unavailable', async () => {
      expect((await importAs('zxqwordextra')).status).toBe(201)
      reserve('zxqword', 'token')
      const { run: _run, ...env } = judgment()
      const res = await importAs('zxqwordextra', env)
      expect(res.status).toBe(409)
      expect(await res.json()).toMatchObject({ ok: false, code: 'taken' })
    })
    // A seeded row, not one this import created: any claim source, a stored
    // pubkey in another case, and no blocklist read at all on the exempt path.
    it('exempts an owner row from any source without reading the blocklist', async () => {
      seedUsername(sqlite, { name: 'aa-zxqword', pubkey: pubkey.toUpperCase() })
      reserve('zxqword', 'token')
      const guarded: D1Database = Object.create(db)
      guarded.prepare = (sql: string) => {
        if (sql.includes('blocklist_meta') || sql.includes('FROM reserved_words')) throw new Error('blocklist read on exempt path')
        return db.prepare(sql)
      }
      const res = await request({ name: 'aa-zxqword', pubkey }, 'import-test', true, {}, guarded)
      expect(res.status).toBe(409)
      expect(await res.json()).toMatchObject({ ok: false, code: 'taken' })
    })
    // The owner lookup has to use the canonical form: a Unicode name's display
    // and canonical (punycode) spellings share no lowercase form.
    it('finds the owner row by the canonical form of a Unicode name', async () => {
      expect((await importAs('Café')).status).toBe(201)
      const canonical = (sqlite.prepare('SELECT username_canonical AS c FROM usernames').get() as { c: string }).c
      expect(canonical).toMatch(/^xn--/)
      reserve(canonical, 'whole')
      const res = await importAs('Café')
      expect(res.status).toBe(409)
      expect(await res.json()).toMatchObject({ ok: false, code: 'taken' })
    })
    it('still reports reserved to another pubkey', async () => {
      expect((await importAs('zxqword')).status).toBe(201)
      reserve('zxqword', 'whole')
      const res = await request({ name: 'zxqword', pubkey: 'b'.repeat(64) })
      expect(res.status).toBe(409)
      expect(await res.json()).toMatchObject({ ok: false, code: 'reserved', category: 'slur' })
    })
    // A token term, so the insert's exact-match lookup cannot answer reserved
    // on the classification's behalf.
    it.each(['revoked', 'pending-release', 'reserved', 'burned'])('does not exempt the same pubkey on a %s row', async status => {
      seedUsername(sqlite, { name: 'aa-zxqword', pubkey, status })
      reserve('zxqword', 'token')
      const res = await importAs('aa-zxqword')
      expect(res.status).toBe(409)
      expect(await res.json()).toMatchObject({ ok: false, code: 'reserved' })
    })
  })
  it('reports a name held by another pubkey as taken', async () => {
    seedUsername(sqlite, { name: 'alice', pubkey: 'b'.repeat(64) })
    const res = await importAs('alice')
    expect(res.status).toBe(409)
    expect(await res.json()).toMatchObject({ ok: false, code: 'taken' })
  })
  // The importer's replay of a name the pubkey already holds is not told apart
  // from a name someone else holds.
  it('reports a replay of the same pubkey and name as taken', async () => {
    expect((await importAs('alice')).status).toBe(201)
    const res = await importAs('alice')
    expect(res.status).toBe(409)
    expect(await res.json()).toMatchObject({ ok: false, code: 'taken' })
  })
  it('requires its dedicated service credential', async () => {
    expect((await request({ name: 'alice', pubkey }, null)).status).toBe(401)
    expect((await request({ name: 'alice', pubkey }, 'atproto-test')).status).toBe(401)
    expect((await request({ name: 'alice', pubkey }, 'import-test', false)).status).toBe(503)
    expect(sqlite.prepare('SELECT * FROM usernames').all()).toHaveLength(0)
  })
  it('inserts canonical provenance once and never re-syncs a skipped assignment', async () => {
    expect((await request({ name: 'Alice', pubkey })).status).toBe(201)
    expect(sqlite.prepare('SELECT name, claim_source, pubkey FROM usernames').get()).toEqual({ name: 'alice', claim_source: 'vine-import', pubkey })
    expect(reconcileUsernameFastly).toHaveBeenCalledWith(expect.objectContaining({ DB: db }), 'alice')
    expect((await request({ name: 'ALICE', pubkey: 'b'.repeat(64) })).status).toBe(409)
    expect((await request({ name: 'alice', pubkey })).status).toBe(409)
    expect(reconcileUsernameFastly).toHaveBeenCalledTimes(1)
  })
  // The importer sends the creator's own casing and relies on this: the name is
  // shown as sent (profile pages, the by-pubkey lookup) and only the canonical
  // form is lowercased.
  it('stores the name as sent for display and lowercases only the canonical form', async () => {
    expect((await request({ name: 'JaneDoe', pubkey })).status).toBe(201)
    expect(sqlite.prepare('SELECT name, username_display, username_canonical FROM usernames').get())
      .toEqual({ name: 'janedoe', username_display: 'JaneDoe', username_canonical: 'janedoe' })
  })
  // The row is committed before the sync runs. Answering 500 would make the
  // caller stop, and its retry could only replay as a 409 conflict.
  it('still answers 201 when syncing the committed name to Fastly fails', async () => {
    vi.mocked(reconcileUsernameFastly).mockRejectedValueOnce(new Error('D1 unavailable'))
    const log = vi.spyOn(console, 'error').mockImplementation(() => {})
    expect((await request({ name: 'alice', pubkey })).status).toBe(201)
    expect(sqlite.prepare('SELECT name, status FROM usernames').all()).toEqual([{ name: 'alice', status: 'active' }])
    expect(log).toHaveBeenCalledWith('Username import KV sync deferred for alice:', 'D1 unavailable')
    log.mockRestore()
  })
  it.each(['active', 'reserved', 'held', 'burned', 'revoked', 'pending-release'])('cannot replace %s ownership', async status => {
    seedUsername(sqlite, { name: 'alice', pubkey: 'b'.repeat(64), status })
    const res = await request({ name: 'alice', pubkey })
    expect(res.status).toBe(409)
    expect(await res.json()).toMatchObject({ ok: false, code: 'taken' })
    expect(sqlite.prepare('SELECT status, pubkey FROM usernames').get()).toEqual({ status, pubkey: 'b'.repeat(64) })
    expect(reconcileUsernameFastly).not.toHaveBeenCalled()
  })
  // Finalizing a deletion clears the released row's pubkey, so the one-owned-name
  // index no longer sees it. The import has no consent to rebuild a public
  // identity the deletion removed, so the attempt ledger has to stop it.
  it('does not recreate a public name for a pubkey whose owner deleted their account', async () => {
    seedUsername(sqlite, { name: 'cool_dude', pubkey })
    const attemptId = 'delete-attempt-00000001'
    const expiresAt = Math.floor(Date.now() / 1000) + 3600
    expect((await prepareReleaseAttempt(db, pubkey, 'cool_dude', attemptId, expiresAt)).outcome).toBe('transitioned')
    expect((await finalizeReleaseAttempt(db, attemptId, 'deletion-coordinator')).outcome).toBe('transitioned')
    expect(sqlite.prepare('SELECT status, pubkey FROM usernames').get()).toEqual({ status: 'held', pubkey: null })

    const refused = await request({ name: 'cool-dude', pubkey })
    expect(refused.status).toBe(409)
    expect(await refused.json()).toMatchObject({ ok: false, code: 'taken' })
    expect((await request({ name: 'cool-dude', pubkey: pubkey.toUpperCase() })).status).toBe(409)
    expect(sqlite.prepare("SELECT COUNT(*) AS n FROM usernames WHERE status = 'active'").get()).toEqual({ n: 0 })
    expect(reconcileUsernameFastly).not.toHaveBeenCalled()

    // Another pubkey importing the same name is unaffected.
    expect((await request({ name: 'cool-dude', pubkey: 'b'.repeat(64) })).status).toBe(201)
  })
  it('preserves the one-owned-name-per-pubkey constraint and reserved words', async () => {
    seedUsername(sqlite, { name: 'alice', pubkey })
    const second = await request({ name: 'bob', pubkey: pubkey.toUpperCase() })
    expect(second.status).toBe(409)
    expect(await second.json()).toMatchObject({ ok: false, code: 'taken' })
    // Owning another active name does not exempt the pubkey from the blocklist.
    reserve('zxqword', 'whole')
    const blocked = await importAs('zxqword')
    expect(blocked.status).toBe(409)
    expect(await blocked.json()).toMatchObject({ ok: false, code: 'reserved' })
    expect((await request({ name: 'admin', pubkey: 'b'.repeat(64) })).status).toBe(409)
    expect(reconcileUsernameFastly).not.toHaveBeenCalled()
  })
  it.each([
    ['a name with a dot', { name: 'a.b', pubkey }],
    ['a malformed pubkey', { name: 'alice', pubkey: 'bad' }],
    ['relays that are not a list', { name: 'alice', pubkey, relays: 'bad' }],
  ])('rejects invalid input: %s', async (_label, body) => {
    expect((await request(body)).status).toBe(400)
    expect(reconcileUsernameFastly).not.toHaveBeenCalled()
  })
})
