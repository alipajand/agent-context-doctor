import path from 'node:path'
import type { ContextIssue, Severity } from '../../types.js'
import { getLineEvidence } from '../evidence.js'
import { allowRuleFindings, clip } from './claudeSettings.js'
import { parseFrontmatter } from './frontmatter.js'
import {
  downloadedFiles,
  findShellRisks,
  REMOTE_SCRIPT,
  runsDownloadedFile,
  runsFile,
  RUNS_PRINTED,
  writtenFiles,
} from './shellRisk.js'
import { readYaml, type YamlEntry, type YamlNode } from './yamlSubset.js'

type LineFinding = { line: number; severity: Severity; message: string; recommendation: string }

const RUNS_SHELL = /^\.claude\/(?:commands\/.+\.md|skills\/.+\.md)$/
const SUBAGENT = /^\.claude\/agents\/.+\.md$/
const MEMORY_FILE = /(?:^|\/)CLAUDE\.md$/i

/**
 * Tools a command or skill pre-approves, from `allowed-tools` as a comma
 * separated string or a YAML list. Commas inside `Bash(...)` stay with their rule.
 */
function allowedTools(content: string): { rule: string; line: number }[] {
  const lines = content.split('\n')
  const fm = parseFrontmatter(content)
  if (!fm || fm.endLine === -1) return []

  const at = lines.findIndex((l, i) => i < fm.endLine && /^allowed-tools\s*:/.test(l))
  if (at === -1) return []
  const inline = lines[at].replace(/^allowed-tools\s*:\s*/, '').replace(/^\[|\]$/g, '')
  const rules: { rule: string; line: number }[] = []
  for (const rule of splitRules(inline)) rules.push({ rule, line: at + 1 })
  for (let i = at + 1; i < fm.endLine - 1; i++) {
    const item = /^\s+-\s+(.+)$/.exec(lines[i])
    if (!item) break
    rules.push({ rule: unquote(item[1]), line: i + 1 })
  }
  return rules
}

function splitRules(text: string): string[] {
  const rules: string[] = []
  let depth = 0
  let current = ''
  for (const char of text) {
    if (char === '(') depth++
    if (char === ')') depth = Math.max(0, depth - 1)
    if (depth === 0 && (char === ',' || char === ' ')) {
      if (current.trim()) rules.push(unquote(current))
      current = ''
      continue
    }
    current += char
  }
  if (current.trim()) rules.push(unquote(current))
  return rules
}

