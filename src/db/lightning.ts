// ABOUTME: Queries for Lightning address registrations and the mint quotes issued for them.
// ABOUTME: Quote rows are the only record of a payment until the recipient's wallet claims it.

import type { Username } from './queries'

export interface LightningWallet {
  pubkey: string
  mint_url: string
  wallet_pubkey: string
  created_at: number
  updated_at: number
}

export interface LightningMintQuote {
  mint_url: string
  quote_id: string
  pubkey: string
  wallet_pubkey: string
  amount_sats: number
  comment: string | null
  created_at: number
  expires_at: number | null
  collected_at: number | null
  checked_at: number | null
}

export interface MintQuoteRef {
  mintUrl: string
  quoteId: string
}

export async function getLightningWallet(db: D1Database, pubkey: string): Promise<LightningWallet | null> {
  return db.prepare('SELECT * FROM lightning_wallets WHERE pubkey = ?').bind(pubkey).first<LightningWallet>()
}

/**
 * Create or replace an account's registration, keeping its original `created_at`,
 * only while the referenced username row is still active for this pubkey and
 * the account is not marked as a minor (enforced by migration 0020).
 *
 * Returns null if the account is marked or the username was released, revoked,
 * or reassigned concurrently (for example while an upstream account-status check
 * was in flight), so a late write cannot recreate the registration. It does not
 * cover a write that lands between the legacy `POST /api/username/release`
 * removing Lightning data and burning the name.
 */
export async function upsertLightningWalletForActiveUsername(
  db: D1Database,
  wallet: { pubkey: string; usernameId: number; mintUrl: string; walletPubkey: string },
  now: number
): Promise<LightningWallet | null> {
  const row = await db.prepare(
    `INSERT INTO lightning_wallets (pubkey, mint_url, wallet_pubkey, created_at, updated_at)
     SELECT ?, ?, ?, ?, ?
     WHERE EXISTS (
       SELECT 1 FROM usernames WHERE id = ? AND status = 'active' AND LOWER(pubkey) = ?
     )
     ON CONFLICT(pubkey) DO UPDATE SET
       mint_url = excluded.mint_url,
       wallet_pubkey = excluded.wallet_pubkey,
       updated_at = excluded.updated_at
     RETURNING *`
  ).bind(
    wallet.pubkey, wallet.mintUrl, wallet.walletPubkey, now, now,
    wallet.usernameId, wallet.pubkey
  ).first<LightningWallet>()
  return row ?? null
}

/** Remove the registration only. Quotes already issued stay, so paid ones can still be claimed. */
export async function deleteLightningWallet(db: D1Database, pubkey: string): Promise<boolean> {
  const result = await db.prepare('DELETE FROM lightning_wallets WHERE pubkey = ?').bind(pubkey).run()
  return (result.meta.changes ?? 0) > 0
}

/**
 * The one active account a name refers to, in canonical form or as given, or
 * null when no active account matches or more than one does. Rows that are not
 * active accounts (a reservation, a released name) are not candidates, so they
 * cannot make an existing account's name ambiguous.
 */
export async function findUniqueLightningUsername(
  db: D1Database,
  rawName: string,
  canonical: string | null
): Promise<Username | null> {
  const result = await db.prepare(
    `SELECT * FROM usernames
     WHERE status = 'active' AND pubkey IS NOT NULL
       AND (username_canonical IN (?, ?) OR name IN (?, ?))
     LIMIT 2`
  ).bind(rawName.toLowerCase(), canonical, rawName, canonical).all<Username>()
  return result.results.length === 1 ? result.results[0] : null
}

/** Quotes issued for a recipient since `since`, claimed or not: the rate-limit count. */
export async function countMintQuotesSince(db: D1Database, pubkey: string, since: number): Promise<number> {
  const row = await db.prepare(
    'SELECT COUNT(*) AS count FROM lightning_mint_quotes WHERE pubkey = ? AND created_at > ?'
  ).bind(pubkey, since).first<{ count: number }>()
  return row?.count ?? 0
}

