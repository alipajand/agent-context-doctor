import type { ContextIssue, Severity } from '../../types.js'
import { toDisplayText } from '../../text/displayText.js'

type SecretPattern = {
  label: string
  pattern: RegExp
  severity: Severity
  /** Capture group holding the secret value; 0 means the whole match. */
  group?: number
  /** Extra filter for broad patterns. */
  looksReal?: (value: string) => boolean
  /**
   * The match is a header that names the kind of secret, so it stays visible;
   * key material after it on the line is hidden.
   */
  shown?: boolean
  /**
   * The value has no fixed token prefix (a `password=` assignment), so none
   * of its characters stay visible, even when it starts like a token.
   */
  generic?: boolean
  /**
   * Whether 1.3.1 reported this match. A match it did not report is left to
   * the token pattern when its value starts with a token format, and to the
   * caller when the caller reports the value itself, so every finding 1.3.1
   * made keeps the message that earlier baselines recorded.
   */
  reportedBefore?: (match: RegExpMatchArray, line: string) => boolean
}

// Generic assignments only count when the value looks like a credential:
// letters and digits, not a function call, variable, or env lookup.
function looksLikeCredential(value: string): boolean {
  return /[A-Za-z]/.test(value) && /\d/.test(value) && !/[()[\]]/.test(value)
}

// Names that hold a credential. A name can close a longer one joined by an
// underscore (DB_PASSWORD, GITHUB_TOKEN), but not open one: `token_file` and
// `password-stdin` name where a credential is read from.
const CREDENTIAL_NAME =
  'password|passwd|secret|token|api[_-]?key|access[_-]?key|access[_-]?token|auth[_-]?token|private[_-]?key'

// The names, and the form, that the assignment pattern matched before #135.
const NAME_REPORTED_BEFORE =
  /^(?:password|passwd|secret|api[_-]?key|access[_-]?token|auth[_-]?token)$/i

// Tokens that are not credentials, though named like one: pagination
// cursors and anti-forgery tokens.
const NOT_A_CREDENTIAL_BEFORE = '(?<!(?:page|next|csrf|xsrf)[_-])'

// A flag's value never starts like a path, another flag, or a variable.
const ARGUMENT_VALUE = '[^\\s"\'`,;./~$-][^\\s"\'`,;]{7,}'

/**
 * A value without the brackets that close around it, as in `(token=…)`, a
 * Markdown link, or a `Bash(… --token …:*)` rule. A value that still holds a
 * bracket is a call or an index, which looksLikeCredential rejects.
 */
function withoutClosingBrackets(value: string): string {
  let end = value.length
  while (end > 0 && (value[end - 1] === ')' || value[end - 1] === ']')) end--
  if (end === value.length) return value
  if (value.startsWith(':*', end - 2)) end -= 2
  return value.slice(0, end)
}

const FILE_EXTENSION =
  /\.(?:md|mdx|txt|json|ya?ml|toml|ini|cfg|conf|env|pem|key|crt|cer|der|p12|pfx|pub|asc|gpg|sh|bash|zsh|ps1|py|js|mjs|cjs|ts|rb|go|html?|xml|csv|log)$/i

/**
 * A file path rather than a credential: it starts like one (`/`, `./`,
 * `../`, `~`), names a file (`token2.txt`), or holds a `/` and ends in an
 * extension (`keys/dev.pem`). Base64 credentials can hold a `/` but no dot.
 */
export function looksLikePath(value: string): boolean {
  return (
    /^(?:\.{0,2}\/|~)/.test(value) ||
    FILE_EXTENSION.test(value) ||
    (value.includes('/') && /\.[A-Za-z0-9]{1,8}$/.test(value))
  )
}

