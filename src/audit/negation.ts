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

// "a force-push, which CLAUDE.md prohibits without explicit instruction.": a
// relative clause in which a named policy rules out what it follows. Any
// other subject ("which nobody forbids"), and any continuation ("prohibits
// but we now allow", "prohibits running slowly"), leaves the instruction as
// written.
const PROHIBITING_POLICY =
  /^[\s`'"*)]*,\s*which\s+(?:the\s+|our\s+|this\s+|repo\s+)?(?:linter|lint|ci|hooks?|pre-commit|config(?:uration)?|rules?|polic(?:y|ies)|guidelines?|branch\s+protection|claude\.md|agents\.md|contributing\.md)\s+(?:prohibits|forbids|disallows|bans)(?:\s+(?:without|unless)\b[^.;,\n]{0,60})?\s*(?:[.;)]|$)/i

/**
 * True when a relative clause right after `end` says a named policy
 * prohibits what comes before it: "use --no-verify, which the linter
 * forbids." The text may include the next line of the same paragraph.
 */
export function isProhibitedByPolicy(text: string, end: number): boolean {
  return PROHIBITING_POLICY.test(text.slice(end, end + PROHIBITION_WINDOW))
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
  /^\s*(?:[-*+]|\d+[.)])?\s*(?:\*\*|__)?\s*(?:❌|🚫|⛔|✗|✘|❎|:x:|:no_entry(?:_sign)?:)\s*(?:\*\*|__)?/u

// A label whose sentence lists what is not allowed: "Never:", "Avoid:",
// "Prohibited:", "Don'ts:", "**Still prohibited without explicit user
// instruction:**".
const PROHIBITION_LABEL =
  /^\s*(?:[-*+]\s+)?(?:\*\*|__)?\s*(?:(?:still\s+|strictly\s+)?prohibited(?:\s+(?:without|unless)\b[^:\n]{0,80})?|never|avoid|don'?ts)\s*(?:\*\*|__)?\s*:\s*(?:\*\*|__)?/i

// A heading that is only a prohibition keyword: "### Never", "## Don'ts",
// "## Anti-patterns". Headings that only start with one ("## Don't forget",
// "## Avoid blocking the team", "## Mistakes are fine here") are not.
const PROHIBITION_HEADING =
  /^\s{0,3}#{1,6}\s+(?:[\p{Extended_Pictographic}\uFE0F\s]|\*\*|__)*(?:never|don'?ts?|do\s+not|avoid|anti-?patterns?|(?:common\s+)?(?:mistakes|pitfalls)|what\s+not\s+to\s+do|things\s+to\s+avoid)\s*(?:\*\*|__)?\s*[:!]?(?:[\p{Extended_Pictographic}\uFE0F\s]|\*\*|__)*#*\s*$/iu
const HEADING = /^\s{0,3}#{1,6}\s|^\s{0,3}(?:=+|-+)\s*$/
// A top-level list item; nested items are not covered by the heading.
const TOP_LEVEL_ITEM = /^ ?(?:[-*+]|\d+[.)])\s+(?:\*\*|__)?/

// Wording that makes the text an instruction to do it, whatever marks it.
const AFFIRMATIVE_START =
  /^\s*(?:\*\*|__)?\s*(?:always|do\b(?!\s+not\b|n'?t\b)|must\b(?!\s+not\b|n'?t\b)|please|go\s+ahead|just|feel\s+free|you\s+(?:can|may|should|must)\b(?!\s+not\b)|make\s+sure|use\b|it\s+is\s+(?:ok(?:ay)?|fine|acceptable)|instead|why\s+not|nothing|none|n\/a|no\s+one|nobody|anything|hesitate|wait|worry|think\s+twice|delay|be\s+afraid|bother|outdated|old|obsolete|deprecated|legacy|formerly|previously)\b/i
// Words that turn a prohibition into permission or advice to cut corners.
const PERMISSIVE =
  /\b(?:slow|hurry|time|quick(?:ly)?|fast(?:er)?|fine|ok(?:ay)?|allowed|freely|whenever|just|actually|convenient|anyway|always|then|now|but|if|when|unless)\b/i
// Only the first sentence or clause is the prohibition.
const SENTENCE_STOP = /[.;:!?](?=\s|$)|\s[—–]\s|\s-\s/

function prohibitionEnd(line: string, start: number): number | null {
  const rest = line.slice(start)
  const stop = SENTENCE_STOP.exec(rest)
  const sentence = stop ? rest.slice(0, stop.index) : rest
  if (AFFIRMATIVE_START.test(sentence) || PERMISSIVE.test(sentence)) return null
  return start + sentence.length
}

/**
 * For each line (0-based) that states a prohibition, the offset up to which
 * it does: the first sentence of a list item marked ❌, of the text after a
 * "Never:" or "Prohibited:" label, and of each top-level item in a list under
 * a heading that is only "Never", "Avoid", "Anti-patterns", or the like.
 * Risky wording before that offset names what not to do. Nested items,
 * continuation lines, later sentences, and items that start with an
 * instruction ("Always", "Feel free") or give a reason to cut corners ("if
 * slow", "whenever") are not covered.
 */
export function prohibitedSpans(lines: readonly string[]): Map<number, number> {
  const result = new Map<number, number>()
  let underHeading = false
  lines.forEach((line, idx) => {
    if (HEADING.test(line)) {
      // A setext underline ("====") ends the section of the line above it.
      underHeading = PROHIBITION_HEADING.test(line)
      return
    }
    const marker =
      MARKED_WRONG.exec(line) ??
      PROHIBITION_LABEL.exec(line) ??
      (underHeading ? TOP_LEVEL_ITEM.exec(line) : null)
    if (!marker) return
    const end = prohibitionEnd(line, marker[0].length)
    if (end !== null) result.set(idx, end)
  })
  return result
}
