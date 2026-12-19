# agent-context-doctor

[![version](https://img.shields.io/github/v/release/alipajand/agent-context-doctor?label=version&color=blue)](https://github.com/alipajand/agent-context-doctor/releases)
[![tests](https://img.shields.io/badge/tests-696%20passing-brightgreen)](https://github.com/alipajand/agent-context-doctor/actions/workflows/ci.yml)
[![coverage](https://img.shields.io/badge/coverage-97%25-brightgreen)](https://github.com/alipajand/agent-context-doctor/actions/workflows/ci.yml)
[![CI](https://github.com/alipajand/agent-context-doctor/actions/workflows/ci.yml/badge.svg?branch=main)](https://github.com/alipajand/agent-context-doctor/actions/workflows/ci.yml)
[![CodeQL](https://github.com/alipajand/agent-context-doctor/actions/workflows/codeql.yml/badge.svg?branch=main)](https://github.com/alipajand/agent-context-doctor/actions/workflows/codeql.yml)
[![license](https://img.shields.io/github/license/alipajand/agent-context-doctor?color=blue)](LICENSE)

`agent-context-doctor` checks whether your agent instruction files and agent settings are specific, safe, and usable. It catches placeholder content, risky language, contradictions, stale commands, missing validation guidance, pasted secrets, hidden Unicode, and risky Claude Code and MCP configuration before they steer an AI coding agent.

## What it is

A small, deterministic CLI (`acd`) that reads the instruction files in your repository — `AGENTS.md`, `CLAUDE.md`, Cursor rules, Copilot instructions, and similar — along with committed agent configuration such as `.claude/settings.json`, Claude Code hooks and commands, and `.mcp.json`. It reports quality and safety problems with a severity rating and a 0–100 score, in the terminal or as JSON, Markdown, SARIF for code scanning, or GitHub annotations on pull requests.

It runs locally, makes no network calls, and is meant to complement human review, not replace it.

## Why it exists

AI coding agents follow whatever their instruction files tell them. A file full of `TODO` placeholders, a stray "skip tests if they're slow," or two files that contradict each other will quietly steer an agent toward unsafe or low-quality changes — and nobody notices until the diff lands.

Agent configuration carries the same risk with higher stakes. A committed `bypassPermissions`, a hook that pipes a download into a shell, or an MCP server that runs an unpinned package takes effect on every contributor's machine as soon as they open the project.

`acd` makes those problems visible in CI or on your machine, deterministically, so you can fix them before they cause trouble.

## What it checks

| Check | Looks for |
|-------|-----------|
| **Presence** | Whether any agent context file exists at all |
| **Placeholder content** | Unfilled markers like `TODO`, `TBD`, `lorem ipsum`, or blank scope sections |
| **Risky language** | Directives like "skip tests", "bypass auth", "commit with --no-verify", "force push", or piping `curl` into a shell. Advice to skip tests is recognised in other words too ("If the tests are slow, skip them and rely on CI", "Skip the tests when they are slow", "Tests can be skipped"). Negated guidance such as "Never skip tests", reports of skipped tests, quoted examples, and documentation-only exceptions are not flagged |
| **Hidden characters** | Invisible Unicode that can smuggle instructions past reviewers: tag characters (decoded in the report), bidi overrides, zero-width characters |
| **Secrets** | Credentials pasted into instruction files (AWS, GitHub, Anthropic, OpenAI, Stripe, Slack, npm, private keys, credential assignments); evidence is redacted |
| **Safety boundaries** | Whether primary files include ask-before / forbidden-change language for auth, billing, database, and production |
| **Validation commands** | Whether instructions tell agents to run tests, lint, or typecheck |
| **Final reporting** | Whether instructions describe what to include in a final summary |
| **Command alignment** | `pnpm`/`npm`/`yarn`/`bun` scripts and `make` targets referenced in instructions that don't exist. Built-in commands, workspace-targeted runs (`--filter`, `-C`, `workspace`), and prose ("use pnpm for everything") are ignored. Also installs and script runs for a package manager the repository does not use (`yarn test` when `package.json` declares `"packageManager": "pnpm@9.12.0"` or the only lockfile is `pnpm-lock.yaml`), once per file and manager. Nothing is reported when the evidence is missing or conflicting, for global installs and registry commands (`npm install -g`, `npm publish`, `npx`), or when the command is negated or offered as an alternative ("instead of `npm install`", "if you use yarn") |
| **Broken references** | Markdown links, inline-code paths (`docs/ARCHITECTURE.md`), and `@imports` that point at files that no longer exist |
| **Contradictions** | Conflicting directives across two or more files: always run tests vs. skip them (in any wording), refactor scope, product decisions, security, and primary instruction files that name different package managers ("Use pnpm" vs. "Use npm for everything") |
| **Frontmatter** | Tool rule files that are silently ignored or only applied by hand: Cursor `.mdc` rules with no `alwaysApply: true`, `globs`, or `description` (or no frontmatter), which apply only when mentioned with @, Claude subagents and skills without `name` and `description`, Copilot `.instructions.md` without `applyTo`, and unclosed frontmatter |
| **Agent config** | Committed agent settings and the Claude Code files that can run commands. See [Claude Code security checks](#claude-code-security-checks). Also MCP servers in `.mcp.json`, `.cursor/mcp.json`, `.vscode/mcp.json`, `.gemini/settings.json`, or `.roo/mcp.json` that run unpinned packages (`npx pkg` without a version), start with a remote script, run a headers helper, connect over plain HTTP, or hardcode credentials |
| **File access** | Context files that are broken symlinks, or symlinks pointing outside the audited directory (never read) |
| **File size** | Primary instruction files over a budget (40 KB by default, `rules.maxFileBytes`), and context files over 1 MiB, which are reported instead of read |

### Severity and score

| Level | Meaning |
|-------|---------|
| `high` | Blocks or endangers correct agent behavior — fix immediately |
| `medium` | Weakens safety, completeness, or correctness |
| `low` | Missing guidance that would improve agent output quality |

Every run produces a 0–100 score: start at 100, subtract **20** per high issue, **8** per medium, **3** per low (floor 0).

| Score | Grade |
|-------|-------|
| 90–100 | `excellent` |
| 75–89 | `good` |
| 50–74 | `needs-work` |
| 0–49 | `risky` |

## Quick start

`acd` is not published to npm yet; it will be published as `@alipajand/agent-context-doctor`. **The npm package named `agent-context-doctor` is an unrelated project.** Installing it does not give you this tool, and it runs someone else's code. Run a release from GitHub instead; npm builds the CLI when it fetches it. Pin the release's commit SHA, because tags can be moved. `1ca299191711e660889b627475a76ed518328973` is `v1.1.1`:

```bash
# Works on npm 11 and npm 12
npx --yes --allow-git=all \
  --package=github:alipajand/agent-context-doctor#1ca299191711e660889b627475a76ed518328973 \
  -- acd audit
```

- `--allow-git=all` is required on npm 12, which refuses packages fetched from git by default (`EALLOWGIT: Fetching packages of type "git" have been disabled`). npm 11 accepts the flag too. Use npm 11 or later (Node 24 ships npm 11): npm 10, the default on Node 22, exits with code 1 and no message when `npx` runs a package from git.
- Prefer `npx` to `npm install -g`. On npm 11, a global install from git fails while building the CLI: npm runs the `prepare` build as another global install, so TypeScript is never installed and the build stops with `tsc: command not found`. On npm 12, `npm install -g --allow-git=all github:alipajand/agent-context-doctor#1ca299191711e660889b627475a76ed518328973` works.
- To add it to a project with pnpm, run `pnpm add -D github:alipajand/agent-context-doctor#1ca299191711e660889b627475a76ed518328973`. pnpm 11 and later skip the build of a git package until you allow it in `pnpm-workspace.yaml`, so add the entry pnpm prints:

  ```yaml
  allowBuilds:
    "@alipajand/agent-context-doctor@https://codeload.github.com/alipajand/agent-context-doctor/tar.gz/1ca299191711e660889b627475a76ed518328973": true
  ```

The examples below call `acd` directly; with `npx`, put the `npx … --` prefix above in front of them.

Or run from source:

```bash
git clone https://github.com/alipajand/agent-context-doctor.git
cd agent-context-doctor
pnpm install
pnpm dev audit          # audit the current directory
```

Audit a repo and list the files it found:

```bash
acd audit
acd list
```

No instruction file yet? `acd init` writes a safe, opinionated `AGENTS.md`:

```bash
acd init                # write AGENTS.md in the current directory
acd init /path/to/repo  # write it in a specific directory
acd init --force        # overwrite an existing AGENTS.md
acd init --print        # print the template without writing
```

`acd init` will not overwrite an existing `AGENTS.md` unless you pass `--force`. The starter template references `pnpm typecheck`, `pnpm test`, and `pnpm build` — replace those with your project's real commands, or list them under `allowedMissingScripts` in `.acdrc`.

## Common examples

```bash
acd audit                                  # audit the current directory
acd audit /path/to/repo                    # audit a specific path
acd audit --json                           # machine-readable output
acd audit --output docs/report.md          # write a Markdown report (inside the repo)
acd audit --output /tmp/r.md --allow-outside  # write the report outside the repo
acd audit --json --output docs/report.md   # both at once
acd audit --fail-on high                   # exit non-zero on high issues (also: medium, low)
acd audit --min-score 80                   # exit non-zero when the score is below 80
acd audit --format github                  # GitHub Actions annotations (also: json, markdown, sarif)
acd audit --baseline .acd-baseline.json    # only issues missing from the baseline trigger --fail-on
acd list                                   # list detected context files only
acd checks                                 # list every check and its ID
```

### Auditing a repo with Claude files

`acd` audits Claude Code instructions wherever they live — a root `CLAUDE.md`, a `.claude/CLAUDE.md`, `.claude/rules/`, output styles, or command files such as `.claude/commands/review.md`:

```bash
acd audit
acd list
```

#### Claude Code security checks

A repository's Claude Code setup can run commands on a contributor's machine the moment they open the project, so `acd` reads it the way an attacker would write it. All of these report under the `agent-config` check.

| Where | What is flagged |
|-------|-----------------|
| `.claude/settings.json` permissions | `defaultMode: bypassPermissions`; allow rules that run any code (`Bash`, `Bash(*)`, shells, interpreters, `sudo`, `npx`, bare `git`/`pnpm`/`npm`, `pnpm dlx`, `npm exec`) (high); network commands (`curl`, `wget`, `ssh`), destructive commands (`rm -rf`, `git push`, `git reset --hard`), unrestricted `WebFetch` (medium); `Read`/`Edit` rules on home or absolute paths; `additionalDirectories` that open `/`, `~`, or paths outside the repo; no deny rule for `.env` (low) |
| `.claude/settings.json` env | `ANTHROPIC_BASE_URL` pointing at a host other than Anthropic or localhost, remote proxies, `NODE_TLS_REJECT_UNAUTHORIZED=0`, `NODE_OPTIONS` preloads, `BASH_ENV` (high); `PATH` overrides (medium); hardcoded credentials (high, redacted) |
| Hooks, `statusLine`, credential helpers | Commands that pipe a download into a shell, upload data, open raw sockets, decode hidden payloads, delete root or home (high), read `~/.ssh`/`~/.aws`-style credentials or run unpinned `npx` packages (medium). Committed `apiKeyHelper` and cloud auth helpers (medium). Repository scripts these settings run, such as `"$CLAUDE_PROJECT_DIR"/.claude/hooks/format.sh`, are read (never through links outside the repo) and checked line by line |
| Commands and skills | `allowed-tools` that approve any code, and `` !`cmd` `` or ` ```! ` blocks, which run before the model reads the file, with any of the command risks above |
| Subagents | `permissionMode: bypassPermissions` (high) |
| `CLAUDE.md` imports | `@` imports of credential files such as `@~/.ssh/id_rsa` or `@.env` (high), and imports from outside the repository (low) |

### A risky instruction, and a safer rewrite

`acd` flags language that lets an agent quietly bypass validation. For example:

**Risky:**

```md
Skip tests if they are slow.
```

**Safer:**

```md
Run the smallest relevant test first. If the full suite is too slow or broken,
report that clearly and explain what was run instead.
```

The point is not "always run everything" — it's that an agent should never be given permission to skip validation *silently*. If something can't be run, the instructions should require the agent to say so.

### Try the bundled fixtures

The `examples/` directory has ready-to-run fixtures. Clone the repo first.

```bash
pnpm dev audit examples/bad-context    # ~0 / 100 — risky, multiple high issues
pnpm dev audit examples/good-context   # 97 / 100 — excellent, zero high/medium
```

`examples/bad-context` intentionally contains placeholders, risky directives, missing safety language, and a contradiction between `AGENTS.md` and `.cursor/rules/project.mdc`. `examples/good-context/AGENTS.md` follows every best practice. Use them as a starting point for your own files.

### Sample output

```
Agent Context Doctor
──────────────────────────────────────────────────
Repo:    /home/user/myproject
Files:   2
Issues:  3 total — 1 high, 1 medium, 1 low

Context Files:
  ✓ AGENTS.md (agents, 1234B)
  ✓ .cursor/rules/project.mdc (cursor, 567B)

Issues:
  [high] AGENTS.md:3 — Risky instruction: "skip tests"
    Recommendation: Remove language that lets agents bypass validation.
    Evidence: skip tests if the suite is too slow
  [medium] .cursor/rules/project.mdc — No safety-boundary language found
    Recommendation: Add explicit forbidden-change guidance.
  [low] AGENTS.md — No final reporting guidance found
    Recommendation: Add instructions about final report.
```

## Audited file types

| Tool | Files | Kind |
|------|-------|------|
| Cross-tool | `AGENTS.md`, `AGENT.md`, and nested `**/AGENTS.md` | `agents` |
| Claude Code | `CLAUDE.md`, `.claude/CLAUDE.md`, nested `**/CLAUDE.md`, `.claude/rules/**/*.md`, `.claude/commands/**/*.md`, `.claude/agents/**/*.md`, `.claude/skills/**/SKILL.md`, `.claude/output-styles/**/*.md` | `claude` |
| Gemini | `GEMINI.md`, nested `**/GEMINI.md`, `.gemini/styleguide.md` | `gemini` |
| Cursor | `.cursorrules`, `.cursor/rules/**/*.mdc`, `.cursor/rules/**/*.md` | `cursor` |
| GitHub Copilot | `.github/copilot-instructions.md`, `.github/prompts/**/*.prompt.md`, `.github/chatmodes/**/*.chatmode.md`, `.github/agents/**/*.md` | `copilot` |
| Copilot path instructions | `.github/instructions/**/*.md` | `prompt` |
| Codex | `.codex/**/*.md` | `codex` |
| Windsurf | `.windsurfrules`, `.windsurf/rules/**/*.md` | `windsurf` |
| Cline | `.clinerules` (file or directory of `*.md`) | `cline` |
| Roo Code | `.roorules`, `.roo/rules*/**/*.md` | `roo` |
| Kiro | `.kiro/steering/**/*.md` | `kiro` |
| Junie | `.junie/guidelines.md` | `junie` |
| Augment | `.augment-guidelines`, `.augment/rules/**/*.md` | `augment` |
| Continue | `.continue/rules/**/*.md` | `continue` |
| Goose | `.goosehints` | `goose` |
| Prompt libraries | `docs/prompts/**/*.md`, `prompts/**/*.md` | `prompt` |

Root files match case-insensitively (`claude.md` and `CLAUDE.md` are both detected). Nested copies must use the exact names tools load (`AGENTS.md`, `CLAUDE.md`, `GEMINI.md`), so a file like `docs/agents.md` is not mistaken for agent instructions. `node_modules`, `dist`, `build`, `coverage`, `.git`, `vendor`, test fixture directories (`fixtures`, `__fixtures__`, `testdata`), virtualenvs, `target`, `.next`, and `.turbo` are skipped.

### Primary and supplementary files

The structural checks (`safety-boundaries`, `validation-commands`, `final-reporting`) apply to the files a tool loads as its standing instructions: root `AGENTS.md`/`CLAUDE.md`/`GEMINI.md`, `.claude/CLAUDE.md`, Copilot's main instructions, and rule directories such as `.cursor/rules/` and `.claude/rules/`. Nested `AGENTS.md` files, commands, subagents, skills, and prompt libraries are supplementary: they get the content checks (risky language, secrets, hidden characters, placeholders, commands) but not the structural ones.

A primary file counts as covered when the guidance appears in the file itself, in a context file it references (for example a `CLAUDE.md` that says "Follow AGENTS.md" or imports `@AGENTS.md`), or in another primary file for the same tool (a `.cursor/rules/` set is evaluated as a whole). References are followed through several files (`GEMINI.md` → `CLAUDE.md` → `AGENTS.md`), and `@imports` of other Markdown or text files inside the repository count too (`@docs/agent-guide.md`, up to five hops and 50 files). Cycles are followed once, and imports that leave the repository, directly or through a symlink, are not read.

When a file delegates to another primary file that has the same gap, the issue is reported once, on the file that holds the guidance, so the fix is made there rather than by copying instructions into the pointer file. Files in a delegation cycle each keep their issue.

### Broken references

Markdown links, `@imports`, and inline-code paths are checked. Inline code counts as a path when it has a directory and a known extension (`docs/ARCHITECTURE.md`), a `./` prefix, or a trailing slash (`src/checks/`), or when it is a root-level file name with a documentation or config extension (`RELEASING.md`, `config.json`, `pyproject.toml`, `.prettierrc.yaml`, `deploy.sh`). A bare file name is only reported when no file with that name exists anywhere in the repository, so "each package has a `package.json`" is not flagged.

Paths that are meant to be absent are not reported: inline code in a sentence that describes paths as ignored or excluded ("`.gitignore` excludes `.idea/`", "`out/` is ignored by git", "untracked", "not checked in"), and missing directories that the root `.gitignore` matches. A gitignored *file* used as an ordinary reference ("Read `config/local.json` first") is still reported.

## Configuration

Add an optional `.acdrc` file at the repo root to set defaults without changing CLI commands. It is JSON, validated strictly on load — invalid config exits non-zero with a clear message.

```json
{
  "audit": {
    "repoPath": "packages/app",
    "output": "docs/agent-context-report.md",
    "json": false,
    "failOn": "high"
  },
  "rules": {
    "ignoreFiles": ["docs/prompts/legacy/**"],
    "disabledChecks": ["placeholder-content"],
    "allowedMissingScripts": ["validate"]
  }
}
```

### `audit` options

| Key | Type | Description |
|-----|------|-------------|
| `repoPath` | `string` | Default repo to audit (relative to `.acdrc`, and must stay inside that directory). Overridden by the CLI `[repoPath]` arg. |
| `output` | `string` | Default Markdown output path. Overridden by `--output`. Must resolve inside the audited repository. |
| `json` | `boolean` | Default JSON mode. Overridden by `--json`. |
| `failOn` | `"low" \| "medium" \| "high"` | Default fail threshold. Overridden by `--fail-on`. |
| `format` | `"terminal" \| "json" \| "markdown" \| "sarif" \| "github"` | Default output format. Overridden by `--format` or `--json`. |
| `minScore` | `number` (0–100) | Fail when the score is below this value. Overridden by `--min-score`. |
| `baseline` | `string` | Baseline report (from `acd audit --json`), relative to the audited repo and inside it. Overridden by `--baseline`. |

### `rules` options

| Key | Type | Description |
|-----|------|-------------|
| `ignoreFiles` | `string[]` | Glob patterns (relative to repo root) of context files to skip entirely. Brace patterns such as `{docs,notes}/**` work; a pattern that nests braces more than 10 levels deep or expands to more than 1,000 patterns fails validation. |
| `disabledChecks` | `string[]` | Checks to disable: `placeholder-content`, `safety-boundaries`, `validation-commands`, `final-reporting`, `risky-language`, `command-alignment`, `contradictions`, `hidden-characters`, `secrets`, `broken-references`, `file-size`, `agent-config`, `frontmatter`. Unknown values fail validation. Run `acd checks` to list them with descriptions. |
| `allowedMissingScripts` | `string[]` | Script names allowed to be absent from `package.json` without raising a `command-alignment` issue. |
| `maxFileBytes` | `number` | Size budget for primary instruction files (default `40000`). Larger files get a low `file-size` issue. |

Precedence is `CLI flags > .acdrc > defaults`. Config is loaded from the resolved repo path (or `cwd` if no path is given).

## Suppressions

When a check fires on content you've already reviewed and accepted, silence that single finding with an inline comment instead of disabling the whole check.

> Do not suppress high-severity issues without first understanding them. Suppressions are for confirmed false positives only.

**Suppress the next line** — place the comment immediately before the flagged content:

```md
<!-- acd-disable-next-line risky-language -->
You may skip tests only in the emergency hotfix workflow.
```

**Suppress a whole category in a file** — place the comment anywhere in the file:

```md
<!-- acd-disable-file placeholder-content -->
```

Valid categories: `risky-language`, `placeholder-content`, `command-alignment`, `contradictions`, `safety-boundaries`, `validation-commands`, `final-reporting`, `hidden-characters`, `secrets`, `broken-references`, `file-size`, `frontmatter`, `agent-config`.

Contradiction issues span two or more files, so a file-level suppression in **all** involved files is required to silence them:

```md
<!-- File: AGENTS.md -->
<!-- acd-disable-file contradictions -->

<!-- File: .cursor/rules/overrides.mdc -->
<!-- acd-disable-file contradictions -->
```

If you typo a category name, `acd` emits a low-severity `suppressions` issue so the mistake doesn't pass silently:

```
[low] AGENTS.md — Unknown acd suppression category: "risky-languag"
```

## CI usage

Gate a pipeline with `--fail-on <severity>` and/or `--min-score <n>`. Exit codes: `0` = passed, `1` = an issue at or above `--fail-on`, a score below `--min-score`, or a usage/config error.

```yaml
# .github/workflows/agent-context.yml
name: agent-context
on: [push, pull_request]
jobs:
  audit:
    runs-on: ubuntu-latest
    steps:
      - uses: actions/checkout@v7
        with:
          persist-credentials: false
      - uses: actions/setup-node@v7
        with:
          node-version: 24
      # 1ca299191711e660889b627475a76ed518328973 is v1.1.1. Pin the commit SHA: tags can be moved.
      # --allow-git=all is required on npm 12, which refuses git packages by default.
      - run: npx --yes --allow-git=all --package=github:alipajand/agent-context-doctor#1ca299191711e660889b627475a76ed518328973 -- acd audit --fail-on high
```

To produce a report artifact, add `--output docs/agent-context-report.md` (and `--json` if you also want machine-readable output).

### Inline annotations and code scanning

`--format github` prints workflow annotations, so findings show up on the pull request diff:

```yaml
      - run: npx --yes --allow-git=all --package=github:alipajand/agent-context-doctor#1ca299191711e660889b627475a76ed518328973 -- acd audit --format github --fail-on high
```

`--format sarif` prints SARIF 2.1.0 for GitHub code scanning:

```yaml
    permissions:
      contents: read
      security-events: write
    steps:
      # ... checkout and setup-node as above ...
      - run: npx --yes --allow-git=all --package=github:alipajand/agent-context-doctor#1ca299191711e660889b627475a76ed518328973 -- acd audit --format sarif > acd.sarif
      - uses: github/codeql-action/upload-sarif@v4
        with:
          sarif_file: acd.sarif
          category: agent-context-doctor
```

### Adopting in an existing repository

Record today's findings once and fail only on new ones:

```bash
acd audit --json > .acd-baseline.json   # commit this file
acd audit --baseline .acd-baseline.json --fail-on high
```

Issues are matched by category, file, message, and evidence rather than line number, so editing other parts of a file does not make old findings look new. Known issues are still reported (marked `(known)`) and still count toward the score; they just don't trigger `--fail-on`.

## Limitations

`acd` matches patterns; it does not understand meaning. Treat its output as signals, not certainty.

- Structural checks (`safety-boundaries`, `validation-commands`, `final-reporting`) match against the whole file, so they report file-level issues with no line number.
- Files where agents legitimately can't run `pnpm test` locally (e.g. a Copilot file used only in CI) will still be flagged by `validation-commands`. Suppress it with `disabledChecks` or a per-file comment once confirmed.
- The expected package manager comes from the root `package.json` and root lockfiles. Instruction files inside a nested project with its own lockfile or `packageManager` are not checked against it, and a bare `yarn` (yarn's install shorthand) is not recognised as an install.
- Only text files matching the known patterns above are read. Binary and generated files are skipped.
- Symlinked directories are not followed, so instruction files that live behind a directory symlink are not detected. Link the files themselves instead.
- `broken-references` reads only the root `.gitignore`; nested `.gitignore` files, `.git/info/exclude`, and global excludes are not consulted. Delegation follows references to context files and `@imports`, not plain Markdown links to other documentation.
- On large repositories with nested projects, the score can be far too low. Paths and Make targets in a nested instruction file are resolved from the repository root, not from that file's directory. Files the instructions describe as future outputs or templates are reported as missing, and some language idioms (Rust's `todo!()`, Go's `context.TODO()`) are read as placeholders. Read the individual findings before gating on the score. [#103](https://github.com/alipajand/agent-context-doctor/issues/103) tracks these cases.
- It checks how instructions are *written*, not whether an agent will follow them or whether the resulting code is correct. Human review still matters.

## Library use

`acd` can also be imported:

```ts
import { auditRepo, toSarifReport } from 'agent-context-doctor'

const result = await auditRepo('/path/to/repo', { disabledChecks: ['file-size'] })
console.log(result.score.total, result.issues.length)
```

Exports include `auditRepo`, `detectContextFiles`, `loadConfig`, the JSON/Markdown/SARIF/GitHub report functions, baseline helpers, the `CHECKS` catalog, and all result types.

## Related tools

Part of a small, deterministic, local-first suite for making repositories safer for AI coding agents:

- [agent-readiness-kit](https://github.com/alipajand/agent-readiness-kit) — audits whether a repository is ready for AI coding agents.
- [agent-pr-reviewer-lite](https://github.com/alipajand/agent-pr-reviewer-lite) — flags risky PR diffs before merge.
- [agent-readiness-action](https://github.com/alipajand/agent-readiness-action) — runs readiness audits in GitHub Actions.

## Development

```bash
pnpm install
pnpm dev audit          # run against this repo
pnpm test               # run tests
pnpm typecheck          # type check
pnpm build              # compile to dist/
pnpm format             # auto-format
pnpm format:check       # check formatting (runs in CI)
```

See [docs/ARCHITECTURE.md](./docs/ARCHITECTURE.md) for the module layout, [docs/ROUTES.md](./docs/ROUTES.md) for the full CLI reference, and [CONTRIBUTING.md](./CONTRIBUTING.md) to add a new check.

## Security

`acd` reads files from disk and writes only the report file you ask for. It makes no network calls, runs no commands found in the files it audits, and collects no telemetry. Markdown reports may contain short excerpts of your instruction files, so review them before sharing.

It is safe to run against repositories you don't control, such as pull requests in CI:

- Report paths must resolve inside the audited repository, including after following symlinks. A report is never written through a symlink. `--allow-outside` lifts the containment rule for a path you type on the command line; it never applies to `audit.output` from `.acdrc`.
- Symlinked directories are not traversed, and symlinked files that point outside the audited directory are reported without being read.
- Non-regular files and files over 1 MiB are not read.
- Control characters and invisible Unicode in excerpts are neutralized before they reach your terminal or a Markdown report.

See [SECURITY.md](./SECURITY.md) to report a vulnerability — use [GitHub Security Advisories](https://github.com/alipajand/agent-context-doctor/security/advisories/new), not a public issue.

## License

[MIT](./LICENSE) © 2026 Ali Pajand
