# Releasing

The npm package is `@alipajand/agent-context-doctor`. The unscoped `agent-context-doctor` on npm is
an unrelated project: never publish to it or tell users to install it.

## Steps

1. Open a release pull request that sets `version` in `package.json` and `VERSION` in
   `src/version.ts`, and moves the `[Unreleased]` changelog entries under the new version. Merge it
   after CI passes. CI packs the package and runs `scripts/smoke-pack.mjs` on Linux, macOS, and
   Windows with Node 22 and 24.
2. Tag the merge commit with the full version and push only that tag. Never move or re-create a
   version tag.

   ```bash
   git tag -s v1.1.0 -m "agent-context-doctor 1.1.0" <merge-commit>
   git push origin v1.1.0
   ```

3. Publish a GitHub release for the tag, with the changelog section as its notes.
   `.github/workflows/publish.yml` then checks that the tag is on `main`, runs every check, packs
   and smoke-tests the package, and uploads the tarball. After the `npm` environment's approval,
   the `publish` job, which runs no project code, checks the tarball's hash, publishes it with
   provenance, and checks that the registry's integrity hash matches it.
4. Check the published package from a clean directory:

   ```bash
   npx --yes @alipajand/agent-context-doctor@1.1.0 --version
   npm audit signatures
   ```

5. Update the install instructions in `README.md`, `docs/INSTALL.md`, and `docs/CI.md` (pinned commit SHA and versions) in a follow-up
   pull request, only after step 4 passes.

## One-time setup (repository owner)

These are repository and npm settings, so they are not in this repository's files. Steps 1 and 2
are done; steps 3 and 4 need the owner's npm account.

1. **`npm` environment.** Done on 2026-12-19. Under **Settings → Environments**, `npm` deploys only
   from tags matching `v*.*.*` and requires the owner's approval, so each publish waits for it. The
   `publish` job is the only job that uses this environment and the only one that can get an OIDC
   token.
2. **Tag rulesets.** Done on 2026-12-19. Under **Settings → Rules → Rulesets**, "release tags" blocks
   updating or deleting `v*.*.*` tags with no bypass, and "release tag creation" lets only
   repository admins create them. The workflow also refuses a tag whose commit is not on `main`.
3. **First publish.** npm only allows trusted publishing for a package that already exists, so the
   first version needs either:
   - An `NPM_TOKEN` secret on the `npm` environment (a granular token that can publish
     `@alipajand/agent-context-doctor`). Publish the release, approve the deployment, then delete
     the secret and revoke the token.
   - Or a publish by the owner from a clean checkout of the tag: `pnpm install --frozen-lockfile`,
     `pnpm build`, `node scripts/smoke-pack.mjs`, then `npm publish --access public`.
4. **Trusted publishing.** On npmjs.com, open the package's **Settings → Trusted publishing**,
   choose GitHub Actions, and enter owner `alipajand`, repository `agent-context-doctor`, workflow
   `publish.yml`, and environment `npm`. Then, under **Publishing access**, choose "Require
   two-factor authentication and disallow tokens". Later releases need no token.

To retry a failed publish after fixing access, run the workflow by hand on the tag:
`gh workflow run publish.yml --ref v1.1.0`.

## Rollback

If a published version is broken, deprecate it rather than unpublishing (unpublish only for
secrets or malware):

```bash
npm deprecate @alipajand/agent-context-doctor@<bad-version> "Broken release, use <good-version>"
```

## Version policy

- **Patch**: bug fixes, documentation updates, new tests.
- **Minor**: new checks, new CLI flags, new optional fields on `AuditResult`.
- **Major**: breaking changes to the `AuditResult` JSON shape, renamed commands (`audit`, `list`),
  removed fields, or a backward-incompatible `.acdrc` schema change.
