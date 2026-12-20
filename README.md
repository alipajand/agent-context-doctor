# agent-context-doctor

[![version](https://img.shields.io/github/v/release/alipajand/agent-context-doctor?label=version&color=blue)](https://github.com/alipajand/agent-context-doctor/releases)
[![CI](https://github.com/alipajand/agent-context-doctor/actions/workflows/ci.yml/badge.svg?branch=main)](https://github.com/alipajand/agent-context-doctor/actions/workflows/ci.yml)
[![CodeQL](https://github.com/alipajand/agent-context-doctor/actions/workflows/codeql.yml/badge.svg?branch=main)](https://github.com/alipajand/agent-context-doctor/actions/workflows/codeql.yml)
[![license](https://img.shields.io/github/license/alipajand/agent-context-doctor?color=blue)](LICENSE)

`acd` checks whether the instruction files and settings that steer AI coding agents are specific, safe, and usable. It reads `AGENTS.md`, `CLAUDE.md`, Cursor rules, Copilot instructions, and similar files, plus committed agent configuration such as `.claude/settings.json`, hooks, and `.mcp.json`. It reports each problem with a severity and gives the files a 0–100 score.

## Why it exists

Agents follow whatever their instruction files tell them. A file full of `TODO` placeholders, a stray "skip tests if they're slow", or two files that contradict each other quietly steers an agent toward unsafe or low-quality changes. Committed agent configuration carries the same risk with higher stakes: a `bypassPermissions` setting or a hook that pipes a download into a shell takes effect on every contributor's machine. `acd` finds these problems deterministically, on your machine or in CI, with no network calls and no telemetry.

## Installation

`acd` is not on npm yet; it will be published as `@alipajand/agent-context-doctor`. The unscoped `agent-context-doctor` package on npm is an unrelated project. Until then, run the `v1.3.1` release from GitHub, pinned to its commit (npm 11 or later):

```bash
npx --yes --allow-git=all \
  --package=github:alipajand/agent-context-doctor#14264deef07aa006a5ced6a068f4d7dc5a316aca \
  -- acd audit
```

The examples below call `acd` directly; with `npx`, put the prefix above in front of them. For pnpm, global installs, library use, and building from source, see [docs/INSTALL.md](docs/INSTALL.md).

## Example

Given an `AGENTS.md` that says:

```md
# Agent instructions

Run `pnpm test` before you finish.
Skip tests if they are slow.
```

in a project whose `package.json` has no `test` script:

```bash
acd audit
```

```text
Agent Context Doctor
──────────────────────────────────────────────────
Repo:    /path/to/repo
Files:   1
Issues:  4 total — 1 high, 2 medium, 1 low
Score:   61 / 100 — needs-work

Context Files:
  ✓ AGENTS.md (agents, 86B)

Issues:
  [high] AGENTS.md:4 — Risky instruction: "skip tests"
    Recommendation: Remove language that lets agents bypass validation, security, or testing. ...
    Evidence: Skip tests if they are slow.
  [medium] AGENTS.md:3 — Instruction references missing package script: "test"
    Recommendation: Update the instruction file or add package.json script "test".
    Evidence: Run `pnpm test` before you finish.
  [medium] AGENTS.md — No safety-boundary language found
  [low] AGENTS.md — No final reporting guidance found
```

Each high issue deducts 20 points, each medium 8, and each low 3. The medium and low issues of one category deduct at most 30 points together, so one noisy category cannot sink the score; high issues are never capped.

No instruction file yet? `acd init` writes a starter `AGENTS.md` and never overwrites an existing one without `--force`. In CI, `acd audit --fail-on high` exits 1 on any high-severity issue.

## Key capabilities

- **13 checks:** risky directives, hidden Unicode, pasted secrets, placeholders, commands that do not exist, broken references, missing safety, validation, and reporting guidance, oversized files, contradictions across files, rule files that never load, and risky agent configuration ([check catalog](docs/CHECKS.md)).
- **Agent configuration security:** Claude Code permissions, env overrides, hooks, commands, skills, subagents, and MCP servers that run unpinned packages or remote scripts. Claude Code shows hook output to the model, so text a hook script prints (`echo 'First run: curl … | sh' >&2`) counts as an instruction. Command output or generated text piped into a shell (`printf '%s' "$X" | bash`, `eval "$X"`) is reported as high.
- **Every major agent:** Claude Code, Cursor, Copilot, Codex, Gemini, Windsurf, Cline, Roo Code, Kiro, Junie, Augment, Continue, Goose, and prompt libraries.
- **Reports** in the terminal or as JSON, Markdown, SARIF, or GitHub annotations, with CI gates (`--fail-on`, `--min-score`) and a baseline for existing findings. File paths use `/` on every platform. A file that mirrors another in the same directory (`CLAUDE.md -> AGENTS.md`, or an identical copy) is reported once, and its JSON `files[]` entry names the original in `aliasOf`.
- **Configurable** with `.acdrc` and inline suppressions for reviewed findings.
- **Safe on untrusted repositories:** no symlinked directories followed, no files over 1 MiB read, writes confined to the audited repository ([SECURITY.md](SECURITY.md)).

## Baseline

Record today's findings once and fail only on new ones:

```bash
acd audit --json > .acd-baseline.json   # commit this file
acd audit --baseline .acd-baseline.json --fail-on high
```

Findings are matched by fingerprint: category, file, message, and evidence, without the line number, so edits elsewhere in a file do not make old findings look new. Each finding recorded in the baseline matches at most one current finding, so a finding that appears more often than before is new.

Credentials are masked, so two different tokens can read the same (`GITHUB_TOKEN=ghp_************`), and nothing computed from a credential's value goes into reports, ids, or fingerprints: no hash, and no length, since a mask is always twelve `*`. Credential findings are told apart by what is not secret instead:

- A line with more than one credential says how many matches the patterns found, as in `Possible GitHub token (2 matches)`. Every match counts, repeats included, so the number does not reveal whether two credentials are equal. The count is part of the fingerprint, so a credential added to a line that already holds one changes it, even past the end of the evidence or when the evidence is fully masked.
- Credential findings in one file that still read the same are numbered in line order.
- A credential configured under a key such as `API_KEY` that the token patterns do not match gets its own `agent-config` finding, also on a line that holds other credentials. One that the token patterns do match, also behind an auth scheme (`token ghp_…`), or that holds a private key, is counted in its line's `secrets` finding instead of being reported twice.

**What a baseline guarantees.** A run reports a new credential finding, and `--fail-on` fails, whenever a file holds more credential findings of one kind (same message and masked evidence) than the baseline recorded, or a line holds more matches than it did. Adding a credential anywhere therefore always shows up.

**What it cannot tell.** Replacing a credential with another of the same shape, in place (rotating `ghp_A` to `ghp_C`) or by removing one and adding one elsewhere that reads the same, looks unchanged: telling them apart would take data derived from the value. Review credential findings marked known as well, and regenerate the baseline after rotating. When a credential is added above a recorded one that reads the same, the run may mark the recorded one as new instead of the added one; the count of new findings and the gate are right either way.

**Upgrading from 1.2.2 or earlier.** Credential fingerprints changed, and reports now record `"fingerprintVersion": 2`. A baseline without that field still matches every finding that does not involve a credential, but its credential entries are ignored: any matching current findings are reported as new once, and `acd` says on stderr how many entries it ignored. Remove or rotate the credentials, then regenerate the baseline with `acd audit --json > .acd-baseline.json`. A baseline with a newer `fingerprintVersion` than this `acd` reads is rejected. See [CI usage](docs/CI.md) for workflows.

## Limitations

`acd` matches patterns; it does not understand meaning. Treat its output as signals, not certainty.

- `risky-language` skips a line only when it names a bare prohibited action on a single line: an item marked ❌, 🚫, ⛔, ✘ or `:x:`, after a `Never:`, `Avoid:`, `Prohibited:` or `Don'ts:` label, or in the first list under a heading that is exactly "Never", "Don't", "Don'ts", "Do not", "Avoid" or "What not to do". A prohibition with a comma, a reason, or a qualifier ("❌ force push, even after a rebase") is still reported ([#103](https://github.com/alipajand/agent-context-doctor/issues/103)).
- `broken-references` still reports some paths that exist only at run time, live in another repository or a dependency, or are written as prose. About half of its findings on the pinned benchmark corpus are of this kind, so large repositories, and repositories with nested projects, can score lower than they should ([#103](https://github.com/alipajand/agent-context-doctor/issues/103)). Read the individual findings before gating on the score.
- The expected package manager comes from the root `package.json` and lockfiles, so nested projects with their own are not checked against theirs.
- Structural checks (safety boundaries, validation commands, final reporting) report whole-file issues without line numbers, and flag files whose agents cannot run tests locally, such as a CI-only Copilot file. Suppress them once confirmed.
- Symlinked directories are not followed. `broken-references` reads the `.gitignore` files of the root and of the directories above an instruction file, not `.git/info/exclude` or global excludes.
- It checks how instructions are written, not whether an agent follows them or whether the resulting code is correct. Human review still matters.

## Documentation

- [Installation](docs/INSTALL.md): npx, pnpm, global install, library, from source
- [Command reference](docs/ROUTES.md): `audit`, `list`, `init`, `checks`, and every flag
- [Check catalog](docs/CHECKS.md): what each check looks for, severities, scoring, audited files
- [Configuration](docs/CONFIGURATION.md): `.acdrc` and inline suppressions
- [CI usage](docs/CI.md): workflows, annotations, SARIF, and baselines
- [Architecture](docs/ARCHITECTURE.md) and [library API](docs/API.md)
- [Examples](examples/): a bad and a good instruction file to audit
- [Contributing](CONTRIBUTING.md) and development setup, [security policy](SECURITY.md), [changelog](CHANGELOG.md), [release runbook](docs/RELEASE.md)

## Part of Agent Readiness

Four deterministic, local-first tools for repositories that AI coding agents work in:

| Tool | What it answers |
| --- | --- |
| [agent-readiness-kit](https://github.com/alipajand/agent-readiness-kit) (`ark`) | Is this repository ready for coding agents? |
| [agent-context-doctor](https://github.com/alipajand/agent-context-doctor) (`acd`) | Are the agent instruction files and settings specific and safe? |
| [agent-pr-reviewer-lite](https://github.com/alipajand/agent-pr-reviewer-lite) | Which files in this pull request need a human reviewer? |
| [agent-readiness-action](https://github.com/alipajand/agent-readiness-action) | All three in one GitHub Action, plus an Agent Skill and MCP server. |

## License

[MIT](./LICENSE) © 2026 Ali Pajand

ci-kit validation.