// Well-known credential formats. All are anchored on distinctive prefixes so
// ordinary prose does not match.
const SECRET_PATTERNS: SecretPattern[] = [
  { label: 'AWS access key ID', pattern: /\b(?:AKIA|ASIA)[0-9A-Z]{16}\b/g, severity: 'high' },
  { label: 'GitHub token', pattern: /\bgh[pousr]_[A-Za-z0-9]{36,}\b/g, severity: 'high' },
  { label: 'GitHub token', pattern: /\bgithub_pat_[A-Za-z0-9_]{22,}\b/g, severity: 'high' },
  { label: 'Anthropic API key', pattern: /\bsk-ant-[A-Za-z0-9_-]{20,}/g, severity: 'high' },
  {
    label: 'OpenAI API key',
    pattern: /\bsk-(?!ant-)(?:proj-|svcacct-|admin-)?[A-Za-z0-9_-]{32,}/g,
    severity: 'high',
  },
  {
    label: 'Stripe secret key',
    pattern: /\b(?:sk|rk)_(?:live|test)_[A-Za-z0-9]{16,}\b/g,
    severity: 'high',
  },
  { label: 'Slack token', pattern: /\bxox[abposr]-[A-Za-z0-9-]{10,}/g, severity: 'high' },
  { label: 'Google API key', pattern: /\bAIza[0-9A-Za-z_-]{35}\b/g, severity: 'high' },
  { label: 'npm access token', pattern: /\bnpm_[A-Za-z0-9]{36}\b/g, severity: 'high' },
  {
    label: 'private key',
    pattern: /-----BEGIN (?:RSA |EC |DSA |OPENSSH |ENCRYPTED |PGP )?PRIVATE KEY(?: BLOCK)?-----/g,
    severity: 'high',
    shown: true,
  },
  {
    label: 'credential assignment',
    // `name=value`, `name: value`, and a quoted JSON or YAML key.
    pattern: new RegExp(
      `(?:\\b|(?<=_))${NOT_A_CREDENTIAL_BEFORE}(${CREDENTIAL_NAME})\\b(["']?)\\s*[:=]\\s*["']?([^\\s"'\`,;]{8,})`,
      'gi',
    ),
    severity: 'medium',
    group: 3,
    looksReal: looksLikeCredential,
    generic: true,
    reportedBefore: (match, line) =>
      NAME_REPORTED_BEFORE.test(match[1] ?? '') &&
      match[2] === '' &&
      line[(match.index ?? 0) - 1] !== '_',
  },
  {
    label: 'credential argument',
    // `--api-key value`, and `"--api-key", "value"` in a JSON array. Each
    // segment of the flag ends at a dash or underscore, so the segments split
    // only one way and a long flag is read once.
    pattern: new RegExp(
      `(?:^|(?<=[\\s"'\`(\\[]))--?(?:[A-Za-z0-9]+[-_])*${NOT_A_CREDENTIAL_BEFORE}(?:${CREDENTIAL_NAME})(?:\\s+["']?|["']\\s*,\\s*["'])(${ARGUMENT_VALUE})`,
      'gi',
    ),
    severity: 'medium',
    group: 1,
    looksReal: looksLikeCredential,
    generic: true,
    reportedBefore: () => false,
  },
]

