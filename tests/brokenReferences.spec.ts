import { describe, it, expect, beforeEach, afterEach } from 'vitest'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import {
  checkBrokenReferences,
  extractFileReferences,
} from '../src/audit/checks/brokenReferences.js'
import { auditRepo } from '../src/audit/auditRepo.js'

const targets = (content: string) => extractFileReferences(content).map((r) => r.target)

describe('extractFileReferences', () => {
  it('reads Markdown links, inline-code paths, and @imports', () => {
    const content = [
      'See [architecture](docs/ARCHITECTURE.md#layers).',
      'Checks live in `src/audit/checks/`.',
      'Config: `./config/app.json`.',
      '@docs/style.md',
    ].join('\n')
    expect(targets(content)).toEqual([
      'docs/ARCHITECTURE.md',
      'src/audit/checks/',
      './config/app.json',
      'docs/style.md',
    ])
  })

  it.each([
    'Visit [site](https://example.com/docs.md).',
    'Jump to [section](#setup).',
    'Mail [me](mailto:a@b.co).',
    'Edit `index.ts` carefully.',
    'Import from `../../types.js`.',
    'Clone `alipajand/agent-context-doctor`.',
    'Install `@scope/pkg`.',
    'Put it in `path/to/file.ts`.',
    'Match `src/**/*.ts`.',
    'Ignore `node_modules/foo/index.js`.',
    'Email me at dev@example.com.',
  ])('ignores non-references: %s', (line) => {
    expect(targets(line)).toEqual([])
  })

  it('handles hostile lines in linear time', () => {
    const start = Date.now()
    extractFileReferences('['.repeat(200_000))
    extractFileReferences(`[a](b "${'x'.repeat(200_000)}`)
    extractFileReferences('[]('.repeat(350_000))
    extractFileReferences(`\`a/${'.'.repeat(600)}\` `.repeat(2_000))
    extractFileReferences(`\`a${'.'.repeat(200_000)}x\``)
    extractFileReferences(`\`./${'.'.repeat(200_000)}x\``)
    expect(Date.now() - start).toBeLessThan(5_000)
  })

  it('skips fenced code blocks', () => {
    expect(targets('```bash\ncat `docs/missing.md`\n```')).toEqual([])
  })

  it('keeps explicit relative Markdown links', () => {
    expect(targets('[up](../README.md)')).toEqual(['../README.md'])
  })
})

describe('checkBrokenReferences', () => {
  it('reports only the missing targets with line numbers', () => {
    const content = 'See `docs/a.md`.\nAnd `docs/b.md`.'
    const issues = checkBrokenReferences('AGENTS.md', content, new Set(['docs/b.md']))
    expect(issues).toHaveLength(1)
    expect(issues[0]).toMatchObject({ line: 2, severity: 'medium', category: 'broken-references' })
  })
})