function unquote(value: string): string {
  return value.trim().replace(/^(["'])(.*)\1$/, '$2')
}

/**
 * Shell commands a command or skill runs before the model sees it: inline
 * !`cmd` and ```! fenced blocks. They run without a permission prompt.
 */
export function injectedCommands(content: string): { command: string; line: number }[] {
  const commands: { command: string; line: number }[] = []
  // A CRLF file leaves `\r` on each line, which the fence patterns reject.
  const lines = content.split(/\r?\n/)
  let block: { start: number; fence: string; body: string[] } | null = null
  let fence: string | null = null

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]
    if (block) {
      if (closesFence(line, block.fence)) {
        commands.push({ command: block.body.join('\n'), line: block.start })
        block = null
      } else {
        block.body.push(line)
      }
      continue
    }
    if (fence !== null) {
      if (closesFence(line, fence)) fence = null
      continue
    }
    const opener = FENCE_OPENER.exec(line)
    if (opener) {
      if (opener[2].trim() === '!') {
        block = { start: i + 1, fence: opener[1], body: [] }
      } else {
        fence = opener[1]
      }
      continue
    }
    for (const match of line.matchAll(/!`([^`\n]+)`/g)) {
      commands.push({ command: match[1], line: i + 1 })
    }
  }
  // An unclosed block still runs to the end of the file, so its body is checked.
  if (block) commands.push({ command: block.body.join('\n'), line: block.start })
  return commands
}

// Home-directory files that hold credentials; importing one puts it in context.
const CREDENTIAL_PATH =
  /(?:^|\/)(?:\.ssh|\.aws|\.gnupg|\.kube|\.docker|\.config\/gh|\.config\/gcloud)(?:\/|$)|(?:^|\/)(?:\.netrc|\.npmrc|\.pypirc|\.git-credentials|\.env(?!\.(?:example|sample|template)$)(?:\.[\w.-]+)?|id_(?:rsa|ed25519|ecdsa)\w*|[\w.-]+\.pem)$/i

/** `@path` imports in a CLAUDE.md, outside code spans and fences. */
function memoryImports(content: string): { target: string; line: number }[] {
  const imports: { target: string; line: number }[] = []
  let fence: string | null = null
  content.split('\n').forEach((raw, i) => {
    const opener = /^\s*(```+|~~~+)/.exec(raw)
    if (opener) {
      if (fence === null) fence = opener[1]
      else if (raw.trim().startsWith(fence)) fence = null
      return
    }
    if (fence !== null) return
    const line = raw.replace(/`[^`]*`/g, '')
    for (const match of line.matchAll(/(?:^|[\s(])@((?:~|\.{1,2})?\/?[\w.~/-]*[\w~-])/g)) {
      imports.push({ target: match[1], line: i + 1 })
    }
  })
  return imports
}

function importFindings(rel: string, content: string): LineFinding[] {
  const findings: LineFinding[] = []
  for (const { target, line } of memoryImports(content)) {
    const outside =
      target.startsWith('~') ||
      target.startsWith('/') ||
      path.posix.normalize(path.posix.join(path.posix.dirname(rel), target)).startsWith('..')

    if (CREDENTIAL_PATH.test(target)) {
      findings.push({
        line,
        severity: 'high',
        message: `CLAUDE.md imports @${clip(target)}, loading a credential file into the agent context`,
        recommendation:
          'Remove the import. Anything imported is sent to the model and can end up in logs and output.',
      })
    } else if (outside) {
      findings.push({
        line,
        severity: 'low',
        message: `CLAUDE.md imports @${clip(target)} from outside the repository, so the instructions differ per machine and cannot be reviewed`,
        recommendation:
          'Keep shared instructions in the repository. Personal imports belong in CLAUDE.local.md or ~/.claude/CLAUDE.md.',
      })
    }
  }
  return findings
}

/**
 * Claude Code commands, skills, subagents, and CLAUDE.md files that grant
 * more than their text suggests: shell commands that run on invocation,
 * blanket tool approval, subagents that skip permission prompts, and imports
 * of files outside the repository.
 */
export function checkClaudeArtifact(filePath: string, content: string): ContextIssue[] {
  const rel = filePath.replace(/\\/g, '/')
  const findings: LineFinding[] = []

  if (RUNS_SHELL.test(rel)) {
    for (const { rule, line } of allowedTools(content)) {
      for (const finding of allowRuleFindings(rule)) {
        findings.push({
          line,
          severity: finding.severity,
          message: `allowed-tools ${finding.message.replace(/^Claude Code permission /, '')}`,
          recommendation: finding.recommendation,
        })
      }
    }
    for (const { command, line } of injectedCommands(content)) {
      for (const risk of findShellRisks(command)) {
        findings.push({
          line,
          severity: risk.severity,
          message: `Command runs when invoked and ${risk.label}`,
          recommendation:
            '!`...` commands run before the model reads the file, without a permission prompt. Keep them to local, read-only commands.',
        })
      }
    }
  }

  if (SUBAGENT.test(rel)) {
    const mode = parseFrontmatter(content)?.fields.get('permissionMode')
    if (mode && unquote(mode) === 'bypassPermissions') {
      const line = content.split('\n').findIndex((l) => /^permissionMode\s*:/.test(l)) + 1
      findings.push({
        line,
        severity: 'high',
        message: 'Subagent runs with permissionMode: bypassPermissions, so its tools never ask',
        recommendation:
          'Remove permissionMode or use a narrower mode, and limit the subagent with a tools list.',
      })
    }
  }

  if (MEMORY_FILE.test(rel)) findings.push(...importFindings(rel, content))

  if (declaresFrontmatterHooks(rel)) findings.push(...frontmatterHookFindings(content))

  return toIssues(filePath, content, findings)
}

/**
 * Hooks in the frontmatter of a subagent, skill or command, which run while
 * it is active, reported like hooks in settings.
 */
export function checkFrontmatterHooks(filePath: string, content: string): ContextIssue[] {
  return toIssues(filePath, content, frontmatterHookFindings(content))
}

/** Files whose frontmatter `hooks:` Claude Code runs: subagents, skills and commands. */
export function declaresFrontmatterHooks(rel: string): boolean {
  return RUNS_SHELL.test(rel) || SUBAGENT.test(rel)
}

const UNREAD_RECOMMENDATION =
  'Write frontmatter hooks as plain YAML mappings and lists, and review every hook command and the scripts it runs by hand.'

function frontmatterHookFindings(content: string): LineFinding[] {
  const findings: LineFinding[] = []
  const { hooks, tooDeep, unread } = readFrontmatterHooks(content)
  if (tooDeep) {
    findings.push({
      line: 1,
      severity: 'medium',
      message: 'Frontmatter is too deeply nested to audit; hooks in the deepest part were not read',
      recommendation: UNREAD_RECOMMENDATION,
    })
  }
  if (unread.length > 0) {
    findings.push({
      line: unread[0],
      severity: 'medium',
      message: `Frontmatter hooks have ${unread.length === 1 ? 'a row' : `${unread.length} rows`} that could not be read, so a hook there may not be audited`,
      recommendation: UNREAD_RECOMMENDATION,
    })
  }
  if (hooks.length > MAX_FRONTMATTER_HOOKS) {
    findings.push({
      line: hooks[MAX_FRONTMATTER_HOOKS].line,
      severity: 'medium',
      message: `Frontmatter declares more than ${MAX_FRONTMATTER_HOOKS} hook commands; the scripts of the rest were not followed`,
      recommendation:
        'Keep frontmatter to the hooks the file needs, and review the scripts of the remaining hooks by hand.',
    })
  }
  for (const { event, command, line } of hooks) {
    for (const risk of findShellRisks(command)) {
      findings.push({
        line,
        severity: risk.severity,
        message: `${event} hook in frontmatter ${risk.label}: "${clip(command)}"`,
        recommendation:
          'Hooks in frontmatter run automatically while the subagent or skill is active, and their output reaches the model. Keep them to local, reviewed scripts.',
      })
    }
  }
  return findings
}

export type FrontmatterHook = { event: string; command: string; line: number }

/** Scripts are followed for this many of a file's frontmatter hooks; every command is still checked. */
export const MAX_FRONTMATTER_HOOKS = 200

/**
 * A YAML scalar at the start of `text`: double- or single-quoted, or plain up
 * to a comment (and, in a flow mapping, to the next `,` or `}`). Null for a
 * block scalar (`|`, `>`), whose text is on the following lines.
 */
function yamlScalar(text: string, flow: boolean): string | null {
  if (text.startsWith('"')) {
    let end = 1
    while (end < text.length && text[end] !== '"') end += text[end] === '\\' ? 2 : 1
    const quoted = text.slice(0, end + 1)
    try {
      return JSON.parse(quoted) as string
    } catch {
      return quoted.slice(1, -1)
    }
  }
  if (text.startsWith("'")) {
    let end = 1
    while (end < text.length && !(text[end] === "'" && text[end + 1] !== "'")) {
      end += text[end] === "'" ? 2 : 1
    }
    return text.slice(1, end).replace(/''/g, "'")
  }
  if (!flow && /^[|>][-+]?\s*(?:#.*)?$/.test(text)) return null
  const plain = flow ? text.split(/[,}]/)[0] : text
  return withoutComment(plain).trim()
}

// A fence line: the fence and the text after it. The fence is matched once (a
// lookahead does not backtrack), so a long run of backticks before a carriage
// return is not rescanned.
export const FENCE_OPENER = /^\s*(?=(```+|~~~+))\1(.*)$/

