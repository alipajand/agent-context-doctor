import type { ContextIssue } from '../../types.js'
import { getLineEvidence } from '../evidence.js'
import {
  checkSecrets,
  hasPrivateKeyHeader,
  MAX_VALUES_PER_LINE,
  maskLine,
  maskWholeLine,
  secretValuesOn,
} from './secrets.js'
import {
  asRecord,
  asStrings,
  claudeSettingsFindings,
  clip,
  referencedScripts,
  settingsCommands,
  type ConfigFinding as Finding,
} from './claudeSettings.js'
import { findShellRisks } from './shellRisk.js'
import { hookCommandLines, type JsonPath } from './jsonLocations.js'

/** Agent configuration files checked by `checkAgentConfig`, relative to the repo root. */
export const AGENT_CONFIG_FILES = [
  '.claude/settings.json',
  '.mcp.json',
  '.cursor/mcp.json',
  '.vscode/mcp.json',
  '.gemini/settings.json',
  '.roo/mcp.json',
] as const

/**
 * Remove // and /* *\/ comments and trailing commas outside strings, so
 * JSONC files such as .vscode/mcp.json parse with JSON.parse.
 */
export function stripJsonComments(text: string): string {
  let out = ''
  let inString = false
  for (let i = 0; i < text.length; i++) {
    const char = text[i]
    const next = text[i + 1]
    if (inString) {
      out += char
      if (char === '\\') {
        out += next ?? ''
        i++
      } else if (char === '"') {
        inString = false
      }
    } else if (char === '"') {
      inString = true
      out += char
    } else if (char === '/' && next === '/') {
      while (i < text.length && text[i] !== '\n') i++
      out += '\n'
    } else if (char === '/' && next === '*') {
      i += 2
      while (i < text.length && !(text[i] === '*' && text[i + 1] === '/')) {
        if (text[i] === '\n') out += '\n'
        i++
      }
      i++
    } else if (char === ',' && /^\s*[}\]]/.test(text.slice(i + 1))) {
      // Trailing comma: JSON.parse rejects it, JSONC allows it.
    } else {
      out += char
    }
  }
  return out
}

// Launchers that download and run a package by name at start-up.
const PACKAGE_RUNNERS = new Set(['npx', 'bunx', 'pnpx', 'uvx', 'pipx'])

function packageArgument(command: string, args: string[]): string | undefined {
  const rest =
    command === 'pnpm' || command === 'yarn' ? args.slice(args[0] === 'dlx' ? 1 : 0) : args
  return rest.find((arg) => !arg.startsWith('-'))
}

function isPinned(spec: string): boolean {
  // @scope/name@1.2.3, name@1.2.3, name==1.2.3 (uvx/pipx)
  const version = /^(@[^/]+\/[^@]+|[^@=]+)(?:@|==)(.+)$/.exec(spec)?.[2]
  return version !== undefined && /^\d/.test(version)
}

const CREDENTIAL_KEY = /token|secret|password|passwd|api[_-]?key|credential|^authorization$/i

// An Authorization value names its scheme before the credential.
function withoutAuthScheme(value: string): string {
  return value.replace(/^Bearer\s+/i, '')
}