describe('auditRepo broken references', () => {
  let tmpDir: string

  beforeEach(async () => {
    tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'acd-refs-'))
  })

  afterEach(async () => {
    await fs.rm(tmpDir, { recursive: true, force: true })
  })

  async function write(rel: string, content = 'x'): Promise<void> {
    const full = path.join(tmpDir, rel)
    await fs.mkdir(path.dirname(full), { recursive: true })
    await fs.writeFile(full, content)
  }

  const refIssues = async () =>
    (await auditRepo(tmpDir)).issues.filter((i) => i.category === 'broken-references')

  it('flags a reference to a file that does not exist', async () => {
    await write('AGENTS.md', 'Read `docs/ARCHITECTURE.md` first.')
    const issues = await refIssues()
    expect(issues.map((i) => i.message)).toEqual([
      'Instruction references a file that does not exist: "docs/ARCHITECTURE.md"',
    ])
  })

  it('accepts files that exist, relative to the root or the file', async () => {
    await write('docs/ARCHITECTURE.md')
    await write('packages/web/notes.md')
    await write('AGENTS.md', 'Read `docs/ARCHITECTURE.md`.')
    await write('packages/web/AGENTS.md', 'See [notes](./notes.md).')
    expect(await refIssues()).toEqual([])
  })

  it('treats a .js reference as found when the .ts source exists', async () => {
    await write('src/audit/auditRepo.ts')
    await write('AGENTS.md', 'Entry point: `src/audit/auditRepo.js`.')
    expect(await refIssues()).toEqual([])
  })

  it('does not probe paths outside the repository', async () => {
    await write('AGENTS.md', 'See [secret](../../../../etc/hosts.md).')
    expect(await refIssues()).toEqual([])
  })

  it('can be disabled', async () => {
    await write('AGENTS.md', 'Read `docs/missing.md`.')
    const result = await auditRepo(tmpDir, { disabledChecks: ['broken-references'] })
    expect(result.issues.some((i) => i.category === 'broken-references')).toBe(false)
  })

  describe('root-level file names in backticks (#66)', () => {
    it('reports the issue #66 reproduction: `RELEASING.md` and `docs/ARCHITECTURE.md`', async () => {
      await write(
        'AGENTS.md',
        'Release steps live in `RELEASING.md`. Read `docs/ARCHITECTURE.md` first. Run `npm test`.',
      )
      const issues = await refIssues()
      expect(issues.map((i) => i.message).sort()).toEqual([
        'Instruction references a file that does not exist: "RELEASING.md"',
        'Instruction references a file that does not exist: "docs/ARCHITECTURE.md"',
      ])
    })

    it.each([
      'README.md',
      'ARCHITECTURE.md',
      'config.json',
      'pyproject.toml',
      'deploy.sh',
      '.prettierrc.yaml',
    ])('reports a missing root-level `%s`', async (name) => {
      await write('AGENTS.md', `See \`${name}\` before you start.`)
      expect((await refIssues()).map((i) => i.line)).toEqual([1])
    })

    it('accepts a root-level name that exists', async () => {
      await write('RELEASING.md')
      await write('AGENTS.md', 'Release steps live in `RELEASING.md`.')
      expect(await refIssues()).toEqual([])
    })

    it('accepts a bare name that exists next to the referencing file', async () => {
      await write('packages/web/SETUP.md')
      await write('packages/web/AGENTS.md', 'Read `SETUP.md` first.')
      expect(await refIssues()).toEqual([])
    })

    it('accepts a bare name that exists elsewhere in the repository', async () => {
      await write('packages/api/package.json', '{}')
      await write('AGENTS.md', 'Each package declares its scripts in `package.json`.')
      expect(await refIssues()).toEqual([])
    })

    it.each([
      'Call `config.get` to read settings.',
      'Edit `index.ts` carefully.',
      'Set `foo.json` to whatever you need.',
      'Run `node.js` scripts with tsx.',
      'Open `localhost:3000`.',
      'Match `*.md` files.',
      'Write `.md` files.',
    ])('does not treat a code identifier as a root-level file: %s', async (line) => {
      await write('AGENTS.md', line)
      expect(await refIssues()).toEqual([])
    })

    it('does not look for a bare name through a symlinked directory', async () => {
      const outside = await fs.mkdtemp(path.join(os.tmpdir(), 'acd-outside-'))
      try {
        await fs.writeFile(path.join(outside, 'RELEASING.md'), 'outside')
        await fs.symlink(outside, path.join(tmpDir, 'linked'))
        await write('AGENTS.md', 'Release steps live in `RELEASING.md`.')
        expect((await refIssues()).map((i) => i.line)).toEqual([1])
      } finally {
        await fs.rm(outside, { recursive: true, force: true })
      }
    })

    it('accepts a bare name that is a symlinked file', async () => {
      await write('docs/release-steps.md', 'steps')
      await fs.symlink(
        path.join(tmpDir, 'docs', 'release-steps.md'),
        path.join(tmpDir, 'docs', 'RELEASING.md'),
      )
      await write('AGENTS.md', 'Release steps live in `RELEASING.md`.')
      expect(await refIssues()).toEqual([])
    })

    it('still ignores bare names inside fenced code blocks', async () => {
      await write('AGENTS.md', '```bash\ncat `RELEASING.md`\n```')
      expect(await refIssues()).toEqual([])
    })

    it('still reports root-level Markdown links', async () => {
      await write('AGENTS.md', 'See [releasing](RELEASING.md).')
      expect((await refIssues()).map((i) => i.line)).toEqual([1])
    })
  })

  describe('ignored and excluded paths (#62)', () => {
    it('does not report the issue #62 reproduction: paths described as ignored', async () => {
      await write(
        'AGENTS.md',
        'Run `npm test`.\n\n`.gitignore` excludes `.idea/` and `.serena/`.\n',
      )
      expect(await refIssues()).toEqual([])
    })

    it.each([
      'Editor state in `.idea/` is git-ignored.',
      'Generated files under `out/reports/` are ignored by git.',
      'Do not commit `.serena/`; it is untracked.',
      'Local settings in `config/local.json` are not checked in.',
      'The build excludes `scratch/notes.md`.',
    ])('does not report paths on a line that describes them as excluded: %s', async (line) => {
      await write('AGENTS.md', line)
      expect(await refIssues()).toEqual([])
    })

    it('limits the exclusion wording to its own sentence', async () => {
      await write(
        'AGENTS.md',
        'Read `docs/missing.md` first. `public/` is generated and gitignored.',
      )
      expect((await refIssues()).map((i) => i.message)).toEqual([
        'Instruction references a file that does not exist: "docs/missing.md"',
      ])
    })

    it('does not read "ignored" as a verb about something else as exclusion', async () => {
      await write('AGENTS.md', 'The old menu ignored `hidden`, and the decks live in `decks/`.')
      expect((await refIssues()).map((i) => i.message)).toEqual([
        'Instruction references a file that does not exist: "decks/"',
      ])
    })

    it('does not report a directory that the root .gitignore matches', async () => {
      await write('.gitignore', '# editors\n.idea/\n/.serena/\n*.log\n')
      await write('AGENTS.md', 'IDE settings live in `.idea/` and `.serena/`.')
      expect(await refIssues()).toEqual([])
    })

    it('does not report a gitignored local file (#101)', async () => {
      await write('.gitignore', 'config/local.json\n.dev/\n')
      await write('AGENTS.md', 'Read `config/local.json` and `.dev/secrets.json` before you start.')
      expect(await refIssues()).toEqual([])
    })

    it('reads the .gitignore of a nested instruction file', async () => {
      await write('apps/web/.gitignore', '.env.local.json\n')
      await write('apps/web/AGENTS.md', 'Copy the sample to `./.env.local.json`.')
      await write('AGENTS.md', 'Copy the sample to `./.env.local.json`.')
      expect((await refIssues()).map((i) => i.file)).toEqual(['AGENTS.md'])
    })

    it('still reports a missing directory that .gitignore does not match', async () => {
      await write('.gitignore', '.idea/\n')
      await write('AGENTS.md', 'Checks live in `src/checks/`.')
      expect((await refIssues()).map((i) => i.line)).toEqual([1])
    })

    it.skipIf(process.platform === 'win32')(
      'does not count a dangling symlink as the one match of a partial path (#109 review)',
      async () => {
        await fs.mkdir(path.join(tmpDir, 'pkg', 'docs'), { recursive: true })
        await fs.symlink('nowhere.md', path.join(tmpDir, 'pkg', 'docs', 'guide.md'))
        await write('AGENTS.md', 'Read `docs/guide.md` first.')
        expect((await refIssues()).map((i) => i.line)).toEqual([1])
      },
    )

    it.skipIf(process.platform === 'win32')(
      'does not count a symlink that leaves the repository as a match',
      async () => {
        const outside = await fs.mkdtemp(path.join(os.tmpdir(), 'acd-outside-'))
        try {
          await fs.writeFile(path.join(outside, 'guide.md'), 'x')
          await fs.mkdir(path.join(tmpDir, 'pkg', 'docs'), { recursive: true })
          await fs.symlink(
            path.join(outside, 'guide.md'),
            path.join(tmpDir, 'pkg', 'docs', 'guide.md'),
          )
          await write('AGENTS.md', 'Read `docs/guide.md` first.')
          expect((await refIssues()).map((i) => i.line)).toEqual([1])
        } finally {
          await fs.rm(outside, { recursive: true, force: true })
        }
      },
    )

    it('still accepts a symlink inside the repository as a partial match', async () => {
      await write('shared/guide.md')
      await fs.mkdir(path.join(tmpDir, 'pkg', 'docs'), { recursive: true })
      await fs.symlink('../../shared/guide.md', path.join(tmpDir, 'pkg', 'docs', 'guide.md'))
      await write('AGENTS.md', 'Read `docs/guide.md` first.')
      expect(await refIssues()).toEqual([])
    })

    it('lets a nested .gitignore re-include what the root ignores (#109 review)', async () => {
      await write('.gitignore', 'pkg/*.json\n')
      await write('pkg/.gitignore', '!required.json\n')
      await write('pkg/AGENTS.md', 'Read `./required.json` first.')
      expect((await refIssues()).map((i) => i.file)).toEqual(['pkg/AGENTS.md'])
    })

    it('lets a nested .gitignore ignore what the root re-includes', async () => {
      await write('.gitignore', '*.json\n!local.json\n')
      await write('pkg/.gitignore', 'local.json\n')
      await write('pkg/AGENTS.md', 'Read `./local.json` first.')
      expect(await refIssues()).toEqual([])
    })

    it('respects negated .gitignore patterns', async () => {
      await write('.gitignore', 'generated/*\n!generated/keep/\n')
      await write('AGENTS.md', 'See `generated/keep/`.')
      expect((await refIssues()).map((i) => i.line)).toEqual([1])
    })

    it('does not read a .gitignore that links outside the repository', async () => {
      const outside = await fs.mkdtemp(path.join(os.tmpdir(), 'acd-outside-'))
      try {
        await fs.writeFile(path.join(outside, 'gitignore'), 'src/\n')
        await fs.symlink(path.join(outside, 'gitignore'), path.join(tmpDir, '.gitignore'))
        await write('AGENTS.md', 'Checks live in `src/checks/`.')
        expect((await refIssues()).map((i) => i.line)).toEqual([1])
      } finally {
        await fs.rm(outside, { recursive: true, force: true })
      }
    })
  })

  describe('symlinked directories', () => {
    it('does not count a path through a symlink that leaves the repository', async () => {
      const outside = await fs.mkdtemp(path.join(os.tmpdir(), 'acd-outside-'))
      try {
        await fs.writeFile(path.join(outside, 'secret.md'), 'outside')
        await fs.symlink(outside, path.join(tmpDir, 'link'))
        await write('AGENTS.md', 'See `./link/secret.md`.')
        expect((await refIssues()).map((i) => i.line)).toEqual([1])
      } finally {
        await fs.rm(outside, { recursive: true, force: true })
      }
    })

    it('counts a path through a symlink that stays inside the repository', async () => {
      await write('docs/guide.md', 'guide')
      await fs.symlink(path.join(tmpDir, 'docs'), path.join(tmpDir, 'link'))
      await write('AGENTS.md', 'See `./link/guide.md`.')
      expect(await refIssues()).toEqual([])
    })
  })

  describe('references the text says are absent', () => {
    it('resolves a Cursor mdc: link to the file it names', async () => {
      await write('docs/guide.md')
      await write('AGENTS.md', '- See [the guide](mdc:docs/guide.md) for conventions.')
      expect(await refIssues()).toEqual([])
    })

    it('still reports a missing mdc: link target without the scheme', async () => {
      await write('AGENTS.md', 'See [the guide](mdc:docs/missing.md).')
      expect((await refIssues()).map((i) => i.message)).toEqual([
        'Instruction references a file that does not exist: "docs/missing.md"',
      ])
    })

    it.each([
      '- Do not add `package-lock.json`; this repo uses pnpm.',
      'Never commit `config/local.json`.',
      "Don't use `.yarnrc.yml` here.",
      'Avoid creating `docs/drafts/notes.md`.',
      'Do not check in `.vscode/settings.json`.',
      'Never install `tools/legacy.sh` globally.',
      'Committing `config/secrets.json` is not allowed.',
    ])('does not report a path the clause forbids creating: %s', async (line) => {
      await write('AGENTS.md', line)
      expect(await refIssues()).toEqual([])
    })

    it.each([
      ['Never edit `src/missing.ts`.', 'src/missing.ts'],
      ["Don't forget to update `CHANGELOG.md`.", 'CHANGELOG.md'],
      ["Don't forget to use `docs/missing.md`.", 'docs/missing.md'],
      ['Never forget to add `docs/notes.md` to the index.', 'docs/notes.md'],
      ['Do not add dependencies, use `src/missing.ts` instead.', 'src/missing.ts'],
      ["Don't worry about it, add `docs/new.md`.", 'docs/new.md'],
      ['`docs/missing.md` never was removed.', 'docs/missing.md'],
      ['`docs/kept.md` was not removed.', 'docs/kept.md'],
      ['Do not modify `src/legacy/x.ts`.', 'src/legacy/x.ts'],
      ['Editing `docs/old.md` is not allowed.', 'docs/old.md'],
      ['`pnpm-workspace.yaml` is not allowed here.', 'pnpm-workspace.yaml'],
    ])(
      'still reports a missing path the clause only forbids changing: %s',
      async (line, target) => {
        await write('AGENTS.md', line)
        expect((await refIssues()).map((i) => i.message)).toEqual([
          `Instruction references a file that does not exist: "${target}"`,
        ])
      },
    )

    it('still reports a path after the forbidding clause ends', async () => {
      await write('AGENTS.md', 'Do not add `package-lock.json`; read `docs/missing.md` instead.')
      expect((await refIssues()).map((i) => i.message)).toEqual([
        'Instruction references a file that does not exist: "docs/missing.md"',
      ])
    })

    it.each([
      '- The old `docs/old-pitch.html` is gone.',
      '`docs/legacy.md` was removed in 2.0.',
      'The `scripts/setup.sh` script was deleted.',
      '`docs/old/` no longer exists.',
      '`CONTRIBUTING.md` has been removed.',
    ])('does not report a path its clause says was removed: %s', async (line) => {
      await write('AGENTS.md', line)
      expect(await refIssues()).toEqual([])
    })

    it('keeps every path in a forbidden list suppressed', async () => {
      await write('AGENTS.md', 'Do not add `package-lock.json`, `yarn.lock.json`, or `bun.json`.')
      expect(await refIssues()).toEqual([])
    })

    it('limits removal wording to the clause that names the path', async () => {
      await write(
        'AGENTS.md',
        'Read `docs/missing.md`; the old setup is gone. Also see `docs/other.md` before the legacy flow was removed.',
      )
      expect((await refIssues()).map((i) => i.message)).toEqual([
        'Instruction references a file that does not exist: "docs/missing.md"',
        'Instruction references a file that does not exist: "docs/other.md"',
      ])
    })

    it('handles hostile lines of negated and removed paths in linear time', () => {
      const start = Date.now()
      extractFileReferences(`never ${'`a/b.md` '.repeat(100_000)}`)
      extractFileReferences(`${'`a/b.md` x '.repeat(50_000)} is gone`)
      extractFileReferences(`${'a'.repeat(200_000)} repo \`a/b.md\``)
      extractFileReferences(`${'repo '.repeat(50_000)}\`a/b.md\``)
      extractFileReferences(`\`${'N'.repeat(500)}/b.md\` ${'github.com/a/b '.repeat(10_000)}`)
      expect(Date.now() - start).toBeLessThan(5_000)
    })
  })

  describe('references from public repositories that are not stale (#101, #103)', () => {
    it('resolves paths from a nested file against its ancestors', async () => {
      await write('docs/fern/pages/guide.md')
      await write('docs/fern/pages/AGENTS.md', '`path:` always starts with `pages/guide.md`.')
      expect(await refIssues()).toEqual([])
    })

    it('accepts a partial path that exists at exactly one place (#101)', async () => {
      await write('packages/vinext/src/server/dev-server.ts')
      await write('apps/decks/index.md')
      await write('AGENTS.md', 'The handler is `server/dev-server.ts`; slides live in `decks/`.')
      expect(await refIssues()).toEqual([])
    })

    it('accepts a partial path that exists below the referencing file', async () => {
      await write('lib/backends/vllm/src/plugin.rs')
      await write('lib/backends/trt/src/plugin.rs')
      await write('lib/backends/AGENTS.md', 'Each engine registers itself in `src/plugin.rs`.')
      expect(await refIssues()).toEqual([])
    })

    it('accepts a generic folder name that exists below the root', async () => {
      await write('mesheryctl/tests/fixtures/a.json')
      await write('server/testdata/b.json')
      await write('AGENTS.md', 'Golden files live in `fixtures/` or `testdata/`.')
      expect(await refIssues()).toEqual([])
    })

    it('still reports a partial path that exists only elsewhere, in several places', async () => {
      await write('packages/a/src/config.ts')
      await write('packages/b/src/config.ts')
      await write('apps/web/AGENTS.md', 'Settings are in `src/config.ts`.')
      expect((await refIssues()).map((i) => i.line)).toEqual([1])
    })

    it('still reports a path whose directory moved', async () => {
      await write('server/models/providers.go')
      await write('docs/static/images/logo.png')
      await write(
        'AGENTS.md',
        'The interface is in `server/models/provider.go`. Shared images go in `docs/static/img/`.',
      )
      expect((await refIssues()).map((i) => i.message)).toEqual([
        'Instruction references a file that does not exist: "server/models/provider.go"',
        'Instruction references a file that does not exist: "docs/static/img/"',
      ])
    })

    it.each([
      ['a naming template', 'Name records `docs/adr/NNNN-kebab-case-title.md`.'],
      ['an example after e.g.', 'Use the model name (e.g., `aws.yml` for AWS).'],
      ['an illustrative name', 'Import siblings directly (`./Component.vue`).'],
      ['a placeholder directory', 'Create the component in `src/components/ComponentName/`.'],
      ['an example post', 'A post at `src/blog/2025/05-10-my-post/post.mdx` imports styles.'],
      ['a variable path', 'Write files under `DEPLOY_ROOT/next-candidate/`.'],
      ['a placeholder Markdown link', '> Generated by [Workflow](url) for #123'],
      ['a placeholder image link', 'Use JSX, not `![alt](path)` or ![alt](path).'],
      ['a file the agent writes', 'Write the evidence to `knowledge-consult.md`.'],
      ['a file the agent creates', 'Then create `deploy-draft.yaml` for the candidate.'],
      ['a script output', '| `release_scope.py` | What merged → `scope.json` + `plan.md` |'],
      ['a rendered report', '`report.md` re-renders on every command.'],
      ['a conditional file', 'If `.squad/plugins/marketplaces.json` exists, read it.'],
      ['a fallback', 'Read the team file (fall back to `.ai-team/team.md` for old installs).'],
      ['an absent directory', 'There is no `scorecards/` directory.'],
      [
        'a negated alternative',
        'The canonical README is the npm one, NOT a `packaging/README.md`.',
      ],
      ['a file type', 'Workflows must be compiled to `.lock.yml` files.'],
      ['another repository', "Search the Next.js repo's `test/e2e/` directory."],
      [
        'a file in another repository',
        '`frontend-asset-predeploy.yml` in `Comfy-Org/cloud` passes it.',
      ],
      ['a module specifier', 'Libraries import `next/navigation.js` with the extension.'],
      ['a URL fragment', 'Embed `raw.githubusercontent.com/…` images.'],
      ['a build cell', '`//` is shorthand for `fbcode//`.'],
      ['an example scratch directory', 'This creates `kcl-lib/tests/foo/` with an empty input.'],
    ])('does not report %s', async (_name, line) => {
      await write('AGENTS.md', line)
      expect(await refIssues()).toEqual([])
    })

    it.each([
      [
        'a lower-case Markdown output',
        'List the steps in `plan.md` and the results in `report.md`.',
      ],
      ['a JSON data file', 'Search each `report.json` for flaky tests.'],
      [
        'a path in a linked repository',
        'Guide: <https://github.com/meshery/schemas/blob/master/a.md>. `meshery/schemas/AGENTS.md` wins.',
      ],
    ])('does not report %s', async (_name, line) => {
      await write('AGENTS.md', line)
      expect(await refIssues()).toEqual([])
    })

    it('still reports missing upper-case documents and config files by bare name', async () => {
      await write(
        'AGENTS.md',
        'Follow `RELEASING.md`, extend `tsconfig.base.json`, and update `toc.yml`.',
      )
      expect((await refIssues()).map((i) => i.message)).toEqual([
        'Instruction references a file that does not exist: "RELEASING.md"',
        'Instruction references a file that does not exist: "tsconfig.base.json"',
        'Instruction references a file that does not exist: "toc.yml"',
      ])
    })

    it('still reports a path after a compound word that starts with a verb', async () => {
      await write('AGENTS.md', 'Read the write-through model in `docs/mcs-controller.md`.')
      expect((await refIssues()).map((i) => i.line)).toEqual([1])
    })

    it('still reports a generated file that the text says to commit', async () => {
      await write('AGENTS.md', '`config/rbac/role.yaml` is generated; commit it with the change.')
      expect((await refIssues()).map((i) => i.line)).toEqual([1])
    })

    it('still reports a module-like path whose first directory exists', async () => {
      await write('src/lib/a.ts')
      await write('AGENTS.md', 'Import `src/lib/missing.js` from the entry module.')
      expect((await refIssues()).map((i) => i.line)).toEqual([1])
    })

    it('still reports stale paths next to the new wording', async () => {
      await write(
        'AGENTS.md',
        [
          'Update `docs/data/toc.yml` when adding pages.',
          'See `deploy-preview-command.yml` for the slash command.',
          'Read `.squad/templates/human-members.md` for details.',
          'Add the page to [the index](docs/missing-index.md).',
        ].join('\n'),
      )
      expect((await refIssues()).map((i) => i.line)).toEqual([1, 2, 3, 4])
    })
  })
})

