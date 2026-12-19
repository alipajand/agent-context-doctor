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
   `.github/workflows/publish.yml` then runs every check on the tag, packs the package, smoke-tests
   the tarball, publishes that tarball with provenance, and checks that the registry's integrity
   hash matches it.
4. Check the published package from a clean directory:

   ```bash
   npx --yes @alipajand/agent-context-doctor@1.1.0 --version
   npm audit signatures
   ```

5. Update the install instructions in `README.md` (pinned commit SHA and versions) in a follow-up
   pull request, only after step 4 passes.

## npm authentication

The workflow uses npm trusted publishing (OIDC), so no token is stored. npm only lets you configure a
trusted publisher for a package that already exists, so the first version needs one of:

- An `NPM_TOKEN` secret (a granular token that can publish `@alipajand/agent-context-doctor`) on the
  repository's `npm` environment. Run the workflow, then delete the secret and the token.
- A publish by the owner from a clean checkout of the tag: `pnpm install --frozen-lockfile`,
  `pnpm build`, then `npm publish --access public`.

Then, on npmjs.com, open the package's **Settings → Trusted publishing**, choose GitHub Actions, and
enter owner `alipajand`, repository `agent-context-doctor`, workflow `publish.yml`, and environment
`npm`. Later releases need no token. Under **Publishing access**, choose "Require two-factor
authentication and disallow tokens".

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
