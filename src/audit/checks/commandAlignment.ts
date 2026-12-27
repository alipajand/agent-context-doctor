import path from 'node:path'
import type { ContextIssue } from '../../types.js'
import type { PackageJsonScripts } from '../../fs/readPackageJson.js'
import { getLineEvidence } from '../evidence.js'
import { isNegated, isProhibitedAfter } from '../negation.js'
import { createCodeSpanTest } from '../lineContext.js'
import { fencedLines, openingFence } from '../fences.js'
import { makeTargetName } from '../makefile.js'
import type { ExpectedPackageManager, PackageManager } from '../packageManager.js'

// Package-manager commands that are not package.json scripts.
const BUILTINS: Record<PackageManager, ReadonlySet<string>> = {
  pnpm: new Set(
    'add i install remove rm uninstall un update up upgrade exec dlx create init import link ln unlink list ls outdated why audit publish pack version config store prune rebuild rb approve-builds self-update setup env fetch patch patch-commit dedupe licenses deploy doctor root bin help'.split(
      ' ',
    ),
  ),
  npm: new Set(
    'i install ci add remove rm uninstall un update up upgrade exec x init create link unlink ls list outdated why audit publish pack version config cache prune rebuild dedupe doctor fund help view info login logout whoami'.split(
      ' ',
    ),
  ),
  yarn: new Set(
    'add i install remove upgrade up why dlx exec info init pack publish config cache set node plugin bin constraints dedupe explain npm patch patch-commit rebuild search stage link unlink version import'.split(
      ' ',
    ),
  ),
  bun: new Set(
    'i install add a remove rm update x create c init pm link unlink upgrade outdated publish patch build test repl exec audit info why'.split(
      ' ',
    ),
  ),
}

// npm only resolves these as script shorthands; everything else needs `npm run`.
const NPM_SHORTHAND_SCRIPTS = new Set(['test', 'start', 'stop', 'restart'])

// Flags that take a value, so the next token is not the command.
const VALUE_FLAGS = new Set(['-C', '--dir', '--filter', '-F', '--prefix', '--workspace', '--cwd'])

// Flags and subcommands that target another package in a workspace: the
// script lives in that package's package.json, not the root one.
const WORKSPACE_TARGETING = new Set([
  '-C',
  '--dir',
  '--filter',
  '-F',
  '-r',
  '--recursive',
  '--prefix',
  '--workspace',
  '-w',
  '--workspaces',
  '--cwd',
  'workspace',
  'workspaces',
])

// Words that follow a package manager's name in prose ("use pnpm for
// everything") rather than naming a script.
const PROSE_WORDS = new Set(
  'a an and as at by for from if in instead is it not of on only or so than that the then to via when which will with commands scripts version versions workspace packages'.split(
    ' ',
  ),
)

// Outside code, words after a manager's name that make it the subject of a
// sentence or a noun in it: "pnpm warns when", "pnpm catalog specifiers".
const PROSE_FOLLOWERS = new Set(
  'warns fails errors complains prints resolves installs uses runs creates writes reads hoists supports requires handles does will can may should would might must cannot catalog catalogs lockfile lockfiles store registry features docs documentation project projects overrides patches hooks'.split(
    ' ',
  ),
)

const TOKEN = /^[\w:.@/-]+$/