describe('extractFileReferences cues (#109 review)', () => {
  const targets = (content: string) => extractFileReferences(content).map((r) => r.target)

  it.each([
    ['a required file that must exist', 'Verify `docs/setup.md` exists before continuing.'],
    ['a check that a file is present', 'Check that `docs/setup.md` is present.'],
    ['this Git repository', 'In this Git repository, read `docs/setup.md`.'],
    ['the GitHub repository', 'In the GitHub repo, read `docs/setup.md`.'],
    ['a read after a production verb', 'Before writing code, read `docs/setup.md`.'],
    [
      'a generated file that is committed',
      'Read the generated and committed file `config/rbac/role.yaml`.',
    ],
  ])('keeps %s', (_name, content) => {
    expect(targets(content)).toHaveLength(1)
  })

  it.each([
    ['a conditional existence', 'If `docs/setup.md` exists, read it.'],
    ['a parenthesised condition', 'Read `docs/setup.md` (if present).'],
    ['another named repository', 'Search the Next.js repo for `test/e2e/app.ts`.'],
    ['another named git repository', 'Search the Next.js git repo for `test/e2e/app.ts`.'],
    ['an output path', 'Write the evidence to `reports/result.md`.'],
    ['a generated output', 'Read the generated file `out/report.md`.'],
  ])('drops %s', (_name, content) => {
    expect(targets(content)).toEqual([])
  })
})

