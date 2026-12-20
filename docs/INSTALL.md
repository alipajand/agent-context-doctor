# Installation

`acd` is not published to npm yet. It will be published as `@alipajand/agent-context-doctor`.
**The npm package named `agent-context-doctor` is an unrelated project**; installing it does not give
you this tool and runs someone else's code.

Until then, run a release from GitHub. npm builds the CLI when it fetches it. Pin the release's
commit SHA, because tags can be moved: `fee3b581a507623076075919bbcef352f230713e` is `v1.3.0`.

## Requirements

- Node.js 22.12 or later.
- npm 11 or later to run it from GitHub. Node.js 24 ships npm 11. npm 10, the default on Node.js 22,
  exits with code 1 and no message when `npx` runs a package from git.

## Run with npx

```bash
npx --yes --allow-git=all \
  --package=github:alipajand/agent-context-doctor#fee3b581a507623076075919bbcef352f230713e \
  -- acd audit
```

`--allow-git=all` is required on npm 12, which refuses packages fetched from git by default
(`EALLOWGIT: Fetching packages of type "git" have been disabled`). npm 11 accepts the flag too.

## Global install

Prefer `npx`. On npm 11, a global install from git fails while building the CLI: npm runs the
`prepare` build as another global install, so TypeScript is never installed and the build stops with
`tsc: command not found`. On npm 12 it works:

```bash
npm install -g --allow-git=all github:alipajand/agent-context-doctor#fee3b581a507623076075919bbcef352f230713e
acd audit
```

## Project dev dependency (pnpm)

pnpm 11 and later refuse to build a git package that is not allowed in `pnpm-workspace.yaml`
(`ERR_PNPM_GIT_DEP_PREPARE_NOT_ALLOWED`), and then do not add it. Add the entry first:

```yaml
allowBuilds:
  '@alipajand/agent-context-doctor@https://codeload.github.com/alipajand/agent-context-doctor/tar.gz/fee3b581a507623076075919bbcef352f230713e': true
```

Then add the package and run it:

```bash
pnpm add -D github:alipajand/agent-context-doctor#fee3b581a507623076075919bbcef352f230713e
pnpm acd audit
```

## GitHub Actions

See [CI.md](CI.md) for a workflow, pull request annotations, SARIF upload, and baselines.
[agent-readiness-action](https://github.com/alipajand/agent-readiness-action) bundles the same engine
(`context-audit: 'true'`) with job summaries and PR comments, and downloads nothing at run time.

## From source

```bash
git clone https://github.com/alipajand/agent-context-doctor.git
cd agent-context-doctor
pnpm install
pnpm build
node dist/cli.js audit /path/to/repo
```

During development, `pnpm dev audit` runs the TypeScript source against the current directory. See
[CONTRIBUTING.md](../CONTRIBUTING.md) for the checks to run before a pull request.

## Library

The package also exports `auditRepo` and the report functions. After adding it as a dependency as
above, see [API.md](API.md#library-use).
