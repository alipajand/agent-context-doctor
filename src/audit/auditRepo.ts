import path from 'node:path'
import { detectContextFiles, isPrimaryInstructionFile } from './detectContextFiles.js'
import { checkPlaceholderContent } from './checks/placeholderContent.js'
import { checkSafetyBoundaries } from './checks/safetyBoundaries.js'
import { checkValidationCommands } from './checks/validationCommands.js'
import { checkFinalReporting } from './checks/finalReporting.js'
import { checkRiskyLanguage } from './checks/riskyLanguage.js'
import {
  checkCommandAlignment,
  checkCommandsWithoutPackageJson,
  checkMakeTargets,
  checkPackageManagerAlignment,
  extractChangedDirectories,
  extractCommands,
  extractMakeTargets,
  extractNamedDirectories,
  type MakeReference,
  missingScriptIssue,
} from './checks/commandAlignment.js'
import { checkContradictions } from './checks/contradictions.js'
import { checkSkippedFile } from './checks/skippedFiles.js'
import { checkHiddenCharacters } from './checks/hiddenCharacters.js'
import { checkSecrets, createMaskLookup, maskLine } from './checks/secrets.js'
import { credentialValuesIn } from './evidence.js'
import { computeFingerprints, FINGERPRINT_VERSION } from './baseline.js'
import { checkBrokenReferences, extractFileReferences } from './checks/brokenReferences.js'
import {
  type MakeCatchAll,
  makeTargetName,
  type ParsedMakefile,
  patternPrerequisitesFor,
  readMakefile,
  SPHINX_MODES,
} from './makefile.js'
import { assertSafeAllowedPaths } from '../config/ignorePatterns.js'
import { createPathMatcher } from './pathPatterns.js'
import { parseGitignore, type GitignoreMatcher } from './gitignore.js'
import { buildDelegationGraph, loadImportedFiles } from './delegation.js'
import { createPathIndex, type PathIndex } from './pathIndex.js'
import { checkFileSize, DEFAULT_MAX_FILE_BYTES } from './checks/fileSize.js'
import {
  AGENT_CONFIG_FILES,
  auditAgentConfig,
  checkPluginHooks,
  claudeSettingsScripts,
  pluginHookCommands,
} from './checks/agentConfig.js'
import {
  checkClaudeArtifact,
  checkClaudeScript,
  checkFrontmatterHooks,
  declaresFrontmatterHooks,
  frontmatterHooks,
  MAX_FRONTMATTER_HOOKS,
} from './checks/claudeArtifacts.js'
import { scriptsRunBy } from './checks/claudeSettings.js'
import { IGNORE_DIRS } from '../fs/findFiles.js'
import { checkFrontmatter } from './checks/frontmatter.js'
import { createPackageManagerLookup } from './packageManager.js'
import { isWithin } from '../fs/safePath.js'
import fs from 'node:fs/promises'
import { computeScore } from './score.js'
import { readTextFile } from '../fs/readTextFile.js'
import { readPackageScripts, type PackageJsonScripts } from '../fs/readPackageJson.js'
import { readRepoFile } from '../fs/readRepoFile.js'
import { glob } from 'tinyglobby'
import { reportSymlinksWithoutFollowing } from '../fs/glob.js'
import {
  filterSuppressedIssues,
  parseSuppressions,
  KNOWN_SUPPRESSION_CATEGORIES,
} from './suppressions.js'
import type { AuditResult, ContextFile, ContextFileKind, ContextIssue } from '../types.js'

export type AuditOptions = {
  ignoreFiles?: string[]
  disabledChecks?: string[]
  allowedMissingScripts?: string[]
  /** Glob patterns of repo-relative paths that `broken-references` expects to be absent. */
  allowedMissingPaths?: string[]
  maxFileBytes?: number
}

type LoadedFile = { path: string; kind: ContextFileKind; content: string }

type ReferenceContext = {
  /** The .gitignore matcher of a repo-relative directory ('' is the root). */
  gitignoreFor: (dir: string) => Promise<GitignoreMatcher>
  paths: PathIndex
  /** Whether an absolute path exists and its real path stays inside the repository. */
  existsInside: (candidate: string) => Promise<boolean>
  /** Whether a file or directory with this name exists anywhere in the repository. */
  nameExists: (name: string) => Promise<boolean>
  /** Package names a repo-relative directory's package.json depends on. */
  dependenciesOf: (dir: string) => Promise<ReadonlySet<string>>
  /** Whether the configuration declares a repo-relative path as expected to be absent. */
  allowedMissing: (rel: string) => boolean
}

const DEPENDENCY_FIELDS = [
  'dependencies',
  'devDependencies',
  'peerDependencies',
  'optionalDependencies',
] as const

function createDependencyLookup(read: RepoReader): (dir: string) => Promise<ReadonlySet<string>> {
  const cache = new Map<string, Promise<ReadonlySet<string>>>()
  return (dir) => {
    let names = cache.get(dir)
    if (!names) {
      names = read(path.posix.join(dir, 'package.json')).then((text) => {
        const found = new Set<string>()
        let pkg: unknown
        try {
          pkg = JSON.parse(text)
        } catch {
          return found
        }
        if (typeof pkg !== 'object' || pkg === null) return found
        for (const field of DEPENDENCY_FIELDS) {
          const value: unknown = (pkg as Record<string, unknown>)[field]
          if (typeof value === 'object' && value !== null) {
            for (const name of Object.keys(value)) found.add(name)
          }
        }
        return found
      })
      cache.set(dir, names)
    }
    return names
  }
}

// Extensions of the bare file names `broken-references` checks.
const BARE_NAME_PATTERNS = ['md', 'mdx', 'json', 'jsonc', 'yaml', 'yml', 'toml', 'sh'].map(
  (ext) => `**/*.${ext}`,
)

/**
 * Lookup of bare file names (`RELEASING.md`) anywhere in the repository,
 * from the path index. When the index was cut off, a name it does not hold
 * may still exist, so the tree is walked for such names once, as 1.1.1 did:
 * twelve levels, symlinked directories not entered.
 */
function createNameLookup(repoPath: string, paths: PathIndex): (name: string) => Promise<boolean> {
  let names: Promise<Set<string>> | null = null
  return async (name) => {
    if (await paths.hasName(name)) return true
    if (await paths.complete()) return false
    names ??= glob(BARE_NAME_PATTERNS, {
      cwd: repoPath,
      dot: true,
      onlyFiles: false,
      followSymbolicLinks: true,
      fs: reportSymlinksWithoutFollowing,
      expandDirectories: false,
      caseSensitiveMatch: false,
      deep: 11,
      ignore: ['**/node_modules/**', '**/.git/**'],
    }).then((matches) => new Set(matches.map((match) => path.posix.basename(match))))
    return (await names).has(name)
  }
}

