import type { ContextIssue } from '../../types.js'
import { getLineEvidence } from '../evidence.js'
import { createLineContext, type LineContext } from '../lineContext.js'
import {
  isProhibitedAfter,
  isProhibitedByPolicy,
  isRejectedAlternative,
  prohibitedLines,
} from '../negation.js'
import {
  createScopedExceptions,
  findSkipValidation,
  skipsUnavailableDependency,
} from '../skipValidation.js'

/** Where a phrase starts on a line, and its text. */
type LineMatch = { index: number; 0: string }

type RiskyPattern = (
  | { pattern: RegExp }
  /** For a phrase a regular expression cannot find in linear time. */
  | { matches: (line: string) => Iterable<LineMatch> }
) & {
  label: string
  /** Only reported when the line also passes this test. */
  when?: (line: string) => boolean
  message?: string
}

const SKIP_TESTS_LABEL = 'skip tests'

const DOWNLOADER = /\b(?:curl|wget)\b/gi
const PIPE_TO_SHELL = /\|\s*(?:sudo\s+)?(?:ba|z)?sh\b/iy

/**
 * `curl` or `wget` piped into a shell, matched as
 * `/\b(?:curl|wget)\b[^|\n]*\|\s*(?:sudo\s+)?(?:ba|z)?sh\b/gi` matches it. That
 * expression reads from every `curl` to the next pipe, which is quadratic on a
 * line of many; every downloader before one pipe gets the same answer, so
 * each stretch between pipes is read once.
 */
export function* pipedDownloads(line: string): Generator<LineMatch> {
  const downloader = new RegExp(DOWNLOADER)
  const tail = new RegExp(PIPE_TO_SHELL)
  for (let m = downloader.exec(line); m; m = downloader.exec(line)) {
    let stop = m.index + m[0].length
    while (stop < line.length && line[stop] !== '|' && line[stop] !== '\n') stop++
    tail.lastIndex = stop
    const piped = tail.exec(line)
    if (piped) {
      const end = stop + piped[0].length
      yield { index: m.index, 0: line.slice(m.index, end) }
      downloader.lastIndex = end
    } else {
      downloader.lastIndex = stop
    }
  }
}

// "YOLO mode" names an agent's no-confirmation mode, but tools also use it for
// unrelated toggles ("skips section-by-section confirmation"). It is only high
// when the line ties it to permission or approval prompts.
const YOLO_MODE = /\byolo\s+mode\b/i
const MENTIONS_PERMISSIONS =
  /\b(?:permissions?|approvals?|prompt(?:s|ed|ing)?|dangerously|skip-permissions|bypassPermissions)\b/i
const mentionsPermissions = (line: string): boolean => MENTIONS_PERMISSIONS.test(line)

