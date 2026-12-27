# Module API

This document describes the public contracts for each module in `src/`. Import paths use the `.js` extension as required by Node.js ESM.

---

## Library use

Add the package as a dependency (`npm install @alipajand/agent-context-doctor@1.4.0`, see [INSTALL.md](INSTALL.md)), then:

```ts
import { auditRepo } from '@alipajand/agent-context-doctor'

const result = await auditRepo('/path/to/repo', { disabledChecks: ['file-size'] })
console.log(result.score.total, result.issues.length)
```

---

## Package entry point (`src/index.ts`)

`import … from '@alipajand/agent-context-doctor'` exposes `auditRepo`, `detectContextFiles`, `isPrimaryInstructionFile`, `loadConfig`, `toJsonReport`, `toMarkdownReport`, `toSarifReport`, `toGithubAnnotations`, `loadBaseline`, `applyBaseline`, `fingerprintIssue`, `BaselineError`, `BaselineFingerprints`, `FINGERPRINT_VERSION`, `CHECKS`, `VERSION`, and the types below.

---

## `src/types.ts`

Core shared types. Import from `'./types.js'`.

### `Severity`

```ts
type Severity = 'low' | 'medium' | 'high'
```

### `ContextIssue`

Represents a single problem found in a context file.

```ts
type ContextIssue = {
  id: string           // Unique within a result, e.g. "risky-high-AGENTS.md-12-skip tests"; a repeat gets "-2", "-3"
  severity: Severity
  category: string     // Check category, e.g. "risky-language"
  file: string         // Relative path to the file containing the issue
  message: string      // Human-readable description
  recommendation: string
  line?: number        // 1-based line number (when available)
  endLine?: number
  evidence?: string    // Snippet of offending content
  files?: string[]     // For cross-file issues (contradictions)
  fingerprint?: string // Stable identity (category, file, message, evidence); ignores line numbers.
                       // Credential findings that read alike in one file are numbered in line order.
  inBaseline?: boolean // Set when --baseline already lists this issue
}
```

### `ContextFile`

A detected agent context file.

```ts
type ContextFileKind =
  | 'agents' | 'claude' | 'cursor' | 'copilot' | 'codex' | 'gemini'
  | 'windsurf' | 'cline' | 'roo' | 'kiro' | 'junie' | 'augment' | 'continue' | 'goose'
  | 'prompt' | 'unknown'

type ContextFileSkipReason = 'outside-repo' | 'not-a-file' | 'too-large'

type ContextFile = {
  path: string           // Relative path from repoRoot, always /-separated
  kind: ContextFileKind
  bytes: number          // 0 when the file was not inspected
  skipped?: ContextFileSkipReason // Set when the file was detected but not read
  aliasOf?: string       // Set when this file is a symlink to, or a byte-identical copy of,
                         // another context file in the same directory (that file's path).
                         // Findings it shares with that file are reported only on that file.
}
```

### `AuditResult`

Top-level output of `auditRepo`.

```ts
type AuditScore = {
  total: number        // 0–100
  max: 100
  grade: ScoreGrade    // 'excellent' | 'good' | 'needs-work' | 'risky'
}

type AuditResult = {
  repoPath: string
  files: ContextFile[]
  summary: {
    fileCount: number
    issueCount: number
    high: number
    medium: number
    low: number
  }
  score: AuditScore
  issues: ContextIssue[]
  fingerprintVersion?: number // 2; absent in reports written by 1.2.2 and earlier
  baseline?: { path: string; known: number; new: number } // Set by applyBaseline
}
```

`loadBaseline(file)` returns a `Set` of fingerprints (a `BaselineFingerprints`) that also counts how many entries share each one (`add` records one more entry; `delete` and `clear` drop entries, so `counts` always matches membership) and how many credential entries of a pre-version-2 report it ignored (`legacyCredentialEntries`). `applyBaseline(result, fingerprints, path)` marks at most one issue per baseline entry; given a plain `Set`, each fingerprint counts once. `fingerprintIssue(issue, occurrence?)` computes one fingerprint; `occurrence` only applies to credential findings.