/**
 * Existence checks for reference candidates, answered from the path index
 * when it covers the path and from the disk otherwise, once per path. On disk
 * a candidate only counts when its real path stays inside the repository, so
 * a symlinked directory cannot be used to probe for files outside it.
 */
function createExistenceCheck(
  repoPath: string,
  paths: PathIndex,
): (candidate: string) => Promise<boolean> {
  const realRepo = fs.realpath(repoPath).catch(() => repoPath)
  const cache = new Map<string, Promise<boolean>>()
  const check = async (candidate: string): Promise<boolean> => {
    const known = await paths.lookup(toPosix(path.relative(repoPath, candidate)))
    if (known !== 'unknown') return known === 'present'
    return fs.realpath(candidate).then(
      async (real) => isWithin(await realRepo, real),
      () => false,
    )
  }
  return (candidate) => {
    let result = cache.get(candidate)
    if (!result) {
      result = check(candidate)
      cache.set(candidate, result)
    }
    return result
  }
}

/** The directory of `filePath` and each of its ancestors, deepest first, ending with the root (''). */
function ancestorDirs(filePath: string): string[] {
  const dirs: string[] = []
  let dir = path.posix.dirname(toPosix(filePath))
  while (dir !== '.' && dir !== '/' && dir !== '') {
    dirs.push(dir)
    dir = path.posix.dirname(dir)
  }
  dirs.push('')
  return dirs
}

/** Reads a repo file, skipping the disk when the path index knows it is absent. */
type RepoReader = (rel: string) => Promise<string>

function createRepoReader(repoPath: string, paths: PathIndex): RepoReader {
  return async (rel) =>
    (await paths.lookup(toPosix(rel))) === 'absent' ? '' : readRepoFile(repoPath, rel)
}

function createGitignoreLookup(read: RepoReader): (dir: string) => Promise<GitignoreMatcher> {
  const cache = new Map<string, Promise<GitignoreMatcher>>()
  return (dir) => {
    let matcher = cache.get(dir)
    if (!matcher) {
      matcher = read(path.posix.join(dir, '.gitignore')).then(parseGitignore)
      cache.set(dir, matcher)
    }
    return matcher
  }
}

/**
 * True when the .gitignore files of the referencing file's directory and its
 * ancestors ignore the repo-relative `candidate`: a local file that each
 * developer creates, such as `.dev/secrets.json`, is expected to be absent.
 * As in git, the deepest file with a matching rule decides, so a nested
 * `!required.json` re-includes what the root ignores.
 */
async function isGitignored(
  context: ReferenceContext,
  filePath: string,
  candidate: string,
  isDirectory: boolean,
): Promise<boolean> {
  const dirs = ancestorDirs(filePath)
  const decide = async (target: string, isDir: boolean): Promise<boolean | undefined> => {
    for (const dir of dirs) {
      if (dir !== '' && !target.startsWith(`${dir}/`)) continue
      const rel = dir === '' ? target : target.slice(dir.length + 1)
      const decision = (await context.gitignoreFor(dir)).decides(rel, isDir)
      if (decision !== undefined) return decision
    }
    return undefined
  }
  // Git does not descend into an ignored directory, so a deeper `!negation`
  // cannot re-include anything below a directory a parent .gitignore excludes.
  const segments = candidate.split('/')
  for (let k = 1; k < segments.length; k++) {
    if ((await decide(segments.slice(0, k).join('/'), true)) === true) return true
  }
  return (await decide(candidate, isDirectory)) === true
}

/**
 * True when a partial path exists deeper in the tree: a single folder name
 * anywhere (`tests/`, `fixtures/`), a longer path anywhere below the
 * referencing file's directory (`src/plugin.rs` in `lib/backends/AGENTS.md`
 * names each backend's file) or, for a file in a hidden tool directory,
 * below the project that directory belongs to, or at exactly one place in the repository
 * (`server/dev-server.ts` for `packages/vinext/src/server/dev-server.ts`).
 */
