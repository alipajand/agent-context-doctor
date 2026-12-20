import type { ContextIssue } from '../../types.js'
import { getLineEvidence } from '../evidence.js'
import { afterNegationBefore, isProhibitedAfter } from '../negation.js'
import { createCodeSpanTest } from '../lineContext.js'
import { fencedLines } from '../fences.js'
import { toDisplayText } from '../../text/displayText.js'
import { redactSecrets } from './secrets.js'

// A placeholder is an upper-case TODO, or "todo:" opening a note. Lower-case
// "todo" is a word (a todo list, a tool or test named todo, Rust's `todo!()`).
const TODO = /\bTODO\b|\b[Tt]odo(?=\s*:)/
const TBD = /\bTBD\b/i
const MARKER_WORDS = /^(?:TODO|TBD|FIXME|XXX|HACK)$/i

const TEMPLATE_MARKERS = [
  TODO,
  TBD,
  /lorem\s+ipsum/i,
  /<!--\s*describe/i,
  /<!--\s*list/i,
  /<!--\s*what\s+problem/i,
  /^list\s+paths\s+to\s+read\s+before\s+editing/im,
]

const SCOPED_MARKERS = [
  { pattern: /^in\s+scope\s*:/im, label: 'In scope:' },
  { pattern: /^out\s+of\s+scope\s*:/im, label: 'Out of scope:' },
]

// A marker the line forbids ("Do not leave TODO comments", "TBD sections are
// not allowed") is a rule about placeholders, not one. A negation alone does
// not forbid it: "No project description yet (TODO)" is a placeholder.
const PROHIBITED_VERB =
  /\b(?:leav(?:e|es|ing)|add(?:s|ing)?|writ(?:e|es|ing)|commit(?:s|ting)?|us(?:e|es|ing)|introduc(?:e|es|ing)|keep(?:s|ing)?|includ(?:e|es|ing)|ship(?:s|ping)?|merg(?:e|es|ing)|push(?:es|ing)?|check(?:s|ing)?\s+in)\b/i

// After a comma, a negation only reaches a marker in a list of markers ("Do
// not leave TODO, TBD, or FIXME"); "Do not add dependencies, TODO: document
// setup" starts a new clause at the comma.
// The white space runs are matched once (a lookahead does not backtrack), so a
// long run of spaces is not split between them in every way.
export const LIST_ITEM =
  /^(?=(\s*))\1(?:(?:and|or|nor)(?=(\s+))\2)?(?:TODO|TBD|FIXME|XXX|HACK)?\s*$/i

function forbidsMarker(line: string, start: number, end: number): boolean {
  const scope = afterNegationBefore(line, start)
  if (scope !== null) {
    const [first, ...rest] = scope.split(',')
    const lastWord = first.trim().split(/\s+/).pop() ?? ''
    const inList =
      rest.length === 0 ||
      (MARKER_WORDS.test(lastWord) && rest.every((part) => LIST_ITEM.test(part)))
    if (inList && PROHIBITED_VERB.test(first)) return true
  }
  return isProhibitedAfter(line, end)
}

// Words around a marker that make it the subject of a sentence about markers
// rather than a gap in the text: "a TODO for code never written", "no TODO
// left", "TODO/FIXME", "TODO comments", "a ticket, TODO, or ADR", and Go's
// `context.TODO()`.
const ABOUT_MARKERS_BEFORE =
  /(?:\b(?:a|an|the|any|no|each|every|this|that|these|those|unresolved|open|remaining|leftover|stray|new)\s+|[/.])$/i
const ABOUT_MARKERS_AFTER =
  /^(?:\/|s?\s+(?:comments?|markers?|items?|lists?|notes?|tags?|entries|tracking)\b|,\s*(?:[\w-]+,?\s+)?(?:or|and)\b)/i
// Marker names joined by "or" or "and" before a word for markers ("TODO or
// FIXME markers", "TBD and TODO notes") name kinds of markers. Without that
// word ("Deploy steps: TODO or TBD") they are placeholders, and so are they
// as the value of a label ("Release notes: TODO or TBD notes").
const MARKER_AFTER =
  /^\s+(?:or|and)\s+(?:TODO|TBD|FIXME|XXX|HACK)s?\s+(?:markers?|comments?|tags?|annotations?|notes?)\b/
const LABEL_BEFORE = /:\s*$/
const CONTEXT_WINDOW = 24

function aboutMarkers(line: string, start: number, end: number): boolean {
  const before = line.slice(Math.max(0, start - CONTEXT_WINDOW), start)
  const after = line.slice(end, end + CONTEXT_WINDOW)
  return (
    ABOUT_MARKERS_BEFORE.test(before) ||
    ABOUT_MARKERS_AFTER.test(after) ||
    (MARKER_AFTER.test(after) && !LABEL_BEFORE.test(before))
  )
}

function hasPlaceholder(line: string, pattern: RegExp): boolean {
  const global = new RegExp(pattern.source, `${pattern.flags}g`)
  const insideCodeSpan = createCodeSpanTest(line)
  for (const m of line.matchAll(global)) {
    const end = m.index + m[0].length
    if (insideCodeSpan(m.index)) continue
    if ((pattern === TODO || pattern === TBD) && aboutMarkers(line, m.index, end)) continue
    if (!forbidsMarker(line, m.index, end)) return true
  }
  return false
}

function looksLikeBlankTemplate(content: string, matchLine: string): boolean {
  const trimmed = matchLine.replace(/^(in|out of)\s+scope\s*:\s*/i, '').trim()
  return trimmed === '' || trimmed === '*' || trimmed === '-' || trimmed.length < 5
}

export function checkPlaceholderContent(filePath: string, content: string): ContextIssue[] {
  const issues: ContextIssue[] = []
  const lines = content.split('\n')
  // Fenced blocks hold example code, whose TODO comments are part of the example.
  const fenced = fencedLines(lines)

  for (const pattern of TEMPLATE_MARKERS) {
    lines.forEach((line, idx) => {
      if (fenced.has(idx) && (pattern === TODO || pattern === TBD)) return
      if (hasPlaceholder(line, pattern)) {
        issues.push({
          id: `placeholder-${filePath}-${idx}`,
          severity: 'medium',
          category: 'placeholder-content',
          file: filePath,
          line: idx + 1,
          evidence: getLineEvidence(content, idx + 1),
          message: `Placeholder content detected: "${toDisplayText(redactSecrets(line).trim()).slice(0, 80)}"`,
          recommendation: 'Replace placeholder content with real, project-specific instructions.',
        })
      }
    })
  }

  for (const { pattern, label } of SCOPED_MARKERS) {
    const match = content.match(pattern)
    if (match) {
      const lineIdx = lines.findIndex((l) => pattern.test(l))
      const matchLine = lineIdx >= 0 ? lines[lineIdx] : ''
      if (looksLikeBlankTemplate(content, matchLine)) {
        issues.push({
          id: `placeholder-scope-${filePath}-${label}`,
          severity: 'medium',
          category: 'placeholder-content',
          file: filePath,
          line: lineIdx >= 0 ? lineIdx + 1 : undefined,
          evidence: lineIdx >= 0 ? getLineEvidence(content, lineIdx + 1) : undefined,
          message: `Template section "${label}" appears unfilled`,
          recommendation:
            'Fill in the scope section with actual project-specific scope boundaries.',
        })
      }
    }
  }

  return issues
}
