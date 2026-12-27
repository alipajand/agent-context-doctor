# Architecture

## System context

`agent-context-doctor` (`acd`) solves a documentation quality problem: AI coding agents work correctly only when their instruction files are complete, consistent, and free of risky or placeholder content. This CLI reads those instruction files deterministically, runs a set of static checks, and reports issues with severity ratings.

The tool has no runtime server, no database, no network dependencies, and no LLM calls. All results are computed locally from the content of files on disk.

## Major components

| Path | Role |
| --- | --- |
| `src/cli.ts` | Commander entrypoint; routes `audit`, `list`, `init`, and `checks` subcommands |
| `src/index.ts` | Library entry point (`exports` in `package.json`) |
| `src/audit/checkCatalog.ts` | Descriptions of every check, used by `acd checks` |
| `src/audit/baseline.ts` | Issue fingerprints and `--baseline` matching |
| `src/audit/auditRepo.ts` | Orchestrates all checks, applies suppressions, computes the final score |
| `src/audit/detectContextFiles.ts` | Discovers and classifies agent context files in a repo |
| `src/audit/checks/*` | Individual static checks — one pure function per check |
| `src/audit/score.ts` | Deduction-based scoring: starts at 100, subtracts per severity |
| `src/audit/delegation.ts` | Follows references and `@imports` between instruction files (bounded, cycle-safe) so structural checks see delegated guidance |
| `src/audit/makeFunctions.ts` | Evaluates the functions of GNU make that only change text, on literal arguments and within bounds |
| `src/audit/makefile.ts` | Reads the targets and rules of a Makefile in order, with literal variables expanded and the text `$(eval …)` reads; `auditRepo` supplies the files it includes, up to 64 MiB of text in an audit. Runs nothing |
| `src/audit/gitignore.ts` | Bounded subset of `.gitignore` matching used to tell ignored paths from broken references |
| `src/audit/evidence.ts` | Extracts line-level evidence snippets for check findings |
| `src/audit/negation.ts` | Detects negated directives ("Never skip tests"), rules stated after the instruction ("Skipping tests is not allowed"), and rejected alternatives ("instead of skipping tests") so safety guidance is not reported as risky |
| `src/audit/suppressions.ts` | Parses `acd-disable` inline comments; filters suppressed issues |
| `src/audit/skipValidation.ts` | Finds advice to skip tests in any wording, shared by `risky-language` and `contradictions` |
| `src/audit/lineContext.ts` | One pass over a line (clauses, negations, sentences, quotes) so many matches are checked in linear time |
| `src/audit/checks/yamlSubset.ts` | Bounded YAML reader for frontmatter hooks: block and flow collections, quoted and explicit keys, anchors, tags and aliases, aliases shared rather than copied; a subtree nested past the cap is read as null and unread rows are recorded, so callers can report what was not seen |
| `src/audit/checks/jsonLocations.ts` | Line of each hook `command` in a JSON or JSONC file by its path, so hook findings point at their own command |
| `src/config/loadConfig.ts` | Loads and validates `.acdrc` via Zod |
| `src/config/schema.ts` | Zod schema for `.acdrc` (audit options, rule overrides) |
| `src/report/terminalReport.ts` | Colored terminal output |
| `src/report/jsonReport.ts` | JSON serialization of `AuditResult` |
| `src/report/markdownReport.ts` | Markdown report writer |
| `src/fs/findFiles.ts` | `tinyglobby`-backed file discovery for context files |
| `src/fs/readTextFile.ts` | Size- and type-guarded UTF-8 reader with byte counting |
| `src/fs/readPackageJson.ts` | Reads `package.json` scripts for command-alignment checks |
| `src/audit/packageManager.ts` | Expected package manager from `packageManager` and lockfiles (null when missing or conflicting); nested projects with their own lockfile are left alone |
| `src/fs/writeReport.ts` | Writes Markdown report to disk; refuses to follow a symlink at the target |
| `src/fs/resolveOutputPath.ts` | Confines report paths to the audited repo unless `--allow-outside` is passed |
| `src/fs/safePath.ts` | Lexical and symlink-aware path containment helpers |
| `src/text/displayText.ts` | Neutralizes control and invisible characters before text is printed or written |
| `src/init/initRepo.ts` | Safe-write scaffolder for `AGENTS.md` |
| `src/init/template.ts` | Starter `AGENTS.md` template string |
| `tests/*` | Vitest specs — one spec file per check plus CLI integration tests |