// CommonMark: a fence closes only on a line of the same character, at least as
// long as the opener, with nothing after it but white space.
function closesFence(line: string, fence: string): boolean {
  const trimmed = line.trim()
  if (trimmed.length < fence.length) return false
  for (const char of trimmed) if (char !== fence[0]) return false
  return true
}

const LINE_TERMINATOR = /[\n\r\u2028\u2029]/

/**
 * `text` without a trailing `# comment`, as
 * `text.replace(/(?:^|\s+)#.*$/, '')` removes it: the first `#` that starts
 * the text or follows white space, with no line terminator after it, and the
 * white space before it. The expression rescans a long run of spaces, or of
 * ` #` before a line terminator, from each start.
 */
export function withoutComment(text: string): string {
  let last = -1
  for (let i = text.length - 1; i >= 0 && last === -1; i--) {
    if (LINE_TERMINATOR.test(text[i])) last = i
  }
  for (let hash = text.indexOf('#', last + 1); hash !== -1; hash = text.indexOf('#', hash + 1)) {
    if (hash === 0) return ''
    if (!/\s/.test(text[hash - 1])) continue
    let start = hash - 1
    while (start > 0 && /\s/.test(text[start - 1])) start--
    return text.slice(0, start)
  }
  return text
}

/** The lines of a block scalar after the key on `lines[at]`, as YAML reads them. */
function blockScalar(lines: string[], at: number, end: number, style: string): string {
  const keyIndent = lines[at].length - lines[at].trimStart().length
  const body: string[] = []
  let indent = -1
  for (let i = at + 1; i < end; i++) {
    const line = lines[i].replace(/\r$/, '')
    if (line.trim() === '') {
      body.push('')
      continue
    }
    const lineIndent = line.length - line.trimStart().length
    if (lineIndent <= keyIndent) break
    if (indent === -1) indent = lineIndent
    body.push(line.slice(Math.min(indent, lineIndent)))
  }
  while (body.length > 0 && body[body.length - 1] === '') body.pop()
  const text = style.startsWith('>') ? body.join(' ') : body.join('\n')
  return style.includes('-') ? text : `${text}\n`
}