/**
 * Unclaimed quotes for a recipient whose invoice can still be paid.
 *
 * Expired ones are left out on purpose: they are dead weight waiting for the
 * cleanup, and counting them would let a burst of unpaid invoices block an
 * address long after the burst ended.
 */
export async function countPayableOpenMintQuotes(db: D1Database, pubkey: string, now: number): Promise<number> {
  const row = await db.prepare(
    `SELECT COUNT(*) AS count FROM lightning_mint_quotes
     WHERE pubkey = ? AND collected_at IS NULL AND COALESCE(expires_at, created_at + 3600) > ?`
  ).bind(pubkey, now).first<{ count: number }>()
  return row?.count ?? 0
}

export async function insertMintQuoteForActiveRegistration(
  db: D1Database,
  quote: {
    mintUrl: string
    quoteId: string
    pubkey: string
    usernameId: number
    walletPubkey: string
    amountSats: number
    comment: string | null
    expiresAt: number
  },
  now: number
): Promise<boolean> {
  // Resolve and store in one write, rather than leaving a gap after a re-read.
  // Account deletion can remove the registration while the mint is answering.
  // Migration 0020 also prevents insertion for a marked account.
  const result = await db.prepare(
    `INSERT INTO lightning_mint_quotes
       (mint_url, quote_id, pubkey, wallet_pubkey, amount_sats, comment, created_at, expires_at)
     SELECT ?, ?, ?, ?, ?, ?, ?, ?
     WHERE EXISTS (
       SELECT 1 FROM lightning_wallets
       WHERE pubkey = ? AND mint_url = ? AND wallet_pubkey = ?
     ) AND EXISTS (
       SELECT 1 FROM usernames WHERE id = ? AND status = 'active' AND LOWER(pubkey) = ?
     )`
  ).bind(
    quote.mintUrl, quote.quoteId, quote.pubkey, quote.walletPubkey,
    quote.amountSats, quote.comment, now, quote.expiresAt,
    quote.pubkey, quote.mintUrl, quote.walletPubkey, quote.usernameId, quote.pubkey
  ).run()
  return (result.meta.changes ?? 0) > 0
}

/** Position of one quote in a recipient's list, for reading the list in pages. */
export interface MintQuoteCursor {
  createdAt: number
  quoteId: string
  mintUrl: string
}

/**
 * A recipient's quotes, oldest first, starting after `after` when given.
 * Claimed ones are included only on request.
 */
export async function listMintQuotes(
  db: D1Database,
  pubkey: string,
  options: { includeCollected: boolean; limit: number; after?: MintQuoteCursor }
): Promise<LightningMintQuote[]> {
  const conditions = ['pubkey = ?']
  const params: unknown[] = [pubkey]
  if (!options.includeCollected) conditions.push('collected_at IS NULL')
  if (options.after) {
    conditions.push('(created_at, quote_id, mint_url) > (?, ?, ?)')
    params.push(options.after.createdAt, options.after.quoteId, options.after.mintUrl)
  }
  const result = await db.prepare(
    `SELECT * FROM lightning_mint_quotes
     WHERE ${conditions.join(' AND ')}
     ORDER BY created_at ASC, quote_id ASC, mint_url ASC
     LIMIT ?`
  ).bind(...params, options.limit).all<LightningMintQuote>()
  return result.results ?? []
}

/**
 * Record that the recipient's wallet has dealt with these quotes.
 *
 * Scoped to the caller's own rows, and a mark rather than a delete: if a client
 * reports a quote claimed by mistake, the row is still there to recover from.
 */
export async function markMintQuotesCollected(
  db: D1Database,
  pubkey: string,
  refs: MintQuoteRef[],
  now: number
): Promise<number> {
  let updated = 0
  for (const ref of refs) {
    const result = await db.prepare(
      `UPDATE lightning_mint_quotes SET collected_at = ?
       WHERE pubkey = ? AND mint_url = ? AND quote_id = ? AND collected_at IS NULL`
    ).bind(now, pubkey, ref.mintUrl, ref.quoteId).run()
    updated += result.meta.changes ?? 0
  }
  return updated
}

