// Words that negate a directive when they appear earlier in the same clause:
// "Never skip tests", "Do not bypass auth", "Avoid force-pushing". "Never
// mind" and "no matter" negate nothing: "Never mind the linter, skip tests".
export const NEGATION =
  /\b(?:not|never(?!\s+mind\b)|no(?!\s+matter\b)|don'?t|doesn'?t|cannot|can'?t|mustn'?t|shouldn'?t|won'?t|avoid|without|forbid(?:den)?|prohibit(?:ed)?|disallow(?:ed)?|refuse)\b/i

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

// "a force-push, which CLAUDE.md prohibits": a relative clause that rules out
// what it follows. A negation inside it ("which nothing forbids") does not.
const PROHIBITING_WHICH =
  /^[\s`'"*)]*,\s*which\s+(?:(?!(?:no|not|nothing|nobody|never|none)\b)[\w.@-]+\s+){0,3}(?:prohibits|forbids|disallows|bans|(?:is|are)\s+(?:forbidden|prohibited|disallowed|banned|not\s+allowed))\b/i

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
  return PROHIBITED_AFTER.test(clause) || PROHIBITING_WHICH.test(window)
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

// A list item marked as wrong: "- ❌ Force-push", "🚫 Skip tests".
const MARKED_WRONG =
  /^\s*(?:[-*+]|\d+[.)])?\s*(?:\*\*|__)?\s*(?:❌|🚫|⛔|✗|✘|❎|:x:|:no_entry(?:_sign)?:)/u

// A label that rules out everything after it on the line: "Never:",
// "**Still prohibited without explicit user instruction:** force-pushing".
const PROHIBITION_LABEL =
  /^\s*(?:[-*+]\s+)?(?:\*\*|__)?\s*(?:still\s+|strictly\s+)?(?:prohibited|forbidden|not\s+(?:allowed|permitted)|never|avoid|don'?ts?|do\s+not)(?:\s+(?:without|unless)\b[^:\n]{0,80})?\s*(?:\*\*|__)?\s*:/i

// A heading over a list of things not to do: "### Never", "## Don't",
// "## Mistakes this skill exists to prevent", "## Anti-patterns".
const PROHIBITION_HEADING =
  /^\s{0,3}#{1,6}\s+[^\w]*(?:never(?!\s+mind\b)|don'?ts?|do\s+not|avoid|prohibited|forbidden|not\s+allowed|must\s+not|anti-?patterns?|(?:common\s+)?(?:mistakes|pitfalls)|what\s+not\s+to\s+do|things\s+to\s+avoid)\b/i
const HEADING = /^\s{0,3}#{1,6}\s/
const LIST_ITEM = /^\s*(?:[-*+]|\d+[.)])\s+/
// An item that says to do something, even under a "Never" heading.
const AFFIRMATIVE_ITEM =
  /^\s*(?:[-*+]|\d+[.)])\s+(?:\*\*|__)?\s*(?:always|do\b(?!\s+not\b|n'?t\b)|must\b(?!\s+not\b|n'?t\b)|you\s+(?:can|may|should|must)\b(?!\s+not\b)|it\s+is\s+(?:ok(?:ay)?|fine|acceptable)|feel\s+free|instead)/i

/**
 * For each line (0-based) that states a prohibition, the offset up to which
 * it does: the first sentence of a list item marked ❌ or of the text after a
 * "Prohibited:" label, and the whole of each item in a list under a heading
 * such as "### Never" (with its continuation lines). Risky wording before
 * that offset names what not to do.
 */
export function prohibitedSpans(lines: readonly string[]): Map<number, number> {
  const result = new Map<number, number>()
  let underHeading = false
  let inItem = false
  lines.forEach((line, idx) => {
    if (HEADING.test(line)) {
      underHeading = PROHIBITION_HEADING.test(line)
      inItem = false
      return
    }
    const marker = MARKED_WRONG.exec(line) ?? PROHIBITION_LABEL.exec(line)
    if (marker) {
      const rest = line.slice(marker[0].length)
      const stop = /[.!?](?=\s|$)/.exec(rest)
      result.set(idx, marker[0].length + (stop ? stop.index : rest.length))
    }
    if (!underHeading) return
    if (LIST_ITEM.test(line)) {
      inItem = !AFFIRMATIVE_ITEM.test(line)
      if (inItem) result.set(idx, line.length)
    } else if (line.trim() === '') {
      return
    } else if (/^\s/.test(line) && inItem) {
      result.set(idx, line.length)
    } else {
      inItem = false
    }
  })
  return result
}
