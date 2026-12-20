import type { ContextIssue } from '../../types.js'
import { getLineEvidence } from '../evidence.js'
import { checkSecrets, MAX_VALUES_PER_LINE, secretValuesOn } from './secrets.js'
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

function mcpServerFindings(name: string, server: Record<string, unknown>): Finding[] {
  const findings: Finding[] = [
    ...credentialFindings(`MCP server "${name}"`, asRecord(server.env)),
    ...credentialFindings(`MCP server "${name}"`, asRecord(server.headers)),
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
export function checkAgentConfig(filePath: string, content: string): ContextIssue[] {
  let parsed: unknown
  try {
    parsed = JSON.parse(stripJsonComments(content))
  } catch {
    return [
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

  if (filePath.replace(/\\/g, '/').endsWith('.claude/settings.json')) {
    findings.push(...claudeSettingsFindings(root))
    findings.push(...credentialFindings('Claude Code settings', asRecord(root.env)))
  }

  const servers = asRecord(root.mcpServers) ?? asRecord(root.servers) ?? {}
  for (const [name, value] of Object.entries(servers)) {
    const server = asRecord(value)
    if (server) findings.push(...mcpServerFindings(name, server))
  }

  const lines = content.split('\n')
  const lineOf = createLineLookup(lines)

  const credentials = [
    ...new Set(
      findings.flatMap((finding) =>
        finding.secret === true && finding.needle ? credentialForms(finding.needle) : [],
      ),
    ),
  ]
  const masksFor = createMaskLookup(credentials)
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

  const secretIssues = checkSecrets(filePath, content).map((issue) => ({
    ...issue,
    ...(issue.line !== undefined && credentials.length > 0
      ? { evidence: evidenceAt(issue.line) }
      : {}),
    id: issue.id.replace(/^secrets-/, 'agent-config-secret-'),
    category: 'agent-config',
    message: `${issue.message.replace(' in an agent instruction file', '')} in agent configuration`,
    recommendation:
      'Reference the credential through an environment variable (for example "${env:API_KEY}") instead of committing it, and rotate the exposed value.',
  }))

  // A configured credential is left to the secrets finding on its line only
  // when that finding counts it, so one added to a line that already holds
  // another is still reported.
  const secretLines = new Set(secretIssues.map((i) => i.line))
  const detectedByLine = new Map<number, ReadonlySet<string>>()
  const countedOnLine = (line: number, needle: string): boolean => {
    let detected = detectedByLine.get(line)
    if (!detected) {
      detected = secretValuesOn(lines[line - 1] ?? '')
      detectedByLine.set(line, detected)
    }
    return detected.has(needle) || detected.has(withoutAuthScheme(needle))
  }
  const issues: ContextIssue[] = []
  findings.forEach((finding, i) => {
    const line = lineOf(finding.needle)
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
      message: finding.message,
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
export function pluginHookCommands(content: string): { event: string; command: string }[] | null {
  let parsed: unknown
  try {
    parsed = JSON.parse(stripJsonComments(content))
  } catch {
    return null
  }
  const hooks = asRecord(asRecord(parsed)?.hooks)
  if (!hooks) return null
  return settingsCommands({ hooks }).map(({ source, command }) => ({
    event: source.replace(/ hook$/, ''),
    command,
  }))
}

/** Risky commands in a plugin's `hooks/hooks.json`, which run like hooks in settings. */
export function checkPluginHooks(filePath: string, content: string): ContextIssue[] {
  const commands = pluginHookCommands(content) ?? []
  const lines = content.split('\n')
  const lineOf = createLineLookup(lines)
  // JSON.parse keeps keys in document order, so the n-th declaration of a
  // command is its n-th occurrence: two hooks that run the same command are
  // each reported at their own line.
  const occurrences = new Map<string, number[]>()
  if (commands.length > 0) {
    lines.forEach((text, idx) => {
      for (const literal of quotedStrings(text)) {
        const list = occurrences.get(literal)
        if (list) list.push(idx + 1)
        else occurrences.set(literal, [idx + 1])
      }
    })
  }
  const used = new Map<string, number>()
  const declarationLine = (command: string): number | undefined => {
    const literal = JSON.stringify(command)
    const n = used.get(literal) ?? 0
    used.set(literal, n + 1)
    return occurrences.get(literal)?.[n] ?? lineOf(command)
  }
  const issues: ContextIssue[] = []
  for (const { event, command } of commands) {
    const risks = findShellRisks(command)
    const line = declarationLine(command)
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