/**
 * Open quotes whose invoice stopped being payable before `expiredBefore`,
 * least recently checked first so one stuck row cannot starve the rest.
 * A quote with no recorded expiry is aged from its creation time.
 */
export async function listExpiredOpenMintQuotes(
  db: D1Database,
  expiredBefore: number,
  limit: number
): Promise<LightningMintQuote[]> {
  const result = await db.prepare(
    `SELECT * FROM lightning_mint_quotes
     WHERE collected_at IS NULL AND COALESCE(expires_at, created_at) < ?
     ORDER BY COALESCE(checked_at, 0) ASC, created_at ASC
     LIMIT ?`
  ).bind(expiredBefore, limit).all<LightningMintQuote>()
  return result.results ?? []
}

export async function touchMintQuoteChecked(db: D1Database, ref: MintQuoteRef, now: number): Promise<void> {
  await db.prepare(
    'UPDATE lightning_mint_quotes SET checked_at = ? WHERE mint_url = ? AND quote_id = ?'
  ).bind(now, ref.mintUrl, ref.quoteId).run()
}

/** Mark one quote claimed without knowing its owner: the mint reported it already issued. */
export async function markMintQuoteIssued(db: D1Database, ref: MintQuoteRef, now: number): Promise<void> {
  await db.prepare(
    `UPDATE lightning_mint_quotes SET collected_at = ?, checked_at = ?
     WHERE mint_url = ? AND quote_id = ? AND collected_at IS NULL`
  ).bind(now, now, ref.mintUrl, ref.quoteId).run()
}

/** Delete one open quote. Callers must have confirmed with the mint that it was never paid. */
export async function deleteOpenMintQuote(db: D1Database, ref: MintQuoteRef): Promise<void> {
  await db.prepare(
    'DELETE FROM lightning_mint_quotes WHERE mint_url = ? AND quote_id = ? AND collected_at IS NULL'
  ).bind(ref.mintUrl, ref.quoteId).run()
}

/** Drop claimed quotes once the window for recovering from a mistaken claim has passed. */
export async function deleteCollectedMintQuotesBefore(db: D1Database, collectedBefore: number): Promise<number> {
  const result = await db.prepare(
    'DELETE FROM lightning_mint_quotes WHERE collected_at IS NOT NULL AND collected_at < ?'
  ).bind(collectedBefore).run()
  return result.meta.changes ?? 0
}

/**
 * What account deletion removes: the registration, so the address stops
 * resolving, and the record of quotes already claimed.
 *
 * Unclaimed quotes stay. One of them may hold a payment, and the account's key
 * can still list and claim it without a username. Their payer comments are
 * cleared, since nothing needs them any more. The hourly cleanup then removes
 * each one its mint reports unpaid, leaving only quotes that were actually paid.
 */
export async function deleteLightningRegistrationForPubkey(db: D1Database, pubkey: string): Promise<void> {
  await db.batch([
    db.prepare('DELETE FROM lightning_wallets WHERE pubkey = ?').bind(pubkey),
    db.prepare('DELETE FROM lightning_mint_quotes WHERE pubkey = ? AND collected_at IS NOT NULL').bind(pubkey),
    db.prepare('UPDATE lightning_mint_quotes SET comment = NULL WHERE pubkey = ? AND collected_at IS NULL').bind(pubkey),
  ])
}

/**
 * The Lightning step of account deletion, for every route that deletes an account.
 *
 * Any failure is thrown, so the caller can stop and be retried, with one
 * exception. Migrations are applied by hand, separately from deploys, and if
 * this code is live before migration 0019 has run there is nothing to remove.
 * Failing then would stall every account deletion until someone noticed, so a
 * missing `lightning_wallets` table, the first one the step touches, is logged
 * and treated as done.
 */
export async function removeLightningDataForDeletedAccount(db: D1Database, pubkey: string): Promise<void> {
  try {
    await deleteLightningRegistrationForPubkey(db, pubkey.toLowerCase())
  } catch (error) {
    if (!/no such table: lightning_wallets/i.test(String(error))) throw error
    console.error('Lightning tables are missing; apply migration 0019:', error)
  }
}