## Audit checks

All checks are pure functions in `src/audit/checks/`. Each accepts a file path and its text content (or a set of file entries for cross-file checks) and returns `ContextIssue[]`.

| Check | File | What it catches |
| --- | --- | --- |
| `checkPlaceholderContent` | `placeholderContent.ts` | TODO/TBD markers, lorem ipsum, blank template sections |
| `checkRiskyLanguage` | `riskyLanguage.ts` | High-risk directives (skip tests, commit secrets) and medium-risk ones (make product decisions) |
| `checkCommandAlignment` | `commandAlignment.ts` | Commands referenced in instruction files that are missing from `package.json` scripts |
| `checkPackageManagerAlignment` | `commandAlignment.ts` | Installs and script runs for a package manager other than the one `packageManager` and the lockfiles establish |
| `checkSafetyBoundaries` | `safetyBoundaries.ts` | Primary files lacking "ask before / do not change / forbidden" language |
| `checkValidationCommands` | `validationCommands.ts` | Primary files that don't mention test/lint/typecheck/build or a known validation tool (`pytest`, `ruff`, `mypy`, `go vet`, `cargo clippy`, `make check`, …) |
| `checkFinalReporting` | `finalReporting.ts` | Primary files without final-report guidance (files changed, commands run, etc.) |
| `checkContradictions` | `contradictions.ts` | Cross-file directives that contradict each other (always run tests vs. skip tests, different package managers named in primary files) |
| `checkHiddenCharacters` | `hiddenCharacters.ts` | Invisible Unicode (tag characters, bidi controls, zero-width characters) that can hide instructions; decodes tag-character text |
| `checkSecrets` | `secrets.ts` | Credentials pasted into instruction files; evidence is redacted |
| `checkBrokenReferences` | `brokenReferences.ts` | Links, inline-code paths, and `@imports` to files that do not exist (existence is resolved in `auditRepo`, never outside the repo) |
| `checkFileSize` | `fileSize.ts` | Primary instruction files over the size budget |
| `checkMakeTargets` | `commandAlignment.ts` | `make` targets referenced in instructions but missing from the Makefile |
| `checkFrontmatter` | `frontmatter.ts` | Cursor rules, Claude subagents/skills, and Copilot instructions whose frontmatter keeps them from loading |
| `checkAgentConfig` | `agentConfig.ts`, `claudeSettings.ts` | Claude Code settings (permissions, `additionalDirectories`, env overrides, hooks, status line, credential helpers) and MCP server configs: bypass mode, rules that run any code, endpoint overrides, unpinned packages, plain HTTP, hardcoded credentials |
| `checkClaudeArtifact` | `claudeArtifacts.ts` | Claude commands and skills (`allowed-tools`, `` !`cmd` `` injection), subagents with `permissionMode: bypassPermissions`, and `CLAUDE.md` imports of credential files or files outside the repo |
| `checkClaudeScript` | `claudeArtifacts.ts` | Repository scripts that settings hooks, the status line, frontmatter hooks and plugin hooks run; `auditRepo` reads them through the same repo-confined reader as config files |
| `checkFrontmatterHooks`, `checkPluginHooks` | `claudeArtifacts.ts`, `agentConfig.ts` | `hooks:` in subagent, skill and command frontmatter, and plugin `hooks/hooks.json` files that `auditRepo` finds with one bounded glob (symlinked directories not entered) |
| `findShellRisks` | `shellRisk.ts` | Shared shell-command patterns (remote script execution, uploads, raw sockets, decoded payloads, generated or escaped text piped into a shell, deleting root/home, credential reads, unpinned runners). Commands are split into pipeline stages first so matching stays linear |
| `checkSkippedFile` | `skippedFiles.ts` | Context files that were detected but not read: links outside the repo, broken links, or files over 1 MiB |