describe('explicit links and case-only symlink matches (#114)', () => {
  let tmpDir: string

  beforeEach(async () => {
    tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'acd-refs-114-'))
  })

  afterEach(async () => {
    await fs.rm(tmpDir, { recursive: true, force: true })
  })

  async function write(rel: string, content = 'x'): Promise<void> {
    const full = path.join(tmpDir, rel)
    await fs.mkdir(path.dirname(full), { recursive: true })
    await fs.writeFile(full, content)
  }

  const refIssues = async () =>
    (await auditRepo(tmpDir)).issues
      .filter((i) => i.category === 'broken-references')
      .map((i) => i.message)

  it('keeps an explicit link whose directory is an upper-case name with an underscore', () => {
    expect(targets('See [Setup](docs/CI_CD/setup.md).')).toEqual(['docs/CI_CD/setup.md'])
  })

  it('still drops an explicit link to a real placeholder', () => {
    expect(targets('See [ADR](docs/adr/NNNN-title.md) and [x](path/to/file.md).')).toEqual([])
  })

  it('reports a missing file behind an explicit link with an upper-case directory', async () => {
    await write('AGENTS.md', 'See [Setup](docs/CI_CD/setup.md).')
    expect(await refIssues()).toEqual([
      'Instruction references a file that does not exist: "docs/CI_CD/setup.md"',
    ])
  })

  it.skipIf(process.platform === 'win32')(
    'leaves a case-only match through an in-repository symlink to the disk',
    async () => {
      await write('manual-src/intro.md')
      await fs.symlink('manual-src', path.join(tmpDir, 'manual'))
      const { createPathIndex } = await import('../src/audit/pathIndex.js')
      expect(await createPathIndex(tmpDir).lookup('Manual/intro.md')).toBe('unknown')
    },
  )
})

