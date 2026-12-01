// ABOUTME: Resolves a username against the blocklist. Deterministic hits never
// ABOUTME: call out. Ambiguous names are judged once, then cached, and refused
// ABOUTME: if the judgment cannot be made.

import { classifyName, compileTerm, reportedCategory, type ListedTerm } from './blocklist-match'
import { formatReading, readingsFor, type Reading } from './segment'
import { getLexicon } from './lexicon'
import { JudgmentUnavailable, JUDGMENT_POLICY, judgeIntent, judgeProposal, type JudgmentAI } from './judgment'
import {
  getBlockVerdict,
  getBlocklistVersion,
  listReservedWordsForMatch,
  proposalExists,
  proposeBlockWord,
  putBlockVerdict,
  tryConsumeJudgmentCall,
} from '../db/block-verdicts'

export interface BlockEnv {
  AI?: JudgmentAI
  JUDGMENT_BLOCK_MIN?: string
  JUDGMENT_PROPOSE_MIN?: string
  JUDGMENT_MAX_CALLS_PER_MINUTE?: string
}

export type BlockOutcome =
  | { kind: 'clear' }
  | { kind: 'reserved'; category: string | null }
  | { kind: 'unavailable' }

const DEFAULT_CALLS_PER_MINUTE = 30

function parseUnit(value: string | undefined): number | undefined {
  if (value === undefined || value.trim() === '') return undefined
  const n = Number(value)
  if (!Number.isFinite(n) || n <= 0 || n > 1) return undefined
  return n
}

function parseCap(value: string | undefined): number {
  if (value === undefined || value.trim() === '') return DEFAULT_CALLS_PER_MINUTE
  const n = Number(value)
  if (!Number.isInteger(n) || n < 0) return 0
  return n
}

function termMatcher(term: ListedTerm): (span: string) => boolean {
  const pattern = new RegExp(`^(?:${compileTerm(term.word, term.rules).source})$`)
  return (span) => pattern.test(span)
}

function proposalCandidate(reading: Reading | null, flagged: string, listed: Set<string>): string | null {
  if (!reading) return null
  const candidates = reading.segments
    .filter((segment) => /^[a-z]{4,}$/.test(segment) && segment !== flagged && !listed.has(segment))
    .sort((a, b) => b.length - a.length)
  return candidates[0] ?? null
}

/**
 * The category a reserved refusal can report for these terms, or null when it
 * cannot be known. The label is the trimmed category the list stores. A
 * deterministic block knows the terms that matched, but a cached verdict
 * records only that judgment blocked the name, so a label is reported only
 * when every term involved shares one category.
 */
function refusedCategory(words: string[], terms: ListedTerm[]): string | null {
  let category: string | null = null
  for (const word of words) {
    const term = terms.find((item) => item.word === word)
    if (!term) return null
    const label = reportedCategory(term.category)
    if (!label) return null
    if (category === null) category = label
    else if (category !== label) return null
  }
  return category
}

async function maybePropose(
  db: D1Database,
  env: BlockEnv,
  ai: JudgmentAI,
  reading: Reading | null,
  flagged: string,
  listed: Set<string>,
  now: () => number
): Promise<void> {
  const min = parseUnit(env.JUDGMENT_PROPOSE_MIN)
  if (min === undefined) return
  const word = proposalCandidate(reading, flagged, listed)
  if (!word) return
  if (await proposalExists(db, word)) return
  const allowed = await tryConsumeJudgmentCall(db, Math.floor(now() / 60), parseCap(env.JUDGMENT_MAX_CALLS_PER_MINUTE))
  if (!allowed) return
  try {
    const answer = await judgeProposal(ai, word)
    if (answer.noul >= min) await proposeBlockWord(db, word, answer.noul, now())
  } catch (error) {
    if (!(error instanceof JudgmentUnavailable)) throw error
  }
}

