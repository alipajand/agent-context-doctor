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
// Each run of spaces has one place to match, so a failed match is linear.
const MARKED_WRONG = /^[ \t]*(?:(?:[-*+]|\d+[.)])[ \t]*)?(?:❌|🚫|⛔|✘|:x:)[ \t]*/u

// A label naming what is not allowed: "Never:", "**Avoid:**", "Prohibited:".
const PROHIBITION_LABEL =
  /^[ \t]*(?:[-*+][ \t]+)?(?:\*\*|__)?(?:never|avoid|prohibited|don'?ts)(?:\*\*|__)?[ \t]*:[ \t]*(?:\*\*|__)?[ \t]*/i

// A heading at the start of the line that is exactly a prohibition keyword,
// with at most emoji and a trailing ":" or "!": "## Never", "### 🚫 Don'ts",
// "## What not to do:". As in CommonMark, only a space or tab separates
// the `#`s from the text, so "##\u00a0Never" is not a heading.
const DECORATION = String.raw`(?:[\p{Extended_Pictographic}️][ \t]*)*`
const PROHIBITION_HEADING = new RegExp(
  String.raw`^#{1,6}[ \t]+${DECORATION}(?:never|don'?ts?|do[ \t]+not|avoid|what[ \t]+not[ \t]+to[ \t]+do)[ \t]*(?:[:!][ \t]*)?${DECORATION}$`,
  'iu',
)
const ATX_HEADING = /^ {0,3}#{1,6}(?:[ \t]|$)/
const SETEXT_UNDERLINE = /^ {0,3}(?:=+|-+)[ \t]*$/
const FENCE = /^ {0,3}(`{3,}|~{3,})/
// A closing fence: the opening character, at least as many times, then only
// spaces or tabs.
const isClosingFence = (line: string, fence: string): boolean => {
  const m = /^ {0,3}(`+|~+)[ \t]*$/.exec(line)
  return m !== null && m[1][0] === fence[0] && m[1].length >= fence.length
}
// A top-level list item and its marker; nested items are not covered.
const TOP_LEVEL_ITEM = /^ ?([-*+]|\d+([.)]))[ \t]+/
// A list item at any depth.
const ANY_ITEM = /^[ \t]*(?:[-*+]|\d+[.)])[ \t]+/
// Blocks that can interrupt a list item's paragraph. A `|` or `<` line right after an
// item is read as a continuation of it, so it never keeps the item's exemption.
const INTERRUPTING_BLOCK = /^ {0,3}(?:#{1,6}(?:[ \t]|$)|>|`{3}|~{3})/
// A trailing backslash or two spaces: a hard line break, so the text goes on.
const hasHardBreak = (line: string): boolean => line.endsWith('\\') || line.endsWith('  ')
const indentOf = (line: string): number => /^[ \t]*/.exec(line)?.[0].length ?? 0

// An allowlist, not a deny list: only a short bare action counts as the thing
// prohibited ("force push", "commit secrets", "skip tests on hotfixes").
// Anything that qualifies, explains, permits, or negates it is read as usual.
const MAX_ACTION_WORDS = 8
// Clause punctuation, an arrow, any emoji or emoticon after the marker
// ("force push ✅"), and invisible format characters.
const NOT_BARE_PUNCTUATION =
  /[,;:—–()[\]{}<>"→⇒]|--|\s-\s|[.!?](?=.)|\p{Extended_Pictographic}|\p{Cf}|(?:^|\s)[:;=xX]-?[)(DPp3](?=\s|$)/u

const words = (list: readonly string[]): string => list.join('|')

// Words that qualify, explain, or approve the action.
const QUALIFYING_WORDS = [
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
  'only',
  'all',
  'daily',
  'weekly',
  'regularly',
  'often',
  'freely',
  'anytime',
  'at\\s+will',
  'by\\s+default',
  'default',
  'routinely',
  'as\\s+needed',
  'required',
  'mandatory',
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
  'lol',
  'jk',
  'kidding',
  'haha',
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
]
// Words that negate the action inside the item, so the item means "do it":
// "- forget to skip tests", "❌ not using --no-verify".
const NEGATING_WORDS = [
  'forget\\w*',
  'forgot\\w*',
  'fail\\w*',
  'neglect\\w*',
  'omit\\w*',
  'refus\\w*',
  'not',
  'never',
  'no',
  'stop\\w*',
  'without',
  'avoid\\w*',
  "don'?t",
  'cease\\w*',
  'quit\\w*',
  'miss\\w*',
  'declin\\w*',
  'ignor\\w*',
  'against',
]
const NOT_BARE_WORDS = new RegExp(
  String.raw`\b(?:${words([...QUALIFYING_WORDS, ...NEGATING_WORDS])})\b`,
  'i',
)
const QUALIFYING = new RegExp(String.raw`\b(?:${words(QUALIFYING_WORDS)})\b`, 'i')
// A lead-in line must itself be about prohibitions: "These are not allowed:".
const PROHIBITION_WORD = /\b(?:not|never|avoid|don'?t|do\s+not|prohibited|forbidden|must\s+not)\b/i
// "are not allowed" says what the list is, so it does not count as approval.
const NOT_ALLOWED = /\b(?:(?:are|is)\s+)?(?:not|never)\s+(?:allowed|permitted|acceptable)\b/gi
// An item that opens with a negation inside a prohibition list means "do
// it": "- don't skip tests" under "## Never".
const LEADING_NEGATION = /^(?:\*\*|__)?\s*(?:don'?t|do\s+not|not|never|no)\b\s*/i

function plainText(text: string): string {
  return text
    .replace(/\*\*|__|`/g, '')
    .replace(/(^|\s)[*_](\S)/g, '$1$2')
    .replace(/(\S)[*_](?=\s|$)/g, '$1')
    .trim()
    .replace(/[.!]$/, '')
    .trim()
}

/** True when `text` is only a short action, such as "force push to main". */
export function isBareAction(text: string): boolean {
  const plain = plainText(text)
  // "skipping --no-verify" is not bare: `--` is clause punctuation.
  if (plain === '' || plain.split(/\s+/).length > MAX_ACTION_WORDS) return false
  return !NOT_BARE_PUNCTUATION.test(plain) && !NOT_BARE_WORDS.test(plain)
}

export type ProhibitionLines = {
  /** Lines that only name a prohibited action; risky wording on them is not an instruction. */
  exempt: Set<number>
  /**
   * Lines whose prohibition is negated ("- don't skip tests" under "## Never"),
   * with the offset just past that leading negation, so the rest is read as
   * an instruction.
   */
  inverted: Map<number, number>
}

type Section = 'none' | 'lead' | 'list'

/**
 * Lines (0-based) that only name an action as prohibited, so risky wording on
 * them is not an instruction: a bare action marked ❌, 🚫, ⛔, ✘ or :x:, after
 * a "Never:", "Avoid:", "Prohibited:" or "Don'ts:" label, or as a top-level
 * item of the first list under a heading at the start of a line that is
 * exactly "Never", "Don't", "Don'ts", "Do not", "Avoid" or "What not to do".
 * The list may follow one lead-in line that ends with ":" and is itself about
 * prohibitions; any other block before or in it (a paragraph, quote, table,
 * HTML, a fence, a heading, an item with another marker) ends the section.
 * Headings inside fenced code and HTML comments are ignored. An item, marked
 * line or label is exempt only when it is a single line: a line that
 * continues it (any text that is not a blank line, a new item at the same or
 * a lower depth, or a new block), or a hard line break at its end, can change
 * what it says.
 */
export function prohibitedLines(lines: readonly string[]): ProhibitionLines {
  const exempt = new Set<number>()
  const inverted = new Map<number, number>()
  let section: Section = 'none'
  let leadUsed = false
  let markerKind: string | null = null
  let fence: string | null = null
  let inComment = false

  const classify = (idx: number, line: string, start: number): void => {
    const rest = line.slice(start)
    if (isBareAction(rest)) {
      exempt.add(idx)
      return
    }
    const negation = LEADING_NEGATION.exec(rest.trimStart())
    if (negation) {
      const offset = start + (rest.length - rest.trimStart().length) + negation[0].length
      if (offset < line.length) inverted.set(idx, offset)
    }
  }

  lines.forEach((line, idx) => {
    if (fence !== null) {
      if (isClosingFence(line, fence)) fence = null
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
      markerKind = null
      return
    }
    if (SETEXT_UNDERLINE.test(line) && line.trim().startsWith('=')) {
      section = 'none'
      return
    }

    const marked = MARKED_WRONG.exec(line) ?? PROHIBITION_LABEL.exec(line)
    if (marked) classify(idx, line, marked[0].length)

    if (section === 'none' || line.trim() === '') return
    const item = TOP_LEVEL_ITEM.exec(line)
    if (item) {
      // A different bullet or numbering style starts a new list.
      const kind = item[2] ?? item[1]
      if (markerKind !== null && kind !== markerKind) {
        section = 'none'
        return
      }
      markerKind = kind
      section = 'list'
      if (!marked) classify(idx, line, item[0].length)
      return
    }
    // Nested items and indented continuation lines stay in the list.
    if (section === 'list' && /^\s{2,}\S/.test(line)) return
    if (
      section === 'lead' &&
      !leadUsed &&
      /:\s*$/.test(line) &&
      /^\s*[\w*_]/.test(line) &&
      PROHIBITION_WORD.test(line) &&
      !QUALIFYING.test(line.replace(NOT_ALLOWED, ''))
    ) {
      leadUsed = true
      return
    }
    section = 'none'
  })

  // Last line first, so a following line's own exemption is settled.
  for (let idx = lines.length - 1; idx >= 0; idx--) {
    if (!exempt.has(idx)) continue
    const line = lines[idx]
    const next = lines[idx + 1]
    // A more indented line after blank lines still belongs to the item.
    let after = idx + 1
    while (lines[after]?.trim() === '') after++
    const continuesAfterBlank =
      after > idx + 1 && lines[after] !== undefined && indentOf(lines[after]) > indentOf(line)
    const single =
      !hasHardBreak(line) &&
      !continuesAfterBlank &&
      (next === undefined ||
        next.trim() === '' ||
        (!SETEXT_UNDERLINE.test(next) &&
          (exempt.has(idx + 1) ||
            (ANY_ITEM.test(next) && indentOf(next) <= indentOf(line)) ||
            INTERRUPTING_BLOCK.test(next))))
    if (!single) exempt.delete(idx)
  }
  return { exempt, inverted }
}
