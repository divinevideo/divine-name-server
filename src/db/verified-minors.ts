// ABOUTME: Accounts marked as minors, as relay-manager's protected-minor registry reports them.
// ABOUTME: A marked account cannot receive Lightning payments; marking also removes its registration.

/**
 * Record the mark and remove the account's Lightning registration in one
 * transaction, so no request sees the mark without the removal.
 *
 * Quotes already issued stay, claimed or not: one may hold a payment the
 * account's wallet can still collect. Sending the same mark again keeps the
 * first `marked_at`.
 */
export async function markVerifiedMinor(
  db: D1Database,
  pubkey: string,
  now: number
): Promise<{ registrationRemoved: boolean }> {
  const [, removed] = await db.batch([
    db.prepare('INSERT INTO verified_minors (pubkey, marked_at) VALUES (?, ?) ON CONFLICT(pubkey) DO NOTHING')
      .bind(pubkey, now),
    db.prepare('DELETE FROM lightning_wallets WHERE pubkey = ?').bind(pubkey),
  ])
  return { registrationRemoved: (removed.meta.changes ?? 0) > 0 }
}

/** Lift the mark. The registration it removed is not restored; the account's wallet registers again itself. */
export async function clearVerifiedMinor(db: D1Database, pubkey: string): Promise<void> {
  await db.prepare('DELETE FROM verified_minors WHERE pubkey = ?').bind(pubkey).run()
}

/**
 * Whether the account is marked.
 *
 * Migrations are applied by hand, separately from deploys. Until migration
 * 0020 has run there is no table to hold a mark, and the route that records
 * one fails, so a missing table means no account is marked. Answering false
 * then keeps Lightning working for everyone else instead of failing every
 * lookup. Any other failure is thrown, so the caller fails closed.
 */
export async function isVerifiedMinor(db: D1Database, pubkey: string): Promise<boolean> {
  try {
    const row = await db.prepare('SELECT 1 AS marked FROM verified_minors WHERE pubkey = ?').bind(pubkey).first()
    return row !== null
  } catch (error) {
    // TODO(#121): drop this fallback once a deploy can no longer run ahead of its migrations.
    if (!/no such table: verified_minors/i.test(String(error))) throw error
    console.error('verified_minors table is missing; apply migration 0020')
    return false
  }
}
