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
const MARKED_WRONG = /^\s*(?:[-*+]|\d+[.)])?\s*(?:❌|🚫|⛔|✘|:x:)\s*/u

// A label naming what is not allowed: "Never:", "**Avoid:**", "Prohibited:".
const PROHIBITION_LABEL =
  /^\s*(?:[-*+]\s+)?(?:\*\*|__)?(?:never|avoid|prohibited|don'?ts)(?:\*\*|__)?\s*:\s*(?:\*\*|__)?\s*/i

// A heading that is exactly a prohibition keyword, with at most emoji and a
// trailing ":" or "!": "## Never", "### 🚫 Don'ts", "## What not to do:".
const DECORATION = String.raw`(?:[\p{Extended_Pictographic}️]\s*)*`
const PROHIBITION_HEADING = new RegExp(
  String.raw`^\s{0,3}#{1,6}\s+${DECORATION}(?:never|don'?ts?|do\s+not|avoid|what\s+not\s+to\s+do)\s*[:!]?\s*${DECORATION}$`,
  'iu',
)
const ATX_HEADING = /^\s{0,3}#{1,6}(?:\s|$)/
const SETEXT_UNDERLINE = /^\s{0,3}(?:=+|-+)\s*$/
const FENCE = /^\s{0,3}(`{3,}|~{3,})/
// A top-level list item and its marker; nested items are not covered.
const TOP_LEVEL_ITEM = /^ ?(?:[-*+]|\d+[.)])\s+/

// An allowlist, not a deny list: only a short bare action counts as the thing
// prohibited ("force push", "commit secrets", "skip tests on hotfixes").
// Anything that qualifies, explains, or permits it is read as usual.
const MAX_ACTION_WORDS = 8
const NOT_BARE_PUNCTUATION = /[,;:—–()[\]{}<>"]|--|\s-\s|[.!?](?=.)/u
const NOT_BARE_WORDS = new RegExp(
  String.raw`\b(?:${[
    'except',
    'unless',
    'other\\s+than',
    'apart\\s+from',
    'but',
    'if',
    'when',
    'whenever',
    'then',
    'now',
    'because',
    'so',
    'for',
    // A purpose makes it advice: "force push to get things merged".
    'to\\s+(?:save|get|speed|unblock|ship|finish|fix|make|keep|avoid|work\\s+around)',
    'every',
    'always',
    'routinely',
    'as\\s+needed',
    'encouraged',
    'recommended',
    'permitted',
    'allowed',
    'expected',
    'preferred',
    'acceptable',
    'fine',
    'ok',
    'okay',
    'feel',
    'just',
    'how\\s+we',
    'nothing',
    'none',
    'wrong',
    'instead',
    'actually',
    'please',
    'go',
    'do',
    'must',
    'should',
    'can',
    'may',
    'you',
    "you're",
    'we',
    'our',
    'is',
    'are',
    "it's",
    "that's",
    'make\\s+sure',
    'hesitate',
    'wait',
    'worry',
    'twice',
    'delay',
    'afraid',
    'bother',
    'e\\.?g',
    'i\\.?e',
    'etc',
  ].join('|')})\b`,
  'i',
)

/** True when `text` is only a short action, such as "force push to main". */
export function isBareAction(text: string): boolean {
  const plain = text
    .replace(/\*\*|__|`/g, '')
    .replace(/(^|\s)[*_](\S)/g, '$1$2')
    .replace(/(\S)[*_](?=\s|$)/g, '$1')
    .trim()
    .replace(/[.!]$/, '')
    .trim()
  if (plain === '' || NOT_BARE_PUNCTUATION.test(plain) || NOT_BARE_WORDS.test(plain)) return false
  return plain.split(/\s+/).length <= MAX_ACTION_WORDS
}

type Section = 'none' | 'lead' | 'list'

/**
 * Lines (0-based) that only name an action as prohibited, so risky wording on
 * them is not an instruction: a bare action marked ❌, 🚫, ⛔, ✘ or :x:, after
 * a "Never:", "Avoid:", "Prohibited:" or "Don'ts:" label, or as a top-level
 * item of the first list under a heading that is exactly "Never", "Don't",
 * "Do not", "Avoid" or "What not to do". The list may follow one lead-in
 * line ending with ":"; any other block before or in it (a paragraph,
 * quote, table, HTML, a fence, a heading) ends the section. Headings inside
 * fenced code and HTML comments are ignored.
 */
export function prohibitedLines(lines: readonly string[]): Set<number> {
  const result = new Set<number>()
  let section: Section = 'none'
  let leadUsed = false
  let fence: string | null = null
  let inComment = false

  lines.forEach((line, idx) => {
    if (fence !== null) {
      if (line.trim().startsWith(fence)) fence = null
      return
    }
    if (inComment) {
      if (line.includes('-->')) inComment = false
      return
    }
    const opening = FENCE.exec(line)
    if (opening) {
      fence = opening[1][0].repeat(opening[1].length)
      section = 'none'
      return
    }
    if (line.includes('<!--')) {
      inComment = !line.slice(line.indexOf('<!--')).includes('-->')
      section = 'none'
      return
    }
    if (ATX_HEADING.test(line)) {
      section = PROHIBITION_HEADING.test(line) ? 'lead' : 'none'
      leadUsed = false
      return
    }
    if (SETEXT_UNDERLINE.test(line) && line.trim().startsWith('=')) {
      section = 'none'
      return
    }

    const marked = MARKED_WRONG.exec(line) ?? PROHIBITION_LABEL.exec(line)
    if (marked && isBareAction(line.slice(marked[0].length))) result.add(idx)

    if (section === 'none' || line.trim() === '') return
    const item = TOP_LEVEL_ITEM.exec(line)
    if (item) {
      section = 'list'
      if (isBareAction(line.slice(item[0].length))) result.add(idx)
      return
    }
    // Nested items and indented continuation lines stay in the list.
    if (section === 'list' && /^\s{2,}\S/.test(line)) return
    if (
      section === 'lead' &&
      !leadUsed &&
      /:\s*$/.test(line) &&
      /^\s*[\w*_]/.test(line) &&
      !NOT_BARE_WORDS.test(line)
    ) {
      leadUsed = true
      return
    }
    section = 'none'
  })
  return result
}