---

## `src/audit/auditRepo.ts`

### `auditRepo(repoPath, opts?)`

Runs all checks on the given repository and returns a full `AuditResult`.

```ts
type AuditOptions = {
  ignoreFiles?: string[]          // Glob patterns to exclude
  disabledChecks?: string[]       // Check IDs to skip
  allowedMissingScripts?: string[] // Scripts allowed to be absent from package.json
  allowedMissingPaths?: string[]  // Glob patterns of paths broken-references expects to be absent
}

async function auditRepo(repoPath: string, opts?: AuditOptions): Promise<AuditResult>
```

---

## `src/audit/detectContextFiles.ts`

### `detectContextFiles(repoPath, ignoreFiles?)`

Discovers and classifies all agent context files under `repoPath`.

```ts
async function detectContextFiles(repoPath: string, ignoreFiles?: string[]): Promise<ContextFile[]>
```

### `isPrimaryInstructionFile(relativePath)`

Returns `true` for files that should be checked by structural checks (`safety-boundaries`, `validation-commands`, `final-reporting`). `relativePath` is relative to the repository root: root `AGENTS.md`/`CLAUDE.md`/`GEMINI.md` are primary, nested copies are not.

```ts
function isPrimaryInstructionFile(relativePath: string): boolean
```

---

## `src/audit/score.ts`

### `computeScore(issues)`

Applies severity deductions to compute the final 0–100 score.

```ts
function computeScore(issues: ContextIssue[]): AuditScore
```

Deductions: `high` −20 · `medium` −8 · `low` −3. The `medium` and `low` deductions of one category together are capped at 30 points (`CATEGORY_DEDUCTION_CAP`); `high` deductions are never capped. Score floored at 0. When the issues include `presence-no-files`, the score is 0 (`risky`).

---

## `src/audit/suppressions.ts`

### `parseSuppressions(content)`

Reads `<!-- acd-disable <category> -->` comments from file content.

```ts
type SuppressionRule = { kind: 'file'; category: string }

function parseSuppressions(content: string): SuppressionRule[]
```

### `filterSuppressedIssues(filePath, content, issues)`

Removes issues that are suppressed by inline comments in the file.

```ts
function filterSuppressedIssues(
  filePath: string,
  content: string,
  issues: ContextIssue[],
): ContextIssue[]
```

### `KNOWN_SUPPRESSION_CATEGORIES`

```ts
const KNOWN_SUPPRESSION_CATEGORIES: Set<string>
// Contains: 'placeholder-content', 'risky-language', 'command-alignment',
//           'safety-boundaries', 'validation-commands', 'final-reporting', 'contradictions',
//           'hidden-characters', 'secrets', 'broken-references', 'file-size', 'frontmatter',
//           'agent-config'
```

---

## `src/audit/checks/*`

Each check is a pure function that returns `ContextIssue[]`. An empty array means no issues.

| Export | Signature |
| --- | --- |
| `checkPlaceholderContent` | `(filePath, content) => ContextIssue[]` |
| `checkRiskyLanguage` | `(filePath, content) => ContextIssue[]` |
| `checkCommandAlignment` | `(filePath, content, packageScripts) => ContextIssue[]` |
| `checkCommandsWithoutPackageJson` | `(filePath, content) => ContextIssue[]` |
| `checkSafetyBoundaries` | `(filePath, content) => ContextIssue[]` |
| `checkValidationCommands` | `(filePath, content) => ContextIssue[]` |
| `checkFinalReporting` | `(filePath, content) => ContextIssue[]` |
| `checkContradictions` | `(fileContents: Array<{path, content}>) => ContextIssue[]` |
| `checkAgentConfig` | `(filePath, content) => ContextIssue[]` — JSON/JSONC agent settings and MCP configs |
| `claudeSettingsScripts` | `(content) => string[]` — repo-relative scripts that `.claude/settings.json` hooks and status line run |
| `checkClaudeArtifact` | `(filePath, content) => ContextIssue[]` — Claude commands, skills, subagents, and `CLAUDE.md` imports |
| `checkClaudeScript` | `(filePath, content, runBy?) => ContextIssue[]` — a hook or status line script, line by line; `runBy` names what runs it in the message (default `Claude Code settings`) |
| `checkFrontmatterHooks` | `(filePath, content) => ContextIssue[]` — risky `hooks:` commands in subagent, skill or command frontmatter |
| `checkPluginHooks` | `(filePath, content) => ContextIssue[]` — risky commands in a plugin's `hooks/hooks.json` |
| `findShellRisks` | `(command) => Array<{severity, label}>` — shared shell-command risk patterns, one entry per kind |