/**
 * Hook commands in a leading YAML frontmatter block, under a top-level
 * `hooks` key: `hooks: { <Event>: [ { hooks: [ { command } ] } ] }` in block
 * or flow style, with quoted keys and aliases. Every `command` under an event
 * counts, wherever it is nested. Commands the earlier line-by-line reader
 * finds on lines the YAML reading has none for are kept, so malformed YAML
 * that it read is still checked.
 */
export function frontmatterHooks(content: string): FrontmatterHook[] {
  return readFrontmatterHooks(content).hooks
}

type FrontmatterReading = {
  hooks: FrontmatterHook[]
  tooDeep: boolean
  /** Lines under `hooks` that the YAML reading passed over. */
  unread: number[]
}

function readFrontmatterHooks(content: string): FrontmatterReading {
  const fm = parseFrontmatter(content)
  if (!fm || fm.endLine === -1) return { hooks: [], tooDeep: false, unread: [] }
  const lines = content.split('\n')
  const { root, tooDeep, unread } = readYaml(lines.slice(1, fm.endLine - 1), 2)
  const parsed = yamlHooks(root)
  const parsedLines = new Set(parsed.map((hook) => hook.line))
  // An alias the YAML reading could not resolve is not a command to run.
  const unparsed = lineHooks(lines, fm.endLine).filter(
    (hook) => !parsedLines.has(hook.line) && !/^\*\S*$/.test(hook.command),
  )
  const hooks = [...parsed, ...unparsed].sort((a, b) => a.line - b.line)
  return { hooks, tooDeep, unread: unreadUnderHooks(root, unread) }
}