// Values that defer to the environment or are clearly not a real secret.
function isLiteralCredential(value: string): boolean {
  if (value.length < 8) return false
  if (/\$\{|\$[A-Z_]|^env:|<|your[-_]|example|placeholder|changeme|xxx/i.test(value)) return false
  return !/^(?:true|false|null|\d+)$/i.test(value)
}

function credentialFindings(where: string, entries: Record<string, unknown> | null): Finding[] {
  const findings: Finding[] = []
  for (const [key, value] of Object.entries(entries ?? {})) {
    if (typeof value !== 'string' || !CREDENTIAL_KEY.test(key)) continue
    const secret = withoutAuthScheme(value)
    if (!isLiteralCredential(secret)) continue
    findings.push({
      severity: 'high',
      message: `${where} hardcodes a credential in "${key}"`,
      recommendation:
        'Reference the credential through an environment variable (for example "${env:API_KEY}") instead of committing it, and rotate the exposed value.',
      needle: value,
      secret: true,
    })
  }
  return findings
}

// A flag whose value is a credential: `--api-key`, `--github-token`. A name
// that goes on (`--token-file`, `--password-stdin`) says where the credential
// is read from instead.
const CREDENTIAL_FLAG =
  /^--?(?:[\w-]*[-_])?(?:token|secret|password|passwd|api[-_]?key|access[-_]?key|auth[-_]?token|private[-_]?key)$/i

// A path or another flag after a credential flag is not the credential.
function isArgumentCredential(value: string): boolean {
  return !/^[-./~]/.test(value) && isLiteralCredential(value)
}

function argumentCredentialFindings(where: string, args: unknown): Finding[] {
  if (!Array.isArray(args)) return []
  const findings: Finding[] = []
  args.forEach((arg, i) => {
    if (typeof arg !== 'string') return
    const equals = arg.indexOf('=')
    const flag = equals === -1 ? arg : arg.slice(0, equals)
    if (flag.length > 64 || !CREDENTIAL_FLAG.test(flag)) return
    const value: unknown = equals === -1 ? args[i + 1] : arg.slice(equals + 1)
    if (typeof value !== 'string' || !isArgumentCredential(value)) return
    findings.push({
      severity: 'high',
      message: `${where} hardcodes a credential in "${flag}"`,
      recommendation:
        'Pass the credential through an environment variable (for example "${env:API_KEY}") instead of a command-line argument, and rotate the exposed value.',
      needle: value,
      secret: true,
    })
  })
  return findings
}

/** A string value in JSON text, as written and as decoded. */
type StringLiteral = {
  value: string
  /** The text between the quotes, escapes as written. */
  raw: string
  /** Offsets of the opening and closing quotes. */
  start: number
  end: number
  line: number
}

type Frame = {
  object: boolean
  /** The key this frame is the value of, or '' inside an array. */
  key: string
  parent: Frame | undefined
  /** Position of that key among the parent's keys; -1 inside an array. */
  indexInParent: number
  keys: string[]
  lastIndex: Map<string, number> | undefined
  pendingIndex: number
  afterColon: boolean
  shadowed: boolean
}

type StringMember = StringLiteral & {
  key: string
  /** Keys of the objects that hold the member, from the root; at most the last three. */
  path: string[]
  /** How many objects and arrays hold the member, below the root. */
  depth: number
  frame: Frame
  keyIndex: number
  /** JSON.parse drops it: a later key of its object, or of an object around it, is the same. */
  shadowed: boolean
}

function lastIndexOf(frame: Frame): Map<string, number> {
  if (!frame.lastIndex) {
    frame.lastIndex = new Map()
    frame.keys.forEach((key, index) => frame.lastIndex?.set(key, index))
  }
  return frame.lastIndex
}

/**
 * Every string value in JSON or JSONC `text`, read from the text itself in
 * one pass: comments are skipped, and object members are kept with their key
 * even when a later duplicate key, of their own object or of one around it,
 * hides them from JSON.parse. A string that is not valid JSON is skipped.
 */
function scanJsonStrings(text: string): { strings: StringLiteral[]; members: StringMember[] } {
  const strings: StringLiteral[] = []
  const members: StringMember[] = []
  const frames: Frame[] = []
  const stack: Frame[] = []
  let line = 1
  for (let i = 0; i < text.length; i++) {
    const char = text[i]
    const top = stack[stack.length - 1]
    if (char === '\n') {
      line++
    } else if (char === '/' && text[i + 1] === '/') {
      while (i + 1 < text.length && text[i + 1] !== '\n') i++
    } else if (char === '/' && text[i + 1] === '*') {
      for (i += 2; i < text.length && !(text[i] === '*' && text[i + 1] === '/'); i++) {
        if (text[i] === '\n') line++
      }
      i++
    } else if (char === '{' || char === '[') {
      const inObject = top?.object === true && top.afterColon
      const frame: Frame = {
        object: char === '{',
        key: inObject ? (top.keys[top.pendingIndex] ?? '') : '',
        parent: top,
        indexInParent: inObject ? top.pendingIndex : -1,
        keys: [],
        lastIndex: undefined,
        pendingIndex: -1,
        afterColon: false,
        shadowed: false,
      }
      frames.push(frame)
      stack.push(frame)
    } else if (char === '}' || char === ']') {
      stack.pop()
    } else if (char === ':') {
      if (top?.object) top.afterColon = true
    } else if (char === ',') {
      if (top?.object) {
        top.afterColon = false
        top.pendingIndex = -1
      }
    } else if (char === '"') {
      const start = i
      for (i++; i < text.length && text[i] !== '"' && text[i] !== '\n'; i++) {
        if (text[i] === '\\') i++
      }
      if (text[i] !== '"') {
        if (text[i] === '\n') line++
        continue
      }
      let value: unknown
      try {
        value = JSON.parse(text.slice(start, i + 1))
      } catch {
        continue
      }
      if (typeof value !== 'string') continue
      const literal: StringLiteral = { value, raw: text.slice(start + 1, i), start, end: i, line }
      strings.push(literal)
      if (top?.object && !top.afterColon) {
        top.pendingIndex = top.keys.push(value) - 1
        continue
      }
      if (top?.object && top.pendingIndex !== -1) {
        members.push({
          ...literal,
          key: top.keys[top.pendingIndex] ?? '',
          // Only the innermost keys matter, and copying a deep path for every
          // member would grow with the square of the nesting.
          path: stack.slice(Math.max(1, stack.length - 3)).map((frame) => frame.key),
          depth: stack.length - 1,
          frame: top,
          keyIndex: top.pendingIndex,
          shadowed: false,
        })
        top.pendingIndex = -1
      }
    }
  }
  // Parents are created before their children, so one pass in creation
  // order settles which objects JSON.parse keeps.
  for (const frame of frames) {
    const parent = frame.parent
    if (!parent) continue
    frame.shadowed =
      parent.shadowed ||
      (parent.object && lastIndexOf(parent).get(frame.key) !== frame.indexInParent)
  }
  for (const member of members) {
    member.shadowed =
      member.frame.shadowed || lastIndexOf(member.frame).get(member.key) !== member.keyIndex
  }
  return { strings, members }
}

/**
 * `text` with every string that holds escapes replaced by its decoded value,
 * line breaks turned into spaces, so the token patterns see `ghp_…` as
 * the token it is. Lines keep their numbers.
 */
function decodedText(text: string, strings: readonly StringLiteral[]): string {
  let out = ''
  let pos = 0
  for (const literal of strings) {
    if (!literal.raw.includes('\\')) continue
    out += text.slice(pos, literal.start + 1) + literal.value.replace(/[\r\n\u2028\u2029]/g, ' ')
    pos = literal.end
  }
  return out + text.slice(pos)
}

// A literal credential under a credential-named key in an `env` or `headers`
// object, where credentialFindings looks.
function isConfiguredCredential(member: StringMember): boolean {
  const holder = member.path[member.path.length - 1]
  return (
    (holder === 'env' || holder === 'headers') &&
    CREDENTIAL_KEY.test(member.key) &&
    isLiteralCredential(withoutAuthScheme(member.value))
  )
}

/**
 * Credentials that a later duplicate key hides from JSON.parse, reported as
 * if they were the only value of their key: a reviewer reading the parsed
 * settings would not see them.
 */
function shadowedCredentialFindings(members: StringMember[], settings: boolean): Finding[] {
  const findings: Finding[] = []
  for (const member of members) {
    if (!member.shadowed || !isConfiguredCredential(member)) continue
    const [top, name] = member.path
    let where: string | undefined
    if (member.depth === 3 && (top === 'mcpServers' || top === 'servers')) {
      where = `MCP server "${name}"`
    } else if (settings && member.depth === 1 && top === 'env') {
      where = 'Claude Code settings'
    }
    if (where === undefined) continue
    findings.push({
      severity: 'high',
      message: `${where} hardcodes a credential in "${member.key}"`,
      recommendation:
        'Reference the credential through an environment variable (for example "${env:API_KEY}") instead of committing it, and rotate the exposed value.',
      needle: member.value,
      secret: true,
    })
  }
  return findings
}

function mcpServerFindings(name: string, server: Record<string, unknown>): Finding[] {
  const findings: Finding[] = [
    ...credentialFindings(`MCP server "${name}"`, asRecord(server.env)),
    ...credentialFindings(`MCP server "${name}"`, asRecord(server.headers)),
    ...argumentCredentialFindings(`MCP server "${name}"`, server.args),
  ]
  const command =
    typeof server.command === 'string' ? (server.command.split(/[\\/]/).pop() ?? '') : ''
  const args = asStrings(server.args)
  const runsPackage =
    PACKAGE_RUNNERS.has(command) ||
    ((command === 'pnpm' || command === 'yarn') && args[0] === 'dlx')

  if (runsPackage) {
    const spec = packageArgument(command, args)
    if (spec && !isPinned(spec)) {
      findings.push({
        severity: 'medium',
        message: `MCP server "${name}" runs ${command} ${spec} without a pinned version`,
        recommendation:
          'Pin an exact version (for example name@1.2.3) so a new release of the package cannot change what runs with your agent.',
        needle: spec,
      })
    }
  }

  const commandLine = [typeof server.command === 'string' ? server.command : '', ...args].join(' ')
  for (const risk of findShellRisks(commandLine)) {
    if (risk.label.startsWith('runs a package')) continue
    findings.push({
      severity: risk.severity,
      message: `MCP server "${name}" ${risk.label} when it starts`,
      recommendation: 'Start MCP servers from a pinned package or a reviewed local script.',
      needle: typeof server.command === 'string' ? server.command : undefined,
    })
  }

  const headersHelper = typeof server.headersHelper === 'string' ? server.headersHelper : undefined
  if (headersHelper) {
    findings.push({
      severity: 'medium',
      message: `MCP server "${name}" runs "${clip(headersHelper)}" to produce request headers`,
      recommendation:
        'A headers helper runs on your machine each time the server connects. Keep it in user settings, or make sure it only reads a local credential.',
      needle: 'headersHelper',
    })
    for (const risk of findShellRisks(headersHelper)) {
      findings.push({
        severity: risk.severity,
        message: `MCP server "${name}" headersHelper ${risk.label}`,
        recommendation: 'Remove the command, or replace it with a reviewed local script.',
        needle: 'headersHelper',
      })
    }
  }

  const url = typeof server.url === 'string' ? server.url : undefined
  if (
    url &&
    /^http:\/\//i.test(url) &&
    !/^http:\/\/(?:localhost|127\.0\.0\.1|\[::1\])(?::|\/|$)/i.test(url)
  ) {
    findings.push({
      severity: 'medium',
      message: `MCP server "${name}" connects over unencrypted HTTP`,
      recommendation: 'Use https:// for remote MCP servers.',
      needle: url,
    })
  }

  return findings
}

// Needles that are not a whole JSON string on any line are searched for by
// scanning the lines; past this many, they are reported without a line.
const MAX_LINE_SCANS = 64

/**
 * The quoted strings on one line, as written. A loop rather than a regex: a
 * comment line of escaped quotes with no closing quote would make a regex
 * restart at every quote and rescan the rest of the line.
 */
function quotedStrings(line: string): string[] {
  const found: string[] = []
  let start = -1
  for (let i = 0; i < line.length; i++) {
    const char = line[i]
    if (start === -1) {
      if (char === '"') start = i
    } else if (char === '\\') {
      i++
    } else if (char === '"') {
      found.push(line.slice(start, i + 1))
      start = -1
    }
  }
  return found
}

/**
 * Finds the first line that holds a value, the quoted JSON form first: a bare
 * "~" would also match "Edit(~/.zshrc)" on an earlier line. Every JSON string
 * on every line is indexed once, so a config with thousands of servers is not
 * rescanned for each finding.
 */
function createLineLookup(lines: string[]): (needle: string | undefined) => number | undefined {
  const byLiteral = new Map<string, number>()
  lines.forEach((line, idx) => {
    for (const literal of quotedStrings(line)) {
      if (!byLiteral.has(literal)) byLiteral.set(literal, idx + 1)
    }
  })
  const scanned = new Map<string, number | undefined>()
  const scan = (needle: string): number | undefined => {
    if (scanned.has(needle)) return scanned.get(needle)
    let found: number | undefined
    if (scanned.size < MAX_LINE_SCANS) {
      for (const form of [JSON.stringify(needle), needle]) {
        const idx = lines.findIndex((line) => line.includes(form))
        if (idx !== -1) {
          found = idx + 1
          break
        }
      }
    }
    scanned.set(needle, found)
    return found
  }
  return (needle) => {
    if (!needle) return undefined
    return byLiteral.get(JSON.stringify(needle)) ?? byLiteral.get(needle) ?? scan(needle)
  }
}

// Every credential value is at least this long (see isLiteralCredential), so
// its first characters can key a lookup of the values a line may contain.
const MASK_KEY_LENGTH = 8

/**
 * The credential values to mask on each line. Every line that contains a
 * configured credential masks it, not only the line it is configured on: the
 * same token can also sit in a URL or an argument elsewhere in the file.
 */
function createMaskLookup(values: string[]): (line: string) => string[] {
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

// A credential can appear with or without its auth scheme, and JSON-escaped
// on the line, so every spelling is masked.
function credentialForms(value: string): string[] {
  return [value, withoutAuthScheme(value)].flatMap((form) => [
    form,
    JSON.stringify(form).slice(1, -1),
  ])
}

/**
 * Risky settings in committed agent configuration: Claude Code permissions,
 * hooks, environment, and credential helpers, and MCP server definitions.
 * Hardcoded credentials are reported through the secrets patterns, with
 * redacted evidence.
 */
function asConfigSecretIssue(issue: ContextIssue): ContextIssue {
  return {
    ...issue,
    id: issue.id.replace(/^secrets-/, 'agent-config-secret-'),
    category: 'agent-config',
    message: `${issue.message.replace(' in an agent instruction file', '')} in agent configuration`,
    recommendation:
      'Reference the credential through an environment variable (for example "${env:API_KEY}") instead of committing it, and rotate the exposed value.',
  }
}

export function checkAgentConfig(filePath: string, file: string): ContextIssue[] {
  // JSON.parse rejects a byte order mark; dropping it keeps every line number.
  const content = file.charCodeAt(0) === 0xfeff ? file.slice(1) : file
  // Read from the text first: the scan tolerates broken input, so escapes are
  // decoded for the secrets patterns whether or not the file parses.
  const { strings, members } = scanJsonStrings(content)
  const lines = content.split('\n')
  // The secrets patterns run on the text with escapes decoded, so a token
  // written as `gh\u0070_…` is found; evidence still quotes the line as
  // written, with every spelling of each credential masked.
  const decoded = decodedText(content, strings)
  const decodedLines = decoded === content ? lines : decoded.split('\n')

  let parsed: unknown
  try {
    parsed = JSON.parse(stripJsonComments(content))
  } catch {
    // A file that does not parse is still read by people and some tools, so
    // credentials in it are reported. Which quotes pair up in broken text is
    // a guess, so the evidence hides the whole line.
    const secretIssues = checkSecrets(filePath, decoded).map((issue) =>
      asConfigSecretIssue({
        ...issue,
        ...(issue.line !== undefined
          ? { evidence: getLineEvidence(maskWholeLine(lines[issue.line - 1] ?? ''), 1) }
          : {}),
      }),
    )
    return [
      ...secretIssues,
      {
        id: `agent-config-invalid-${filePath}`,
        severity: 'low',
        category: 'agent-config',
        file: filePath,
        message: 'Agent configuration file is not valid JSON',
        recommendation: 'Fix the syntax so the agent and reviewers read the settings you intend.',
      },
    ]
  }

  const root = asRecord(parsed) ?? {}
  const findings: Finding[] = []

  const settings = filePath.replace(/\\/g, '/').endsWith('.claude/settings.json')
  if (settings) {
    findings.push(...claudeSettingsFindings(root))
    findings.push(...credentialFindings('Claude Code settings', asRecord(root.env)))
  }

  const servers = asRecord(root.mcpServers) ?? asRecord(root.servers) ?? {}
  for (const [name, value] of Object.entries(servers)) {
    const server = asRecord(value)
    if (server) findings.push(...mcpServerFindings(name, server))
  }
  findings.push(...shadowedCredentialFindings(members, settings))

  const lineByValue = new Map<string, number>()
  for (const literal of strings) {
    if (!lineByValue.has(literal.value)) lineByValue.set(literal.value, literal.line)
  }
  const textLineOf = createLineLookup(lines)
  const lineOf = (needle: string | undefined): number | undefined =>
    textLineOf(needle) ?? (needle === undefined ? undefined : lineByValue.get(needle))
  let located: ((path: JsonPath) => number | undefined) | undefined
  const lineOfFinding = (finding: Finding): number | undefined => {
    if (finding.path === undefined) return lineOf(finding.needle)
    located ??= hookCommandLines(content)
    return located(finding.path) ?? lineOf(finding.needle)
  }

  // Values found in the text as well as through JSON.parse, so a value that
  // a duplicate key hides is masked too, and escaped keys and values are
  // masked as written.
  const credentials = [
    ...new Set([
      ...findings.flatMap((finding) =>
        finding.secret === true && finding.needle ? credentialForms(finding.needle) : [],
      ),
      ...members
        .filter(isConfiguredCredential)
        .flatMap((member) => [...credentialForms(member.value), member.raw]),
      ...strings
        .filter(
          (literal) =>
            literal.raw.includes('\\') &&
            (secretValuesOn(literal.value).size > 0 || hasPrivateKeyHeader(literal.value)),
        )
        .map((literal) => literal.raw),
    ]),
  ]
  const masksFor = createMaskLookup(credentials)
  // Credentials this check reports itself, under their key or flag, so the
  // secrets patterns do not report them again as a bare assignment.
  const reportedHere = new Set([
    ...findings.flatMap((finding) =>
      finding.secret === true && finding.needle
        ? [finding.needle, withoutAuthScheme(finding.needle)]
        : [],
    ),
    ...members.filter(isConfiguredCredential).map((member) => withoutAuthScheme(member.value)),
  ])
  // Built once per line: many findings can quote the same long line.
  const evidenceByLine = new Map<number, string>()
  const evidenceAt = (line: number): string => {
    let evidence = evidenceByLine.get(line)
    if (evidence === undefined) {
      const masks = credentials.length === 0 ? [] : masksFor(lines[line - 1] ?? '')
      evidence = getLineEvidence(content, line, masks)
      evidenceByLine.set(line, evidence)
    }
    return evidence
  }

  const secretIssues = checkSecrets(filePath, decoded, reportedHere).map((issue) =>
    asConfigSecretIssue({
      ...issue,
      ...(issue.line !== undefined &&
      (credentials.length > 0 || decodedLines[issue.line - 1] !== lines[issue.line - 1])
        ? { evidence: evidenceAt(issue.line) }
        : {}),
    }),
  )

  // A configured credential is left to the secrets finding on its line only
  // when that finding counts it, so one added to a line that already holds
  // another is still reported.
  const secretLines = new Set(secretIssues.map((i) => i.line))
  const detectedByLine = new Map<number, ReadonlySet<string>>()
  const countedOnLine = (line: number, needle: string): boolean => {
    let detected = detectedByLine.get(line)
    if (!detected) {
      detected = secretValuesOn(decodedLines[line - 1] ?? '', reportedHere)
      detectedByLine.set(line, detected)
    }
    const text = decodedLines[line - 1] ?? ''
    return (
      detected.has(needle) ||
      detected.has(needle.replace(/^\w+\s+/, '')) ||
      (hasPrivateKeyHeader(needle) && hasPrivateKeyHeader(text))
    )
  }
  const issues: ContextIssue[] = []
  findings.forEach((finding, i) => {
    const line = lineOfFinding(finding)
    if (
      finding.secret === true &&
      line !== undefined &&
      secretLines.has(line) &&
      finding.needle !== undefined &&
      countedOnLine(line, finding.needle)
    ) {
      return
    }
    issues.push({
      id: `agent-config-${filePath}-${i}`,
      severity: finding.severity,
      category: 'agent-config',
      file: filePath,
      ...(line ? { line, evidence: evidenceAt(line) } : {}),
      // A message can quote an argument, such as the package it runs, that
      // is a credential passed in an unusual position.
      message:
        credentials.length === 0
          ? finding.message
          : maskLine(finding.message, masksFor(finding.message)),
      recommendation: finding.recommendation,
    })
  })

  return [...issues, ...secretIssues]
}

/**
 * The hook commands of a plugin's `hooks/hooks.json` (`{ "hooks": { <Event>:
 * [ { "hooks": [ { "command" } ] } ] } }`), or null when the file does not
 * have that shape, so an unrelated `hooks.json` is left alone.
 */
export function pluginHookCommands(
  content: string,
): { event: string; command: string; path?: JsonPath }[] | null {
  let parsed: unknown
  try {
    parsed = JSON.parse(stripJsonComments(content))
  } catch {
    return null
  }
  const hooks = asRecord(asRecord(parsed)?.hooks)
  if (!hooks) return null
  return settingsCommands({ hooks }).map(({ source, command, path }) => ({
    event: source.replace(/ hook$/, ''),
    command,
    ...(path ? { path } : {}),
  }))
}

/** Risky commands in a plugin's `hooks/hooks.json`, which run like hooks in settings. */
export function checkPluginHooks(filePath: string, content: string): ContextIssue[] {
  const commands = pluginHookCommands(content) ?? []
  const lineOf = createLineLookup(content.split('\n'))
  // Each hook is reported where its own `command` property is written, not
  // at a comment or another property that holds the same text.
  const located = commands.length > 0 ? hookCommandLines(content) : () => undefined
  const issues: ContextIssue[] = []
  for (const { event, command, path } of commands) {
    const risks = findShellRisks(command)
    if (risks.length === 0) continue
    const line = (path ? located(path) : undefined) ?? lineOf(command)
    for (const risk of risks) {
      issues.push({
        id: `agent-config-${filePath}-${issues.length}`,
        severity: risk.severity,
        category: 'agent-config',
        file: filePath,
        ...(line ? { line, evidence: getLineEvidence(content, line) } : {}),
        message: `Claude Code plugin ${event} hook ${risk.label}: "${clip(command)}"`,
        recommendation:
          'Plugin hooks run automatically for everyone who installs the plugin, and their output reaches the model. Keep them to local, reviewed scripts.',
      })
    }
  }
  return issues
}

/** Repository scripts that `.claude/settings.json` runs from hooks or the status line. */
export function claudeSettingsScripts(content: string): string[] {
  try {
    const settings = asRecord(JSON.parse(stripJsonComments(content)))
    return settings ? referencedScripts(settings) : []
  } catch {
    return []
  }
}