/**
 * Deterministic block or clear returns immediately. Ambiguous names are refused
 * when a configured judgment fails. Without a binding or threshold the second
 * layer is disabled: ambiguous names are clear, and only scoped hits block.
 * A verdict is cached only after a real judgment, keyed by blocklist version.
 */
export async function resolveUsernameBlock(
  db: D1Database,
  canonical: string,
  env: BlockEnv,
  now: number | (() => number) = () => Math.floor(Date.now() / 1000),
  allowJudgment = true
): Promise<BlockOutcome> {
  const clock = () => typeof now === 'function' ? now() : now
  // Observe the version before reading terms. An edit during the read must not
  // let a verdict based on older terms poison the newly edited version's cache.
  const version = await getBlocklistVersion(db)
  const terms = await listReservedWordsForMatch(db)
  const classification = classifyName(canonical, terms)
  if (classification.verdict === 'blocked') {
    return { kind: 'reserved', category: refusedCategory(classification.blocked, terms) }
  }
  if (classification.verdict === 'clear') return { kind: 'clear' }

  if (!env.AI || env.JUDGMENT_BLOCK_MIN === undefined || env.JUDGMENT_BLOCK_MIN.trim() === '') {
    return { kind: 'clear' }
  }
  const threshold = parseUnit(env.JUDGMENT_BLOCK_MIN)
  if (threshold === undefined) return { kind: 'unavailable' }
  // A provider or question change must not reuse a previous model's verdict,
  // even if its numeric threshold and the blocklist version happen to match.
  const policyKey = `${JUDGMENT_POLICY}:${threshold}`

  const cached = await getBlockVerdict(db, canonical, version, policyKey)
  if (cached === 'blocked') {
    // The cache does not say which embedded term was judged, so the refusal
    // can name a category only when they all share one.
    return { kind: 'reserved', category: refusedCategory(classification.embedded, terms) }
  }
  if (cached === 'clear') return { kind: 'clear' }
  if (!allowJudgment) return { kind: 'unavailable' }

  const listed = new Set(terms.map((term) => term.word))
  const cap = parseCap(env.JUDGMENT_MAX_CALLS_PER_MINUTE)
  let blocked = false
  let score: number | null = null
  let guilty: { word: string; reading: Reading | null } | null = null

  const embedded = classification.embedded
  for (const word of embedded) {
    const term = terms.find((item) => item.word === word)
    if (!term) return { kind: 'unavailable' }
    const allowed = await tryConsumeJudgmentCall(db, Math.floor(clock() / 60), cap)
    if (!allowed) return { kind: 'unavailable' }
    const pair = readingsFor(canonical, getLexicon(), termMatcher(term))
    try {
      const answer = await judgeIntent(
        env.AI,
        canonical,
        word,
        formatReading(pair.withWord),
        formatReading(pair.withoutWord)
      )
      // A name is blocked if any completed intent call reaches the threshold.
      // Retain the highest observed score, including the triggering score when
      // a block stops further calls. Clear verdicts include every embedded term.
      score = Math.max(score ?? 0, answer.noul)
      if (answer.noul >= threshold) {
        blocked = true
        guilty = { word, reading: pair.withWord }
        break
      }
    } catch (error) {
      if (error instanceof JudgmentUnavailable) return { kind: 'unavailable' }
      throw error
    }
  }

  // Reaching this point without a block means every embedded word was judged.
  if (score === null) return { kind: 'unavailable' }
  await putBlockVerdict(db, canonical, version, policyKey, blocked ? 'blocked' : 'clear', clock(), score)
  if (blocked && guilty) {
    await maybePropose(db, env, env.AI, guilty.reading, guilty.word, listed, clock)
  }
  // A live judgment knows the embedded term that crossed the threshold, so
  // this refusal names its category; a cached one (above) usually cannot.
  return blocked
    ? { kind: 'reserved', category: guilty ? refusedCategory([guilty.word], terms) : null }
    : { kind: 'clear' }
}