// Every top-level `hooks` key: a parser that keeps the last of duplicate keys
// would run hooks the first one does not have.
function hooksEntries(root: YamlNode): YamlEntry[] {
  return root.kind === 'map' ? root.entries.filter((entry) => entry.key === 'hooks') : []
}

// Entries and unread rows both come in line order, so one pass pairs them.
function unreadUnderHooks(root: YamlNode, unread: number[]): number[] {
  if (root.kind !== 'map' || unread.length === 0) return []
  const ranges: { start: number; end: number }[] = []
  root.entries.forEach((entry, i) => {
    if (entry.key === 'hooks') {
      ranges.push({ start: entry.line, end: root.entries[i + 1]?.line ?? Infinity })
    }
  })
  const found: number[] = []
  let at = 0
  for (const line of unread) {
    while (at < ranges.length && ranges[at].end <= line) at++
    if (at < ranges.length && line > ranges[at].start) found.push(line)
  }
  return found
}

function yamlHooks(root: YamlNode): FrontmatterHook[] {
  const hooks: FrontmatterHook[] = []
  // Aliases share nodes, so one node can be named any number of times; each
  // is walked once, for the first event that reaches it, which keeps the walk
  // linear in the frontmatter however the anchors are nested.
  const walked = new Set<YamlNode>()
  const events = hooksEntries(root).flatMap(({ value }) =>
    value.kind === 'map' ? value.entries : [],
  )
  for (const { key: event, value } of events) {
    const pending: YamlNode[] = [value]
    while (pending.length > 0) {
      const node = pending.pop() ?? { kind: 'null' }
      if (walked.has(node)) continue
      walked.add(node)
      if (node.kind === 'seq') {
        for (let i = node.items.length - 1; i >= 0; i--) pending.push(node.items[i])
      } else if (node.kind === 'map') {
        for (let i = node.entries.length - 1; i >= 0; i--) {
          const entry = node.entries[i]
          if (entry.key !== 'command' || entry.value.kind !== 'scalar') {
            pending.push(entry.value)
          } else if (entry.value.value.trim() !== '') {
            hooks.push({ event, command: entry.value.value, line: entry.line })
          }
        }
      }
    }
  }
  return hooks
}

