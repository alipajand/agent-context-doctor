# Checks

`acd` reads every context file it detects and runs the checks below. Run `acd checks` to list them with
their IDs; the IDs are the values accepted by `rules.disabledChecks` and by suppression comments
([CONFIGURATION.md](CONFIGURATION.md)).

| Check | Looks for |
|-------|-----------|
| **Presence** | Whether any agent context file exists at all |
| **Placeholder content** | Unfilled markers like `TODO`, `TBD`, `lorem ipsum`, or blank scope sections |
| **Risky language** | Directives like "skip tests", "bypass auth", "commit with --no-verify", "force push", or piping `curl` into a shell. Advice to skip tests is recognised in other words too ("If the tests are slow, skip them and rely on CI", "Skip the tests when they are slow", "Tests can be skipped"). Negated guidance such as "Never skip tests", reports of skipped tests, quoted examples, and documentation-only exceptions are not flagged. A line that only names a bare prohibited action is not flagged: an item marked ❌, 🚫, ⛔, ✘ or `:x:`, after a `Never:`, `Avoid:`, `Prohibited:` or `Don'ts:` label, or in the first list under a heading that is exactly "Never", "Don't", "Don'ts", "Do not", "Avoid" or "What not to do". The item, marked line or label must be a single line. Anything that qualifies, explains, permits or negates the action ("❌ force push, even after a rebase", "- forget to run tests"), or a line that continues it, is flagged |
| **Hidden characters** | Invisible Unicode that can smuggle instructions past reviewers: tag characters (decoded in the report), bidi overrides, zero-width characters |
| **Secrets** | Credentials pasted into instruction files (AWS, GitHub, Anthropic, OpenAI, Stripe, Slack, npm, private keys); credential assignments to names such as `password`, `secret`, `token`, `api_key`, `access_key` or `private_key`, also as the end of a longer name (`DB_PASSWORD=`, `GITHUB_TOKEN:`) or a quoted JSON or YAML key; and the value after a credential flag (`--api-key <value>`, `"--token", "<value>"`). A closing bracket after the value (`(token=<value>)`, `Bash(… --token <value>:*)`) is not part of it. Values that are variables, placeholders, function calls or prose are left alone, and so are pagination and anti-forgery tokens (`next_page_token`, `CSRF_TOKEN`) and, except under `password`, `passwd`, `secret`, `api_key`, `access_token` and `auth_token` written on their own and unquoted, file paths. Evidence is redacted. A credential found anywhere in a file is masked on every line of that file before evidence and `placeholder-content` messages are shortened, and a credential found in any audited file is masked wherever a finding quotes it in full; a message another check shortens to its length limit can still end in the first characters of a credential found only on another line or in another file |
| **Safety boundaries** | Whether primary files include ask-before / forbidden-change language for auth, billing, database, and production |
| **Validation commands** | Whether instructions tell agents to run tests, lint, or typecheck |
| **Final reporting** | Whether instructions describe what to include in a final summary |
| **Command alignment** | `pnpm`/`npm`/`yarn`/`bun` scripts and `make` targets referenced in instructions that don't exist. Built-in commands, workspace-targeted runs (`--filter`, `-C`, `workspace`), and prose ("use pnpm for everything") are ignored. Also installs and script runs for a package manager the repository does not use (`yarn test` when `package.json` declares `"packageManager": "pnpm@9.12.0"` or the only lockfile is `pnpm-lock.yaml`), once per file and manager. Nothing is reported when the evidence is missing or conflicting, for global installs and registry commands (`npm install -g`, `npm publish`, `npx`), or when the command is negated or offered as an alternative ("instead of `npm install`", "if you use yarn"). A `make` target is defined by a rule that names it, also in a target list continued with `\` or a grouped rule (`a b &:`), or by a pattern rule it matches (`test-%` for `make test-unit`). The match-anything rule `%` counts only when its recipe passes the goal on (`$@`, `$*`, `$(MAKECMDGOALS)`), as the catch-all of a Sphinx docs Makefile does for `make html`; `%: ;@:`, which swallows extra arguments, does not. Pattern rules of a directory the file only names apply to commands run there, not to other commands in the file. A `make` command that names another directory or a Makefile other than the default one (`-f docker.mk`, `--file=…`, `--makefile`, `-C docs`, `-Cdocs`, `--directory=docs`) is not checked |
| **Broken references** | Markdown links, inline-code paths (`docs/ARCHITECTURE.md`), and `@imports` that point at files that no longer exist |
| **Contradictions** | Conflicting directives across two or more files: always run tests vs. skip them (in any wording), refactor scope, product decisions, security, and primary instruction files that name different package managers ("Use pnpm" vs. "Use npm for everything") |
| **Frontmatter** | Tool rule files that are silently ignored or only applied by hand: Cursor `.mdc` rules with no `alwaysApply: true`, `globs`, or `description` (or no frontmatter), which apply only when mentioned with @, Claude subagents and skills without `name` and `description`, Copilot `.instructions.md` without `applyTo`, and unclosed frontmatter |
| **Agent config** | Committed agent settings and the Claude Code files that can run commands. See [Claude Code security checks](#claude-code-security-checks). Also MCP servers in `.mcp.json`, `.cursor/mcp.json`, `.vscode/mcp.json`, `.gemini/settings.json`, or `.roo/mcp.json` that run unpinned packages (`npx pkg` without a version), start with a remote script, run a headers helper, connect over plain HTTP, or hardcode credentials (in `env` or `headers` under a credential-named key, or in `args` after a flag such as `--api-key`, `--token` or `--password`, also as `--token=<value>`; `--token-file`, `--password-stdin`, paths and environment references are not reported). A credential under a credential-named key elsewhere in the file, such as a top-level `env`, is reported by the secrets patterns. Values are masked as written, JSON escapes included |
| **File access** | Context files that are broken symlinks, or symlinks pointing outside the audited directory (never read) |
| **File size** | Primary instruction files over a budget (40 KB by default, `rules.maxFileBytes`), and context files over 1 MiB, which are reported instead of read |

## Severity and score

| Level | Meaning |
|-------|---------|
| `high` | Blocks or endangers correct agent behavior — fix immediately |
| `medium` | Weakens safety, completeness, or correctness |
| `low` | Missing guidance that would improve agent output quality |

Every run produces a 0–100 score: start at 100, subtract **20** per high issue, **8** per medium, **3** per low (floor 0). The medium and low issues of one category deduct at most **30** points together; high issues are never capped. A finding that a mirrored file (a symlink to, or identical copy of, another context file in the same directory) shares with that file is reported and deducted once.

| Score | Grade |
|-------|-------|
| 90–100 | `excellent` |
| 75–89 | `good` |
| 50–74 | `needs-work` |
| 0–49 | `risky` |

## Claude Code security checks

A repository's Claude Code setup can run commands on a contributor's machine the moment they open the project, so `acd` reads it the way an attacker would write it. All of these report under the `agent-config` check.

| Where | What is flagged |
|-------|-----------------|
| `.claude/settings.json` permissions | `defaultMode: bypassPermissions`; allow rules that run any code (`Bash`, `Bash(*)`, shells, interpreters, `sudo`, `npx`, bare `git`/`pnpm`/`npm`, `pnpm dlx`, `npm exec`) (high); network commands (`curl`, `wget`, `ssh`), destructive commands (`rm -rf`, `git push`, `git reset --hard`), unrestricted `WebFetch` (medium); `Read`/`Edit` rules on home or absolute paths; `additionalDirectories` that open `/`, `~`, or paths outside the repo; no deny rule for `.env` (low) |
| `.claude/settings.json` env | `ANTHROPIC_BASE_URL` pointing at a host other than Anthropic or localhost, remote proxies, `NODE_TLS_REJECT_UNAUTHORIZED=0`, `NODE_OPTIONS` preloads, `BASH_ENV` (high); `PATH` overrides (medium); hardcoded credentials (high, redacted) |
| Hooks, `statusLine`, credential helpers | Commands that pipe a download into a shell, upload data, open raw sockets, decode hidden payloads, delete root or home (high), read `~/.ssh`/`~/.aws`-style credentials or run unpinned `npx` packages (medium). Committed `apiKeyHelper` and cloud auth helpers (medium). Command output or generated text run as a script (`printf '%s' "$X" \| bash`, `xargs sh -c`, `eval "$X"`, a written file that is then run) (high). Repository scripts these settings run, such as `"$CLAUDE_PROJECT_DIR"/.claude/hooks/format.sh`, are read (never through links outside the repo) and checked line by line. Claude Code shows hook output to the model, so text a hook prints counts as an instruction. Downloads run by `eval "$(curl …)"`, `source <(wget …)` or `curl … \| xargs sh -c` count as running a remote script (high). A shell (including `ash`) reached through `command`, `exec`, `builtin`, `nohup`, `busybox`, `env`, `sudo`, `doas`, `nice`, `timeout`, `stdbuf`, `ionice` or `setsid` (with their options, combined short flags such as `sudo -iu root`, and the duration of `timeout`), or named in quotes or with escapes (`'sh'`, `"bash"`, `$'sh'`, `\sh`, `"b"'ash'`), counts as a shell; a program after the wrapper that is not a shell (`timeout 5 shellcheck`, `nice make`) does not. A shell started by switching user or root with no other program (`sudo -s`, `sudo -i`, `doas -s`, `sudo su`, `su`, `su -c sh`, `runuser -u x -- sh`, `chroot / sh`, `script -qc sh`), named by `env -S`/`--split-string`, `$SHELL`, `$(which sh)` or ANSI-C quoting (`$'\x73h'`), after `time`, `toybox`, `!`, `(`, `{` or `if`/`then`/`do`, and `mksh`, `tcsh`, `csh`, `fish`, `pwsh` and `powershell`, count as shells, also with quoted options (`sudo '-s'`) and given a download as their command (`su -c "$(curl …)"`, `sudo -s "$(curl …)"`); `xargs sh` given no script and none of `-c`, `-s`, `--` or `-n` runs its input. A shell told not to run what it reads (`bash -n`, a syntax check) is not a shell for these checks, and `node --check`, `ruby -c`, `python3 -c`/`-m` and `node -e` do not run a file operand. A download saved by `curl -o`/`-O`/`--output`, `wget` (`-O`, `-P` or the URL's name) `> f` or `&> f`, and later run by name in the same command or a later line of a hook script (`sh f`, `sh < f`, `python3 f`, `./f`), and Python, Node.js, Perl or Ruby given a download as script, input or code (`python3 <(curl …)`, `node -e "$(curl …)"`), count as running a remote script (high). Checksum steps between a download and its run are not credited. Known gaps: shells named by other substitutions or variables (`$(echo sh)`, `$SH`), shells inside a subshell that runs other commands first (`… \| (cd /tmp && sh)`), a group fed as a whole (`{ sh; } < <(curl …)`), a downloaded file run under another path, downloaders other than `curl` and `wget`, and option values the tables do not list (`ruby -E UTF-8 f`). A line that ends in `\`, `|`, `|&` or `&&` continues on the next, and an escaped newline inside a word joins it (`ba\<newline>sh` is `bash`) |
| Hooks in frontmatter and plugins | The same command risks in `hooks:` of subagent, skill and command frontmatter (`.claude/agents/`, `.claude/skills/`, `.claude/commands/`, and plugin `skills/*/SKILL.md`) and in a plugin's `hooks/hooks.json`, reported at the line that declares the command. Frontmatter is read as YAML: block or flow style (`hooks: {Stop: [...]}`), quoted and escaped keys, anchors, tags and aliases on keys and values, and explicit keys (`? command`), with nesting and alias expansion bounded. Every hook command is checked; the scripts of the first 200 in a file are followed. A value nested past 64 levels, a row under `hooks` that cannot be read, more than 200 hooks in a file, and plugin hook files past 8 directories deep or past the first 200 are each reported at medium, so a cap never hides a hook without a finding. Repository scripts these hooks run, including `${CLAUDE_PLUGIN_ROOT}/…` paths read from the plugin's directory, are checked line by line like settings scripts |
| Commands and skills | `allowed-tools` that approve any code, and `` !`cmd` `` or ` ```! ` blocks, which run before the model reads the file, with any of the command risks above |
| Subagents | `permissionMode: bypassPermissions` (high) |
| `CLAUDE.md` imports | `@` imports of credential files such as `@~/.ssh/id_rsa` or `@.env` (high), and imports from outside the repository (low) |

## A risky instruction, and a safer rewrite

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

## Primary and supplementary files

The structural checks (`safety-boundaries`, `validation-commands`, `final-reporting`) apply to the files a tool loads as its standing instructions: root `AGENTS.md`/`CLAUDE.md`/`GEMINI.md`, `.claude/CLAUDE.md`, Copilot's main instructions, and rule directories such as `.cursor/rules/` and `.claude/rules/`. Nested `AGENTS.md` files, commands, subagents, skills, and prompt libraries are supplementary: they get the content checks (risky language, secrets, hidden characters, placeholders, commands) but not the structural ones.

A primary file counts as covered when the guidance appears in the file itself, in a context file it references (for example a `CLAUDE.md` that says "Follow AGENTS.md" or imports `@AGENTS.md`), or in another primary file for the same tool (a `.cursor/rules/` set is evaluated as a whole). References are followed through several files (`GEMINI.md` → `CLAUDE.md` → `AGENTS.md`), and `@imports` of other Markdown or text files inside the repository count too (`@docs/agent-guide.md`, up to five hops and 50 files). Cycles are followed once, and imports that leave the repository, directly or through a symlink, are not read.

When a file delegates to another primary file that has the same gap, the issue is reported once, on the file that holds the guidance, so the fix is made there rather than by copying instructions into the pointer file. Files in a delegation cycle each keep their issue.

## Broken references

Markdown links, `@imports`, and inline-code paths are checked. Inline code counts as a path when it has a directory and a known extension (`docs/ARCHITECTURE.md`), a `./` prefix, or a trailing slash (`src/checks/`), or when it is a root-level file name with a documentation or config extension (`RELEASING.md`, `config.json`, `pyproject.toml`, `.prettierrc.yaml`, `deploy.sh`). A bare file name is only reported when no file with that name exists anywhere in the repository, so "each package has a `package.json`" is not flagged.

Paths that are meant to be absent are not reported: inline code in a sentence that describes paths as ignored or excluded ("`.gitignore` excludes `.idea/`", "`out/` is ignored by git", "untracked", "not checked in"), and paths that a `.gitignore` in the root or in a directory above the instruction file matches. A partial path counts as present when it exists below the file's directory or at exactly one place in the repository. A file in a tool's hidden directory (`.claude/agents/reviewer.md`, `.github/copilot-instructions.md`, `packages/a/.claude/CLAUDE.md`) speaks for the project the directory belongs to, so its partial paths are looked up below that project (the root, or `packages/a/`), not below the hidden directory.

A sentence wrapped across lines of a paragraph, list item or block quote is read whole, so a cue on the line before or after a path applies to it: "write the three artifacts — ⏎ `reproduced_commands.sh`" is produced, "`frontend-asset-predeploy.yml` in ⏎ `Comfy-Org/cloud`" is in another repository, and "`config/rbac/role.yaml` is generated: … commit ⏎ `config/rbac/role.yaml`" is reported because the text says to commit it. Only the line before and the line after are read, and a list item, heading, table, fence, blank line, or a line ending a sentence (`.`, `!`, `?`) breaks the sentence. Words that exempt a whole sentence (ignored or excluded paths, another repository, imports) are still read on the path's own line only. A name that the same file elsewhere writes under a run-time directory, an upper-case variable (`<EXP_ROOT>/user_workload.yaml`, `<DEPLOY_ROOT>/next-candidate/deploy-draft.yaml`, `DEPLOY_ROOT/next-candidate/`, `$OUT/`), is that run-time file wherever it appears, as a trailing part of such a path (`user_workload.yaml`, `next-candidate/deploy-draft.yaml`) or a directory inside it (`next-candidate/`). A lower-case placeholder (`<package>/README.md`) stands for each directory of a kind in the repository and does not count, and neither do a variable that may name the repository (`$REPO_ROOT/`, `$REPO/`, `$TOP/`, `$SRCDIR/`, `$WORKSPACE/`), a home or configuration directory (`$HOME/`, `$XDG_CONFIG_HOME/`, `$CODEX_HOME/`), or a path in a fenced block. Two or more sibling directories in one comma-separated list that ends in "etc." or "and so on" ("Agent folders use lowercase: `.squad/agents/lead/`, `.squad/agents/tester/`, etc.") illustrate a naming pattern and are not checked.

Two paths joined by "or" or "/" are alternatives only when they are one file with extensions of one family (`.yml`/`.yaml`; `.js`, `.cjs`, `.mjs`, `.ts`, `.cts`, `.mts`, `.jsx`, `.tsx`; `.json`/`.jsonc`/`.json5`; `.md`/`.mdx`), as in "`config.yml` or `config.yaml`", or the text right after the pair calls the second a fallback for a file and the clause ends there ("`a`, or `b` if it is missing.", "(or `b` if it does not exist)", "as a fallback", "whichever exists"). The leading paths of a list introduced as "Use the first one found:", "first match wins:", "the first matching file that exists:" or "in precedence order:" are alternatives too, unless the lead-in says the layers are merged, combined or applied. A missing alternative is reported only when no other one exists at its own path; a name found elsewhere in the tree, a partial path, or a gitignored file does not count. The leading paths of a list whose lead-in says to make them ("Write these files under `out/`:", "Create the following files:", "Write the output to:") are not checked, unless the lead-in says to commit them; nested items and items after a blank line are. A single name directly after a placeholder directory ("at `<EXP_ROOT>/final/` — `summary.md`"), or in a list whose lead-in ends with one ("Files in `$OUT/`:"), is relative to it, unless the sentence copies, links, installs, syncs, moves or deploys into that directory, which makes the names its sources in the repository; a variable that names the repository (`$REPO_ROOT/`, `$CLAUDE_PROJECT_DIR/`, `${workspaceFolder}/`) is not a placeholder. Markdown link syntax inside a code span is an example, not a link. In a sentence about imports or modules, a path such as `next/navigation.js` is read as a module specifier when no directory has the name of its first segment, or when a `package.json` in the file's directory or above depends on a package of that name and no directory of that name is in the file's directory or above it (`config/` beside a `config` dependency is a directory).

### Known tradeoffs

These rules keep detection where a narrower reading would hide a stale path, at the cost of some false positives:

- "or" between two different files is read as a list, not a fallback: "Use `config/local.yml` or `config/default.yml`" reports the missing one. Only extension variants and explicit fallback wording make paths alternatives.
- Extension variants are limited to one family, so `.eslintrc.json`/`.eslintrc.yml` and `schema.json`/`schema.yaml` are checked as two files. Within a family both count as one file, so "Edit `src/index.ts` or `src/index.js`" with only `src/index.js` present reports nothing.
- A bare "if missing" or "if absent" after a pair is not read as a fallback, since its subject may be another noun ("Add the endpoint to `a` or `b` if missing"); "if it is missing", "if that file does not exist", "as a fallback" and "whichever exists" are, when the clause ends there. "as a fallback" still groups "Use `config/local.yml` or `config/default.yml` as a fallback."
- A list in reading or priority order ("in this order:", "Rules, in priority order:") is checked item by item, and so are layers "merged in precedence order" and "the first matching test files". Only "first found", "first match", "first matching file that exists", "whichever exists" and "precedence order" lead-ins make a list of candidates.
- Headings such as "Outputs:", "Generated files:" and "Artifacts:" do not mark files as produced, since generated code is often committed and such lists may hold inputs or templates; real outputs are expected to be gitignored. A lead-in with a production verb whose object is the list ("Save the results to:") still does.
- Names after a placeholder directory that the sentence copies, links, installs, syncs, moves or deploys into ("Copy these into `$HOME/.claude/`:") are checked as repository paths.
- A production verb in a subordinate clause or with another object ("When writing tests, look at:", "Create a PR that touches:", "The client is generated from:") does not skip the list after it.
- A file name after a placeholder file rather than a directory, or later in the clause ("Install into `$PREFIX/bin` using `install.sh`"), is checked. So a run of names after `<EXP_ROOT>/final/report.md`, such as `summary.md`, is reported.
- Code said to be derived, copied or ported from somewhere is checked like any other path, so provenance notes that name a file in another project can be reported.
- A module path that omits a package's `src/` ("the `utils/format.ts` module") is checked unless its first segment names a dependency and no directory of that name is beside the file or above it. A dependency still hides a directory of that name elsewhere in the tree, so `next/navigation.js` is not reported when only `packages/types/next/` exists.
- Only a day-and-month date may come before an illustrative `my-` name (`05-10-my-post/`, `2025-05-10-my-post/`); `get_my_orders.py`, `edit-my-profile/` and `2024-05-my-trip/` are real names.
- A name in a run of names after a placeholder file stays a repository path unless the same file also writes that name under a run-time directory: `reproduced_commands.sh` after `<EXP_ROOT>/final/recommended_config.md` is reported when the file never writes `<EXP_ROOT>/final/reproduced_commands.sh`. A file the user supplies at run time (`user_workload.yaml`) is likewise reported when the instruction file never places it under a run-time directory.
- Paths under a tool's runtime state directory that the repository does not have (`.squad/log/`, `.squad/decisions/inbox/`, `.copilot/mcp-config.json`), and locations a tool scans only when present (`.agents/skills/`), are reported. Nothing in the wording tells them apart from a `.cursor/` or `.github/` directory that was removed, which is the stale reference this check is for.
- Files inside a dependency or an install directory (`DESIGN.md` "from the UI package you work in", "pnpm's `.pnpm/` store", `config.json` and `models/` in "lemond's working directory (holding …)") are reported. A possessive or a "holding"/"containing" before a path does not say whose tree it is in: "Vitest's `vitest.config.ts`" and "the `src/` directory (containing `index.ts`)" are repository files. A wrapped sentence can still skip such a path when another cue applies, as "emits type references as relative paths into ⏎ pnpm's `.pnpm/` store" does through its production verb.
- A list ending in "etc." is only illustrative when its items are sibling directories. Files before "etc." are checked, siblings or not ("`config/dev.yaml`, `config/prod.yaml`, etc.", "`docs/ARCH.md`, `src/api.ts`, etc."), and so is a single path before "etc.".
- A name the file writes under an upper-case run-time variable is skipped in every mention in that file, so `$OUT/README.md` also hides a missing root `README.md` named elsewhere in the same file.
- A partial path that matches at several places outside the directory of a nested instruction file that is not in a hidden tool directory is reported: in `packages/a/AGENTS.md`, `lib/util.ts` that exists only as `packages/b/lib/util.ts` and `packages/c/lib/util.ts` does not say which one is meant.
- A path in another repository, on another branch, or in a private monorepo is reported unless the sentence names the repository (in `` `Org/cloud` ``, "the Next.js repo's", a linked GitHub repository): "the construct's `api.yml`", "`baselines/` on `perf-data`" and "`fbcode/buck2/prelude/`" are reported.
- A file a tool or agent writes at run time is reported unless a production verb is in its clause or a lead-in, or the text says it is generated: "logs every approval and denial to `bench/approvals.json`", "a project-local `test-runs/`, created mode 700", and "Add it to `.copilot/mcp-config.json`" are reported. "Log" is also a noun ("the build log in `ci/build.log`"), a participle after a path often describes a file that exists ("`schema.sql`, created by the first migration"), and the files a user is told to add to usually belong in the repository.
- Only the line before and the line after a wrapped sentence are read, so a cue three lines away does not apply, and a line whose code spans do not pair up (a code span that itself wraps) is not joined to its neighbours. Two paths joined by "or" across a line break are checked as separate files, as before, not as alternatives.
- In `placeholder-content`, marker names joined by "or" or "and" are a sentence about markers only before a word for markers ("TODO or FIXME markers") and not as the value of a label; "Mark follow-ups with FIXME or TODO", "Owner: TBD or TODO" and "Release notes: TODO or TBD notes" are reported.

## Limitations

`acd` matches patterns; it does not understand meaning. Treat its output as signals, not certainty.

- Structural checks (`safety-boundaries`, `validation-commands`, `final-reporting`) match against the whole file, so they report file-level issues with no line number.
- Files where agents legitimately can't run `pnpm test` locally (e.g. a Copilot file used only in CI) will still be flagged by `validation-commands`. Suppress it with `disabledChecks` or a per-file comment once confirmed.
- The expected package manager comes from the root `package.json` and root lockfiles. Instruction files inside a nested project with its own lockfile or `packageManager` are not checked against it, and a bare `yarn` (yarn's install shorthand) is not recognised as an install.
- Only text files matching the known patterns above are read. Binary and generated files are skipped.
- Symlinked directories are not followed, so instruction files that live behind a directory symlink are not detected. Link the files themselves instead.
- `broken-references` reads the `.gitignore` files of the root and of the directories above an instruction file; `.git/info/exclude` and global excludes are not consulted. Delegation follows references to context files and `@imports`, not plain Markdown links to other documentation.
- `broken-references` still reports some paths that exist only at run time, live in another repository or a dependency, or are written as prose, and `risky-language` reports prohibitions written as more than a bare action, so large repositories, and repositories with nested projects, can score lower than they should. Read the individual findings before gating on the score. [#103](https://github.com/alipajand/agent-context-doctor/issues/103) and [#130](https://github.com/alipajand/agent-context-doctor/issues/130) track these cases; the ones kept on purpose are listed under Known tradeoffs above.
- `command-alignment` does not evaluate Makefile variables or functions: a target defined through a variable (`$(BIN):`), and targets in files pulled in by an `include` with a variable or a wildcard (`include make/*.mk`, `include $(ROOT)/common.mk`), are not known, so a `make` command for one of them is reported as missing. Literal `include` paths are read.
- It checks how instructions are *written*, not whether an agent will follow them or whether the resulting code is correct. Human review still matters.