async function existsBelow(
  repoPath: string,
  context: ReferenceContext,
  filePath: string,
  target: string,
): Promise<boolean> {
  const suffix = target.replace(/^\.\//, '').replace(/\/$/, '')
  if (suffix === '' || suffix.split('/').some((segment) => segment === '..' || segment === '.')) {
    return false
  }
  // A listed link may dangle or leave the repository, so each match is
  // confirmed the way an exact path is.
  const listed = await context.paths.withSuffix(suffix, target.endsWith('/'))
  const matches: string[] = []
  for (const match of listed) {
    if (await context.existsInside(path.resolve(repoPath, match))) matches.push(match)
    if (!suffix.includes('/') && matches.length > 0) return true
  }
  // "Exactly one place" needs the whole tree; a cut-off index cannot show it.
  if (matches.length === 1 && (await context.paths.complete())) return true
  const dir = projectDirOf(filePath)
  return dir === '.' ? matches.length > 0 : matches.some((match) => match.startsWith(`${dir}/`))
}

/**
 * The directory whose tree a file's partial paths are read in: its own, or,
 * for a file in a tool's hidden directory (`.claude/agents/reviewer.md`,
 * `.github/copilot-instructions.md`), the project that directory belongs to.
 */
function projectDirOf(filePath: string): string {
  const segments = path.posix.dirname(toPosix(filePath)).split('/')
  const hidden = segments.findIndex((segment) => segment.startsWith('.') && segment !== '.')
  if (hidden < 0) return segments.join('/')
  return hidden === 0 ? '.' : segments.slice(0, hidden).join('/')
}

/**
 * References from `filePath` that resolve to nothing. A target is looked up
 * from the repository root, the file's own directory, and every directory in
 * between, then as a partial path deeper in the tree. Paths that would
 * resolve outside the repository are never probed. A path that a .gitignore
 * or `allowedMissingPaths` matches is expected to be absent, a bare file name counts as present when
 * a file with that name exists anywhere in the repository, and a module
 * specifier (`next/navigation.js`) is not a path when no directory has the
 * name of its first segment or, when no directory of that name is beside the
 * file or above it, a package.json in the file's directory or above depends
 * on a package of that name. Targets found at their own path
 * are returned too, since only they can stand in for a missing alternative.
 */
async function findMissingReferences(
  repoPath: string,
  filePath: string,
  content: string,
  context: ReferenceContext,
): Promise<{ missing: Set<string>; existing: Set<string> }> {
  const missing = new Set<string>()
  const existing = new Set<string>()
  const bases = ancestorDirs(filePath).map((dir) => path.resolve(repoPath, dir))
  const existsInside = context.existsInside

  for (const { target, bare, moduleLike } of extractFileReferences(content)) {
    // ESM TypeScript imports name `.js` files whose source is `.ts`.
    const names = /\.[cm]?js$/.test(target)
      ? [target, target.replace(/\.([cm]?)js$/, '.$1ts'), target.replace(/\.js$/, '.tsx')]
      : [target]
    const candidates = bases
      .flatMap((base) => names.map((name) => path.resolve(base, name)))
      .filter((candidate) => isWithin(repoPath, candidate))
    if (candidates.length === 0) continue

    let found = false
    for (const candidate of candidates) {
      if (await existsInside(candidate)) {
        found = true
        break
      }
    }
    if (found) {
      existing.add(target)
      continue
    }

    let ignored = false
    for (const candidate of candidates) {
      const rel = toPosix(path.relative(repoPath, candidate))
      if (
        context.allowedMissing(rel) ||
        (await isGitignored(context, filePath, rel, target.endsWith('/')))
      ) {
        ignored = true
        break
      }
    }
    if (ignored) continue
    if (bare && (await context.nameExists(target))) continue
    if (!bare && (await existsBelow(repoPath, context, filePath, target))) continue
    if (moduleLike) {
      const first = target.split('/')[0]
      if (
        (await context.paths.complete()) &&
        (await context.paths.withSuffix(first, true, 1)).length === 0
      ) {
        continue
      }
      // A dependency's name makes `next/navigation.js` a module specifier
      // even when a directory of that name exists elsewhere
      // (`packages/types/next/`), but not when the path resolves into one
      // beside the file or above it (`config/` next to a `config` dependency).
      let reachable = false
      for (const base of bases) {
        if (
          isWithin(repoPath, path.resolve(base, first)) &&
          (await existsInside(path.resolve(base, first)))
        ) {
          reachable = true
          break
        }
      }
      if (reachable) {
        missing.add(target)
        continue
      }
      let dependency = false
      for (const dir of ancestorDirs(filePath)) {
        if ((await context.dependenciesOf(dir)).has(first)) {
          dependency = true
          break
        }
      }
      if (dependency) continue
    }
    missing.add(target)
  }
  return { missing, existing }
}

/**
 * Context files that are a symlink to, or a byte-identical copy of, another
 * context file in the same directory (CLAUDE.md -> AGENTS.md), mapped to that
 * file. A real file is preferred over a link as the one that keeps the
 * findings. Only files in one directory are compared, because relative
 * references in the same text resolve differently elsewhere. Each alias is
 * also marked on its ContextFile.
 */
async function findAliases(
  repoPath: string,
  contextFiles: ContextFile[],
  loaded: LoadedFile[],
): Promise<Map<string, string>> {
  const groups = new Map<string, LoadedFile[]>()
  for (const file of loaded) {
    if (file.content === '') continue
    const key = `${path.dirname(file.path)}\0${file.content}`
    const group = groups.get(key)
    if (group) group.push(file)
    else groups.set(key, [file])
  }
  const aliases = new Map<string, string>()
  for (const group of groups.values()) {
    if (group.length < 2) continue
    const links = await Promise.all(
      group.map((file) =>
        fs
          .lstat(path.resolve(repoPath, file.path))
          .then((stat) => stat.isSymbolicLink())
          .catch(() => false),
      ),
    )
    const primary = group[Math.max(0, links.indexOf(false))]
    for (const file of group) {
      if (file !== primary) aliases.set(file.path, primary.path)
    }
  }
  for (const file of contextFiles) {
    const primary = aliases.get(file.path)
    if (primary !== undefined) file.aliasOf = primary
  }
  return aliases
}

/**
 * Give every issue its own id. Masking can make two ids read the same, such
 * as two different tokens quoted on one line; the second and later copies get
 * `-2`, `-3`, and so on, skipping ids already in use.
 */
function makeIdsUnique(issues: ContextIssue[]): void {
  const taken = new Set(issues.map((issue) => issue.id))
  const assigned = new Set<string>()
  const nextSuffix = new Map<string, number>()
  for (const issue of issues) {
    if (!assigned.has(issue.id)) {
      assigned.add(issue.id)
      continue
    }
    const base = issue.id
    let n = nextSuffix.get(base) ?? 2
    while (taken.has(`${base}-${n}`) || assigned.has(`${base}-${n}`)) n++
    nextSuffix.set(base, n + 1)
    issue.id = `${base}-${n}`
    assigned.add(issue.id)
  }
}

// Findings an alias shares with its primary file: the same text at the same line.
function aliasKey(issue: ContextIssue): string {
  return [
    issue.category,
    issue.severity,
    issue.line ?? '',
    issue.message,
    issue.evidence ?? '',
  ].join('\0')
}

// Files read for the `include` lines of a Makefile that name them, as many
// for those with a wildcard, and as many again for the files it includes.
const MAX_MAKE_INCLUDES = 20
// Names looked up for them, and names with a wildcard.
const MAX_MAKE_INCLUDE_NAMES = 400
const MAX_MAKE_INCLUDE_WILDCARDS = 20
// Text of Makefiles read in an audit, where a file counts each time another
// Makefile includes it. That is a few seconds of work, and hundreds of times
// what large repositories hold.
const MAX_MAKEFILE_TEXT = 64 * 1024 * 1024
// Names with only a variable that are looked up for make's built-in rules.
const MAX_VARIABLE_TARGETS = 100

/** A normalized path that is not below the directory it is relative to. */
function escapesRoot(rel: string): boolean {
  return rel === '..' || rel.startsWith('../') || path.posix.isAbsolute(rel)
}

/** How much an audit reads; tests set less. */
export type AuditLimits = { makefileText: number }

/** How the Makefiles of a repository are read; paths are repo-relative. */
type MakefileAccess = {
  readIn: (dir: string) => Promise<ParsedMakefile | null>
  readAt: (rel: string, dir: string) => Promise<ParsedMakefile | null>
  exists: (rel: string) => Promise<boolean>
  /** Paths a pattern with `*` and `?` matches. */
  matching: PathIndex['matching']
  /** How much more text may be read. */
  text: { left: number }
}

const INCOMPLETE: ParsedMakefile = {
  targets: new Set(),
  patterns: [],
  variableTargets: [],
  incomplete: true,
}

/**
 * Targets and rules of the Makefile at the repo-relative `rel`, run in `dir`,
 * including the files it `include`s (read from `dir`, as make does), or null
 * when the file is missing or empty. Incomplete, whatever it defines, once the
 * audit has read as much Makefile text as it may.
 */
async function readMakefileAt(
  read: RepoReader,
  readIncluded: RepoReader,
  access: MakefileAccess,
  rel: string,
  dir: string,
): Promise<ParsedMakefile | null> {
  const content = await read(rel)
  if (content === '') return null
  access.text.left -= Buffer.byteLength(content)
  if (access.text.left < 0) return INCOMPLETE
  const named: number[] = [0, 0]
  const matched: number[] = [0, 0]
  let lookups = 0
  let wildcards = 0
  const steps = readMakefile(content)
  let step = steps.next()
  while (!step.done) {
    const { names, depth } = step.value
    const texts: (string | null)[] = []
    for (const name of names) {
      const included = path.posix.normalize(path.posix.join(dir, name))
      if (path.posix.isAbsolute(name) || escapesRoot(included)) {
        texts.push(null)
      } else if (/[*?]/.test(included)) {
        const left = MAX_MAKE_INCLUDES - matched[depth]
        const { paths, complete } =
          ++wildcards > MAX_MAKE_INCLUDE_WILDCARDS
            ? { paths: [], complete: false }
            : await access.matching(included, left)
        for (const file of paths) texts.push(await readIncluded(file))
        matched[depth] += paths.length
        if (!complete) texts.push(null)
      } else if (++lookups > MAX_MAKE_INCLUDE_NAMES || named[depth] >= MAX_MAKE_INCLUDES) {
        texts.push(null)
      } else {
        const text = await readIncluded(included)
        if (text === '') continue
        named[depth]++
        texts.push(text)
      }
    }
    for (const text of texts) access.text.left -= Buffer.byteLength(text ?? '')
    if (access.text.left < 0) return INCOMPLETE
    step = steps.next(texts)
  }
  const parsed = step.value
  const work = { left: MAX_RULE_WORK }
  for (const [i, name] of parsed.variableTargets.entries()) {
    if (i >= MAX_VARIABLE_TARGETS || (await builtWithoutRule(access, parsed, dir, name, work))) {
      parsed.targets.add(name)
    }
  }
  return parsed
}

// What make's built-in rules build a program and an object file from.
const PROGRAM_SOURCES = 'o c cc C cpp p f F r s S sh l y mod w web'.split(' ')
const DERIVED = /\.(?:o|c|r|p|s|ln|tex|dvi|info)$/
const DERIVED_SOURCES = 'c cc C cpp p f F r s S l y mod w web tex texinfo texi txinfo'.split(' ')

/**
 * Whether make may build `name`, which has no rule in the Makefile, because
 * the file exists or through a built-in rule: `prog` from `prog.c`.
 */
async function builtWithoutRule(
  access: MakefileAccess,
  parsed: ParsedMakefile,
  dir: string,
  name: string,
  work: { left: number },
): Promise<boolean> {
  const inDir = path.posix.normalize(path.posix.join(dir, name))
  if (path.posix.isAbsolute(name) || name.startsWith('~') || escapesRoot(inDir)) return true
  const sources = PROGRAM_SOURCES.map((extension) => `${name}.${extension}`)
  if (DERIVED.test(name)) {
    const stem = name.replace(DERIVED, '')
    sources.push(...DERIVED_SOURCES.map((extension) => `${stem}.${extension}`))
  }
  if (await access.exists(inDir)) return true
  for (const source of sources) {
    if (parsed.targets.has(source)) return true
    if (await access.exists(path.posix.normalize(path.posix.join(dir, source)))) return true
    // The names of sources have an extension, so this follows no match-anything rule.
    if (await builtByRule(access, parsed, dir, source, work)) return true
  }
  return false
}

/** Reads files that several Makefiles include once. */
function createIncludeReader(read: RepoReader): RepoReader {
  const texts = new Map<string, string>()
  return async (rel) => {
    const text = texts.get(rel) ?? (await read(rel))
    texts.set(rel, text)
    return text
  }
}

/** The Makefile of the repo-relative `dir` (`GNUmakefile`, `makefile`, `Makefile`), or null. */
async function readMakefileIn(
  readAt: MakefileAccess['readAt'],
  dir: string,
): Promise<ParsedMakefile | null> {
  for (const name of ['GNUmakefile', 'makefile', 'Makefile']) {
    const parsed = await readAt(path.posix.join(dir, name), dir)
    if (parsed !== null) return parsed
  }
  return null
}

/** Reads each Makefile once. */
function createMakefileAccess(
  read: RepoReader,
  paths: PathIndex,
  exists: MakefileAccess['exists'],
  maxText: number,
): MakefileAccess {
  const cache = new Map<string, Promise<ParsedMakefile | null>>()
  const once = (
    key: string,
    parse: () => Promise<ParsedMakefile | null>,
  ): Promise<ParsedMakefile | null> => {
    let parsed = cache.get(key)
    if (!parsed) {
      parsed = parse()
      cache.set(key, parsed)
    }
    return parsed
  }
  const readIncluded = createIncludeReader(read)
  const readAt: MakefileAccess['readAt'] = (rel, dir) =>
    once(`${rel}\0${dir}`, () => readMakefileAt(read, readIncluded, access, rel, dir))
  const access: MakefileAccess = {
    readAt,
    readIn: (dir) => once(dir, () => readMakefileIn(readAt, dir)),
    exists,
    matching: (pattern, limit) => paths.matching(pattern, limit),
    text: { left: maxText },
  }
  return access
}

// A file built from a file that another pattern rule builds, and so on.
const MAX_PATTERN_CHAIN = 4
// What matching the goals of one instruction file against pattern rules may
// cost, in rules and prerequisites looked at; a wildcard lists directories.
const MAX_RULE_WORK = 2_000_000
const WILDCARD_WORK = 2_000

/**
 * Whether a pattern rule of `parsed`, the Makefile run in `dir`, or its
 * match-anything rule builds `goal`. Every prerequisite, with `%` replaced by
 * the stem, has to be a file there, a target of the Makefile, or something
 * another of its pattern rules builds. As in make, no rule is used twice in
 * such a chain, a `::` rule starts none, and a match-anything rule is neither
 * part of one nor used when the pattern of another rule matches the goal.
 * A Makefile that was not fully read may build anything.
 */
async function builtByRule(
  access: MakefileAccess,
  parsed: ParsedMakefile,
  dir: string,
  goal: string,
  work: { left: number },
  forwarded = false,
): Promise<boolean> {
  if (parsed.incomplete) return true
  // Without `used`, through no other pattern rule.
  const available = async (need: string, used: readonly number[] | null): Promise<boolean> => {
    if (parsed.targets.has(makeTargetName(need))) return true
    if (need.startsWith('~')) return false
    const rel = path.posix.normalize(path.posix.join(dir, need))
    if (path.posix.isAbsolute(need) || escapesRoot(rel)) return false
    if (/[*?]/.test(need)) {
      work.left -= WILDCARD_WORK
      const { paths, complete } = await access.matching(rel, 1)
      return paths.length === 0 ? !complete : access.exists(paths[0])
    }
    if (await access.exists(rel)) return true
    if (used === null || used.length >= MAX_PATTERN_CHAIN) return false
    return (await byPattern(need, used)) === true
  }
  const allAvailable = async (
    needs: readonly string[],
    used: readonly number[] | null,
  ): Promise<boolean> => {
    for (const need of needs) if (!(await available(need, used))) return false
    return true
  }
  // Undefined when no pattern matches.
  const byPattern = async (name: string, used: readonly number[]): Promise<boolean | undefined> => {
    let matched: false | undefined
    for (const [index, rule] of parsed.patterns.entries()) {
      if (--work.left < 0) return false
      if (used.includes(index)) continue
      const needs = patternPrerequisitesFor(rule, name)
      if (needs === null) continue
      work.left -= needs.length
      if (await allAvailable(needs, rule.terminal ? null : [...used, index])) return true
      if (!rule.assumed) matched = false
    }
    return matched
  }

  const built = await byPattern(goal, [])
  if (built !== undefined) return built
  // Make drops a match-anything rule for names that look like a known file
  // type, so only plain goals count.
  if (/[./]/.test(goal)) return false
  const byCatchAll = async (rule: MakeCatchAll): Promise<boolean> => {
    const needs = patternPrerequisitesFor({ target: '%', ...rule }, goal)
    if (needs === null || !(await allAvailable(needs, rule.terminal ? null : []))) return false
    if (rule.forwardTo === undefined) return SPHINX_MODES.has(goal)
    const to = path.posix.normalize(path.posix.join(dir, rule.forwardTo)).replace(/\/+$/, '')
    if (forwarded || escapesRoot(to)) return false
    const target = to === '.' ? '' : to
    const next = await access.readIn(target)
    if (next === null) return false
    return next.targets.has(goal) || builtByRule(access, next, target, goal, work, true)
  }
  for (const rule of parsed.catchAlls ?? []) {
    if (--work.left < 0) return true
    if (await byCatchAll(rule)) return true
  }
  return false
}

/**
 * Directories a name can mean from `fileDir`: tried from the root and from
 * the file's directory, then without its first segments, so `cd meshery/docs`
 * in a clone finds `docs/`. Paths that leave the repository are dropped.
 */
function directoryCandidates(names: readonly string[], fileDir: string): string[] {
  const dirs = new Set<string>()
  for (const name of names) {
    const segments = name.replace(/^\.\//, '').split('/')
    for (let drop = 0; drop < Math.min(3, segments.length); drop++) {
      const rest = segments.slice(drop).join('/')
      for (const base of ['', fileDir === '.' ? '' : fileDir]) {
        const dir = path.posix.normalize(path.posix.join(base, rest))
        if (dir !== '..' && !dir.startsWith('../') && !path.posix.isAbsolute(dir)) {
          dirs.add(dir === '.' ? '' : dir)
        }
      }
    }
  }
  return [...dirs]
}

/**
 * The make targets each `make` command in an instruction file can mean: those
 * of the Makefiles where it runs. A command whose line names directories
 * (`cd docs && make lint`, "`make lint` from `deploy/operator`") runs there,
 * one after a `cd` earlier in its block runs in that directory, and one
 * before such a `cd` runs where the block starts: the file's directory or an
 * ancestor. Any other command may mean the Makefiles of those directories or
 * of any directory the file changes into or names next to a command. When
 * the directories a command names have no Makefile, the wider set is used.
 * A pattern rule builds a target only in the Makefile of the directory the
 * command runs in (a named one, or else the file's own); see `builtByRule`.
 * A command with `-f file` is checked against that file, from where it runs;
 * a file that does not exist defines nothing when another Makefile is in
 * scope. Null for a command when no Makefile is in scope. A command whose
 * Makefile was not fully read is not checked, so its own goal is the answer.
 */
async function makeTargetsFor(
  filePath: string,
  content: string,
  access: MakefileAccess,
): Promise<(ref: MakeReference) => ReadonlySet<string> | null> {
  const refs = extractMakeTargets(content)
  const fileDir = path.posix.dirname(toPosix(filePath))
  const ancestors = ancestorDirs(filePath)
  const own = ancestors[0] ?? ''
  const work = { left: MAX_RULE_WORK }
  type Union = { targets: Set<string>; incomplete: boolean }
  const union = async (dirs: Iterable<string>): Promise<Union | null> => {
    let all: Union | null = null
    for (const dir of new Set(dirs)) {
      const parsed = await access.readIn(dir)
      if (parsed === null) continue
      all ??= { targets: new Set(), incomplete: false }
      all.incomplete ||= parsed.incomplete === true
      for (const target of parsed.targets) all.targets.add(target)
    }
    return all
  }
  const patternIn = async (dirs: readonly string[], name: string): Promise<boolean> => {
    for (const dir of new Set(dirs)) {
      const parsed = await access.readIn(dir)
      if (parsed !== null && (await builtByRule(access, parsed, dir, name, work))) return true
    }
    return false
  }
  const named = [...extractChangedDirectories(content), ...refs.flatMap((ref) => ref.dirs)]
  const wide = await union([...ancestors, ...directoryCandidates(named, fileDir)])
  const byRef = new Map<string, ReadonlySet<string> | null>()
  // `cd ui && make lint && cd api && make lint` runs the same command in two
  // directories, so each invocation is looked up by where it is.
  const key = (ref: MakeReference): string => `${ref.line}\0${ref.column}`
  for (const ref of refs) {
    const goal = makeTargetName(ref.script)
    const runsIn =
      ref.dirs.length > 0
        ? directoryCandidates(ref.dirs, fileDir)
        : ref.sessionDir
          ? directoryCandidates([ref.sessionDir], fileDir)
          : null
    if (ref.makefile !== undefined) {
      byRef.set(key(ref), await chosenMakefileTargets(ref, ref.makefile, runsIn ?? [own, '']))
      continue
    }
    let scope: Union | null
    let patternDirs: readonly string[] = [own]
    if (runsIn !== null) {
      const there = await union(runsIn)
      scope = there ?? wide
      if (there !== null) patternDirs = runsIn
    } else if (ref.sessionDir === '') {
      scope = await union(ancestors)
    } else {
      scope = wide
    }
    const built =
      scope !== null &&
      !scope.targets.has(goal) &&
      (scope.incomplete || (await patternIn(patternDirs, goal)))
    byRef.set(key(ref), built ? new Set([goal]) : (scope?.targets ?? null))
  }
  return (ref) => byRef.get(key(ref)) ?? null

  async function chosenMakefileTargets(
    ref: MakeReference,
    makefile: string,
    bases: readonly string[],
  ): Promise<ReadonlySet<string> | null> {
    const goal = makeTargetName(ref.script)
    let checked = false
    for (const base of new Set(bases)) {
      const rel = path.posix.normalize(path.posix.join(base, makefile))
      if (path.posix.isAbsolute(makefile) || escapesRoot(rel)) continue
      checked = true
      const parsed = await access.readAt(rel, base)
      if (parsed === null) continue
      if (parsed.targets.has(goal) || (await builtByRule(access, parsed, base, goal, work))) {
        return new Set([goal])
      }
      return parsed.targets
    }
    // A Makefile outside the repository cannot be read, and a repository
    // that has no Makefile where the command runs is not checked.
    if (!checked || wide === null) return null
    // A file named after the target may be generated, so the target passes.
    return new Set(ref.makefileAfterTarget ? [goal] : [])
  }
}

/**
 * Where an explicit `cd <dir>` leads, from the file's directory and from the
 * root, without dropping segments: `cd ../ui` keeps its `..`, and a path that
 * leaves the repository is not replaced by a directory inside it.
 */
function changedDirectoryCandidates(dir: string, fileDir: string): string[] {
  const dirs = new Set<string>()
  for (const base of [fileDir === '.' ? '' : fileDir, '']) {
    const resolved = path.posix.normalize(path.posix.join(base, dir))
    if (resolved === '..' || resolved.startsWith('../') || path.posix.isAbsolute(resolved)) continue
    dirs.add(resolved === '.' ? '' : resolved)
  }
  return [...dirs]
}

/**
 * In a repository without a root package.json, commands that a `cd` on the
 * same line moves into a package (`cd ui && npm run test`) checked against
 * that package's scripts. The first directory the name can mean that holds a
 * package.json decides; a command with none is left alone.
 */
async function nestedScriptIssues(
  filePath: string,
  content: string,
  readScripts: (dir: string) => Promise<PackageJsonScripts | null>,
): Promise<{ script: string; issue: ContextIssue }[]> {
  const fileDir = path.posix.dirname(toPosix(filePath))
  const issues: { script: string; issue: ContextIssue }[] = []
  for (const cmd of extractCommands(content)) {
    if (cmd.dir === undefined) continue
    for (const dir of changedDirectoryCandidates(cmd.dir, fileDir)) {
      const scripts = await readScripts(dir)
      if (scripts === null) continue
      if (!Object.hasOwn(scripts, cmd.script)) {
        const packageJson = path.posix.join(dir, 'package.json')
        issues.push({
          script: cmd.script,
          issue: missingScriptIssue(filePath, content, cmd, packageJson),
        })
      }
      break
    }
  }
  return issues
}

type DeclaredHook = { event: string; command: string; declaredIn: string; pluginRoot?: string }

// Plugin files that declare hooks are looked for this deep, and at most this many are read.
const MAX_PLUGIN_HOOK_DEPTH = 8
const MAX_PLUGIN_HOOK_FILES = 200

/**
 * A plugin's `hooks/hooks.json` and the SKILL.md files of plugin skills,
 * anywhere in the repository, and a finding for each cap that left some of
 * them unread. Symlinked directories are not entered, and
 * `.claude/hooks/hooks.json`, which Claude Code does not read, is left out.
 */
async function findPluginHookFiles(
  repoPath: string,
  extraIgnore: string[],
): Promise<{ files: string[]; capped: ContextIssue[] }> {
  // The whole tree is listed, as instruction files are, so files past the
  // depth cap are known and reported instead of silently missing.
  const found = await glob(['**/hooks/hooks.json', '**/skills/*/SKILL.md'], {
    cwd: repoPath,
    ignore: [...IGNORE_DIRS, ...extraIgnore],
    dot: true,
    onlyFiles: true,
    followSymbolicLinks: true,
    fs: reportSymlinksWithoutFollowing,
    expandDirectories: false,
  })
  const all = found
    .map(toPosix)
    .filter((rel) => rel !== '.claude/hooks/hooks.json')
    .sort()
  const shallow = all.filter((rel) => rel.split('/').length - 1 <= MAX_PLUGIN_HOOK_DEPTH)
  const files = shallow.slice(0, MAX_PLUGIN_HOOK_FILES)
  const capped: ContextIssue[] = []
  const tooDeep = all.find((rel) => rel.split('/').length - 1 > MAX_PLUGIN_HOOK_DEPTH)
  if (tooDeep !== undefined) {
    capped.push(
      pluginCapIssue(
        tooDeep,
        `${all.length - shallow.length} plugin hook file(s) more than ${MAX_PLUGIN_HOOK_DEPTH} directories deep were not audited`,
      ),
    )
  }
  if (shallow.length > files.length) {
    capped.push(
      pluginCapIssue(
        shallow[files.length],
        `More than ${MAX_PLUGIN_HOOK_FILES} plugin hook files; the hooks of the other ${shallow.length - files.length} were not audited`,
      ),
    )
  }
  return { files, capped }
}

function pluginCapIssue(file: string, message: string): ContextIssue {
  return {
    id: `agent-config-plugin-hook-cap-${file}`,
    severity: 'medium',
    category: 'agent-config',
    file,
    message,
    recommendation:
      'Review the hooks of the files that were not audited by hand, or audit their plugin directories on their own.',
  }
}

/**
 * The plugin directory of a skill found as `<plugin>/skills/<name>/SKILL.md`:
 * `<plugin>`, or `.` at the repository root. Read from path segments, so a
 * skill named `dev-skills` does not end the plugin path early.
 */
export function pluginRootOfSkill(rel: string): string {
  const segments = rel.split('/')
  return segments.slice(0, Math.max(0, segments.length - 3)).join('/') || '.'
}

// Guidance a file delegates to is read up to this many characters in total,
// which keeps the joined text far below the engine's string length limit.
const MAX_STRUCTURAL_CHARS = 4 * 1024 * 1024

function joinWithinBudget(contents: string[]): string {
  const parts: string[] = []
  let size = 0
  for (const content of contents) {
    if (size + content.length > MAX_STRUCTURAL_CHARS) continue
    parts.push(content)
    size += content.length + 1
  }
  return parts.join('\n')
}

function toPosix(p: string): string {
  return p.replace(/\\/g, '/')
}

export async function auditRepo(repoPath: string, opts: AuditOptions = {}): Promise<AuditResult> {
  return auditRepoWithin({ makefileText: MAX_MAKEFILE_TEXT }, repoPath, opts)
}

/** `auditRepo` with other limits, for tests; not part of the package's API. */
export async function auditRepoWithin(
  limits: AuditLimits,
  repoPath: string,
  opts: AuditOptions = {},
): Promise<AuditResult> {
  const absoluteRepo = path.resolve(repoPath)
  const disabled = new Set(opts.disabledChecks ?? [])
  const allowedScripts = new Set(opts.allowedMissingScripts ?? [])
  const allowedPaths = opts.allowedMissingPaths ?? []
  // The schema already rejects unsafe patterns; this covers callers of the
  // library API.
  assertSafeAllowedPaths(allowedPaths)

  const contextFiles = await detectContextFiles(absoluteRepo, opts.ignoreFiles ?? [])
  const packageScripts = await readPackageScripts(absoluteRepo)
  const paths = createPathIndex(absoluteRepo)
  const readIndexed = createRepoReader(absoluteRepo, paths)
  const packageManagers =
    packageScripts === null ? null : await createPackageManagerLookup(absoluteRepo)
  const nestedScriptsCache = new Map<string, Promise<PackageJsonScripts | null>>()
  const readNestedScripts = (dir: string): Promise<PackageJsonScripts | null> => {
    let scripts = nestedScriptsCache.get(dir)
    if (!scripts) {
      scripts =
        dir === ''
          ? Promise.resolve(null)
          : readPackageScripts(absoluteRepo, path.posix.join(dir, 'package.json'))
      nestedScriptsCache.set(dir, scripts)
    }
    return scripts
  }

  const issues: ContextIssue[] = []

  if (contextFiles.length === 0) {
    issues.push({
      id: 'presence-no-files',
      severity: 'high',
      category: 'presence',
      file: absoluteRepo,
      message: 'No agent context files found',
      recommendation:
        'Add AGENTS.md or a tool-specific instruction file before relying on coding agents.',
    })
  }

  const fileContents: LoadedFile[] = []
  // Every credential found in an audited file, so that a finding about
  // another file that quotes it in full masks it too.
  const knownCredentials = new Set<string>()

  for (const ctxFile of contextFiles) {
    if (ctxFile.skipped) {
      issues.push(...checkSkippedFile(ctxFile))
      continue
    }
    const content = await readTextFile(path.resolve(absoluteRepo, ctxFile.path))
    fileContents.push({ path: ctxFile.path, kind: ctxFile.kind, content })
    for (const credential of credentialValuesIn(content)) knownCredentials.add(credential)
  }

  const aliases = await findAliases(absoluteRepo, contextFiles, fileContents)

  const referenceContext: ReferenceContext = {
    gitignoreFor: createGitignoreLookup(readIndexed),
    paths,
    existsInside: createExistenceCheck(absoluteRepo, paths),
    nameExists: createNameLookup(absoluteRepo, paths),
    dependenciesOf: createDependencyLookup(readIndexed),
    allowedMissing: createPathMatcher(allowedPaths),
  }

  const makefiles = createMakefileAccess(
    readIndexed,
    paths,
    (rel) => referenceContext.existsInside(path.resolve(absoluteRepo, rel)),
    limits.makefileText,
  )

  // Structural checks see a file together with everything it delegates to
  // ("Follow AGENTS.md", `@docs/guide.md`), so a pointer file is not told to
  // copy guidance it already inherits.
  const { imported, imports } = await loadImportedFiles(fileContents, (rel) =>
    readRepoFile(absoluteRepo, rel),
  )
  const instructionFiles = [...fileContents, ...imported]
  const contentByPath = new Map(instructionFiles.map((f) => [f.path, f.content]))
  const delegation = buildDelegationGraph(instructionFiles, imports)

  const runStructuralChecks = (filePath: string, text: string): ContextIssue[] => [
    ...(disabled.has('safety-boundaries') ? [] : checkSafetyBoundaries(filePath, text)),
    ...(disabled.has('validation-commands') ? [] : checkValidationCommands(filePath, text)),
    ...(disabled.has('final-reporting') ? [] : checkFinalReporting(filePath, text)),
  ]

  // Files with the same closure (every file in a rules directory) share one
  // closure object and one evaluation, so the work grows with the number of
  // distinct closures, not with the number of files times their combined size.
  const gapsByClosure = new Map<ReadonlySet<string>, Set<string>>()
  const structuralFindings = new Map<string, ContextIssue[]>()
  for (const { path: filePath } of fileContents) {
    if (!isPrimaryInstructionFile(filePath)) continue
    const closure = delegation.closure(filePath)
    let gaps = gapsByClosure.get(closure)
    if (!gaps) {
      const text = joinWithinBudget([...closure].map((p) => contentByPath.get(p) ?? ''))
      gaps = new Set(runStructuralChecks(filePath, text).map((issue) => issue.category))
      gapsByClosure.set(closure, gaps)
    }
    // Each structural check reports at most one file-level issue whose fields
    // do not depend on the text, so empty text yields the issue for each gap.
    const missing = gaps
    structuralFindings.set(
      filePath,
      runStructuralChecks(filePath, '').filter((issue) => missing.has(issue.category)),
    )
  }

  // A file that delegates to a primary file with the same gap leaves the
  // finding to that file, the single source of truth, unless the target
  // delegates back (a cycle), where every file in it keeps its finding.
  const reportedByTarget = (filePath: string, category: string): boolean =>
    delegation
      .targets(filePath)
      .some(
        (target) =>
          (structuralFindings.get(target) ?? []).some((i) => i.category === category) &&
          !delegation.closure(target).has(filePath),
      )

  const issuesByFile = new Map<string, ContextIssue[]>()
  for (const { path: filePath, content } of fileContents) {
    const fileIssues: ContextIssue[] = []

    if (!disabled.has('hidden-characters')) {
      fileIssues.push(...checkHiddenCharacters(filePath, content))
    }

    if (!disabled.has('secrets')) {
      fileIssues.push(...checkSecrets(filePath, content))
    }

    if (!disabled.has('frontmatter')) {
      fileIssues.push(...checkFrontmatter(filePath, content))
    }

    if (!disabled.has('agent-config')) {
      fileIssues.push(...checkClaudeArtifact(filePath, content))
    }

    if (!disabled.has('placeholder-content')) {
      fileIssues.push(...checkPlaceholderContent(filePath, content))
    }

    if (!disabled.has('broken-references')) {
      const { missing, existing } = await findMissingReferences(
        absoluteRepo,
        filePath,
        content,
        referenceContext,
      )
      fileIssues.push(...checkBrokenReferences(filePath, content, missing, existing))
    }

    if (!disabled.has('risky-language')) {
      fileIssues.push(...checkRiskyLanguage(filePath, content))
    }

    if (!disabled.has('command-alignment')) {
      if (packageScripts !== null) {
        const cmdIssues = checkCommandAlignment(filePath, content, packageScripts).filter((i) => {
          const scriptMatch = i.message.match(/missing package script: "(.+)"/)
          return !scriptMatch || !allowedScripts.has(scriptMatch[1])
        })
        fileIssues.push(...cmdIssues)
        const expected = (await packageManagers?.expectedFor(filePath)) ?? null
        fileIssues.push(...checkPackageManagerAlignment(filePath, content, expected))
      } else {
        // A repository with only nested packages runs its commands in them,
        // when the file sits in one or changes into or names one.
        const packageDirs = [
          ...ancestorDirs(filePath).filter((dir) => dir !== ''),
          ...directoryCandidates(
            extractNamedDirectories(content),
            path.posix.dirname(toPosix(filePath)),
          ).filter((dir) => dir !== ''),
        ]
        let inPackage = false
        for (const dir of packageDirs) {
          if (
            await referenceContext.existsInside(path.resolve(absoluteRepo, dir, 'package.json'))
          ) {
            inPackage = true
            break
          }
        }
        if (!inPackage) {
          fileIssues.push(...checkCommandsWithoutPackageJson(filePath, content))
        }
        fileIssues.push(
          ...(await nestedScriptIssues(filePath, content, readNestedScripts))
            .filter((issue) => !allowedScripts.has(issue.script))
            .map((issue) => issue.issue),
        )
      }
      fileIssues.push(
        ...checkMakeTargets(filePath, content, await makeTargetsFor(filePath, content, makefiles)),
      )
    }

    if (isPrimaryInstructionFile(filePath)) {
      if (!disabled.has('file-size')) {
        fileIssues.push(
          ...checkFileSize(filePath, content, opts.maxFileBytes ?? DEFAULT_MAX_FILE_BYTES),
        )
      }
      fileIssues.push(
        ...(structuralFindings.get(filePath) ?? []).filter(
          (issue) => !reportedByTarget(filePath, issue.category),
        ),
      )
    }

    issuesByFile.set(filePath, filterSuppressedIssues(filePath, content, fileIssues))
  }

  for (const { path: filePath } of fileContents) {
    const fileIssues = issuesByFile.get(filePath) ?? []
    const primary = aliases.get(filePath)
    if (primary === undefined) {
      issues.push(...fileIssues)
      continue
    }
    const shared = new Set((issuesByFile.get(primary) ?? []).map(aliasKey))
    issues.push(...fileIssues.filter((issue) => !shared.has(aliasKey(issue))))
  }

  // Agent configuration (permissions, MCP servers) lives in JSON files that
  // are not instruction text, so it is read separately from context files.
  if (!disabled.has('agent-config')) {
    const auditedScripts = new Set<string>()
    for (const rel of AGENT_CONFIG_FILES) {
      const content = await readRepoFile(absoluteRepo, rel)
      if (content === '') continue
      const config = auditAgentConfig(rel, content)
      issues.push(...config.issues)
      for (const credential of config.credentials) knownCredentials.add(credential)
      if (rel !== '.claude/settings.json') continue
      for (const script of claudeSettingsScripts(content)) {
        auditedScripts.add(script)
        const scriptContent = await readRepoFile(absoluteRepo, script)
        if (scriptContent !== '') {
          issues.push(...checkClaudeScript(script, scriptContent))
        }
      }
    }

    // Hooks declared in subagent, skill and command frontmatter (reported
    // with the file) and in plugins run too, and so do the scripts they name.
    const declared: DeclaredHook[] = []
    for (const { path: filePath, content } of fileContents) {
      if (!declaresFrontmatterHooks(toPosix(filePath))) continue
      for (const hook of frontmatterHooks(content).slice(0, MAX_FRONTMATTER_HOOKS)) {
        declared.push({ ...hook, declaredIn: filePath })
      }
    }
    const contextPaths = new Set(fileContents.map((f) => toPosix(f.path)))
    const pluginHookFiles = await findPluginHookFiles(absoluteRepo, opts.ignoreFiles ?? [])
    issues.push(...pluginHookFiles.capped)
    for (const rel of pluginHookFiles.files) {
      // Hooks the loop above already took from an instruction file are not
      // read again; any other plugin skill, instruction file or not, is.
      if (contextPaths.has(rel) && declaresFrontmatterHooks(rel)) continue
      const content = await readRepoFile(absoluteRepo, rel)
      if (content === '') continue
      if (rel.endsWith('SKILL.md')) {
        issues.push(...filterSuppressedIssues(rel, content, checkFrontmatterHooks(rel, content)))
        const pluginRoot = pluginRootOfSkill(rel)
        for (const hook of frontmatterHooks(content).slice(0, MAX_FRONTMATTER_HOOKS)) {
          declared.push({ ...hook, declaredIn: rel, pluginRoot })
        }
      } else {
        issues.push(...checkPluginHooks(rel, content))
        const pluginRoot = path.posix.dirname(path.posix.dirname(rel))
        for (const hook of pluginHookCommands(content) ?? []) {
          declared.push({ ...hook, declaredIn: rel, pluginRoot })
        }
      }
    }
    for (const hook of declared) {
      for (const script of scriptsRunBy([hook.command], hook.pluginRoot)) {
        if (auditedScripts.has(script)) continue
        auditedScripts.add(script)
        const scriptContent = await readRepoFile(absoluteRepo, script)
        if (scriptContent !== '') {
          issues.push(
            ...checkClaudeScript(
              script,
              scriptContent,
              `a ${hook.event} hook in ${toPosix(hook.declaredIn)}`,
            ),
          )
        }
      }
    }
  }

  // Cross-file contradiction check runs after all files are collected
  if (!disabled.has('contradictions')) {
    const contradictionIssues = checkContradictions(fileContents)
    const fileSuppressionRules = new Map(
      fileContents.map((fc) => [fc.path, parseSuppressions(fc.content)]),
    )

    for (const issue of contradictionIssues) {
      const involvedFiles =
        issue.files && issue.files.length > 0
          ? issue.files
          : issue.file !== 'multiple'
            ? [issue.file]
            : []

      if (involvedFiles.length === 0) {
        issues.push(issue)
        continue
      }

      const allSuppressed = involvedFiles.every((f) => {
        const rules = fileSuppressionRules.get(f) ?? []
        return rules.some(
          (r) =>
            r.kind === 'file' &&
            r.category === issue.category &&
            KNOWN_SUPPRESSION_CATEGORIES.has(r.category),
        )
      })

      if (!allSuppressed) issues.push(issue)
    }
  }

  const high = issues.filter((i) => i.severity === 'high').length
  const medium = issues.filter((i) => i.severity === 'medium').length
  const low = issues.filter((i) => i.severity === 'low').length

  const masksFor = createMaskLookup([...knownCredentials])
  const redact = (text: string): string =>
    text
      .split('\n')
      .map((line) => maskLine(line, masksFor(line)))
      .join('\n')
  for (const issue of issues) {
    // Checks mask what they quote; this catches any text quoted some other way,
    // and a credential found in one file and quoted in a finding about another.
    // Ids embed quoted paths and script names, and are printed in JSON reports.
    issue.id = redact(issue.id)
    issue.message = redact(issue.message)
    issue.recommendation = redact(issue.recommendation)
    if (issue.evidence !== undefined) issue.evidence = redact(issue.evidence)
  }
  makeIdsUnique(issues)
  const fingerprints = computeFingerprints(issues)
  issues.forEach((issue, index) => {
    issue.fingerprint = fingerprints[index]
  })

  return {
    repoPath: absoluteRepo,
    files: contextFiles,
    summary: {
      fileCount: contextFiles.length,
      issueCount: issues.length,
      high,
      medium,
      low,
    },
    score: computeScore(issues),
    issues,
    fingerprintVersion: FINGERPRINT_VERSION,
  }
}
