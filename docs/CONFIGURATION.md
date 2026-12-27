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
    "allowedMissingScripts": ["validate"],
    "allowedMissingPaths": [".squad/log/**", "bench/results/*.json"]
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
| `allowedMissingPaths` | `string[]` | Glob patterns (relative to repo root, with `/`) of paths that instruction files mention and a checkout does not have: state a tool writes at run time, per-run output, files of another checkout. A missing path that matches raises no `broken-references` issue; nothing else changes, and a path that exists is never affected. See below for the syntax. |
| `maxFileBytes` | `number` | Size budget for primary instruction files (default `40000`). Larger files get a low `file-size` issue. |

An `allowedMissingPaths` pattern has to match the whole path from the repository root. `*`, `?` and `[abc]` match within one directory or file name, `**` matches any number of directories, hidden ones included, and `{a,b}` lists alternatives. `[!a]` matches any one character but `a`; a `!` anywhere else, such as at the start of a pattern, and ranges (`{1..9}`) are read literally. `.squad/log/**` matches `.squad/log` itself and everything below it, and `.squad/log` only that path, whether it is a file or a directory. A reference is looked up from the root, the instruction file's directory and every directory in between, and is accepted when a pattern matches any of these places. A reference to a `.js` file is also looked up as its `.ts` source, so `src/*.ts` covers a missing `src/a.js`. An empty pattern, one longer than 256 characters, and a list of more than 1000 patterns are rejected, and the brace limits of `ignoreFiles` apply. The total work is bounded as well: past it, patterns match nothing more and the references are reported. Keep the patterns narrow: a pattern such as `docs/**` also hides a page that was removed. For a path each developer creates, an entry in the root `.gitignore`, or in one in a directory above the instruction file, is enough. Other `.gitignore` files are not read (an entry in `docs/.gitignore` does not cover a reference in the root `AGENTS.md`), so list such a path here.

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