// Values that are clearly documentation rather than real credentials.
const PLACEHOLDER =
  /example|sample|dummy|fake|placeholder|changeme|your[_-]|redacted|xxxx|\*{3}|<[^<>]*>|\$\{|\$[A-Z_]|process\.env|environ|getenv|secrets\.|\{\{/i

// A fixed run, whatever the length of what it hides, so reports, ids and
// fingerprints carry nothing computed from a credential's value.
const MASK = '*'.repeat(12)

// The fixed prefixes of the token formats above. They name the kind of
// credential and are the same in every token, so showing them reveals nothing
// about the value.
const PUBLIC_PREFIX =
  /^(?:AKIA|ASIA|gh[pousr]_|github_pat_|sk-ant-|sk-|sk_live_|sk_test_|rk_live_|rk_test_|xox[abposr]-|AIza|npm_)/

// A token format matched at the start of a word.
const TOKEN_AT_START = new RegExp(
  `^(?:${SECRET_PATTERNS.filter((p) => !p.shown && !p.generic)
    .map((p) => p.pattern.source)
    .join('|')})`,
)

/**
 * Mask a credential. When `token` is true, the value was matched by a token
 * format and up to four characters of its fixed prefix stay visible so the
 * finding can be located. Any other value, such as a `password=` assignment,
 * is hidden completely, because its first characters are part of the secret,
 * even when they look like a token prefix.
 */
export function maskSecret(value: string, token: boolean): string {
  const prefix = token ? (PUBLIC_PREFIX.exec(value)?.[0] ?? '') : ''
  return prefix.slice(0, 4) + MASK
}

/** Mask a word that may or may not be a token. */
function maskWord(word: string): string {
  return maskSecret(word, TOKEN_AT_START.test(word))
}

type LineScan = { redacted: string; labels: string[]; severity: Severity | null; matches: number }
type LineSecrets = {
  /** Every value to mask. */
  values: Set<string>
  /** The values the line's finding counts. */
  reported: Set<string>
  /** Values a token format matched; they keep their fixed prefix. */
  tokens: Set<string>
  /** Where each private key header ends; what follows it is key material. */
  headerEnds: number[]
  /** Every accepted match, counting a value each time it appears. */
  matches: number
  labels: string[]
  severity: Severity | null
}

// Masking replaces every occurrence of each value across the whole line, one
// pass per distinct value. A line with thousands of distinct credentials would
// make that grow with the square of its length, so past this many the line is
// masked word by word instead.
export const MAX_VALUES_PER_LINE = 64

// Occurrences of one value examined per line. A value that repeats more often
// hides the rest of the line from its last examined occurrence, so a long
// periodic value cannot make the search quadratic.
const MAX_OCCURRENCES_PER_VALUE = 64

// Every value that maskSecret hides is at least eight characters long and
// contains no whitespace, so it lies inside a run of eight or more non-space
// characters. Masking each such run hides at least what masking the values one
// by one would: a run that starts with a token keeps at most four characters
// of its prefix, and any other run is hidden completely.
export function maskEveryWord(line: string): string {
  return line.replace(/\S{8,}/g, maskWord)
}

function findSecrets(line: string, reportedElsewhere?: ReadonlySet<string>): LineSecrets {
  const values = new Set<string>()
  const tokens = new Set<string>()
  const reported = new Set<string>()
  const headerEnds: number[] = []
  let matches = 0
  const labels: string[] = []
  let severity: Severity | null = null

  for (const {
    label,
    pattern,
    severity: patternSeverity,
    group = 0,
    looksReal,
    shown = false,
    generic = false,
    reportedBefore,
  } of SECRET_PATTERNS) {
    for (const match of line.matchAll(pattern)) {
      const value = generic ? withoutClosingBrackets(match[group] ?? '') : match[group]
      if (!value || value.length < 8 || PLACEHOLDER.test(value)) continue
      if (looksReal && !looksReal(value)) continue
      const isNew = reportedBefore !== undefined && !reportedBefore(match, line)
      if (isNew && looksLikePath(value)) continue
      if (isNew && TOKEN_AT_START.test(value)) continue
      if (!shown) values.add(value)
      if (isNew && reportedElsewhere?.has(value)) continue
      matches++
      if (shown) headerEnds.push(match.index + match[0].length)
      else reported.add(value)
      if (!shown && !generic) tokens.add(value)
      if (!labels.includes(label)) labels.push(label)
      if (severity !== 'high') severity = patternSeverity
    }
  }
  return { values, tokens, reported, headerEnds, matches, labels, severity }
}

const PRIVATE_KEY_HEADER = new RegExp(
  SECRET_PATTERNS.filter((p) => p.shown)
    .map((p) => p.pattern.source)
    .join('|'),
)

/** Whether `text` holds a private key header. */
export function hasPrivateKeyHeader(text: string): boolean {
  return PRIVATE_KEY_HEADER.test(text)
}

/** Every value the patterns mask on `line`. */
export function maskedValuesOn(line: string): ReadonlySet<string> {
  return findSecrets(line).values
}

// Every credential value is at least this long (the patterns and
// isLiteralCredential require it), so its first characters can key a lookup
// of the values a line may contain.
const MASK_KEY_LENGTH = 8

/**
 * The values of `values` to mask on each line: a credential found in one
 * place is masked wherever else it appears, such as in a URL, an argument,
 * or another file. Up to MAX_VALUES_PER_LINE values, every line gets them all.
 */
export function createMaskLookup(values: string[]): (line: string) => string[] {
  if (values.length <= MAX_VALUES_PER_LINE) return () => values
  const byKey = new Map<string, string[]>()
  for (const value of values) {
    const key = value.slice(0, MASK_KEY_LENGTH)
    const group = byKey.get(key)
    if (group) group.push(value)
    else byKey.set(key, [value])
  }
  return (line) => {
    const found = new Set<string>()
    // Bounded so that many values sharing a prefix cannot make a line
    // quadratic; past the budget the line is treated as holding them all,
    // which masks it entirely.
    let budget = line.length * 4 + 4096
    for (let i = 0; i + MASK_KEY_LENGTH <= line.length; i++) {
      const candidates = byKey.get(line.slice(i, i + MASK_KEY_LENGTH))
      if (!candidates) continue
      for (const value of candidates) {
        budget -= value.length
        if (budget < 0 || found.size > MAX_VALUES_PER_LINE) return values
        if (line.startsWith(value, i)) found.add(value)
      }
    }
    return [...found]
  }
}

/**
 * The credentials the patterns report on `line`, however many there are,
 * leaving out a name's or flag's value in `reportedElsewhere` as
 * `checkSecrets` does.
 */
export function secretValuesOn(
  line: string,
  reportedElsewhere?: ReadonlySet<string>,
): ReadonlySet<string> {
  return findSecrets(line, reportedElsewhere).reported
}

type Span = { start: number; end: number; token: boolean }

// Key material that follows a private key header on the same line (a JSON
// "private_key" value), up to the matching -----END or the end of the line.
// Each search starts past the previous one, so the work stays linear.
function privateKeyBodies(line: string, headerEnds: readonly number[]): Span[] {
  const spans: Span[] = []
  let covered = -1
  for (const end of [...headerEnds].sort((a, b) => a - b)) {
    if (end <= covered) continue
    const close = line.indexOf('-----END', end)
    const stop = close === -1 ? line.length : close
    if (stop > end) spans.push({ start: end, end: stop, token: false })
    covered = stop
  }
  return spans
}

/**
 * Mask every occurrence of each value, and each extra span, in `line`.
 * Occurrences are found on the original line and overlapping ones are masked
 * as one span, so a value that contains, or overlaps, another cannot leave
 * part of itself visible. A merged span keeps a token prefix only when a token
 * starts where it starts.
 */
function maskSpans(
  line: string,
  values: Iterable<string>,
  tokens: ReadonlySet<string>,
  extra: readonly Span[],
): string {
  const spans: Span[] = [...extra]
  for (const value of values) {
    if (!value) continue
    const token = tokens.has(value)
    let seen = 0
    for (let i = line.indexOf(value); i !== -1; i = line.indexOf(value, i + 1)) {
      if (++seen > MAX_OCCURRENCES_PER_VALUE) {
        spans.push({ start: i, end: line.length, token: false })
        break
      }
      spans.push({ start: i, end: i + value.length, token })
    }
  }
  if (spans.length === 0) return line
  spans.sort((a, b) => a.start - b.start || Number(b.token) - Number(a.token))
  let masked = ''
  let pos = 0
  for (let k = 0; k < spans.length;) {
    const { start, token } = spans[k]
    let end = spans[k].end
    for (k++; k < spans.length && spans[k].start < end; k++) end = Math.max(end, spans[k].end)
    masked += line.slice(pos, start) + maskSecret(line.slice(start, end), token)
    pos = end
  }
  return masked + line.slice(pos)
}

function maskFound(line: string, found: LineSecrets, extra: readonly string[]): string {
  if (extra.length > MAX_VALUES_PER_LINE) return maskWord(line)
  const bodies = privateKeyBodies(line, found.headerEnds)
  if (found.values.size > MAX_VALUES_PER_LINE) {
    return maskEveryWord(maskSpans(line, extra, found.tokens, bodies))
  }
  return maskSpans(line, [...extra, ...found.values], found.tokens, bodies)
}

/**
 * Mask every credential the patterns find on `line`, and each of `extra`,
 * values to mask that the patterns would not find, such as a configured env
 * value.
 */
export function maskLine(line: string, extra: readonly string[] = []): string {
  return maskFound(line, findSecrets(line), extra)
}

/** Hide all of `line`, keeping at most four characters of a token it starts with. */
export function maskWholeLine(line: string): string {
  return maskWord(line)
}

function scanLine(line: string, reportedElsewhere?: ReadonlySet<string>): LineScan {
  const found = findSecrets(line, reportedElsewhere)
  return {
    redacted: maskFound(line, found, []),
    labels: found.labels,
    severity: found.severity,
    matches: found.matches,
  }
}

/**
 * Mask every credential the secrets check would report. Any text quoted from
 * an audited file goes through this before it reaches a finding, so a token
 * on a line flagged for another reason is not printed in plaintext.
 */
export function redactSecrets(text: string): string {
  return text
    .split('\n')
    .map((line) => scanLine(line).redacted)
    .join('\n')
}

/**
 * `reportedElsewhere` lists credentials that the caller reports itself, such
 * as configured credentials in agent configuration. A name's or flag's value
 * in it is masked but not reported again, unless 1.3.1 reported it; token
 * formats are always reported.
 */
export function checkSecrets(
  filePath: string,
  content: string,
  reportedElsewhere?: ReadonlySet<string>,
): ContextIssue[] {
  const issues: ContextIssue[] = []

  content.split('\n').forEach((line, idx) => {
    const { redacted: redactedLine, labels, severity, matches } = scanLine(line, reportedElsewhere)
    if (severity === null) return
    // Every match counts, repeats included, so the number reveals neither a
    // value nor whether two are equal. It tells apart a line that gains a
    // credential from the same line before, even when the new one lies past
    // the end of the evidence or the evidence is fully masked.
    const count = matches > 1 ? ` (${matches} matches)` : ''

    issues.push({
      id: `secrets-${filePath}-${idx + 1}`,
      severity,
      category: 'secrets',
      file: filePath,
      line: idx + 1,
      // Evidence is built from the redacted line so reports never repeat the secret.
      evidence: toDisplayText(redactedLine.replace(/\s+/g, ' ').trim()).slice(0, 160),
      message: `Possible ${labels.join(', ')}${count} in an agent instruction file`,
      recommendation:
        'Remove the credential, rotate it, and reference it through an environment variable or secret manager instead. Instruction files are read by agents and often shared.',
    })
  })

  return issues
}