---

## `src/config/loadConfig.ts`

### `loadConfig(searchDir)`

Reads and validates `.acdrc` in `searchDir`. Returns `null` if no config file exists. Throws on malformed JSON or schema errors.

```ts
async function loadConfig(searchDir: string): Promise<AcdRc | null>
```

---

## `src/report/*`

### `printTerminalReport(result)`

Prints a colored terminal summary to stdout.

```ts
function printTerminalReport(result: AuditResult): void
```

### `toJsonReport(result)`

Serializes `AuditResult` to a JSON string.

```ts
function toJsonReport(result: AuditResult): string
```

### `toMarkdownReport(result)`

Renders `AuditResult` as a Markdown string.

```ts
function toMarkdownReport(result: AuditResult): string
```

---

## `src/fs/*`

### `findContextFiles(repoPath, ignoreFiles?)`

Globs for all known context file patterns under `repoPath`. Symlinked directories are not traversed; symlinked files are returned so callers can check where they point. Throws when an `ignoreFiles` pattern nests braces more than 10 levels deep or expands to more than 1,000 patterns (see `src/config/ignorePatterns.ts`).

```ts
async function findContextFiles(repoPath: string, ignoreFiles?: string[]): Promise<string[]>
```

### `readTextFile(absolutePath, maxBytes?)`

Reads a regular UTF-8 file. Returns an empty string on error, for non-regular files (FIFOs, devices, directories), and for files larger than `maxBytes` (default `MAX_TEXT_FILE_BYTES`, 1 MiB).

```ts
const MAX_TEXT_FILE_BYTES: number
async function readTextFile(absolutePath: string, maxBytes?: number): Promise<string>
```

### `getFileBytes(absolutePath)`

Returns file size in bytes.

```ts
async function getFileBytes(absolutePath: string): Promise<number>
```

### `readPackageScripts(repoPath)`

Reads `package.json` and returns its string-valued `scripts` entries. Returns `null` if no readable `package.json` is found, and `{}` when `scripts` is missing or not an object.

```ts
type PackageJsonScripts = Record<string, string>
async function readPackageScripts(repoPath: string): Promise<PackageJsonScripts | null>
```

### `resolveOutputPath(repoPath, outputPath, opts?)`

Resolves `outputPath` against `repoPath` and throws `OutputPathError` unless the result stays inside the repository, both lexically and after resolving symlinks in the part of the path that already exists. `opts.allowOutside` skips the containment check.

```ts
class OutputPathError extends Error {}
function resolveOutputPath(
  repoPath: string,
  outputPath: string,
  opts?: { allowOutside?: boolean },
): string
```

### `writeReport(outputPath, content, repoPath, opts?)`

Resolves the path with `resolveOutputPath`, creates parent directories, and writes the report. Refuses to write through a symbolic link at the final path component. Returns the absolute path written.

```ts
async function writeReport(
  outputPath: string,
  content: string,
  repoPath: string,
  opts?: { allowOutside?: boolean },
): Promise<string>
```

---

## `src/init/initRepo.ts`

### `initRepo(repoPath, opts?)`

Creates a starter `AGENTS.md` in the repository. Safe by default — skips if file exists unless `opts.force` is set, and never writes through an `AGENTS.md` symlink (returns `symlink`).

```ts
type InitResult = { status: 'created' | 'overwritten' | 'already-exists' | 'symlink'; path: string }

async function initRepo(repoPath: string, opts?: { force?: boolean }): Promise<InitResult>
```
