import type { ContextIssue } from '../../types.js'
import { getLineEvidence } from '../evidence.js'
import { afterNegationBefore, isProhibitedAfter } from '../negation.js'
import { toDisplayText } from '../../text/displayText.js'
import { redactSecrets } from './secrets.js'

const TEMPLATE_MARKERS = [
  /\bTODO\b/i,
  /\bTBD\b/i,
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

function forbidsMarker(line: string, start: number, end: number): boolean {
  const scope = afterNegationBefore(line, start)
  if (scope !== null && PROHIBITED_VERB.test(scope)) return true
  return isProhibitedAfter(line, end)
}

function hasPlaceholder(line: string, pattern: RegExp): boolean {
  const global = new RegExp(pattern.source, `${pattern.flags}g`)
  for (const m of line.matchAll(global)) {
    if (!forbidsMarker(line, m.index, m.index + m[0].length)) return true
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

  for (const pattern of TEMPLATE_MARKERS) {
    lines.forEach((line, idx) => {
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