const ARTICLE_BEFORE = /(?:^|[^\w'`])(?:a|an|the)[ \t]+$/i
// Enough for an article, the character before it, and a run of blanks.
const ARTICLE_WINDOW = 24

// "the pnpm run lint command", "a pnpm build script": after an article these
// still name an invocation, so they are checked.
const INVOKING_SUBCOMMANDS = new Set(['run', 'run-script', 'exec', 'x', 'dlx'])
const INVOCATION_NOUN = /^(?:commands?|scripts?)$/i

function articleBefore(line: string, index: number): boolean {
  const start = Math.max(0, index - ARTICLE_WINDOW)
  // A window that starts inside a word ("bathe") must not read its tail as one.
  const before = line.slice(start, index)
  const whole = start > 0 && /\w/.test(line[start - 1]) ? before.replace(/^\w+/, '') : before
  return ARTICLE_BEFORE.test(whole)
}

// Leading flags are skipped first, so "the pnpm --silent run lint command"
// still reads as `run`.
function invokedAfterArticle(tokens: string[]): boolean {
  const parsed = parseInvocation(tokens)
  if (!parsed) return false
  if (parsed.viaRun || INVOKING_SUBCOMMANDS.has(parsed.command)) return true
  return INVOCATION_NOUN.test(tokens[parsed.commandIndex + 1] ?? '')
}

// A version after a package manager's name ("pnpm 11", "npm v10.x") is prose
// about which release to use, not a script.
const VERSION = /^v?\d+(?:\.(?:\d+|x))*$/i

export type ExtractedCommand = {
  script: string
  raw: string
  line: number
  /** Directory a `cd` earlier on the line moves the command into (`cd ui && npm test`). */
  dir?: string
}

type ParsedCommand = {
  command: string
  /** Position of `command` in the tokens. */
  commandIndex: number
  viaRun: boolean
  workspaceScoped: boolean
}

function flagName(token: string): string {
  return token.split('=')[0]
}

function parseInvocation(tokens: string[]): ParsedCommand | null {
  let i = 0
  const nextPositional = (): string | undefined => {
    while (i < tokens.length) {
      const token = tokens[i++]
      if (!token.startsWith('-')) return token
      if (VALUE_FLAGS.has(token)) i++
    }
    return undefined
  }

  let command = nextPositional()
  if (!command) return null
  const viaRun = command === 'run' || command === 'run-script'
  if (viaRun) {
    command = nextPositional()
    if (!command) return null
  }

  // npm and pnpm read these flags anywhere before `--`, including after the script name.
  const flags = tokens.slice(0, tokens.includes('--') ? tokens.indexOf('--') : tokens.length)
  const workspaceScoped =
    WORKSPACE_TARGETING.has(command) || flags.some((t) => WORKSPACE_TARGETING.has(flagName(t)))

  return { command, commandIndex: i - 1, viaRun, workspaceScoped }
}

// `token` without the punctuation that ends it, as
// `token.replace(/[.,;:)!?]+$/, '')` would remove it but without rescanning a
// long run of punctuation from each of its characters.
export function withoutTrailingPunctuation(token: string): string {
  let end = token.length
  while (end > 0 && '.,;:)!?'.includes(token[end - 1])) end--
  return token.slice(0, end)
}

// Text after a package manager's name up to the next command boundary: another
// package manager, a shell separator, or the end of an inline code span.
function commandSegment(rest: string): string[] {
  const end = rest.search(/[`'"]|;|&&|\|\||\||\b(?:pnpm|npm|yarn|bun)\b/)
  const segment = end === -1 ? rest : rest.slice(0, end)
  return segment.trim().split(/\s+/).filter(Boolean).slice(0, 8).map(withoutTrailingPunctuation)
}

// Offset in `rest` just past the token at `index`, as commandSegment returns
// it, so that trailing punctuation still ends the clause after it.
function tokenEnd(rest: string, index: number, length: number): number {
  let n = 0
  for (const word of rest.matchAll(/\S+/g)) {
    if (n++ === index) return word.index + length
  }
  return rest.length
}

// A line that only changes directory: `cd docs`, `$ cd ui  # the UI`.
const STANDALONE_CD = /^\s*(?:\$\s+)?cd\s+\S+\s*(?:#.*)?$/
// A line of a shell session outside a fence: `cd docs`, `$ make lint`.
const SESSION_LINE = /^\s*(?:\$\s+)?(?:cd|make|pnpm|npm|yarn|bun)\b/

function isCodeLine(line: string, inFence: boolean): boolean {
  return inFence || /^\s*(?:\$\s+)?(?:pnpm|npm|yarn|bun|make)\b/.test(line)
}

/**
 * True when the manager at `index` of a line is the subject of a sentence
 * ("pnpm warns about peer dependencies."): the word after it is a verb or
 * noun of prose, and it is not in code (a fence, a code span, or a `$ `
 * prompt). A line that starts with the manager reads as a command unless it
 * reads as a sentence: it ends like one, or a prose word follows (`pnpm uses
 * a store`), so a bare `pnpm warns` line is still a command.
 */
function proseSubject(
  line: string,
  index: number,
  parsed: ParsedCommand,
  tokens: readonly string[],
  inFence: boolean,
  insideCodeSpan: (index: number) => boolean,
): boolean {
  if (!PROSE_FOLLOWERS.has(parsed.command.toLowerCase())) return false
  if (inFence || insideCodeSpan(index) || /^\s*\$\s+/.test(line)) return false
  if (!isCodeLine(line, false)) return true
  const next = tokens[parsed.commandIndex + 1]?.toLowerCase()
  return /[.!?]\s*$/.test(line) || (next !== undefined && PROSE_WORDS.has(next))
}

/**
 * Extract package-manager script references. Built-in commands, flags,
 * workspace-targeted invocations (whose scripts live in another package), and
 * prose such as "use pnpm for everything" are not reported as scripts.
 */
export function extractCommands(content: string): ExtractedCommand[] {
  const results: ExtractedCommand[] = []
  const seen = new Set<string>()
  const lines = content.split('\n')
  const fenced = fencedLines(lines)

  lines.forEach((line, idx) => {
    const insideCodeSpan = createCodeSpanTest(line)
    let changes: DirectoryChange[] | undefined
    for (const match of line.matchAll(/\b(pnpm|npm|yarn|bun)\b/g)) {
      const pm = match[1] as PackageManager
      const after = line.slice(match.index + match[0].length)
      // A command needs whitespace before its script: `pnpm@9.12.0`,
      // `bun.lock`, and `pnpm-lock.yaml` are versions and file names.
      if (!/^[ \t]/.test(after)) continue
      const tokens = commandSegment(after)
      // "a pnpm monorepo", "the npm package": an article makes the manager's
      // name an adjective in prose, not the start of a command.
      const afterArticle = articleBefore(line, match.index)
      if (afterArticle && !invokedAfterArticle(tokens)) continue
      const parsed = parseInvocation(tokens)
      if (!parsed || parsed.workspaceScoped) continue

      const { command, viaRun } = parsed
      if (!TOKEN.test(command) || PROSE_WORDS.has(command.toLowerCase())) continue
      if (
        !viaRun &&
        // "the pnpm docs command" names a command, whatever the word.
        !afterArticle &&
        proseSubject(line, match.index, parsed, tokens, fenced.has(idx), insideCodeSpan)
      ) {
        continue
      }
      if (!viaRun) {
        if (BUILTINS[pm].has(command) || VERSION.test(command)) continue
        if (pm === 'npm' && !NPM_SHORTHAND_SCRIPTS.has(command)) continue
      }

      changes ??= directoryChangesOn(line)
      const dir = changedDirectoryBefore(changes, match.index)
      // `cd ui && npm test && cd ../api && npm test` runs `test` in two packages.
      const key = `${command}:${idx + 1}:${dir ?? ''}`
      if (seen.has(key)) continue
      seen.add(key)
      results.push({
        script: command,
        raw: `${pm} ${tokens.join(' ')}`.trim(),
        line: idx + 1,
        ...(dir ? { dir } : {}),
      })
    }
  })

  return results
}

export function checkCommandAlignment(
  filePath: string,
  content: string,
  scripts: PackageJsonScripts,
): ContextIssue[] {
  const reported = new Set<string>()
  return extractCommands(content)
    .filter((cmd) => {
      // Every command is checked against the one root package.json, so a
      // script is reported once per line, whichever directory it runs in.
      const key = `${cmd.line}:${cmd.script}`
      if (reported.has(key) || Object.hasOwn(scripts, cmd.script)) return false
      reported.add(key)
      return true
    })
    .map((cmd) => missingScriptIssue(filePath, content, cmd, 'package.json'))
}

/** A command whose script the package.json at `packageJson` does not define. */
export function missingScriptIssue(
  filePath: string,
  content: string,
  cmd: ExtractedCommand,
  packageJson: string,
): ContextIssue {
  const where = packageJson === 'package.json' ? '' : `-${packageJson}`
  return {
    id: `command-alignment-${filePath}-${cmd.line}-${cmd.script}${where}`,
    severity: 'medium',
    category: 'command-alignment',
    file: filePath,
    line: cmd.line,
    evidence: getLineEvidence(content, cmd.line),
    message: `Instruction references missing package script: "${cmd.script}"`,
    recommendation: `Update the instruction file or add ${packageJson} script "${cmd.script}".`,
  }
}

// Commands that install or change dependencies, and so write a lockfile.
const INSTALLS: Record<PackageManager, ReadonlySet<string>> = {
  pnpm: new Set(
    'add i install remove rm uninstall un update up upgrade dedupe import link ln unlink prune rebuild rb fetch'.split(
      ' ',
    ),
  ),
  npm: new Set(
    'i install ci add remove rm uninstall un update up upgrade dedupe link unlink prune rebuild'.split(
      ' ',
    ),
  ),
  yarn: new Set('add i install remove upgrade up dedupe import link unlink'.split(' ')),
  bun: new Set('i install add a remove rm update link unlink'.split(' ')),
}

// Text just before a command that offers it as an alternative or names it
// only to rule it out: "instead of `npm install`", "(not `yarn`)", "or `npm
// test`", "replace `npm run build` with `pnpm build`".
const ALTERNATIVE_BEFORE =
  /(?:\binstead\s+of|\brather\s+than|\bunlike|\bnot|\bvs\.?|\bversus|\bover|\bfrom|\bor|\bnor|\bneither|\be\.g\.|\bsuch\s+as|\breplac(?:e|es|ing))\s*[`'"(]*\s*$/i

const MAX_ALTERNATIVE_CONTEXT = 40

// Bounds that keep the work per line linear on hostile input: only the first
// matches on a line are examined, and negation is judged from a window
// before each match rather than everything before it.
const MAX_INVOCATIONS_PER_LINE = 64
const MAX_NEGATION_CONTEXT = 200

export type PackageManagerInvocation = {
  manager: PackageManager
  raw: string
  line: number
}

// A clause scoped to another manager: "If you use yarn, run `yarn install`".
function scopedToManager(line: string, pm: PackageManager): boolean {
  return new RegExp(
    `\\bif\\s+you(?:'re|\\s+are)?\\s+(?:use|using|prefer)\\s+${pm}\\b|\\b(?:for|with)\\s+${pm}(?:\\s+users)?\\s*[:,]`,
    'i',
  ).test(line)
}

/**
 * Package-manager invocations that commit to a manager: installs and script
 * runs. Version specs (`pnpm@9.12.0`), global installs, registry and one-off
 * commands (`npm publish`, `pnpm dlx`), negated or alternative mentions, and
 * prose are skipped. At most one invocation per manager and line.
 */
export function extractPackageManagerInvocations(content: string): PackageManagerInvocation[] {
  const results: PackageManagerInvocation[] = []
  const lines = content.split('\n')
  const fenced = fencedLines(lines)

  lines.forEach((line, idx) => {
    const seen = new Set<PackageManager>()
    let insideCodeSpan: ((index: number) => boolean) | undefined
    const scoped = new Map<PackageManager, boolean>()
    let examined = 0
    for (const match of line.matchAll(/(?<![\w@./-])(pnpm|npm|yarn|bun)(?=[ \t])/g)) {
      if (++examined > MAX_INVOCATIONS_PER_LINE) break
      const pm = match[1] as PackageManager
      if (seen.has(pm)) continue
      const rest = line.slice(match.index + match[0].length)
      const tokens = commandSegment(rest)
      const parsed = parseInvocation(tokens)
      if (!parsed) continue
      const { command, commandIndex, viaRun } = parsed
      if (!TOKEN.test(command) || command === 'global') continue
      if (tokens.some((t) => t === '-g' || t === '--global')) continue

      const commits =
        INSTALLS[pm].has(command) ||
        viaRun ||
        (!BUILTINS[pm].has(command) &&
          !VERSION.test(command) &&
          !PROSE_WORDS.has(command.toLowerCase()) &&
          (pm !== 'npm' || NPM_SHORTHAND_SCRIPTS.has(command)))
      if (!commits) continue
      insideCodeSpan ??= createCodeSpanTest(line)
      const prose = proseSubject(line, match.index, parsed, tokens, fenced.has(idx), insideCodeSpan)
      if (!viaRun && prose) continue

      const before = line.slice(Math.max(0, match.index - MAX_ALTERNATIVE_CONTEXT), match.index)
      if (ALTERNATIVE_BEFORE.test(before)) continue
      const window = line.slice(Math.max(0, match.index - MAX_NEGATION_CONTEXT), match.index)
      if (isNegated(window, window.length)) continue
      const invocationEnd =
        match.index + match[0].length + tokenEnd(rest, commandIndex, tokens[commandIndex].length)
      if (isProhibitedAfter(line, invocationEnd)) continue
      if (!scoped.has(pm)) scoped.set(pm, scopedToManager(line, pm))
      if (scoped.get(pm)) continue

      seen.add(pm)
      results.push({ manager: pm, raw: `${pm} ${tokens.join(' ')}`.trim(), line: idx + 1 })
    }
  })

  return results
}

const MAX_LISTED_LINES = 10

/**
 * One issue per file and package manager the repository does not use,
 * anchored at its first use, so a block of `npm run` lines in a pnpm
 * repository is one mistake to fix rather than one per line.
 */
export function checkPackageManagerAlignment(
  filePath: string,
  content: string,
  expected: ExpectedPackageManager | null,
): ContextIssue[] {
  if (expected === null) return []
  const linesByManager = new Map<PackageManager, number[]>()
  for (const cmd of extractPackageManagerInvocations(content)) {
    if (cmd.manager === expected.manager) continue
    linesByManager.set(cmd.manager, [...(linesByManager.get(cmd.manager) ?? []), cmd.line])
  }

  return [...linesByManager].map(([manager, lines]) => {
    const listed = lines.slice(0, MAX_LISTED_LINES).join(', ')
    const more =
      lines.length > MAX_LISTED_LINES ? ` and ${lines.length - MAX_LISTED_LINES} more` : ''
    const where = lines.length > 1 ? ` on lines ${listed}${more}` : ''
    return {
      id: `command-alignment-pm-${filePath}-${manager}`,
      severity: 'medium' as const,
      category: 'command-alignment',
      file: filePath,
      line: lines[0],
      evidence: getLineEvidence(content, lines[0]),
      message: `Instruction uses ${manager}, but this repository uses ${expected.manager}`,
      recommendation:
        `Use ${expected.manager} commands instead of ${manager}${where} (${expected.evidence.join(', ')}). ` +
        `Running ${manager} here can write a second lockfile and install different dependency versions.`,
    }
  })
}

export function checkCommandsWithoutPackageJson(filePath: string, content: string): ContextIssue[] {
  if (extractCommands(content).length === 0) return []

  return [
    {
      id: `command-alignment-no-pkgjson-${filePath}`,
      severity: 'low',
      category: 'command-alignment',
      file: filePath,
      message: 'Instruction references package manager commands but no package.json was found',
      recommendation:
        'Ensure a package.json exists at the repo root so command references can be validated.',
    },
  ]
}

export type MakeReference = ExtractedCommand & {
  /** Directories named on the same line (`cd docs && make build`, "from `deploy/operator`"). */
  dirs: string[]
  /**
   * Where an earlier line of the same shell session (a fenced block, or
   * consecutive lines that start with a command) is just `cd <dir>`, the last
   * such directory, so the command runs there; `''` when a later line of the
   * session changes directory, so this command runs where the session
   * starts; undefined otherwise.
   */
  sessionDir?: string
  /** Where on the line the command starts, which tells two equal commands on one line apart. */
  column: number
  /** The Makefile `-f`, `--file` or `--makefile` names, when it is not the default one. */
  makefile?: string
  /** Whether that option follows the target (`make lint -f build/gen.mk`). */
  makefileAfterTarget?: true
}

// How many words of a `make` command are read, for its goal and its options.
const MAX_COMMAND_WORDS = 40
const DEFAULT_MAKEFILE = /^(?:\.\/)?(?:GNUmakefile|makefile|Makefile)$/

/**
 * What an option means for the goals of a `make` command: another directory's
 * Makefile, another file, or rules given on the command line, so that the
 * Makefile alone does not decide.
 */
type OptionEffect = 'directory' | 'file' | 'eval' | 'none'

// Options that take a value, which is the next word when none is attached.
const OPTIONS_WITH_VALUE = new Map<string, OptionEffect>([
  ['C', 'directory'],
  ['directory', 'directory'],
  ['f', 'file'],
  ['file', 'file'],
  ['makefile', 'file'],
  ['E', 'eval'],
  ['eval', 'eval'],
  ...['I', 'o', 'W', 'include-dir', 'old-file', 'assume-old', 'what-if', 'new-file'].map(
    (name) => [name, 'none'] as const,
  ),
  ['assume-new', 'none'],
])
// Options that take the next word only when it looks like a number to make:
// `make -j 4 lint`, but `make -j 4.5` builds `4.5`, and `make -l 4x` nothing.
const OPTIONS_WITH_NUMBER = new Map([
  ['j', /^\d+$/],
  ['jobs', /^\d+$/],
  ['l', /^[\d.]/],
  ['load-average', /^[\d.]/],
  ['max-load', /^[\d.]/],
])

type MakeOption = { effect: OptionEffect; value?: string; words: 1 | 2 }

/**
 * Reads the option `word`. In a cluster of letters, the first one that takes a
 * value takes the rest of the word for it (`-kfdocker.mk`, and `-fE` names the
 * file `E`), or else the next word (`-kf docker.mk`).
 */
function readOption(word: string, next: string | undefined): MakeOption {
  const read = (name: string, attached: string | undefined): MakeOption | null => {
    const effect = OPTIONS_WITH_VALUE.get(name)
    const number = OPTIONS_WITH_NUMBER.get(name)
    if (effect === undefined && number === undefined) return null
    if (attached !== undefined) return { effect: effect ?? 'none', value: attached, words: 1 }
    if (effect !== undefined) return { effect, value: next, words: 2 }
    return { effect: 'none', words: number?.test(next ?? '') ? 2 : 1 }
  }
  if (word.startsWith('--')) {
    const equals = word.indexOf('=')
    const name = word.slice(2, equals === -1 ? undefined : equals)
    const attached = equals === -1 ? undefined : word.slice(equals + 1)
    return read(name, attached) ?? { effect: 'none', words: 1 }
  }
  for (let i = 1; i < word.length; i++) {
    const option = read(word[i], word.slice(i + 1) || undefined)
    if (option !== null) return option
  }
  return { effect: 'none', words: 1 }
}

/**
 * The Makefile the options of a command choose, wherever they stand (`make
 * lint -f docker.mk`): '' for the default one, the path for another, or null
 * when they change directory, name no file or several, or hold rules
 * (`--eval`), which cannot be checked.
 */
function chosenMakefile(words: readonly string[]): string | null {
  let chosen: string | undefined
  for (let i = 0; i < words.length && words[i] !== '--';) {
    if (!words[i].startsWith('-')) {
      i++
      continue
    }
    const { effect, value, words: taken } = readOption(words[i], words[i + 1])
    i += taken
    if (effect === 'directory' || effect === 'eval') return null
    if (effect !== 'file') continue
    const file = value?.replace(/^=/, '')
    // `-f $FILE` may name any file.
    if (!file || /^-|[$*?]/.test(file) || chosen !== undefined) return null
    chosen = DEFAULT_MAKEFILE.test(file) ? '' : file.replace(/^\.\//, '')
  }
  return chosen ?? ''
}

/** The index of the first word after the options, which may be past the end. */
function afterOptions(words: readonly string[]): number {
  let i = 0
  while (i < words.length && words[i].startsWith('-')) i += readOption(words[i], words[i + 1]).words
  return i
}

/**
 * The words of the command at `from` in `line`, at most `MAX_COMMAND_WORDS`,
 * without their quotes: up to a shell operator, a comment or the end of a
 * code span.
 */
function commandWords(line: string, from: number): string[] {
  const words: string[] = []
  const nextWord = /\s+((?:[^\s`'"&|;()<>]|"[^"`]*"|'[^'`]*')+)/y
  nextWord.lastIndex = from
  while (words.length < MAX_COMMAND_WORDS) {
    const word = nextWord.exec(line)?.[1]
    if (word === undefined || word.startsWith('#')) break
    words.push(word.replace(/["']/g, ''))
  }
  return words
}

// Words after "make" in prose: "make sure", "make it worthwhile".
const MAKE_PROSE = new Set(
  'sure certain it its them this that these those a an the your our their any some no one sense changes things use room progress clear way'.split(
    ' ',
  ),
)

// `cd docs`, `cd ./python &&`: the directory a following command runs in.
const CHANGE_DIRECTORY = /(?:^|[\s`;&(|])cd\s+(?:--\s+)?["']?([\w.@-][\w.@/-]{0,200})/g
// A directory named in inline code on the line: `deploy/operator/`, `python/`.
const CODE_DIRECTORY = /`(\.?[\w@-][\w.@-]*(?:\/[\w.@-]+)*\/?)`/g
const MAX_DIRS_PER_LINE = 8
const MAX_PLACEHOLDER = 100
const OUTSIDE_DIRECTORY = /`\.\.\/[\w.@-]|(?:^|[\s`;&(|])cd\s+["']?\.\.\//
const NAMES_SIBLING = /`\.\.\/[\w.@-]/

/** Whether `text` starts with a name in angle brackets: `<name>`, `<service name>`. */
function startsWithPlaceholder(text: string): boolean {
  const end = text.slice(0, MAX_PLACEHOLDER).indexOf('>')
  if (end === -1 || !text.startsWith('<')) return false
  const name = text.slice(1, end)
  return name !== '' && !name.includes('<') && name.trim() === name
}

function directoriesOn(line: string): string[] {
  const dirs = new Set<string>()
  for (const m of line.matchAll(CHANGE_DIRECTORY)) {
    if (dirs.size >= MAX_DIRS_PER_LINE) break
    dirs.add(m[1])
  }
  for (const dir of codeDirectoriesOn(line)) {
    if (dirs.size >= MAX_DIRS_PER_LINE) break
    dirs.add(dir)
  }
  return [...dirs].map((dir) => dir.replace(/\/+$/, '')).filter((dir) => dir !== '' && dir !== '.')
}

function codeDirectoriesOn(line: string): string[] {
  const dirs: string[] = []
  for (const m of line.matchAll(CODE_DIRECTORY)) {
    if (dirs.length >= MAX_DIRS_PER_LINE) break
    if (m[1].includes('/') && !/\.\w+$/.test(m[1])) dirs.push(m[1].replace(/\/+$/, ''))
  }
  return dirs.filter((dir) => dir !== '' && dir !== '.')
}

/** A `cd` on a line: where it starts, the directory, and where its effect ends. */
type DirectoryChange = { index: number; dir: string; end: number }

// What may follow a `(` that starts a subshell: a command word.
const COMMAND_START = /[\w$./~]/

/**
 * For each position of `line`, where the innermost subshell around it ends:
 * the index of the `)` that closes the `(` before it, or the line's length
 * outside any subshell or in one left open. Only a `(` that a command
 * follows, outside quotes, and inside a code span when the line has any,
 * starts a subshell, so "(`cd ui`)" in prose and `echo "("` do not. One pass
 * with a stack.
 */
function subshellEnds(line: string): (index: number) => number {
  const closeOf = new Map<number, number>()
  const open: number[] = []
  const inCode = line.includes('`') ? createCodeSpanTest(line) : () => true
  for (let i = 0; i < line.length; i++) {
    const char = line[i]
    if (char === "'" || char === '"') {
      const end = line.indexOf(char, i + 1)
      if (end === -1) break
      i = end
    } else if (char === '(') {
      let next = i + 1
      while (line[next] === ' ' || line[next] === '\t') next++
      // -1 marks a parenthesis that is not a subshell, so its `)` still pairs.
      open.push(COMMAND_START.test(line[next] ?? '') && inCode(i) ? i : -1)
    } else if (char === ')' && open.length > 0) {
      const start = open.pop() ?? -1
      if (start !== -1) closeOf.set(start, i)
    }
  }
  const starts = [...closeOf.keys()].sort((a, b) => a - b)
  return (index) => {
    let end = line.length
    // Subshells nest, so the innermost one around `index` is the last opened
    // before it that closes after it.
    for (const start of starts) {
      if (start >= index) break
      const close = closeOf.get(start) ?? line.length
      if (close > index) end = close
    }
    return end
  }
}

/**
 * The first `cd` commands on a line, where each starts, the directory it
 * names, and where it stops applying: a `cd` in a subshell (`(cd ui) && …`,
 * `$(cd ui && pwd)`) only moves the commands inside it.
 */
function directoryChangesOn(line: string): DirectoryChange[] {
  const changes: DirectoryChange[] = []
  let endOf: ((index: number) => number) | undefined
  for (const m of line.matchAll(CHANGE_DIRECTORY)) {
    if (changes.length >= MAX_DIRS_PER_LINE) break
    endOf ??= line.includes('(') ? subshellEnds(line) : () => line.length
    changes.push({ index: m.index, dir: m[1], end: endOf(m.index + 1) })
  }
  return changes
}

/**
 * Where a command at `index` of a line runs, from the `cd` commands before it
 * on the line (`directoryChangesOn`), taken in order (`cd ui && make a && cd
 * .. && make b` runs `b` where the line starts): the directory, '' for where
 * the line starts, or undefined when the line has no `cd` before the command.
 */
function changedDirectoryBefore(
  changes: readonly DirectoryChange[],
  index: number,
): string | undefined {
  let dir: string | undefined
  for (const change of changes) {
    if (change.index >= index) break
    if (change.end < index) continue
    dir = path.posix.normalize(path.posix.join(dir ?? '', change.dir)).replace(/\/+$/, '')
  }
  return dir === '.' ? '' : dir
}

/** Directories the text changes into with `cd` or names in inline code (`web/`). */
export function extractNamedDirectories(content: string): string[] {
  const dirs = new Set<string>()
  for (const line of content.split('\n')) {
    for (const dir of directoriesOn(line)) {
      if (dirs.size >= 50) return [...dirs]
      dirs.add(dir)
    }
  }
  return [...dirs]
}

/** Directories `line` changes into with `cd`. */
function directoriesOnlyChangedOn(line: string): string[] {
  const dirs: string[] = []
  for (const m of line.matchAll(CHANGE_DIRECTORY)) {
    if (dirs.length >= MAX_DIRS_PER_LINE) break
    const dir = m[1].replace(/\/+$/, '')
    if (dir !== '' && dir !== '.') dirs.push(dir)
  }
  return dirs
}

/** Directories the text changes into with `cd`, anywhere in it. */
export function extractChangedDirectories(content: string): string[] {
  const dirs = new Set<string>()
  for (const m of content.matchAll(CHANGE_DIRECTORY)) {
    if (dirs.size >= 50) break
    const dir = m[1].replace(/\/+$/, '')
    if (dir !== '' && dir !== '.' && dir !== '..') dirs.add(dir)
  }
  return [...dirs]
}

/**
 * `make` targets referenced in the text, with their line numbers. In prose,
 * only inline code counts ("Run `make lint`"), and an English word after
 * "make" ("make sure", "make it") is not a target.
 */
export function extractMakeTargets(content: string): MakeReference[] {
  const results: MakeReference[] = []
  const lines = content.split('\n')
  const fenced = fencedLines(lines)
  let blockRefs: MakeReference[] = []
  let sessionDir: string | undefined

  // A shell session is a fenced block or a run of lines that start with a
  // command; anything else (a fence line, a blank line, prose, a list item)
  // ends it.
  const endBlock = (): void => {
    blockRefs = []
    sessionDir = undefined
  }

  lines.forEach((line, idx) => {
    const inFence = fenced.has(idx)
    if (inFence && openingFence(line) !== null) {
      endBlock()
      return
    }
    const session = inFence || SESSION_LINE.test(line)
    if (!session) endBlock()
    const codeLine = isCodeLine(line, inFence)
    const changed = directoriesOnlyChangedOn(line)
    const refsBefore = blockRefs.length
    if (codeLine || line.includes('`make ')) {
      const codeDirs = codeDirectoriesOn(line)
      // Targets of a sibling checkout ("in `../schemas`: `make bundle`") cannot
      // be checked; a command before the sibling is named still can.
      const outside = line.search(OUTSIDE_DIRECTORY)
      const sibling = outside === -1 ? -1 : line.search(NAMES_SIBLING)
      const insideCodeSpan = createCodeSpanTest(line)
      let changes: DirectoryChange[] | undefined
      // The words of one command: they end at a shell operator, so a `make`
      // after `&&` or `)` is a command of its own.
      for (const match of line.matchAll(/\bmake((?:\s+[^\s`'"&|;()<>]+){1,4})/g)) {
        if (!codeLine && !insideCodeSpan(match.index)) continue
        if (outside !== -1 && outside < match.index) {
          // `cd ui && … && cd ../api && make lint` stays in the repository.
          changes ??= directoryChangesOn(line)
          const to = changedDirectoryBefore(changes, match.index)
          const escapes = to === undefined || to === '..' || to.startsWith('../')
          if (escapes || (sibling !== -1 && sibling < match.index)) continue
        }
        const tokens = match[1].trim().split(/\s+/)
        let raw = match[0]
        let i = afterOptions(tokens)
        const nextWord = /\s+[^\s`'"&|;()<>]+/y
        while (i >= tokens.length && tokens.length < MAX_COMMAND_WORDS) {
          nextWord.lastIndex = match.index + raw.length
          const next = nextWord.exec(line)
          if (next === null) break
          raw += next[0]
          tokens.push(next[0].trim())
          i = afterOptions(tokens)
        }
        const target = tokens[i] === undefined ? undefined : withoutTrailingPunctuation(tokens[i])
        if (!target || target.includes('=') || !TOKEN.test(target)) continue
        // `make test-<name>` and `make test-...` stand for several targets, while
        // `make test-<in.txt` reads its input from a file.
        const isPlaceholder =
          i === tokens.length - 1 &&
          /[-_./:]$/.test(tokens[i]) &&
          startsWithPlaceholder(line.slice(match.index + raw.length))
        if (isPlaceholder) continue
        if (tokens[i].endsWith('...') && /[-_/]$/.test(target)) continue
        // In a fenced block "make changes" is a command; in prose it is English.
        if (!inFence && MAKE_PROSE.has(target.toLowerCase())) continue
        // Another directory or Makefile has its own targets.
        const words = commandWords(line, match.index + 'make'.length)
        const makefile = chosenMakefile(words)
        if (makefile === null) continue
        // A `cd` later on the line does not move this command.
        changes ??= directoryChangesOn(line)
        const changedTo = changedDirectoryBefore(changes, match.index)
        const dirs = [...new Set([...(changedTo ? [changedTo] : []), ...codeDirs])]
        const ref: MakeReference = {
          script: target,
          raw: raw.trim(),
          line: idx + 1,
          dirs,
          column: match.index,
        }
        if (makefile !== '') {
          ref.makefile = makefile
          if (chosenMakefile(words.slice(0, i)) === '') ref.makefileAfterTarget = true
        }
        if (sessionDir !== undefined) ref.sessionDir = sessionDir
        else if (dirs.length === 0 && (changedTo === '' || changed.length > 0)) ref.sessionDir = ''
        results.push(ref)
        if (session) blockRefs.push(ref)
      }
    }
    if (session && changed.length > 0) {
      // Commands earlier in the block ran before this cd, where the block starts.
      for (const ref of blockRefs.slice(0, refsBefore)) {
        if (ref.dirs.length === 0 && ref.sessionDir === undefined) ref.sessionDir = ''
      }
      // `cd ui && make lint` is a one-line command; only a line that is just
      // `cd docs` moves the commands after it.
      if (STANDALONE_CD.test(line)) sessionDir = changed[changed.length - 1]
    }
  })
  return results
}

/**
 * `make` targets the text references that no Makefile in scope defines.
 * `targets` is one set for every reference, or a lookup per reference, so
 * each command is checked against the Makefiles of the directory it runs in.
 */
export function checkMakeTargets(
  filePath: string,
  content: string,
  targets: ReadonlySet<string> | null | ((ref: MakeReference) => ReadonlySet<string> | null),
): ContextIssue[] {
  const referenced = extractMakeTargets(content)
  if (referenced.length === 0) return []
  const targetsFor = typeof targets === 'function' ? targets : () => targets

  if (referenced.every((ref) => targetsFor(ref) === null)) {
    return [
      {
        id: `command-alignment-no-makefile-${filePath}`,
        severity: 'low',
        category: 'command-alignment',
        file: filePath,
        line: referenced[0].line,
        evidence: getLineEvidence(content, referenced[0].line),
        message: 'Instruction references make targets but no Makefile was found',
        recommendation:
          'Add a Makefile at the repo root or next to the instruction file, or update the instruction file.',
      },
    ]
  }

  return referenced
    .filter((ref) => !targetsFor(ref)?.has(makeTargetName(ref.script)))
    .map((ref) => ({
      id: `command-alignment-make-${filePath}-${ref.line}-${ref.script}`,
      severity: 'medium' as const,
      category: 'command-alignment',
      file: filePath,
      line: ref.line,
      evidence: getLineEvidence(content, ref.line),
      message: `Instruction references missing make target: "${ref.script}"`,
      recommendation: `Update the instruction file or add a "${ref.script}" target to the Makefile.`,
    }))
}
