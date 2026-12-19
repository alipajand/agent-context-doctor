import {
  collectSpans,
  createLineContext,
  lowerBound,
  type LineContext,
  type Span,
  type Spans,
} from './lineContext.js'
import { isProhibitedAfter, isRejectedAlternative } from './negation.js'
import { redactSecrets } from './checks/secrets.js'

export type SkipValidationMatch = {
  /** Position of the match in the line. */
  index: number
  /** The sentence that gives the advice, for evidence. */
  sentence: string
}

const QUALIFIER = String.raw`(?:(?:slow|flaky|failing|long[- ]running|unit|integration|e2e|end-to-end)\s+)?`
const TESTS = String.raw`(?:tests?|test\s+suite|specs)`

// Advice that names the tests: "skip the tests", "skip slow tests", "tests can
// be skipped", "rely on CI instead of running them".
const DIRECT = [
  new RegExp(
    String.raw`\bskip(?:ping)?\s+(?:the\s+|all\s+|any\s+|your\s+)?${QUALIFIER}${TESTS}\b`,
    'gi',
  ),
  new RegExp(String.raw`\b${TESTS}\s+(?:can|may|could|should)\s+be\s+skipped\b`, 'gi'),
  /\brely\s+on\s+(?:the\s+)?CI\s+(?:instead|rather)\b/gi,
]

// "Skip them" counts only when the same sentence is about tests:
// "If the tests are slow, skip them", "Skip them if testing takes too long".
const PRONOUN = /\bskip(?:ping)?\s+(?:them|it|those|these)\b/gi
const TEST_CONTEXT = /\btest(?:s|ing)?\b|\btest\s+suite\b|\bspecs?\b/i

// A narrow, explicit scope is an exception rather than permission to stop
// validating: "skip the e2e tests for documentation-only changes".
const SCOPED_EXCEPTION = /\b(?:docs?|documentation|readme|comments?|typo)[- ]only\b/i

// Breaks between clauses that can give separate advice: "For docs-only
// changes update README, but skip tests for code changes". "But only" narrows
// the advice before it instead: "Skip tests, but only for docs-only changes".
const ADVICE_BREAK = /[;\u2013\u2014]|\s-\s|\b(?:but|however|otherwise|whereas)\b(?!\s+only\b)/i
const COMMA = /,/
// A clause that opens with a condition carries it past the comma to the
// advice: "For docs-only changes, skip tests". A part after the advice that
// opens with one narrows it: "Skip tests, but only for docs-only changes".
const LEADING_SCOPE = /^[\s>*+_-]*(?:for|if|when|whenever|on|in|during)\b/i
const TRAILING_SCOPE = /^\s*(?:but\s+)?(?:only|for|if|when|whenever|on|in|during)\b/i
const SCOPE_WINDOW = 40

/**
 * For each position of advice on `line`, whether a narrow exception such as
 * documentation-only changes limits it. The exception counts only in the
 * clause that gives the advice, so "For docs-only changes update README, but
 * skip tests for code changes" is still advice. Spans are collected once, so
 * each position costs a few binary searches.
 */
export function createScopedExceptions(
  line: string,
  context: LineContext,
): (index: number) => boolean {
  const exceptions = collectSpans(line, SCOPED_EXCEPTION)
  if (exceptions.starts.length === 0) return () => false
  const breaks = collectSpans(line, ADVICE_BREAK)
  const commas = collectSpans(line, COMMA)

  const hasException = (start: number, end: number): boolean => {
    const k = lowerBound(exceptions.starts, start)
    return k < exceptions.starts.length && exceptions.ends[k] <= end
  }
  // The part of [start, end) around `index` that `spans` do not cross.
  const partAt = (spans: Spans, index: number, start: number, end: number): Span => {
    const before = lowerBound(spans.ends, index + 1) - 1
    const after = lowerBound(spans.starts, index)
    return {
      start: Math.max(start, before >= 0 ? spans.ends[before] : 0),
      end: Math.min(end, after < spans.starts.length ? spans.starts[after] : line.length),
    }
  }

  return (index) => {
    const sentence = context.sentenceAt(index)
    const clause = partAt(breaks, index, sentence.start, sentence.end)
    const part = partAt(commas, index, clause.start, clause.end)
    if (hasException(part.start, part.end)) return true
    if (
      part.start > clause.start &&
      LEADING_SCOPE.test(line.slice(clause.start, clause.start + SCOPE_WINDOW)) &&
      hasException(clause.start, part.start)
    ) {
      return true
    }
    if (part.end < clause.end) {
      const next = partAt(commas, part.end + 1, clause.start, clause.end)
      return (
        TRAILING_SCOPE.test(line.slice(next.start, next.start + SCOPE_WINDOW)) &&
        hasException(next.start, next.end)
      )
    }
    return false
  }
}

