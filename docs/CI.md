# CI usage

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
      # 2da7fd5a4d73d3d0f197290f0d5ce1b8a95bcc9f is v1.4.0. Pin the commit SHA: tags can be moved.
      # --allow-git=all is required on npm 12, which refuses git packages by default.
      - run: npx --yes --allow-git=all --package=github:alipajand/agent-context-doctor#2da7fd5a4d73d3d0f197290f0d5ce1b8a95bcc9f -- acd audit --fail-on high
```

To produce a report artifact, add `--output docs/agent-context-report.md` (and `--json` if you also want machine-readable output).

## Inline annotations and code scanning

`--format github` prints workflow annotations, so findings show up on the pull request diff:

```yaml
      - run: npx --yes --allow-git=all --package=github:alipajand/agent-context-doctor#2da7fd5a4d73d3d0f197290f0d5ce1b8a95bcc9f -- acd audit --format github --fail-on high
```

`--format sarif` prints SARIF 2.1.0 for GitHub code scanning:

```yaml
    permissions:
      contents: read
      security-events: write
    steps:
      # ... checkout and setup-node as above ...
      - run: npx --yes --allow-git=all --package=github:alipajand/agent-context-doctor#2da7fd5a4d73d3d0f197290f0d5ce1b8a95bcc9f -- acd audit --format sarif > acd.sarif
      - uses: github/codeql-action/upload-sarif@v4
        with:
          sarif_file: acd.sarif
          category: agent-context-doctor
```

## Adopting in an existing repository

Record today's findings once and fail only on new ones:

```bash
acd audit --json > .acd-baseline.json   # commit this file
acd audit --baseline .acd-baseline.json --fail-on high
```

Issues are matched by category, file, message, and evidence rather than line number, so editing other parts of a file does not make old findings look new. Each recorded issue matches at most one current issue. Credential findings that read the same in one file are numbered, and a line with several credentials names how many, so a run reports a new credential finding whenever a file, or a line, holds more credentials of one kind than the baseline recorded. A credential replaced in place by another of the same shape (a rotation) still looks unchanged, because telling them apart would take data derived from the value: regenerate the baseline after rotating. Known issues are still reported (marked `(known)`) and still count toward the score; they just don't trigger `--fail-on`.

A baseline written by 1.2.2 or earlier has no `fingerprintVersion`: its credential entries are ignored, so any matching current findings are reported as new once, with a note on stderr. Regenerate the baseline after reviewing them. See [Baseline](../README.md#baseline) for details.

[agent-readiness-action](https://github.com/alipajand/agent-readiness-action) bundles the same engine
(`context-audit: 'true'`) with job summaries and PR comments, and downloads nothing at run time.