describe('gitignore negation under an excluded parent (#114)', () => {
  let tmpDir: string

  beforeEach(async () => {
    tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'acd-refs-114-'))
  })

  afterEach(async () => {
    await fs.rm(tmpDir, { recursive: true, force: true })
  })

  async function write(rel: string, content = 'x'): Promise<void> {
    const full = path.join(tmpDir, rel)
    await fs.mkdir(path.dirname(full), { recursive: true })
    await fs.writeFile(full, content)
  }

  const refIssues = async () =>
    (await auditRepo(tmpDir)).issues
      .filter((i) => i.category === 'broken-references')
      .map((i) => `${i.file}: ${i.message}`)

  it('does not let a nested negation re-include a file under a directory the root excludes', async () => {
    await write('.gitignore', 'pkg/out/\n')
    await write('pkg/.gitignore', '!out/keep.json\n')
    await write('pkg/AGENTS.md', 'Read `out/keep.json` after the build.')
    expect(await refIssues()).toEqual([])
  })

  it('still lets a nested negation re-include a file the root ignores by name', async () => {
    await write('.gitignore', 'pkg/**/*.json\n')
    await write('pkg/.gitignore', '!keep.json\n')
    await write('pkg/AGENTS.md', 'Read `config/keep.json` after the build.')
    expect(await refIssues()).toEqual([
      'pkg/AGENTS.md: Instruction references a file that does not exist: "config/keep.json"',
    ])
  })
})