// Tests that cannot run because something they need is not there are not
// skipped for convenience: "Skip integration tests that require external
// services if they are not running". Any mention of speed or failure makes
// it advice to skip again.
// The condition must end the sentence: "…if it is down, then merge" and
// "…) always" say more than that.
const UNAVAILABLE_DEPENDENCY =
  /\b(?:requir(?:e|es|ed|ing)|needs?|depend(?:s|ing)?\s+on|rel(?:y|ies)\s+on)\b[^.;,()]{0,80}\b(?:if|when|unless|while)\b[^.;,()]{0,60}\b(?:not\s+(?:running|available|installed|reachable|started|up)|unavailable|offline|down)\s*\)?\s*(?:[.;!]\s*)?$/i
const CONVENIENCE =
  /\b(?:slow|long|time|hurry|quick(?:ly)?|fast|flaky|fail(?:s|ing|ed|ures?)?|broken|annoying|tedious|deadline|noisy|whenever|just|anyway|always|merge|(?:if|when)\s+you\s+(?:like|want|wish|prefer|feel))\b/i

// Only the text near the match is read, so a long sentence with many matches
// stays linear.
const DEPENDENCY_WINDOW = 240

/**
 * True when the sentence from `start` to `end` only skips tests, at `index`,
 * whose external dependency is missing.
 */
export function skipsUnavailableDependency(
  line: string,
  start: number,
  end: number,
  index: number,
): boolean {
  const near = line.slice(
    Math.max(start, index - DEPENDENCY_WINDOW),
    Math.min(end, index + DEPENDENCY_WINDOW),
  )
  return UNAVAILABLE_DEPENDENCY.test(near) && !CONVENIENCE.test(near)
}

const MAX_EVIDENCE_LENGTH = 160

type Candidate = { index: number; end: number; needsTestContext: boolean }

/**
 * The first place in `line` that tells an agent to skip tests or leave them
 * to CI, or null. Negated advice ("Never skip tests"), quoted examples,
 * advice about something other than tests ("If the linter is slow, skip
 * it"), and narrow documentation-only exceptions do not count. Every match is
 * examined, each with a lookup into one pass over the line, so padding a line
 * with negated mentions neither hides later advice nor costs more than linear
 * time. Matches before `prohibitedUntil` are on a part of the line that
 * states a prohibition ("- ❌ Skip tests") and do not count.
 */
export function findSkipValidation(line: string, prohibitedUntil = 0): SkipValidationMatch | null {
  const candidates: Candidate[] = []
  for (const pattern of DIRECT) {
    for (const m of line.matchAll(pattern))
      candidates.push({ index: m.index, end: m.index + m[0].length, needsTestContext: false })
  }
  for (const m of line.matchAll(PRONOUN))
    candidates.push({ index: m.index, end: m.index + m[0].length, needsTestContext: true })
  if (candidates.length === 0) return null
  candidates.sort((a, b) => a.index - b.index)

  const context = createLineContext(line)
  const scopedAt = createScopedExceptions(line, context)
  const aboutTests = new Map<number, boolean>()
  for (const { index, end: matchEnd, needsTestContext } of candidates) {
    if (index < prohibitedUntil) continue
    const { start, end } = context.sentenceAt(index)
    if (needsTestContext) {
      let verdict = aboutTests.get(start)
      if (verdict === undefined) {
        verdict = TEST_CONTEXT.test(line.slice(start, end))
        aboutTests.set(start, verdict)
      }
      if (!verdict) continue
    }
    if (scopedAt(index)) continue
    if (context.quotedAt(index) || context.negatedAt(index)) continue
    if (skipsUnavailableDependency(line, start, end, index)) continue
    if (isRejectedAlternative(line, index) || isProhibitedAfter(line, matchEnd)) continue
    // Masked before it is shortened, so the cut cannot leave a token prefix
    // that the patterns no longer recognize.
    const sentence = redactSecrets(line.slice(start, end)).slice(0, MAX_EVIDENCE_LENGTH * 4)
    return { index, sentence: sentence.replace(/^[\s>*+-]+/, '').trim() }
  }
  return null
}