## Scoring model

Scoring is deduction-based: every repo starts at **100** and loses points for each issue found.

| Severity | Deduction |
| --- | --- |
| `high` | −20 |
| `medium` | −8 |
| `low` | −3 |

The `medium` and `low` deductions of one category (for example 40 stale links in `broken-references`) together deduct at most 30 points, so one noisy category cannot outweigh every other signal. `high` deductions are never capped. A finding that a mirrored file (a symlink to, or byte-identical copy of, another context file in the same directory) shares with that file is reported, and deducted, once.

Score is floored at 0. A repository with no agent context files scores 0, since there is nothing whose quality could earn points. Grades: ≥90 excellent · ≥75 good · ≥50 needs-work · <50 risky.

## Context file classification

`detectContextFiles` scans for known patterns and assigns a `ContextFileKind`:

| Kind | Files matched |
| --- | --- |
| `agents` | `AGENTS.md` |
| `claude` | `claude.md` |
| `cursor` | `.cursorrules`, `.cursor/rules/**` |
| `copilot` | `**/copilot-instructions*` |
| `codex` | `.codex/**` |
| `prompt` | `docs/prompts/**`, `.github/instructions/**` |
| `unknown` | anything else matched by the glob |

Only primary instruction files (`agents`, `claude`, `cursor`, `copilot`) are checked by `checkSafetyBoundaries`, `checkValidationCommands`, and `checkFinalReporting`. Each is evaluated together with the files it delegates to (`src/audit/delegation.ts`); a file that delegates to a primary file with the same gap leaves the issue to that file unless the two delegate to each other.

## Report formats

| Format | Trigger | Module |
| --- | --- | --- |
| Terminal (colored) | default | `src/report/terminalReport.ts` |
| JSON | `--json` | `src/report/jsonReport.ts` |
| Markdown | `--output *.md` | `src/report/markdownReport.ts` |

## Suppression model

Inline suppressions use the comment syntax `<!-- acd-disable <category> -->`. The suppression applies to the entire file it appears in. Known categories are defined in `src/audit/suppressions.ts`. Cross-file contradiction suppressions require the same category to be suppressed in all involved files.

## Data flow

```
CLI command (audit / list / init)
  → load .acdrc from resolved repoPath (default: cwd)
  → detectContextFiles(repoPath, ignoreFiles)
  → for each context file:
      read content → run per-file checks → collect ContextIssue[]
  → checkContradictions(allFileContents)  [cross-file]
  → filterSuppressedIssues per file
  → computeScore(allIssues)
  → format output (terminal | JSON | Markdown)
  → exit 0 (or non-zero if --fail-on threshold met)
```

## Boundaries

- **Agent-editable:** `src/audit`, `src/report`, `src/config`, `src/fs`, `src/init`, `tests/`, and `docs/`.
- **Requires human review:** binary name (`acd`), existing command names (`audit`, `list`, `init`), `AuditResult` JSON shape, `.acdrc` schema breaking changes, and any external network or telemetry additions.

## Related docs

- `docs/INSTALL.md` — installation options
- `docs/ROUTES.md` — CLI command reference
- `docs/CHECKS.md` — check catalog, severities, and audited files
- `docs/CONFIGURATION.md` — `.acdrc` and suppressions
- `docs/CI.md` — CI workflows and baselines
- `docs/API.md` — module contracts and exported types
- `docs/RELEASE.md` — publish checklist and version policy