describe('remaining false-positive classes (#103)', () => {
  let tmpDir: string

  beforeEach(async () => {
    tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'acd-refs-103-'))
  })

  afterEach(async () => {
    await fs.rm(tmpDir, { recursive: true, force: true })
  })

  async function write(rel: string, content = 'x'): Promise<void> {
    const full = path.join(tmpDir, rel)
    await fs.mkdir(path.dirname(full), { recursive: true })
    await fs.writeFile(full, content)
  }

  const refIssues = async () =>
    (await auditRepo(tmpDir)).issues
      .filter((i) => i.category === 'broken-references')
      .map((i) => `${i.line}: ${i.message.replace(/^.*: /, '')}`)

  describe('alternatives', () => {
    it.each([
      ['one file with another extension', 'Settings are in `config/app.yaml` or `config/app.yml`.'],
      ['a slash between extensions', 'Configure ESLint in `.eslintrc.yaml`/`.eslintrc.yml`.'],
      ['a fallback', 'Read `config/local.yml`, or `config/default.yml` if it is missing.'],
      [
        'a fallback in parentheses',
        'Read `config/local.yml` (or `config/default.yml` if it is absent).',
      ],
      ['a named fallback', 'Use `config/local.yml` or `config/default.yml` as a fallback.'],
    ])('does not report a missing alternative when another one exists: %s', async (_name, line) => {
      await write('config/default.yml')
      await write('config/app.yml')
      await write('.eslintrc.yml')
      await write('AGENTS.md', line)
      expect(await refIssues()).toEqual([])
    })

    it('reports every alternative when none of them exists', async () => {
      await write('AGENTS.md', 'Settings are in `config/app.yaml` or `config/app.yml`.')
      expect(await refIssues()).toEqual(['1: "config/app.yaml"', '1: "config/app.yml"'])
    })

    it.each([
      ['two different files joined by "or"', 'Use `config/local.yml` or `config/default.yml`.'],
      ['an Oxford list', 'Read `config/a.yml`, `config/local.yml`, or `config/default.yml`.'],
      ['a slash between different files', 'Use `config/local.yml` / `config/default.yml`.'],
      [
        'an "or" in parentheses without a fallback',
        'Read `config/local.yml` (or `config/default.yml`).',
      ],
      [
        'an alternative only found by name elsewhere',
        'Use `config/local.yml` or `default.yml` as a fallback.',
      ],
      [
        'a bare "if missing"',
        'Add the key to `config/local.yml` or `config/default.yml` if missing.',
      ],
      [
        'a condition that goes on to another clause',
        'Use `config/local.yml` or `config/default.yml` if it does not exist create it.',
      ],
    ])('still reports a missing path that is not a fallback: %s', async (_name, line) => {
      await write('config/default.yml')
      await write('config/a.yml')
      await write('AGENTS.md', line)
      expect(await refIssues()).toContain('1: "config/local.yml"')
    })

    it.each([
      ['an "and" list', 'Read `docs/missing.md` and `docs/present.md`.'],
      ['a plain comma list', 'Read `docs/missing.md`, `docs/present.md`.'],
      ['a list that ends in "and"', 'Read `docs/a.md`, `docs/missing.md`, and `docs/present.md`.'],
      [
        'an "or" in another clause',
        'Read `docs/missing.md`, then edit `docs/a.md` or `docs/present.md`.',
      ],
      ['explicit links', 'See [guide](docs/missing.md) or [other](docs/present.md).'],
      ['a negated list', 'You MUST NOT edit `docs/present.md` or `docs/missing.md` by hand.'],
    ])('still reports a missing path that is not an alternative: %s', async (_name, line) => {
      await write('docs/present.md')
      await write('docs/a.md')
      await write('AGENTS.md', line)
      expect(await refIssues()).toEqual(['1: "docs/missing.md"'])
    })

    it('does not report the missing entries of a list of candidates tried in order', async () => {
      await write('CONTRIBUTING.md')
      await write(
        'AGENTS.md',
        [
          'Fetch the guidelines. Use the **first one found**:',
          '',
          '1. `CONTRIBUTING.md` (repo root)',
          '2. `.github/CONTRIBUTING.md`',
          '3. `docs/CONTRIBUTING.md`',
          '',
          'Check skill directories in precedence order:',
          '',
          '1. `.squad/skills/` — team-earned skills.',
          '2. `.github/skills/` — the playbook.',
          '',
          'Then read `docs/after.md`.',
        ].join('\n'),
      )
      await write('.github/skills/a.md')
      expect(await refIssues()).toEqual(['12: "docs/after.md"'])
    })

    it('does not count an alternative outside the repository as present', async () => {
      await write('docs/AGENTS.md', 'Read `./../../outside.md` or `docs/missing.md`.')
      expect((await refIssues()).map((i) => i.replace(/^\d+: /, ''))).toEqual(['"docs/missing.md"'])
    })

    it('reports a list of candidates when none of them exists', async () => {
      await write(
        'AGENTS.md',
        ['Use the first one found:', '', '- `docs/a.md`', '- `docs/b.md`'].join('\n'),
      )
      expect(await refIssues()).toEqual(['3: "docs/a.md"', '4: "docs/b.md"'])
    })

    it('still reports the entries of an ordinary list', async () => {
      await write('docs/a.md')
      await write(
        'AGENTS.md',
        ['Read these files:', '', '- `docs/a.md`', '- `docs/b.md`'].join('\n'),
      )
      expect(await refIssues()).toEqual(['4: "docs/b.md"'])
    })
  })

  describe('files the agent produces', () => {
    it('does not report the entries of a list of files to write', async () => {
      await write(
        'AGENTS.md',
        [
          '## Outputs',
          '',
          'Write these files under `out/run/`:',
          '',
          '- `perf.yaml`',
          '- `analysis/summary.md`',
          '- `raw/`',
          '',
          'Then read `docs/missing.md`.',
        ].join('\n'),
      )
      expect(await refIssues()).toEqual(['9: "docs/missing.md"'])
    })

    it('still reports the entries of a list of files to read or commit', async () => {
      await write(
        'AGENTS.md',
        [
          'Before you write code, read:',
          '',
          '- `docs/missing.md`',
          '',
          'Generate the client and commit these files:',
          '',
          '- `api/client.yaml`',
        ].join('\n'),
      )
      expect(await refIssues()).toEqual(['3: "docs/missing.md"', '7: "api/client.yaml"'])
    })

    it('does not report a single name directly under a placeholder directory', async () => {
      await write(
        'AGENTS.md',
        [
          'The run script lives at `<EXP_ROOT>/final/` — `reproduced_commands.sh`.',
          'Files in `$OUT_DIR/`:',
          '',
          '- `aiperf-config.yaml`',
          '- `raw_aiperf/`',
        ].join('\n'),
      )
      expect(await refIssues()).toEqual([])
    })

    it.each([
      ['a name further on in the clause', 'Install into `$PREFIX/bin/` using `setup.sh`.'],
      ['a placeholder file, not a directory', 'The hook `$OUT/hooks/fmt.sh` applies `setup.sh`.'],
      ['a repository variable', 'Open `$REPO_ROOT/` — `setup.sh` bootstraps it.'],
      ['a workspace variable', 'Open `${workspaceFolder}/` — `setup.sh` bootstraps it.'],
    ])('still reports a name after %s', async (_name, line) => {
      await write('AGENTS.md', line)
      expect(await refIssues()).toEqual(['1: "setup.sh"'])
    })

    it('still reports the items of a list whose lead-in only mentions a placeholder', async () => {
      await write(
        'AGENTS.md',
        ['Put your token in `$HOME/.config/hosts.yml`, then read:', '', '- `SECURITY.md`'].join(
          '\n',
        ),
      )
      expect(await refIssues()).toEqual(['3: "SECURITY.md"'])
    })

    it('reads a production verb before an earlier code span in the window', async () => {
      await write('.github/workflows/package.json')
      await write(
        'AGENTS.md',
        '- **Fixing PRs**: Routes to `dependabot` prompt — use this when Dependabot opens PRs that modify generated manifest files (`.github/workflows/package.json`, `.github/workflows/requirements.txt`). Never merge those PRs directly.',
      )
      expect(await refIssues()).toEqual([])
    })
  })

  describe('illustrative names and provenance', () => {
    it.each([
      [
        'an example post after a date',
        '- Post at `src/blog/2025/05-10-my-post/post.mdx` → styles.',
      ],
    ])('does not report %s', async (_name, line) => {
      await write('AGENTS.md', line)
      expect(await refIssues()).toEqual([])
    })

    it.each([
      [
        'a name that only contains "my"',
        'Read `docs/dummy-data/army_list.md`.',
        '"docs/dummy-data/army_list.md"',
      ],
      ['a path after "from" alone', 'Load settings from `config/app.yml`.', '"config/app.yml"'],
      [
        'a path the sentence derives',
        'Derive the schema from `docs/schema.md`.',
        '"docs/schema.md"',
      ],
      [
        'a name with my after a word',
        'See `src/api/get_my_orders.py`.',
        '"src/api/get_my_orders.py"',
      ],
      ['a numbered my name', 'Add `docs/guides/01-my-guide.md`.', '"docs/guides/01-my-guide.md"'],
      [
        'a local file it was derived from',
        'Types are derived from `api/openapi.yaml`.',
        '"api/openapi.yaml"',
      ],
      [
        'a local file it was copied from',
        'This is copied from `templates/base/AGENTS.md`.',
        '"templates/base/AGENTS.md"',
      ],
    ])('still reports %s', async (_name, line, target) => {
      await write('AGENTS.md', line)
      expect(await refIssues()).toEqual([`1: ${target}`])
    })
  })

  describe('handles hostile input in linear time', () => {
    const mib = 1 << 20
    const inputs: [string, string][] = [
      ['colon lines', 'a:\n'.repeat(mib / 3)],
      ['production lead-ins', 'Write these files:\n'.repeat(mib / 19)],
      ['a long candidate list', `Use the first one found:\n${'- `a/b.md`\n'.repeat(mib / 11)}`],
      ['a long lead-in', `Write ${'x '.repeat(mib / 2)}:\n- \`a/b.md\``],
      ['an alternatives chain', '`a/b.md` or '.repeat(mib / 12)],
      ['a slash-separated chain', '`a/b.yml`/'.repeat(mib / 10)],
      ['a long gap before an alternative', `\`a/b.md\`${' '.repeat(mib)}or \`a/b.yml\``],
      ['spans after a placeholder', `\`$X/\` ${'`a.sh` '.repeat(mib / 7)}`],
      ['a long fallback clause', `\`a/b.md\` or \`a/b.yml\` if ${'x'.repeat(mib)}`],
      ['an emphasis line before blanks', `**a**${' '.repeat(mib)}x\n\`a/b.md\`\n`],
      ['wrapped lines of emphasis', `${'**a** '.repeat(mib / 6)}\n\`a/b.md\`\n`.repeat(2)],
      ['run-time paths', `\`$OUT/${'a/'.repeat(mib / 4)}b.md\`\n`],
      ['paths written many times', 'write `a/b.md` '.repeat(mib / 15)],
    ]
    it.each(inputs)('%s', (_name, input) => {
      const start = Date.now()
      extractFileReferences(input)
      expect(Date.now() - start).toBeLessThan(5_000)
    })
  })

  describe('links and module specifiers', () => {
    it('does not read Markdown link syntax inside a code span as a link', async () => {
      await write(
        '.github/agents/docs.md',
        'Use relative links: `[Contributing](../contributing)`.',
      )
      await write('.github/copilot-instructions.md', 'See `.github/agents/docs.md`.')
      expect(await refIssues()).toEqual([])
    })

    it('still reads a link next to a code span', async () => {
      await write('AGENTS.md', 'Use `relative` links: [Contributing](docs/contributing.md).')
      expect(await refIssues()).toEqual(['1: "docs/contributing.md"'])
    })

    it('reads a dependency specifier as a module when a nested directory has its name', async () => {
      await write('package.json', JSON.stringify({ dependencies: { next: '15.0.0' } }))
      await write('packages/types/next/index.d.ts')
      await write(
        'AGENTS.md',
        '- **`next/navigation.js` (with .js extension):** Libraries like `nuqs` import with the `.js` extension.',
      )
      expect(await refIssues()).toEqual([])
    })

    it('still reports a module-like path that is not a dependency', async () => {
      await write('package.json', JSON.stringify({ dependencies: { react: '19.0.0' } }))
      await write('src/utils/date.ts')
      await write('AGENTS.md', 'Shared helpers live in the `utils/format.ts` module.')
      expect(await refIssues()).toEqual(['1: "utils/format.ts"'])
    })

    it('still reports a missing module-like path below a top-level directory', async () => {
      await write('next/index.ts')
      await write('pkg/AGENTS.md', 'Import `next/navigation.js` in components.')
      expect(await refIssues()).toEqual(['1: "next/navigation.js"'])
    })
  })
})

