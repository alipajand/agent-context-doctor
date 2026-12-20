# Installation

`acd` is published to npm as `@alipajand/agent-context-doctor`.
**The npm package named `agent-context-doctor` is an unrelated project**; installing it does not give
you this tool and runs someone else's code.

## Requirements

- Node.js 22.12 or later.

## Run with npx

```bash
npx @alipajand/agent-context-doctor@1.4.0 audit
```

Pin the version in scripts and CI. A published npm version never changes.

## Project dev dependency

```bash
npm install --save-dev @alipajand/agent-context-doctor@1.4.0
npx acd audit
```

With pnpm:

```bash
pnpm add -D @alipajand/agent-context-doctor@1.4.0
pnpm acd audit
```

## Global install

```bash
npm install -g @alipajand/agent-context-doctor@1.4.0
acd audit
```

## Check where a release came from

Each release is published by this repository's `.github/workflows/publish.yml` from the release tag,
with [npm provenance](https://docs.npmjs.com/generating-provenance-statements). In a project that
has the package installed, `npm audit signatures` checks the registry signature and the provenance
attestation. The package page on npmjs.com links the provenance to the commit and the workflow run.

## From GitHub, pinned to a commit

To run a commit that is not on npm, or to avoid the registry, run it from GitHub with npm 11 or later
(npm 10, the default on Node.js 22, exits with code 1 and no message when `npx` runs a package from
git). Pin the commit SHA, because tags can be moved: `2da7fd5a4d73d3d0f197290f0d5ce1b8a95bcc9f` is `v1.4.0`.

```bash
npx --yes --allow-git=all \
  --package=github:alipajand/agent-context-doctor#2da7fd5a4d73d3d0f197290f0d5ce1b8a95bcc9f \
  -- acd audit
```

`--allow-git=all` is required on npm 12, which refuses packages fetched from git by default. pnpm 11
and later also refuse to build a git package until it is allowed in `pnpm-workspace.yaml`:

```yaml
allowBuilds:
  '@alipajand/agent-context-doctor@https://codeload.github.com/alipajand/agent-context-doctor/tar.gz/2da7fd5a4d73d3d0f197290f0d5ce1b8a95bcc9f': true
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