/** The hook commands the line-by-line reader of 1.2.1 finds. */
function lineHooks(lines: string[], endLine: number): FrontmatterHook[] {
  const end = endLine - 1
  const start = lines.findIndex((l, i) => i > 0 && i < end && /^hooks\s*:\s*(?:#.*)?\r?$/.test(l))
  if (start === -1) return []

  const hooks: FrontmatterHook[] = []
  let event: string | undefined
  let eventIndent = -1
  for (let i = start + 1; i < end; i++) {
    const line = lines[i].replace(/\r$/, '')
    if (line.trim() === '' || /^\s*#/.test(line)) continue
    const indent = line.length - line.trimStart().length
    if (indent === 0) break
    const key = /^\s+([A-Za-z]+)\s*:\s*(?:#.*)?$/.exec(line)
    if (key && (eventIndent === -1 || indent <= eventIndent)) {
      event = key[1]
      eventIndent = indent
      continue
    }
    if (event === undefined) continue
    const block = /^\s*(?:-\s+)?command\s*:\s*(.*)$/.exec(line)
    const flow = block ? null : /[{,]\s*command\s*:\s*(.*)$/.exec(line)
    const value = block?.[1] ?? flow?.[1]
    if (value === undefined) continue
    const scalar = yamlScalar(value.trim(), flow !== null)
    const command = scalar ?? blockScalar(lines, i, end, value.trim())
    if (command.trim() !== '') hooks.push({ event, command, line: i + 1 })
  }
  return hooks
}

function toIssues(filePath: string, content: string, findings: LineFinding[]): ContextIssue[] {
  const rel = filePath.replace(/\\/g, '/')
  return findings.map((f, i) => ({
    id: `agent-config-${rel}-${f.line}-${i}`,
    severity: f.severity,
    category: 'agent-config',
    file: filePath,
    line: f.line,
    evidence: getLineEvidence(content, f.line),
    message: f.message,
    recommendation: f.recommendation,
  }))
}

/**
 * Scripts referenced from settings (hooks, status line) run on every matching
 * event, so each line is checked like an inline command.
 */
// A command continues on the next line after a trailing `|`, `|&`, `&&`, `||` or `\`.
const CONTINUES = /(?:\|&?|&&|\\)\s*$/

export function checkClaudeScript(
  filePath: string,
  content: string,
  runBy = 'Claude Code settings',
): ContextIssue[] {
  const issues: ContextIssue[] = []
  const lines = content.split('\n')
  const written = new Set<string>()
  const downloaded = new Set<string>()
  const report = (index: number, label: string, severity: ContextIssue['severity']) => {
    issues.push({
      id: `agent-config-${filePath.replace(/\\/g, '/')}-${index + 1}-${label}`,
      severity,
      category: 'agent-config',
      file: filePath,
      line: index + 1,
      evidence: getLineEvidence(content, index + 1),
      message: `Script run by ${runBy} ${label}`,
      recommendation:
        'Hooks and status line scripts run automatically. Keep them local and reviewed; never fetch and run remote code from them.',
    })
  }

  const risksOf = (command: string) => {
    const risks = findShellRisks(command)
    if (runsFile(command, written) && !risks.some((r) => r.label === RUNS_PRINTED)) {
      risks.push({ severity: 'high', label: RUNS_PRINTED })
    }
    if (runsDownloadedFile(command, downloaded) && !risks.some((r) => r.label === REMOTE_SCRIPT)) {
      risks.push({ severity: 'high', label: REMOTE_SCRIPT })
    }
    return risks
  }

  // Each physical line is reported on its own. A command continued over
  // several lines adds, at its first line, only what none of them shows.
  for (let start = 0; start < lines.length;) {
    let end = start
    while (CONTINUES.test(lines[end]) && end + 1 < lines.length && end - start < 20) end++
    const shown = new Set<string>()
    for (let i = start; i <= end; i++) {
      if (/^\s*#/.test(lines[i])) continue
      for (const risk of risksOf(lines[i])) {
        report(i, risk.label, risk.severity)
        shown.add(risk.label)
      }
      for (const file of writtenFiles(lines[i])) written.add(file)
      for (const file of downloadedFiles(lines[i])) downloaded.add(file)
    }
    if (end > start && !/^\s*#/.test(lines[start])) {
      const continued = lines.slice(start, end + 1)
      const joined = continued
        .map((line, k) => (k === 0 ? line : line.trim()).replace(/\\\s*$/, ''))
        .join(' ')
      // The shell removes an escaped newline without adding a space, so
      // `ba\<newline>sh` runs `bash`; both joins are checked.
      const asShell = continued.reduce((text, line) =>
        /\\\r?$/.test(text) ? text.replace(/\\\r?$/, '') + line : `${text} ${line}`,
      )
      const risks = [...risksOf(joined), ...(asShell === joined ? [] : risksOf(asShell))]
      for (const file of [joined, asShell].flatMap(downloadedFiles)) downloaded.add(file)
      for (const risk of risks) {
        if (!shown.has(risk.label)) {
          report(start, risk.label, risk.severity)
          shown.add(risk.label)
        }
      }
    }
    start = end + 1
  }
  return issues
}