describe('reference precision long tail (#130)', () => {
  let tmpDir: string

  beforeEach(async () => {
    tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'acd-refs-130-'))
  })

  afterEach(async () => {
    await fs.rm(tmpDir, { recursive: true, force: true })
  })

  async function write(rel: string, content = 'x'): Promise<void> {
    const full = path.join(tmpDir, rel)
    await fs.mkdir(path.dirname(full), { recursive: true })
    await fs.writeFile(full, content)
  }

  const refIssues = async () =>
    (await auditRepo(tmpDir)).issues
      .filter((i) => i.category === 'broken-references')
      .map((i) => `${i.file}:${i.line}: ${i.message.replace(/^.*: /, '')}`)

  describe('sentences wrapped across lines', () => {
    it.each([
      [
        'another repository named on the line after',
        'The build variable is read by `frontend-predeploy.yml` in\n`Org/cloud` before deploying.',
      ],
      [
        '"is generated" on the line after',
        'The client lives in `src/client/api.ts`\nis generated from the schema.',
      ],
    ])('reads a strong cue on the next line: %s', async (_name, body) => {
      await write('AGENTS.md', `# Agents\n\n${body}\n`)
      expect(await refIssues()).toEqual([])
    })

    it.each([
      [
        'a production verb on the line before',
        'Also write the three artifacts before submission —\n`out/recommended.md` and `out/notes.md`.',
        ['AGENTS.md:4: "out/notes.md"', 'AGENTS.md:4: "out/recommended.md"'],
      ],
      [
        'an example cue on the line before',
        'Keep the layout of a package such as\n`packages/demo/README.md` when adding one.',
        ['AGENTS.md:4: "packages/demo/README.md"'],
      ],
      [
        'a weak cue word on the line after',
        'Keep the public types in\n`src/types/public.ts`\nfiles small.',
        ['AGENTS.md:4: "src/types/public.ts"'],
      ],
    ])('reads other cues on the path line only: %s', async (_name, body, expected) => {
      await write('AGENTS.md', `# Agents\n\n${body}\n`)
      expect((await refIssues()).sort()).toEqual(expected)
    })

    it('reports the paths the same text names on one line when the sentence does not wrap', async () => {
      await write(
        'AGENTS.md',
        '# Agents\n\nKeep the layout of a package.\n`packages/demo/README.md` explains it.\n',
      )
      expect(await refIssues()).toEqual(['AGENTS.md:4: "packages/demo/README.md"'])
    })

    it('does not join a line whose code spans do not pair up', () => {
      expect(targets('Run `make\nall` and read `docs/a.md`, such as\n`docs/b.md`.')).toEqual([
        'docs/a.md',
        'docs/b.md',
      ])
    })
  })

  describe('names the file places under a run-time directory', () => {
    it('reads a bare mention as the run-time file', async () => {
      await write(
        'agents/deployer/AGENTS.md',
        [
          '# Deployer',
          '',
          '- `user_workload.yaml` provides the Kubernetes context.',
          '- Recompute the supplied `user_workload.yaml` SHA256.',
          '',
          'Return:',
          '',
          '- exact synthesized `<EXP_ROOT>/user_workload.yaml` path',
          '- exact `<DEPLOY_ROOT>/next-candidate/deploy-draft.yaml` path',
          '',
          'Write these files under `DEPLOY_ROOT/next-candidate/` and return them.',
          '',
          'Return the existing `next-candidate/deploy-draft.yaml` path.',
          'Never overwrite an existing `next-candidate/` record.',
          '',
        ].join('\n'),
      )
      expect(await refIssues()).toEqual([])
    })

    it('still reports a name the file never places under one', async () => {
      await write(
        'AGENTS.md',
        '# Agents\n\nWrite `<EXP_ROOT>/final/report.md`.\nThen run `reproduced_commands.sh`.\n',
      )
      expect(await refIssues()).toEqual(['AGENTS.md:4: "reproduced_commands.sh"'])
    })
  })

  describe('partial paths from a hidden tool directory', () => {
    it('reads a partial path from a root tool directory as from the root', async () => {
      await write('src/app/agents/tools/a.py')
      await write('tests/unit/agents/tools/test_a.py')
      await write('.claude/agents/reviewer.md', '# Reviewer\n\nReuse code in `agents/tools/`.\n')
      expect(await refIssues()).toEqual([])
    })

    it('reads a nested tool directory from the project it belongs to', async () => {
      await write('packages/a/.claude/CLAUDE.md', '# A\n\nReuse `lib/util.ts` helpers.\n')
      await write('packages/a/one/lib/util.ts')
      await write('packages/a/two/lib/util.ts')
      expect(await refIssues()).toEqual([])
    })
  })

  it('does not report the directories a package manager unpacks dependencies into', async () => {
    await write(
      'AGENTS.md',
      '# Agents\n\nTypes resolve into the `.pnpm/` store, `.pnpm-store/`, or `.yarn/unplugged/`.\n',
    )
    expect(await refIssues()).toEqual([])
  })

  describe('a list entry that is one file with two extensions', () => {
    const pair = '1. `config/a.yml` or `config/a.yaml`\n2. `config/b.yml`\n'

    it.each(['Use the first one found:', 'Settings are looked up in precedence order:'])(
      'is present when either file is: %s',
      async (lead) => {
        await write('config/a.yaml')
        await write('AGENTS.md', `# Agents\n\n${lead}\n\n${pair}`)
        expect(await refIssues()).toEqual([])
      },
    )

    it('is reported with the rest of the list when none exists', async () => {
      await write('AGENTS.md', `# Agents\n\nLooked up in precedence order:\n\n${pair}`)
      expect(await refIssues()).toHaveLength(3)
    })

    it('does not stand in for the other layers of a merged list', async () => {
      await write('config/a.yaml')
      await write('AGENTS.md', `# Agents\n\nMerged in precedence order:\n\n${pair}`)
      expect(await refIssues()).toEqual(['AGENTS.md:6: "config/b.yml"'])
    })
  })
})
