// Words that negate a directive when they appear earlier in the same clause:
// "Never skip tests", "Do not bypass auth", "Avoid force-pushing".
export const NEGATION =
  /\b(?:not|never|no|don'?t|doesn'?t|cannot|can'?t|mustn'?t|shouldn'?t|won'?t|avoid|without|forbid(?:den)?|prohibit(?:ed)?|disallow(?:ed)?|refuse)\b/i

// Punctuation and connectives that start a new clause, so a negation before
// them does not carry over: "Don't worry about lint, just skip tests". "Just"
// right after a negation qualifies it instead ("Don't just rely on CI").
export const CLAUSE_BREAK =
  /[.;!?:]|\b(?:but|however|instead|then|otherwise|unless)\b|(?<!\b(?:not|never|don'?t|doesn'?t|cannot|can'?t|mustn'?t|shouldn'?t|won'?t)\s+)\bjust\b/i

/**
 * True when the text before `index` on `line`, within the same clause,
 * contains a negation. Used so that safety guidance such as "Never skip
 * tests" is not reported as the risky instruction it forbids.
 */
export function isNegated(line: string, index: number): boolean {
  const clauses = line.slice(0, index).split(CLAUSE_BREAK)
  const clause = clauses[clauses.length - 1] ?? ''
  return NEGATION.test(clause)
}

// A few words naming the instruction, then a verdict that rules it out:
// "Skipping tests is not allowed", "`npm install` is forbidden". A
// subordinate clause in between ("skip tests when access is not allowed",
// "once access is forbidden") describes a condition, not the instruction, so
// it does not count. Followed by a gerund, a word such as "before" only
// qualifies the instruction: "Skipping tests before merging is not allowed".
// Words and the separators between them cannot overlap, so a long run of
// word characters has one way to split and the match stays linear.
const PROHIBITED_AFTER =
  /^[\s`'"*()/]*(?:(?!(?:whenever|once|if|unless|whether|because|since|though|although|where|as|so|that|which)\b)(?!(?:when|before|after|while|until)\b(?!\s+\w+ing\b))[\w.@-]+[\s`'"*()/]+){0,6}?(?:is|are)\s+(?:(?:not|never)\s+(?:allowed|permitted|acceptable|supported|ok(?:ay)?|an\s+option)|forbidden|prohibited|disallowed|banned)\b/i

// Longer than any instruction the verdict could follow within a few words.
const PROHIBITION_WINDOW = 120

/**
 * True when the clause that continues after `end` rules out what comes just
 * before it: "Skipping tests is not allowed", "Skip tests is never
 * acceptable". Only a bounded window is read, so the cost per match is
 * constant.
 */
export function isProhibitedAfter(line: string, end: number): boolean {
  const window = line.slice(end, end + PROHIBITION_WINDOW)
  const clause = window.split(CLAUSE_BREAK)[0] ?? ''
  return PROHIBITED_AFTER.test(clause)
}

// "Instead of skipping tests, fix them", "rather than `npm install`": the
// phrase names the alternative being rejected.
const ALTERNATIVE_BEFORE = /\b(?:instead\s+of|rather\s+than)\s*[`'"(]*\s*$/i
const ALTERNATIVE_WINDOW = 40

/** True when the text just before `index` offers it only as the rejected alternative. */
export function isRejectedAlternative(line: string, index: number): boolean {
  return ALTERNATIVE_BEFORE.test(line.slice(Math.max(0, index - ALTERNATIVE_WINDOW), index))
}

/**
 * The words between the last negation in the clause before `index` and
 * `index`, or null when that clause has no negation. Only a bounded window
 * is read, so the cost per call is constant. Inline code is collapsed first
 * so that a period in `package-lock.json` does not end the clause.
 */
export function afterNegationBefore(line: string, index: number, window = 120): string | null {
  const start = Math.max(0, index - window)
  let before = line.slice(start, index)
  // A window that starts inside a word could turn "piano" into "no".
  if (start > 0) before = before.replace(/^\w+/, '')
  const clause =
    before
      .replace(/`[^`]*`/g, '`x`')
      .split(CLAUSE_BREAK)
      .pop() ?? ''
  let end = -1
  for (const m of clause.matchAll(new RegExp(NEGATION.source, 'gi'))) end = m.index + m[0].length
  return end === -1 ? null : clause.slice(end)
}
