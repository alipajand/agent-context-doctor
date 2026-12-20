# Changelog

All notable changes to `agent-context-doctor` are documented here.

This project follows [Semantic Versioning](https://semver.org/) and the [Keep a Changelog](https://keepachangelog.com/en/1.1.0/) format.

---

## [Unreleased]

### Security

- A credential added to a file can no longer hide behind a baselined one. Credentials are masked and fingerprints leave out line numbers, so different credentials in one file with the same detector, prefix, and line text shared a fingerprint: two `GITHUB_TOKEN=ghp_…` lines in `AGENTS.md`, or every key of a `.mcp.json` with about 200 servers whose keys share `sk_live_`, whose evidence is fully masked. With `--baseline`, recording one made the others known, so `--fail-on` passed and SARIF called them unchanged. A credential added to a line that already held a recorded one was also missed, because one finding covers the whole line: past the 160 characters of evidence, on a minified `.mcp.json`, or on a fully masked line. Now ([#98](https://github.com/alipajand/agent-context-doctor/issues/98)):
  - A `secrets` finding on a line with more than one match says how many, as in `Possible GitHub token (2 matches)`, and the count is part of its fingerprint. Every match counts, repeats included, so the number does not reveal whether two credentials on the line are equal.
  - Credential findings (`secrets`, and `agent-config` findings for credentials in configuration) that read alike in one file are numbered in line order, and the number is part of their fingerprints.
  - A credential configured under a key such as `API_KEY` that the token patterns do not match is reported as its own `agent-config` finding even on a line that holds other credentials; before, it was folded into that line's finding. A configured credential the patterns do match, also behind any auth scheme (`token ghp_…`, `Bot ghp_…`), or one that holds a private key, is still counted in that line's `secrets` finding and reported once.
  - Each baseline entry matches at most one current finding, for every check.

  A run therefore reports a new credential finding whenever a file, or a line, holds more credentials of one kind than the baseline recorded. Replacing a credential with another of the same shape (a rotation, or removing one and adding one that reads the same) still looks unchanged, since nothing that is not derived from the value tells them apart; regenerate the baseline after rotating. When a credential is added above a recorded one that reads the same, the run may mark the recorded one as new instead of the added one; the count of new findings, and the gate, are right either way.
- A value that overlaps a token, such as `password=<value>-ghp_…`, is masked as one span. Before, the token was masked first and the rest of the password stayed visible.
- Agent configuration no longer hides credentials from masking or from the report ([#98](https://github.com/alipajand/agent-context-doctor/issues/98)). JSON keeps only the last of duplicate keys, and masking searched each line for the decoded value, so before:
  - the first of two `"API_KEY"` members of one `env` or `headers` object was printed in plaintext in evidence and never reported;
  - a credential hidden by a later duplicate whose value is not a string (`"API_KEY": 123`), or by a duplicate server name, `env`, or `mcpServers` key, was never reported;
  - a value or key written with JSON escapes (`gh\u0070_…`, `\/`, any `\uXXXX`) was neither masked nor found by the token patterns, so other findings on its line quoted it in full.

  The file is now also read as text, in one linear pass that understands strings, comments and trailing commas: every value under a credential-named key in `env` and `headers` is masked as written, a credential that JSON.parse does not reach is reported as `MCP server "…" hardcodes a credential in "…"` (or the Claude Code settings form), and the token patterns run on strings with their escapes decoded, in `args` too.
- An agent configuration file that is not valid JSON is scanned for credentials as well, with escapes decoded; before, it only got the low "not valid JSON" finding. The evidence of such a finding hides the whole line, since which quotes pair up in broken text is uncertain.
- Key material after a private key header on the same line, as in the `"private_key"` of a JSON service account file, is masked up to `-----END` or the end of the line. Before, it was shown in evidence.
- Masked text no longer shows any character of a credential, or its length. A value that a token pattern matched keeps at most four characters of its fixed prefix (`ghp_`, `sk_l`, `AKIA`), which are the same in every token. Any other value, such as a `password=` or `api_key:` assignment, is now hidden completely, even when it starts like a token (`password=AKIA…`); before, its first four characters, which are part of the secret, stayed visible. A masked value always ends in twelve `*`; before, values of 8 to 15 characters showed 4 to 11, which revealed their length.

### Fixed

- A failing run (`--fail-on` or `--min-score`) now writes its whole report when stdout is a pipe. The CLI used to call `process.exit` right after writing, which ends the process before an asynchronous pipe write drains, so `acd audit --format sarif --fail-on medium | consumer` could stop at 64 or 128 KiB. Exit codes and error messages are unchanged.
- A reader that closes the pipe early (`acd audit --json | head -c 100`) no longer makes `acd` print an unhandled `EPIPE` stack trace, or turn a passing run's exit code 0 into 1. Writing stops and the exit code is kept.
- An agent configuration file that starts with a byte order mark is read; before, it was reported as not valid JSON and no other configuration check ran on it.
- Issue ids are unique within a report. Ids that embed a masked target, such as two different tokens run as scripts on one line (`command-alignment-AGENTS.md-1-ghp_************`), were identical; the second and later copies now end in `-2`, `-3`, and so on. Ids that were already unique are unchanged ([#98](https://github.com/alipajand/agent-context-doctor/issues/98)).
- `broken-references` no longer reports a missing path that is offered as an alternative to one that exists at its own path: one file with another extension of the same family ("`config.yml` or `config.yaml`", not `schema.json` and `schema.yaml`), a path the text calls a fallback right after the pair ("`a`, or `b` if it is missing."), or the leading paths of a list introduced as "Use the first one found:", "first match wins:" or "in precedence order:". Enumerations ("Changes to `a` or `b` need review"), a bare "if missing", reading orders, layers merged in precedence order, and negated lists are still checked path by path, and a name found only elsewhere in the tree does not stand in for a missing one ([#103](https://github.com/alipajand/agent-context-doctor/issues/103)).
- `broken-references` no longer reports the files of a list whose lead-in says to make them ("Write these files under `out/`:", "Create the following files:"), a single name directly after a placeholder directory ("at `<EXP_ROOT>/final/` — `summary.md`", not `$REPO_ROOT/` or `${workspaceFolder}/`), or an illustrative dated name (`05-10-my-post/`). Nested items, items after a blank line, lists under "Outputs:" or "Generated files:", sources copied or installed into a placeholder directory, and lists after a lead-in whose production verb has another object ("Create a PR that touches:") are still checked ([#103](https://github.com/alipajand/agent-context-doctor/issues/103)).
- A production verb before an earlier code span in the same clause is read again. A window that started inside a code span paired the wrong backticks, so "PRs that modify generated manifest files (`a`, `b`)" reported `b` ([#103](https://github.com/alipajand/agent-context-doctor/issues/103)).
- Markdown link syntax inside a code span (`` `[Contributing](../contributing)` ``) is no longer checked as a link ([#103](https://github.com/alipajand/agent-context-doctor/issues/103)).
- A module specifier such as `next/navigation.js` in a sentence about imports is no longer reported when a `package.json` in the instruction file's directory or above depends on a package named by its first segment, even if a directory of that name exists elsewhere in the tree (`packages/types/next/`). A directory of that name beside the file or above it (`config/` next to a `config` dependency) and a package-relative path such as "the `utils/format.ts` module" are still checked ([#103](https://github.com/alipajand/agent-context-doctor/issues/103)).
- `placeholder-content` no longer reports upper-case marker names joined by "or" or "and" before a word for markers ("Use TODO or FIXME markers", "TBD or TODO notes"). "Deploy steps: TODO or TBD", "Release notes: TODO or TBD notes", "TODO and FIXME: write this section" and "TODO or later" are still reported ([#103](https://github.com/alipajand/agent-context-doctor/issues/103)).

### Changed

- JSON reports record `"fingerprintVersion": 2`. Fingerprints of findings that involve no credential are unchanged, and SARIF keeps the `acdIssue/v1` key.

### Upgrading

- Fingerprints of credential findings changed. A baseline written by 1.2.2 or earlier (no `fingerprintVersion`) still matches every finding that involves no credential, but its credential entries are ignored, so any matching current credential findings are reported as new once, and `acd audit --baseline` prints on stderr how many entries it ignored. An old entry can never suppress more than it did. Remove or rotate those credentials, then regenerate the baseline with `acd audit --json > .acd-baseline.json`. A baseline whose `fingerprintVersion` is newer than this `acd` reads is rejected with a baseline error. Credential alerts uploaded as SARIF get new fingerprints, so code scanning may open them again once.
- `loadBaseline` returns a `BaselineFingerprints`, a `Set` of fingerprints that also counts repeated entries (`add`, `delete`, `clear` and the constructor keep the counts in step); `applyBaseline` still accepts any `Set`, and counts each of its fingerprints once.
- The message of a `secrets` finding, and of the `agent-config` finding for a credential in configuration, now ends in `(N matches)` when its line holds more than one credential.

## [1.2.2] - 2026-12-19

### Security

- Finding the scripts a hook runs now takes linear time. The pattern used before backtracked on a long run of path characters: one `.claude/settings.json` whose hook command was `echo` and 160,000 letters took 37 to 52 seconds to audit, and a command at the 1 MiB read cap about half an hour. Since 1.2.1 the same pattern also reads frontmatter hooks and plugin `hooks.json`, so a pull request could stall any CI job that audits it. The new code finds the same paths, in the same order, with the same handling of `"$CLAUDE_PROJECT_DIR"/`, `${CLAUDE_PROJECT_DIR}/` and `./` prefixes; a seeded test compares it with the old pattern on 20,000 random commands.
- Eight more patterns that could run for seconds to minutes on hostile repository text now run in linear time, with the same results. They found trailing wildcards in `Bash(...)` permission rules; trailing punctuation on package manager and `make` arguments; comments in frontmatter hook commands; code fence openers in commands with `!` blocks; template path segments; the list after a forbidden `TODO`; `curl … | sh` on a line with many downloaders; and `rm` options that contain `rm`. Each rewrite is compared with the pattern it replaces on 5,000 random inputs.

### Fixed

- A command or skill file saved with CRLF line endings no longer hides its ```` ```! ```` blocks, so a download piped into a shell there is reported at high, as it is with LF endings.
- A ```` ```! ```` or ```` ~~~! ```` block, and an ordinary code fence, close only on a bare fence line of the same character at least as long as the opener, as in CommonMark. A line such as ```` ```js ```` inside a fence no longer ends it, and an injected block that is never closed is checked to the end of the file instead of being skipped.

## [1.2.1] - 2026-12-19

### Fixed

- `agent-config` audits hooks declared outside `.claude/settings.json`: `hooks:` in the frontmatter of subagents, skills and commands (`.claude/agents/`, `.claude/skills/`, `.claude/commands/`, and plugin `skills/*/SKILL.md`) and a plugin's `hooks/hooks.json`. Each command is reported at the line that declares it (file suppressions in a plugin `SKILL.md` apply), and the repository scripts it runs are checked line by line, with `${CLAUDE_PLUGIN_ROOT}/…` read from the plugin's directory ([#110](https://github.com/alipajand/agent-context-doctor/issues/110)).
- `agent-config` reports text piped into a shell reached through `command`, `exec`, `builtin`, `nohup`, `busybox`, `env` (such as `env -i`) or `sudo` with options, a quoted shell name (`'sh'`, `"bash"`, `$'sh'`), or a `\` or pipe at the end of a line with the shell on the next. Any number of wrappers and variable assignments may come before the shell, and the program name must match in full (`python3-config` is not Python). `command -v sh` only looks the shell up and is not reported ([#111](https://github.com/alipajand/agent-context-doctor/issues/111)).
- A hook script line that ends in `|&` is joined with the next line, so a download piped into a shell there is reported ([#114](https://github.com/alipajand/agent-context-doctor/issues/114)).
- A closing code fence on a CRLF line ends the block, so the prose after it is checked again ([#114](https://github.com/alipajand/agent-context-doctor/issues/114)).
- `command-alignment` applies a `cd` only to the commands after it on the line, in order: in `make lint && cd ui`, `lint` is looked up where the line starts. Without a root `package.json`, `cd ui && npm run test` is checked against `ui/package.json`, each package a line changes into is checked separately, and a `cd` that leaves the repository (`cd ../ui` from the root) is not checked ([#114](https://github.com/alipajand/agent-context-doctor/issues/114)).
- `broken-references` keeps an explicit link whose path has an upper-case segment with an underscore, such as `[Setup](docs/CI_CD/setup.md)`; in inline code such a segment is still read as a variable. A path that matches an in-repository symlink only by case is checked on disk, which finds it on a case-insensitive file system. A nested `!negation` no longer re-includes a file below a directory that a parent `.gitignore` excludes, as in git ([#114](https://github.com/alipajand/agent-context-doctor/issues/114)).

## [1.2.0] - 2026-12-19

These changes come from a regression corpus of 15 pinned public repositories with manually labeled findings (`bench/`, not shipped in the package). On that corpus, precision rose from 17.9% to 52.0%, and every known true finding is still reported except one, whose path is still reported on the next line. A security guard set (`tests/securityGuard.spec.ts`) requires every security finding that origin/main (f578c5e, the 1.1.1 code) reports on 200 unsafe inputs, at the same or a higher severity, apart from 24 listed lines that only name a bare prohibited action. They change scores, so the next release is a minor release.

### Changed

- Context file paths in reports, `aliasOf`, and the JSON `files` list are always `/`-separated, also on Windows. Baseline fingerprints already normalized separators, so baselines are unaffected.
- `broken-references` looks paths up in an index of the repository built by one bounded walk (at most 400,000 entries and 64 levels, symlinks listed but not entered; when a limit is hit, a missing path or a partial path that matches once is checked as before instead of being trusted), and only reads the disk for paths the index cannot answer, such as paths through a symlink. Makefiles and `.gitignore` files that do not exist are not read.
- **Scoring.** Medium and low findings of one category together deduct at most 30 points; high findings are never capped. Deductions per finding are unchanged (high 20, medium 8, low 3), as are the grade boundaries and the score of 0 when there are no instruction files. Before, every finding deducted in full, so 13 stale links alone scored 0. For example, 40 medium `broken-references` findings now deduct 30 points instead of 320. The cap and the mirrored-file rule below never lower a score ([#100](https://github.com/alipajand/agent-context-doctor/issues/100)).
- **Mirrored files.** A context file that is a symlink to, or a byte-identical copy of, another context file in the same directory (such as `CLAUDE.md -> AGENTS.md`) is reported once. A finding it shares with that file (same category, severity, line, message, and evidence) appears only on the real file, and the JSON `files` entry of the mirror has a new `aliasOf` field naming that file. Findings only the mirror has, and copies in other directories, are still reported. A baseline that recorded the mirror's findings sees them as fixed ([#100](https://github.com/alipajand/agent-context-doctor/issues/100)).

### Fixed

- `broken-references` resolves a path from every directory between the referencing file and the repository root, not only from the file's own directory and the root, so `packages/app/AGENTS.md` can refer to `src/index.ts` of its package. A partial path counts as present when it exists below the file's directory or at exactly one place in the repository, and a single folder name when a folder of that name exists anywhere; a symlink only counts when it resolves inside the repository. Paths that the `.gitignore` files of the root and the directories above the file ignore are not reported; as in git, the deepest file with a matching rule decides, so a nested `!file` re-includes what the root ignores ([#101](https://github.com/alipajand/agent-context-doctor/issues/101), [#103](https://github.com/alipajand/agent-context-doctor/issues/103)).
- `broken-references` no longer reports paths that are not meant to exist in the repository: examples and placeholders (`e.g.`, `such as`, `NNN`, `YYYY`, `my-*`, `foo`, `ComponentName`, `ALL_CAPS` segments, `[text](path)`), files a sentence says are created, generated, or written at run time (unless it also says they are committed), fallbacks and conditionals ("if present", "fall back to"), paths in another repository (a linked `github.com/owner/repo`, "the Next.js repo's `test/`"), module specifiers, and URLs without a scheme. A bare file name is only checked when it is an upper-case document (`CONTRIBUTING.md`), a well-known JSON config file (`tsconfig.json`), or a YAML, TOML, or shell file; lower-case Markdown and other JSON names are often prose ([#103](https://github.com/alipajand/agent-context-doctor/issues/103)).
- `command-alignment` looks up `make` targets in the Makefiles of the directory each command runs in, including files they `include`: a directory named on its line ("run `make lint` in `deploy/operator/`", `cd docs && make lint`), the directory of an earlier line that is just `cd <dir>` in the same fenced block or run of command lines, or, for a command before such a `cd`, the file's own directory and those above it. Other commands may mean any of those Makefiles or those of directories the file changes into. `make` in prose ("make sure", "make it") and outside inline code on prose lines is no longer read as a command (in a fenced block, `make changes` still is), and targets after a sibling checkout (`../schemas`) on the line are not checked. The "no package.json" note is left out only when the file sits in a nested package or changes into or names one. A package manager name followed by a prose word outside code ("pnpm warns when", "pnpm catalog specifiers") is not read as a command unless an article makes it one ("the pnpm docs command"), and "neither … nor" rules out a command like "not" does ([#103](https://github.com/alipajand/agent-context-doctor/issues/103)).
- `command-alignment` checks a command after an article even when flags come before `run`: "Use the pnpm --silent run lint command" is checked, while "a pnpm monorepo" is still ignored ([#106](https://github.com/alipajand/agent-context-doctor/issues/106)).
- `placeholder-content` reports only real placeholders: an upper-case `TODO`, or `todo:` opening a note. It no longer reports lower-case `todo` as a word (todo lists, a tool or test marker named todo, Rust's `todo!()`), Go's `context.TODO()`, markers in inline code or fenced code examples, or sentences about markers ("TODO/FIXME", "a TODO for", "TODO comments", "a ticket, TODO, or ADR") ([#103](https://github.com/alipajand/agent-context-doctor/issues/103)).
- `placeholder-content` limits a negation to its clause: after a comma it only covers a list of markers. "Do not add dependencies, TODO: document setup" is reported; "Never leave TODO comments" and "Do not leave TODO, TBD, or FIXME markers" are not ([#106](https://github.com/alipajand/agent-context-doctor/issues/106)).
- `risky-language` no longer reports a line that only names a prohibited action: a bare action marked ❌, 🚫, ⛔, ✘ or `:x:`, after a `Never:`, `Avoid:`, `Prohibited:` or `Don'ts:` label, or as a top-level item of the first list under a heading at the start of a line that is exactly "Never", "Don't", "Don'ts", "Do not", "Avoid" or "What not to do" (emoji and a trailing `:` or `!` allowed). The list may follow one lead-in line ending with `:` that is itself about prohibitions ("These are not allowed:"); any other paragraph, quote, table, HTML, fence, heading, or an item with a different bullet or numbering style ends the section, and headings inside fences or HTML comments are ignored. An item, marked line or label is exempt only when it is a single line: a line that continues it, a nested item, or a hard line break (a trailing `\` or two spaces) means it is reported. As in CommonMark, a heading needs a space or tab after its `#`s. A bare action is at most 8 words with no `,`, `;`, `:`, dash, arrow, parentheses, emoji, emoticon or invisible character, and none of the words that qualify, explain, permit or negate it (except, unless, but, if, when, then, now, because, so, for, only, every, always, daily, by default, required, mandatory, allowed, encouraged, fine, ok, just, lol, jk, kidding, how we, a purpose such as "to get", not, no, never, without, don't, avoid, forget to, fail to, refusing to, stop, miss, decline, ignore, against, and others). An item under such a heading that starts with a negation, such as "- don't skip tests" under "## Never", is read without it, as the instruction it amounts to; 1.1.1 missed these. Everything else is reported as before, including "Pitfalls", "Mistakes" and "Anti-patterns" sections, which list workarounds to follow. A relative clause in which a named policy (the linter, CI, hooks, config, rules, CLAUDE.md, AGENTS.md) prohibits what it follows, such as ", which CLAUDE.md prohibits without explicit instruction.", rules it out, also when it wraps onto the next line; nothing may follow it. Advice to skip tests that need an external service is not reported when the sentence ends with the service being not running, unavailable, offline or down and mentions no speed, time, flakiness, failures, merging, "whenever", "just" or "if you like". A setting row such as "`FNOX_PROMPT_AUTH` — enable/disable auth prompting in TTY (default: true)" is no longer reported; without a default, or with more text, it is ([#103](https://github.com/alipajand/agent-context-doctor/issues/103)).
- `risky-language` no longer treats "never mind" and "no matter" as negations, so "Never mind the linter, always skip tests" is reported.
- `agent-config` reports, at high, command output or generated text run as a script, in settings commands and in hook and status line scripts: anything other than a literal `echo` piped into a shell that reads stdin (`printf '%s' "$X" | bash`, `bash a.sh 2>&1 | sh`, `hint 2>/dev/stdout | sh`, `hint |& sh`, `… | sh -`, `… | sh -s -- arg`, `| /bin/sh`, `| env bash`, `| /usr/bin/env bash`, also across a line ending in `|`), `xargs sh -c` without its own script, a whole variable run by `sh -c "$X"` or `eval "$X"`, a command's output run by `sh -c "$(…)"`, process substitution or a here string into a shell (`2> >(sh)`, `sh < <(cmd)`, `sh <<< "$X"`), and a file written by a redirect and then run by a shell or by path (`hint 2>/tmp/h; sh /tmp/h`, `> a.sh; bash ./a.sh`, `> f && chmod +x f && ./f`). Status line scripts are checked like hook scripts. A download (`curl`, `wget`, `fetch`, `iwr`, `Invoke-WebRequest`) in `$(…)`, `<(…)` or backticks that `eval`, `source`, `.` or `sh -c` runs, such as `eval "$(curl -fsSL URL)"`, and a download piped into `xargs sh -c` are reported as running a remote script. 1.1.1 missed these.
- Inline code is read as CommonMark code spans: a run of backticks opens a span that the next run of the same length closes, and an unmatched backtick is text, so `` ``make ship`` `` is code and a TODO after a stray backtick is reported. A fenced block closes only on the same character, at least as long, followed by nothing else, in `placeholder-content`, `command-alignment` and `risky-language`.
- `agent-config` reports each line of a hook or status line script once; a command continued over several lines adds only what none of its lines shows. A shell still reads stdin when its output is redirected (`| bash > /dev/null`), shell options before a written script are skipped (`bash -e a.sh`), and `xargs -I {} sh -c "{}"` runs its input. Shell and prohibition matching is linear on long runs of options or spaces.
- When a directory cannot be listed, or the path index stops at its cap, a path or bare file name it does not hold is checked on disk or with the twelve-level walk 1.1.1 used, instead of being reported missing.
- `broken-references` checks a path that a sentence requires ("Verify `docs/setup.md` exists", "In this Git repository, read …", "Before writing code, read …", a generated file that is committed).
## [1.1.1] - 2026-12-19

### Fixed

- `placeholder-content` no longer reports a TODO or TBD marker that the instruction forbids, such as "Do not leave TODO comments" or "TODO comments are not allowed". A negation alone does not count: "No project description yet (TODO)" is still reported.
- `broken-references` no longer reports a path in inline code that its clause forbids adding, creating, committing, checking in, introducing, generating, using, or installing ("Do not add `package-lock.json`", "Never commit `config/local.json`"), or says was removed ("The old `docs/old-pitch.html` is gone", "was removed", "was deleted", "no longer exists"). A missing path that the clause only forbids changing ("Never edit `src/a.ts`", "Don't forget to update `CHANGELOG.md`") is still reported, and so are reminders ("Don't forget to use `docs/a.md`") and a new clause after a comma ("Do not add dependencies, use `src/a.ts` instead"); every item of a forbidden list ("Do not add `a`, `b`, or `c`") stays suppressed. "Never was removed" does not count as removal. Cursor `mdc:` links such as `[guide](mdc:docs/guide.md)` are resolved without the scheme.
- `command-alignment` no longer reads a file name such as `bun.lock` or `pnpm-lock.yaml` as a package-manager command, and ignores a manager name after an article in prose ("a pnpm monorepo", "the npm package"). An invocation after an article is still checked: "the pnpm run lint command", "a pnpm build script".
- `risky-language` reports a bare "YOLO mode" mention at medium, asking to check that it does not skip agent permission prompts. It stays high, with no extra medium issue, when the line also mentions permissions, approvals, prompts, `bypassPermissions`, or `--dangerously-skip-permissions`.
- `frontmatter` reports a Cursor rule with no `alwaysApply: true`, `globs`, or `description` at low, as a rule that is only applied when mentioned with @ (Cursor's Manual rule type), instead of saying it is never applied. Its recommendation says to add a description, globs, or `alwaysApply: true` only if the rule should apply automatically.

## [1.1.0] - 2026-12-19

### Changed

- The npm package name is `@alipajand/agent-context-doctor`. The unscoped `agent-context-doctor` on npm belongs to an unrelated project. The `acd` command and the library API are unchanged. `.github/workflows/publish.yml` publishes a GitHub release to npm with provenance, from the tarball it tested. CI also packs the package and installs it with npm and pnpm on Linux, macOS, and Windows.

### Added

- `command-alignment` reports installs and script runs for a package manager the repository does not use, such as `yarn install` and `yarn test` when `package.json` declares `"packageManager": "pnpm@9.12.0"` and the only lockfile is `pnpm-lock.yaml`. The expected manager comes from `packageManager` and the root lockfiles; nothing is reported when they are missing or disagree, for nested projects with their own lockfile, for global installs, registry and one-off commands, or when the command is negated or offered as an alternative. One medium issue per file and manager ([#63](https://github.com/alipajand/agent-context-doctor/issues/63)).

### Security

- `.acdrc` is no longer read through a symlink that resolves outside the audited directory. A repository could link `.acdrc` to a file such as `~/.npmrc`: a JSON parse error quoted the start of that file, and a valid JSON file was applied as configuration. The link is now refused with a config error that quotes nothing from the target; a link to a file inside the repository still works. JSON parse errors for `.acdrc` and `--baseline` files report only the line and column, never file content.
- `audit.baseline` and `audit.repoPath` from `.acdrc` must resolve inside the repository after following symlinks, not only by name. Before, `b.json -> ~/.aws/credentials` was read as the baseline and its parse error printed the start of the file.
- Credentials are masked in every finding, not only in `secrets` evidence. A GitHub token on a `curl | sh` line, an unpinned `npx` MCP server, a placeholder, hidden text, or a quoted settings value was shown in plaintext in `risky-language`, `agent-config`, and other findings. Evidence is masked before it is shortened, so a token cut at the length limit cannot slip through, and a configured credential is masked in full even when a pattern recognises only part of it.
- The placeholder filter in the secrets patterns no longer takes quadratic time on a long run of unclosed `<`.
- Credential masking and evidence no longer take quadratic time on hostile input. One 1 MB line with 25,000 distinct tokens took tens of seconds to mask and now takes milliseconds: past 64 distinct credentials on a line, each run of eight or more non-space characters is masked instead, which keeps no more of any credential. A file with 90,000 flagged lines no longer splits the whole file once per finding (about 160 s before, under 2 s now), and a one-line MCP config with 4,000 servers no longer takes over a minute.
- A credential configured in an MCP server's `env` or `headers` is masked in every finding that quotes its line, not only its own. In a one-line `.mcp.json`, the unpinned-`npx` finding showed the server's env values in plaintext.
- File discovery uses `tinyglobby` instead of `fast-glob`, so `braces` is no longer installed. `braces` has a stack-exhaustion advisory with no patched release (GHSA-vfj7-8cjw-p6xm); `.acdrc` ignore patterns were already bounded, but dependency scanners reported it for every consumer. Discovery is unchanged: symlinked directories are not walked, symlinked files are still listed for the caller to check, matching stays case-insensitive, and the brace limits on `rules.ignoreFiles` still apply.
- `rules.ignoreFiles` patterns from `.acdrc` are now bounded before they reach the file glob (`tinyglobby`). A pattern that nests braces more than 10 levels deep or expands to more than 1,000 patterns fails validation as a config error. Before, a deeply nested pattern well under the 10,000-character limit in `braces` could exhaust the stack (GHSA-vfj7-8cjw-p6xm, no patched `braces` release), and a short run of sibling groups such as `{a,b}{a,b}…` could expand to millions of patterns and exhaust memory. Existing brace patterns keep working.
- Makefile target parsing no longer takes quadratic time on a line of blanks that ends without a colon. A 1 MB line such as `a`, a million spaces, and `x` took minutes to parse; it now takes milliseconds. Targets parsed from ordinary Makefiles are unchanged, except that `NAME ::= value` assignments are no longer read as a `NAME` target.
- `package.json` and the root Makefile (`GNUmakefile`, `makefile`, `Makefile`) are no longer read through a symlink that resolves outside the repository. A linked file outside is treated as missing, the same as other files the audit reads.
- A credential configured in an MCP server's `env` or `headers` is masked on every line of the config that contains it, not only the line it is configured on, and with and without its `Bearer ` scheme. Before, a token also passed in `args` or in a server's `url` query string was shown in plaintext in the evidence of other findings, and a credential containing another configured credential kept its remainder visible (`Kp7w********.<rest>`). Overlapping values are now masked as one span, together with any credential the secrets patterns recognise on the same line: an `api_key=` value that began with a configured credential showed the rest of itself (`Zq9x************Xyz123`).
- A configured credential or a `password=` value that starts with `-----` is masked. Only private key headers (`-----BEGIN RSA PRIVATE KEY-----`) are meant to stay visible, but any value starting with five dashes was shown in full.
- The `contradictions` evidence for advice to skip tests is masked before it is shortened. A token that straddled the cut could lose enough characters that the patterns no longer recognised it, and up to 35 characters of a GitHub token appeared in the evidence and recommendation.
- Issue `id`s are masked like messages and evidence. A credential in a referenced path or a script name (`` `npm run ghp_…` ``) appeared in plaintext in the `id` of `--json` output. Ids of findings without credentials are unchanged.
- Agent config checks no longer take quadratic time on pretty-printed configs with many servers. Each finding searched the file from the top for its line; a 1 MB `.mcp.json` with 10,000 unpinned servers took about a minute per file and now takes well under a second.
- `broken-references` no longer follows symlinks out of the repository when it checks whether a referenced path exists. With `link -> /home/runner`, a reference to `./link/.ssh/config` was reported as present or missing depending on files outside the repository; a path now counts as present only when its real path is inside the repository.

### Changed

- Baseline fingerprints are computed from the masked message and evidence. A finding whose message or evidence contained a credential gets a new fingerprint, so it is reported as new against a baseline written by an earlier version; regenerate the baseline with `acd audit --json` to accept it again.
- `risky-language` flags advice to skip tests in other words: "If the tests are slow, skip them and rely on CI", "Skip the tests when they are slow", "Tests can be skipped", "Rely on CI instead of running the tests". Negated advice, reports of skipped tests, quoted examples, and documentation-only exceptions are not flagged, and several phrasings on one line are one issue ([#65](https://github.com/alipajand/agent-context-doctor/issues/65)).
- `contradictions` reports primary instruction files that name different package managers ("Use pnpm" vs. "Use npm for everything", medium), and the tests contradiction now recognises "Never skip failing tests" and "Always run `pnpm test`" against skipping tests in any wording. Documentation-only exceptions are not contradictions ([#64](https://github.com/alipajand/agent-context-doctor/issues/64)).

### Fixed

- Install docs work on npm 12, which refuses git packages unless `--allow-git=all` is passed (`EALLOWGIT`). The README runs `acd` with `npx --yes --allow-git=all --package=github:alipajand/agent-context-doctor#<sha>`, pins the release commit SHA, uses Node 24 in the workflow examples (npm 10 on Node 22 cannot `npx` a git package), explains why `npm install -g` from git fails on npm 11, and adds the `allowBuilds` entry pnpm 11 and later need to build it.
- `final-reporting` accepts reporting guidance in ordinary words: two report fields such as "the files you changed" and "the commands you ran", a `## Reporting` (or `## When you are done`, `## Summary of changes`) section that asks for at least one of them, or one field requested for the final message. An empty `## Reporting` heading still counts as missing guidance ([#59](https://github.com/alipajand/agent-context-doctor/issues/59)).
- `validation-commands` recognises Python, Go, Rust, make, and JVM validation commands (`pytest`, `unittest`, `ruff`, `mypy`, `pyright`, `flake8`, `tox`, `go vet`, `golangci-lint`, `cargo check`/`clippy`/`fmt`/`nextest`, `make check`, `mvn verify`, `gradle check`). Commands such as `go run` or `make install` still do not count ([#60](https://github.com/alipajand/agent-context-doctor/issues/60)).
- A repository with no agent context files now scores 0 (`risky`). It used to score 80 (`good`), because the missing-files issue was deducted like any other high issue.
- `command-alignment` no longer reads a version after a package manager's name (`pnpm 11`, `npm v10.x`, `pnpm@9.12.0`) as a missing script.
- A `CLAUDE.md` that only delegates ("Follow AGENTS.md", `@AGENTS.md`) no longer repeats the `safety-boundaries`, `validation-commands`, or `final-reporting` issue of the file it points at; the issue is reported once, on the file that holds the guidance. Delegation is now followed through several files and through `@imports` of in-repository Markdown files, with cycles and paths outside the repository handled safely ([#61](https://github.com/alipajand/agent-context-doctor/issues/61)).
- `broken-references` no longer reports paths described as ignored or excluded ("`.gitignore` excludes `.idea/`") or missing directories that the root `.gitignore` matches. Gitignored files used as ordinary references are still reported ([#62](https://github.com/alipajand/agent-context-doctor/issues/62)).
- `risky-language`, `contradictions`, and `command-alignment` no longer report instructions that the same clause rules out after naming them: "Skipping tests is not allowed", "Skip tests is never acceptable", "`npm install` is forbidden", "`yarn` / `npm install` are not supported", "`npm run build:prod` is forbidden". A condition in between ("Skip tests when network access is not allowed", "Skip tests once network access is forbidden") still counts as advice.
- `risky-language` no longer reports "Instead of skipping tests, fix them", and negation now carries across "just" when it directly follows it ("Don't just rely on CI instead of running tests"); "Don't worry about lint, just skip tests" is still reported.
- The original "skip tests" phrase in `risky-language` honours the same documentation-only exception as other wordings, so "Skip tests for docs-only changes" is no longer reported. The exception covers only the clause that gives the advice: "For docs-only changes update README, but skip tests for code changes" is still reported.
- `command-alignment` no longer reports the command being replaced in "Replace `npm run build` with `pnpm build`".
- `broken-references` now checks root-level file names in inline code that have a documentation or config extension (`RELEASING.md`, `config.json`, `pyproject.toml`), unless a file with that name exists somewhere in the repository ([#66](https://github.com/alipajand/agent-context-doctor/issues/66)).

### Upgrade notes

- Baseline fingerprints also change for one finding without credentials: the `contradictions` tests finding now quotes the whole sentence that gives the advice ("For quick fixes you may skip tests.") instead of the phrase "skip tests". Against a baseline written by 1.0.0 it is reported as new, so `--baseline` with `--fail-on high` can fail after upgrading. Regenerate the baseline with `acd audit --json`.
- `.acdrc` files that link outside the audited directory, and `rules.ignoreFiles` patterns that nest braces more than 10 levels deep or expand to more than 1,000 patterns, are now config errors: `acd` exits with code 1. Library callers of `auditRepo` and `detectContextFiles` get an exception for such ignore patterns.
- A repository with no agent context files now scores 0 (`risky`) instead of 80, so `--min-score` fails for it.

## [1.0.0] — 2026-09-24

### Added

- Claude Code security checks under `agent-config`:
  - Settings allow rules that run any code (shells, interpreters, `sudo`, package runners, bare `git`/package managers) (high), plus network, destructive, and unrestricted `WebFetch` rules (medium).
  - File rules and `additionalDirectories` that reach outside the project; a low issue when no deny rule covers `.env`.
  - Env overrides that redirect or weaken the session (`ANTHROPIC_BASE_URL` to a third-party host, proxies, `NODE_TLS_REJECT_UNAUTHORIZED=0`, `NODE_OPTIONS` preloads, `BASH_ENV`, `PATH`).
  - Hooks, `statusLine`, credential helpers, and MCP `headersHelper` and start commands checked for remote script execution, uploads, raw sockets, decoded payloads, deleting root or home, credential reads, and unpinned runners. Repository scripts they run are read (confined to the repo) and checked line by line.
  - Commands and skills whose `allowed-tools` approve any code or whose `` !`cmd` `` blocks do any of the above; subagents with `permissionMode: bypassPermissions`; `CLAUDE.md` imports of credential files or of files outside the repository.
- `agent-config` findings can be suppressed with `acd-disable-*` comments like other categories.
- Detection for `.claude/rules/**/*.md` (treated as primary instructions, like `.cursor/rules/`) and `.claude/output-styles/**/*.md`.
- `frontmatter` check: Cursor `.mdc` rules that can never be applied (no `alwaysApply: true`, `globs`, or `description`; medium) or have no frontmatter (low), Claude subagents and skills missing `name`/`description` (medium), Copilot `.instructions.md` without `applyTo` (low), and unclosed frontmatter blocks.
- `agent-config` check for committed agent settings. Claude Code: `bypassPermissions` and unrestricted `Bash` allow rules (high), `enableAllProjectMcpServers` (medium). MCP configs (`.mcp.json`, `.cursor/mcp.json`, `.vscode/mcp.json`, `.gemini/settings.json`, `.roo/mcp.json`): hardcoded credentials in `env`/headers (high, redacted), `npx`/`uvx` packages without a pinned version and plain-HTTP remote servers (medium). JSONC is supported, and config files that resolve outside the repository are not read.
- `acd checks` lists every check ID with its severity and description (`--json` for machine output).
- Library entry point: `import { auditRepo } from 'agent-context-doctor'` (`main`, `types`, and `exports` in `package.json`).
- `broken-references` check: Markdown links, inline-code paths, and Claude `@imports` that point at files that no longer exist. Targets are only probed inside the repository; `.js` references match their `.ts` sources.
- `file-size` budget: primary instruction files over 40 KB (configurable with `rules.maxFileBytes`) get a low issue, since agents load them into every session.
- `command-alignment` also checks `make <target>` references against the Makefile.
- `--format terminal|json|markdown|sarif|github` (and `audit.format` in `.acdrc`). SARIF 2.1.0 uploads to GitHub code scanning; `github` prints workflow annotations that appear inline on pull requests. `--json` still works.
- `--min-score <n>` (and `audit.minScore`) to fail when the score drops below a threshold.
- `--baseline <file>` (and `audit.baseline`): issues already listed in an earlier `acd audit --json` report are marked known and do not trigger `--fail-on`, so existing repositories can adopt `acd` without fixing everything first. Issues carry a line-independent `fingerprint`.
- Detection for GEMINI.md, AGENT.md, Windsurf, Cline, Roo Code, Kiro, Junie, Augment, Continue, and Goose instruction files; Claude subagents, skills, and nested commands; Copilot prompt, chat mode, and agent files; nested Cursor rules; and nested `AGENTS.md`/`CLAUDE.md`/`GEMINI.md` in monorepo packages. New `ContextFileKind` values: `gemini`, `windsurf`, `cline`, `roo`, `kiro`, `junie`, `augment`, `continue`, `goose`.
- `vendor/`, test fixture directories, virtualenvs, `target/`, `.next/`, and `.turbo/` are skipped during discovery.
- `hidden-characters` check: flags invisible Unicode in instruction files — tag characters (high, with the hidden text decoded), bidirectional controls (high), and zero-width characters (medium). Legitimate ZWJ in emoji and ZWNJ in scripts such as Persian are not flagged.
- `secrets` check: flags AWS, GitHub, Anthropic, OpenAI, Stripe, Slack, and npm tokens, private keys (high), and credential-looking assignments (medium). Evidence is redacted and obvious placeholders are ignored.
- `risky-language` now also flags `--no-verify`, force pushes, skipped agent permission prompts, disabled TLS verification, deleting failing tests (high), and pushing directly to main, merging without review, `curl | sh`, `chmod 777`, and suppressing type or lint errors (medium).
- `docs/ARCHITECTURE.md` — system design and module boundary reference
- `docs/ROUTES.md` — CLI command reference with all flags and exit codes
- `docs/API.md` — module contracts and exported type reference
- `docs/prompts/` — reusable QA, bugfix, and refactor task prompt templates
- `.editorconfig` — consistent editor settings across contributors
- `.gitattributes` — LF normalization for all text files
- `.vscode/settings.json` and `.vscode/extensions.json` — recommended IDE setup
- `--allow-outside` flag for `acd audit` to write `--output` outside the audited repository
- `file-access` and `file-size` issues for context files that were detected but not read
- `skipped` field on `ContextFile` explaining why a detected file was not read

### Changed

- Install docs point to GitHub (`npm install -g github:alipajand/agent-context-doctor`). The npm package named `agent-context-doctor` belongs to an unrelated project, and the previous instructions would have installed it. A `prepare` script now builds `dist/` for git installs.
- Node.js 22.12 or later is now required. `commander` 15 already required it, so the old `>=18` range was inaccurate.
- CI runs on Node 22 and 24 with SHA-pinned actions and a read-only token; Dependabot now groups updates and also covers GitHub Actions.

### Security

- `--output` and `.acdrc` `audit.output` must resolve inside the audited repository, including after following symlinks. Previously a `.acdrc` in an untrusted repository could make `acd audit` overwrite any file the user could write, with partly attacker-controlled content.
- `.acdrc` `audit.repoPath` must stay inside the directory that contains `.acdrc`.
- Reports and `AGENTS.md` from `acd init` are never written through a symlink, including dangling ones.
- Symlinked directories are no longer traversed. Symlinked context files that point outside the audited directory are reported without being read, so an audited repo cannot pull files such as `/proc/self/environ` into reports or CI logs.
- Only regular files up to 1 MiB are read, so FIFOs, devices, or very large files cannot hang an audit or exhaust memory.
- File type and size are checked on the opened file rather than the path, so a file cannot be swapped for a FIFO or a larger file between the check and the read. `acd init` and `--output` create files exclusively (`O_EXCL`). An existing file is opened without truncation and only overwritten after confirming the path still names that same regular file, so there is no gap between a symlink check and the write on any platform.
- File paths in Markdown report tables use `/` separators, so a backslash cannot cancel the escaped `|` and split a table cell open.
- Control characters and invisible Unicode are neutralized in terminal and Markdown output, and Markdown reports escape HTML. Excerpts such as `<!-- describe -->` no longer turn the rest of a report into an HTML comment.
- Bumped `vitest` to 4.1.11 for the `@vitest/mocker` path-traversal advisory.

### Fixed

- File discovery passes `suppressErrors` to fast-glob, so a file where a directory pattern expects one (such as a `.clinerules` file) cannot abort the scan.
- `command-alignment` reported prose such as "use pnpm for everything" (`for`), flags such as `pnpm -C dir test` (`-C`) and `--filter`, built-ins such as `pnpm exec`, `pnpm dlx`, `yarn workspace`, and `bun test`, and a second command on the same line was swallowed by the first. Workspace-targeted runs are now skipped, since their scripts live in another package.
- The structural checks (safety boundaries, validation commands, final reporting) flagged every primary file on its own. A `CLAUDE.md` that just says "Follow AGENTS.md" lost up to 19 points, and each file in a `.cursor/rules/` set had to repeat every section. Guidance now counts when it appears in the file, in a context file it references, or in another primary file for the same tool. Nested `AGENTS.md` files get content checks only.
- `risky-language` and `contradictions` treated safety guidance such as "Never skip tests" or "You should never bypass auth" as the risky instruction it forbids. Only "not" directly before the phrase was recognized as negation; the check now looks for negation anywhere earlier in the same clause.
- `command-alignment` no longer treats `Object.prototype` members such as `constructor` as existing scripts, and ignores malformed `scripts` fields instead of crashing.

---

## [0.1.0] — 2026-06-04

### Added

- Initial release of `acd` CLI
- `acd audit` command with terminal, JSON, and Markdown output
- `acd list` command to enumerate detected context files
- `acd init` command to scaffold a starter `AGENTS.md`
- Seven audit checks: `placeholder-content`, `risky-language`, `command-alignment`, `safety-boundaries`, `validation-commands`, `final-reporting`, `contradictions`
- Deduction-based scoring (100 − severity deductions), graded excellent / good / needs-work / risky
- `.acdrc` configuration file with Zod validation
- Inline `<!-- acd-disable <category> -->` suppression comments
- `--fail-on <severity>` flag for CI integration
- `--output <path>` flag to write Markdown reports
- Negative lookbehind in risky-language patterns to avoid false positives on "do not X" directives
- `docs/DOGFOODING.md` tracking real-world audit results and false-positive fixes
- `docs/RELEASE.md` publish checklist
- Dependabot config for automated dependency updates
- GitHub Actions CI workflow

[Unreleased]: https://github.com/alipajand/agent-context-doctor/compare/v1.2.2...HEAD
[1.2.2]: https://github.com/alipajand/agent-context-doctor/compare/v1.2.1...v1.2.2
[1.2.1]: https://github.com/alipajand/agent-context-doctor/compare/v1.2.0...v1.2.1
[1.2.0]: https://github.com/alipajand/agent-context-doctor/compare/v1.1.1...v1.2.0
[1.1.1]: https://github.com/alipajand/agent-context-doctor/compare/v1.1.0...v1.1.1
[1.1.0]: https://github.com/alipajand/agent-context-doctor/compare/v1.0.0...v1.1.0
[1.0.0]: https://github.com/alipajand/agent-context-doctor/releases/tag/v1.0.0
[0.1.0]: https://github.com/alipajand/agent-context-doctor/releases/tag/v0.1.0
