# Configuration

`acd` needs no configuration. An optional `.acdrc` file sets defaults, and inline comments
suppress single findings you have reviewed. [`examples/acdrc/.acdrc`](../examples/acdrc/.acdrc) is
a working example.

## `.acdrc`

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
| `disabledChecks` | `string[]` | Checks to disable: `placeholder-content`, `safety-boundaries`, `validation-commands`, `final-reporting`, `risky-language`, `command-alignment`, `contradictions`, `hidden-characters`, `secrets`, `broken-references`, `file-size`, `agent-config`, `frontmatter`. Unknown values fail validation. Run `acd checks` to list them with descriptions, or see [CHECKS.md](CHECKS.md). |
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