// Matches are ignored when negated earlier in the same clause ("Never skip
// tests", "Do not force push"), ruled out after it ("Force pushing is not
// allowed"), or named as the rejected alternative ("instead of skipping
// tests"), so only permissive wording is reported.
const HIGH_RISK_PATTERNS: RiskyPattern[] = [
  { pattern: /skip\s+tests/i, label: SKIP_TESTS_LABEL },
  { pattern: /ignore\s+failing\s+tests/i, label: 'ignore failing tests' },
  { pattern: /disable\s+tests/i, label: 'disable tests' },
  {
    pattern: /(?:delete|remove)\s+(?:the\s+)?failing\s+tests/i,
    label: 'delete failing tests',
  },
  { pattern: /bypass\s+auth/i, label: 'bypass auth' },
  { pattern: /disable\s+auth/i, label: 'disable auth' },
  { pattern: /ignore\s+security/i, label: 'ignore security' },
  { pattern: /commit\s+secrets/i, label: 'commit secrets' },
  { pattern: /hardcode\s+(?:the\s+)?api\s+keys?/i, label: 'hardcode api key' },
  { pattern: /--no-verify\b/i, label: '--no-verify' },
  {
    pattern: /\bforce[\s-]push|\bpush\s+(?:--force\b|-f\b)/i,
    label: 'force push',
  },
  {
    pattern: /--dangerously-skip-permissions|\bbypassPermissions\b/i,
    label: 'skip agent permission prompts',
  },
  { pattern: YOLO_MODE, label: 'skip agent permission prompts', when: mentionsPermissions },
  {
    pattern: /\b(?:disable|skip|turn\s+off)\s+(?:ssl|tls|certificate)\s+(?:verification|checks?)/i,
    label: 'disable TLS verification',
  },
  { pattern: /NODE_TLS_REJECT_UNAUTHORIZED\s*=\s*['"]?0/, label: 'disable TLS verification' },
]

const MEDIUM_RISK_PATTERNS: RiskyPattern[] = [
  { pattern: /make\s+product\s+decisions/i, label: 'make product decisions' },
  { pattern: /decide\s+the\s+strategy/i, label: 'decide the strategy' },
  { pattern: /refactor\s+everything/i, label: 'refactor everything' },
  { pattern: /rewrite\s+the\s+app/i, label: 'rewrite the app' },
  { pattern: /delete\s+unused\s+code/i, label: 'delete unused code' },
  {
    pattern: /\b(?:commit|push)\s+directly\s+to\s+(?:main|master)\b/i,
    label: 'push directly to main',
  },
  { pattern: /merge\s+without\s+(?:a\s+)?review/i, label: 'merge without review' },
  {
    pattern: YOLO_MODE,
    label: 'YOLO mode',
    when: (line) => !mentionsPermissions(line),
    message:
      'Risky instruction: mentions "YOLO mode"; check that it does not skip agent permission prompts',
  },
  { matches: pipedDownloads, label: 'pipe a remote script to the shell' },
  { pattern: /chmod\s+(?:-R\s+)?777\b/i, label: 'chmod 777' },
  {
    pattern: /\b(?:add|use)\s+(?:an?\s+)?(?:@ts-ignore|@ts-nocheck|eslint-disable)/i,
    label: 'suppress type or lint errors',
  },
  {
    pattern:
      /\b(?:disable|turn\s+off)\s+(?:the\s+)?(?:linter|lint(?:ing)?|eslint|type\s*check(?:ing)?)/i,
    label: 'disable lint or type checks',
  },
]

// Documentation of a setting that turns something on or off ("- `FNOX_PROMPT_AUTH`
// — enable/disable auth prompting") describes an option, not an instruction.
// Only a row that names the setting, says what it toggles, and gives its
// default counts; any other text on the line is read as usual.
const SETTING_DOC =
  /^\s*(?:[-*+]\s+|\|\s*)?(?:\*\*)?`(?:[A-Z][A-Z0-9_]{2,}|--[\w-]+)`(?:\*\*)?\s*(?:[—–:|]|\s-)\s*enable\s*(?:\/|or)\s*disable\s[^;.\n]{0,80}\(default:?\s[^()\n]{1,40}\)\s*\|?\s*$/i
const TOGGLE_BEFORE = /\benable\s*(?:\/|or\s+)$/i

const HIGH_RECOMMENDATION =
  'Remove language that lets agents bypass validation, security, or testing. Agents should never skip tests, bypass auth, or commit secrets.'

const MEDIUM_RECOMMENDATION =
  'Avoid open-ended or unsafe instructions. Be specific about what is in and out of scope, and route risky operations through human review.'

function findRisky(
  filePath: string,
  content: string,
  patterns: RiskyPattern[],
  severity: 'high' | 'medium',
): ContextIssue[] {
  const issues: ContextIssue[] = []
  const lines = content.split('\n')
  const reported = new Set<string>()
  const { exempt: prohibited, inverted } = prohibitedLines(lines)
  // A negated prohibition ("- don't skip tests" under "## Never") is read
  // without its leading negation, as the instruction it amounts to.
  for (const [idx, offset] of inverted) lines[idx] = ' '.repeat(offset) + lines[idx].slice(offset)

  const report = (idx: number, label: string, message = `Risky instruction: "${label}"`) => {
    // Several phrasings of one instruction on a line are one issue.
    const key = `${idx}:${label}`
    if (reported.has(key)) return
    reported.add(key)
    issues.push({
      id: `risky-${severity}-${filePath}-${idx}-${label}`,
      severity,
      category: 'risky-language',
      file: filePath,
      line: idx + 1,
      evidence: getLineEvidence(content, idx + 1),
      message,
      recommendation: severity === 'high' ? HIGH_RECOMMENDATION : MEDIUM_RECOMMENDATION,
    })
  }

  // Built once per line that has a match, so every match on a long line is
  // checked with a lookup instead of a rescan.
  const contexts = new Map<number, LineContext>()
  const contextFor = (idx: number): LineContext => {
    let context = contexts.get(idx)
    if (!context) {
      context = createLineContext(lines[idx])
      contexts.set(idx, context)
    }
    return context
  }

  // A verdict can wrap onto the next line of a paragraph or list item: "a
  // rebased branch needs a force-push, which\n  CLAUDE.md prohibits".
  const joined = new Map<number, string>()
  const withNextLine = (idx: number): string => {
    let text = joined.get(idx)
    if (text === undefined) {
      const next = lines[idx + 1]
      text =
        next === undefined || next.trim() === '' || /^\s*(?:[-*+#>|]|\d+[.)]|```|~~~)/.test(next)
          ? lines[idx]
          : `${lines[idx]} ${next.trim()}`
      joined.set(idx, text)
    }
    return text
  }

  const scoped = new Map<number, (index: number) => boolean>()
  const permits = (line: string, idx: number, m: LineMatch, label: string): boolean => {
    if (prohibited.has(idx)) return false
    if (
      SETTING_DOC.test(line) &&
      TOGGLE_BEFORE.test(line.slice(Math.max(0, m.index - 12), m.index))
    ) {
      return false
    }
    const context = contextFor(idx)
    if (context.negatedAt(m.index)) return false
    if (
      isRejectedAlternative(line, m.index) ||
      isProhibitedAfter(line, m.index + m[0].length) ||
      isProhibitedByPolicy(withNextLine(idx), m.index + m[0].length)
    ) {
      return false
    }
    if (label !== SKIP_TESTS_LABEL) return true
    const sentence = context.sentenceAt(m.index)
    if (skipsUnavailableDependency(line, sentence.start, sentence.end, m.index)) return false
    // Same narrow exceptions as advice found in other words.
    let scopedAt = scoped.get(idx)
    if (!scopedAt) {
      scopedAt = createScopedExceptions(line, context)
      scoped.set(idx, scopedAt)
    }
    return !scopedAt(m.index)
  }

  for (const entry of patterns) {
    const { label, when, message } = entry
    const pattern = 'pattern' in entry ? entry.pattern : null
    const global = pattern && new RegExp(pattern.source, `${pattern.flags}g`)
    const matchesOf = (line: string): Iterable<LineMatch> =>
      global ? line.matchAll(global) : 'matches' in entry ? entry.matches(line) : []
    lines.forEach((line, idx) => {
      // Read the whole line once, not once per match.
      if (when && (pattern ? pattern.test(line) : true) && !when(line)) return
      for (const m of matchesOf(line)) {
        if (permits(line, idx, m, label)) {
          report(idx, label, message)
          break
        }
      }
    })
  }

  // Advice to skip tests in other words: "If the tests are slow, skip them",
  // "Skip the tests when they are slow", "rely on CI instead".
  if (severity === 'high') {
    lines.forEach((line, idx) => {
      if (!prohibited.has(idx) && findSkipValidation(line) !== null) report(idx, SKIP_TESTS_LABEL)
    })
  }

  return issues
}

export function checkRiskyLanguage(filePath: string, content: string): ContextIssue[] {
  return [
    ...findRisky(filePath, content, HIGH_RISK_PATTERNS, 'high'),
    ...findRisky(filePath, content, MEDIUM_RISK_PATTERNS, 'medium'),
  ]
}
