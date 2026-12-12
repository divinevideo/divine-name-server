// ABOUTME: Hourly cleanup of Lightning address quote rows.
// ABOUTME: Removes a quote only when its mint confirms it was never paid, or long after it was claimed.

import {
  deleteCollectedMintQuotesBefore,
  deleteOpenMintQuote,
  listExpiredOpenMintQuotes,
  markMintQuoteIssued,
  touchMintQuoteChecked,
} from '../db/lightning'
import { LightningConfigError, fetchMintQuoteState, parseAllowedMints, type MintQuoteState } from './lightning'

/** How long after its invoice expired an unpaid quote is left alone before the mint is asked about it. */
export const UNPAID_QUOTE_GRACE_SECONDS = 24 * 60 * 60
/** How long a claimed quote is kept, in case the client reported it by mistake. */
export const COLLECTED_QUOTE_RETENTION_SECONDS = 30 * 24 * 60 * 60
/** Mint requests per run. Each can wait on a slow mint, and the cron also reconciles Fastly. */
const DEFAULT_CHECK_LIMIT = 20

export interface LightningPruneResult {
  collectedDeleted: number
  unpaidDeleted: number
  markedIssued: number
  kept: number
}

/**
 * A quote row is the only record that a payment is waiting at a mint, so the
 * rule is: never delete on a guess. An unpaid quote goes only when its mint
 * says UNPAID a day after the invoice stopped being payable. A paid quote stays
 * until its owner claims it. A mint that does not answer, or that has left the
 * allowlist, leaves the row where it is.
 */
export async function pruneLightningQuotes(
  env: { DB: D1Database; LIGHTNING_ALLOWED_MINTS?: string },
  now: number,
  options: { limit?: number } = {}
): Promise<LightningPruneResult> {
  const result: LightningPruneResult = { collectedDeleted: 0, unpaidDeleted: 0, markedIssued: 0, kept: 0 }
  result.collectedDeleted = await deleteCollectedMintQuotesBefore(env.DB, now - COLLECTED_QUOTE_RETENTION_SECONDS)

  let mints: string[]
  try {
    mints = parseAllowedMints(env.LIGHTNING_ALLOWED_MINTS)
  } catch (error) {
    if (!(error instanceof LightningConfigError)) throw error
    mints = []
  }
  // With no usable allowlist there is no mint this Worker may contact.
  if (mints.length === 0) return result

  const candidates = await listExpiredOpenMintQuotes(
    env.DB,
    now - UNPAID_QUOTE_GRACE_SECONDS,
    options.limit ?? DEFAULT_CHECK_LIMIT
  )
  for (const quote of candidates) {
    const ref = { mintUrl: quote.mint_url, quoteId: quote.quote_id }
    let state: MintQuoteState | null = null
    try {
      state = mints.includes(quote.mint_url) ? await fetchMintQuoteState(quote.mint_url, quote.quote_id) : null
    } catch (error) {
      // One quote that cannot be checked must not stop the others, or keep its
      // place at the front of the queue. It is kept and tried again later.
      console.error('Lightning quote check failed:', error)
    }

    if (state === 'UNPAID') {
      await deleteOpenMintQuote(env.DB, ref)
      result.unpaidDeleted += 1
    } else if (state === 'ISSUED') {
      // The owner's wallet already minted it and did not report back.
      await markMintQuoteIssued(env.DB, ref, now)
      result.markedIssued += 1
    } else {
      // Paid and waiting for its owner, or unknown. Move it to the back of the queue.
      await touchMintQuoteChecked(env.DB, ref, now)
      result.kept += 1
    }
  }
  return result
}
