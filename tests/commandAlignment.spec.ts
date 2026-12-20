import { describe, it, expect, beforeEach, afterEach } from 'vitest'
import fs from 'node:fs/promises'
import path from 'node:path'
import os from 'node:os'
import {
  checkMakeTargets,
  extractMakeTargets,
  parseMakeTargets,
  parseMakefile,
  patternPrerequisitesFor,
  extractCommands,
  checkCommandAlignment,
  checkCommandsWithoutPackageJson,
} from '../src/audit/checks/commandAlignment.js'
import { auditRepo } from '../src/audit/auditRepo.js'

let tmpDir: string

beforeEach(async () => {
  tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'acd-cmd-test-'))
})

afterEach(async () => {
  await fs.rm(tmpDir, { recursive: true, force: true })
})

// ── extractCommands ──────────────────────────────────────────────────────────

describe('extractCommands', () => {
  it('extracts pnpm test from inline text', () => {
    const cmds = extractCommands('Run `pnpm test` before submitting.')
    expect(cmds.some((c) => c.script === 'test')).toBe(true)
  })

  it('extracts pnpm run validate from inline text', () => {
    const cmds = extractCommands('Use `pnpm run validate` to check.')
    expect(cmds.some((c) => c.script === 'validate')).toBe(true)
  })

  it('extracts command from fenced code block', () => {
    const content = '```bash\npnpm run deploy\n```'
    const cmds = extractCommands(content)
    expect(cmds.some((c) => c.script === 'deploy')).toBe(true)
  })

  it('normalizes npm run test to test', () => {
    const cmds = extractCommands('Run `npm run test` to verify.')
    expect(cmds.some((c) => c.script === 'test')).toBe(true)
  })

  it('normalizes yarn lint to lint', () => {
    const cmds = extractCommands('Run `yarn lint` to check style.')
    expect(cmds.some((c) => c.script === 'lint')).toBe(true)
  })

  it('normalizes bun run build to build', () => {
    const cmds = extractCommands('Build with `bun run build`.')
    expect(cmds.some((c) => c.script === 'build')).toBe(true)
  })

  it('does not flag pnpm install as a script', () => {
    const cmds = extractCommands('First run `pnpm install`.')
    expect(cmds.some((c) => c.script === 'install')).toBe(false)
  })

  it('does not flag yarn install as a script', () => {
    const cmds = extractCommands('Run `yarn install` first.')
    expect(cmds.some((c) => c.script === 'install')).toBe(false)
  })

  it('includes line numbers', () => {
    const cmds = extractCommands('line1\nline2\npnpm test\nline4')
    const found = cmds.find((c) => c.script === 'test')
    expect(found?.line).toBe(3)
  })

  it('handles multiple commands on different lines', () => {
    const content = 'pnpm test\npnpm lint\npnpm build'
    const cmds = extractCommands(content)
    const scripts = cmds.map((c) => c.script)
    expect(scripts).toContain('test')
    expect(scripts).toContain('lint')
    expect(scripts).toContain('build')
  })

  it('deduplicates identical run commands on the same line', () => {
    const cmds = extractCommands('pnpm run test pnpm run test')
    expect(cmds.filter((c) => c.script === 'test')).toHaveLength(1)
  })

  it('deduplicates shorthand when run form already captured the script', () => {
    const cmds = extractCommands('pnpm run lint and pnpm lint')
    expect(cmds.filter((c) => c.script === 'lint')).toHaveLength(1)
  })

  it('does not extract npm build as a shorthand script', () => {
    const cmds = extractCommands('Run npm build before deploying')
    expect(cmds.some((c) => c.script === 'build')).toBe(false)
  })

  it('extracts npm test as a shorthand script', () => {
    const cmds = extractCommands('Run npm test to verify')
    expect(cmds.some((c) => c.script === 'test')).toBe(true)
  })

  it('does not read a version after the package manager as a script', () => {
    const cmds = extractCommands('Node 24 or later and pnpm 11, or npm v10.x.')
    expect(cmds).toEqual([])
    expect(extractCommands('pnpm run 11').map((c) => c.script)).toEqual(['11'])
  })

  it('does not read a package manager version spec as a script', () => {
    const cmds = extractCommands(
      'Pinned to `pnpm@9.12.0` in package.json; npm@latest and yarn@4 also work.',
    )
    expect(cmds).toEqual([])
  })

  it('skips bun add as a package-manager sub-command', () => {
    const cmds = extractCommands('Run bun add lodash first')
    expect(cmds.some((c) => c.script === 'add')).toBe(false)
  })
})

// ── checkCommandAlignment ───────────────────────────────────────────────────

describe('checkCommandAlignment', () => {
  it('returns no issue when pnpm test exists in scripts', () => {
    const issues = checkCommandAlignment('AGENTS.md', 'Run `pnpm test`', { test: 'vitest run' })
    expect(issues).toHaveLength(0)
  })

  it('returns medium issue when pnpm validate is missing from scripts', () => {
    const issues = checkCommandAlignment('AGENTS.md', 'Run `pnpm validate`', {
      test: 'vitest run',
    })
    expect(issues).toHaveLength(1)
    expect(issues[0].severity).toBe('medium')
    expect(issues[0].category).toBe('command-alignment')
    expect(issues[0].message).toContain('validate')
  })

  it('returns medium issue when npm run build maps to missing build script', () => {
    const issues = checkCommandAlignment('AGENTS.md', 'Run `npm run build`', {
      test: 'jest',
    })
    expect(issues.some((i) => i.message.includes('build'))).toBe(true)
    expect(issues[0].severity).toBe('medium')
  })

  it('does not flag pnpm install', () => {
    const issues = checkCommandAlignment('AGENTS.md', 'Run `pnpm install` first.', {
      test: 'vitest',
    })
    expect(issues).toHaveLength(0)
  })

  it('includes line number and file in issue', () => {
    const issues = checkCommandAlignment('AGENTS.md', 'line1\npnpm run deploy\nline3', {
      test: 'vitest',
    })
    expect(issues[0].file).toBe('AGENTS.md')
    expect(issues[0].line).toBe(2)
  })

  it('recommendation mentions the missing script name', () => {
    const issues = checkCommandAlignment('AGENTS.md', 'Run `pnpm validate`', { test: 'jest' })
    expect(issues[0].recommendation).toContain('validate')
  })

  it('includes evidence containing the referenced command', () => {
    const issues = checkCommandAlignment('AGENTS.md', 'Run `pnpm validate` before merging', {
      test: 'jest',
    })
    expect(issues[0].evidence).toBeDefined()
    expect(issues[0].evidence).toContain('pnpm validate')
  })

  it('evidence reflects the full line content trimmed', () => {
    const issues = checkCommandAlignment('AGENTS.md', 'line1\n  pnpm run deploy  \nline3', {
      test: 'jest',
    })
    expect(issues[0].evidence).toBe('pnpm run deploy')
  })

  it('no issues when all mentioned scripts exist', () => {
    const issues = checkCommandAlignment(
      'AGENTS.md',
      'Run `pnpm test`, `pnpm lint`, `pnpm build`',
      { test: 'vitest', lint: 'eslint .', build: 'tsc' },
    )
    expect(issues).toHaveLength(0)
  })

  it('does not treat Object.prototype members as existing scripts', () => {
    const issues = checkCommandAlignment('AGENTS.md', 'Run `pnpm constructor`.', {})
    expect(issues).toHaveLength(1)
    expect(issues[0].message).toContain('"constructor"')
  })
})

// ── checkCommandsWithoutPackageJson ─────────────────────────────────────────

describe('checkCommandsWithoutPackageJson', () => {
  it('creates a low issue when package manager commands are present but no package.json', () => {
    const issues = checkCommandsWithoutPackageJson('AGENTS.md', 'Run `pnpm test` to verify.')
    expect(issues).toHaveLength(1)
    expect(issues[0].severity).toBe('low')
    expect(issues[0].category).toBe('command-alignment')
  })

  it('returns no issues when content has no package manager commands', () => {
    const issues = checkCommandsWithoutPackageJson(
      'AGENTS.md',
      'Ask before changing auth. Final report: list files.',
    )
    expect(issues).toHaveLength(0)
  })
})

// ── integration via auditRepo ───────────────────────────────────────────────

describe('auditRepo command alignment integration', () => {
  it('flags missing validate script when AGENTS.md mentions pnpm validate', async () => {
    await fs.writeFile(
      path.join(tmpDir, 'package.json'),
      JSON.stringify({ scripts: { test: 'vitest run', lint: 'eslint .' } }),
    )
    await fs.writeFile(
      path.join(tmpDir, 'AGENTS.md'),
      `# AGENTS\nRun \`pnpm validate\` before submitting.\nDo not change auth.\nFinal report: files changed.`,
    )
    const result = await auditRepo(tmpDir)
    const issue = result.issues.find(
      (i) => i.category === 'command-alignment' && i.message.includes('validate'),
    )
    expect(issue).toBeDefined()
    expect(issue?.severity).toBe('medium')
  })

  it('does not flag pnpm test when test script exists', async () => {
    await fs.writeFile(
      path.join(tmpDir, 'package.json'),
      JSON.stringify({ scripts: { test: 'vitest run' } }),
    )
    await fs.writeFile(
      path.join(tmpDir, 'AGENTS.md'),
      `# AGENTS\nRun \`pnpm test\`.\nDo not change auth.\nFinal report: files changed.`,
    )
    const result = await auditRepo(tmpDir)
    const cmdIssues = result.issues.filter((i) => i.category === 'command-alignment')
    expect(cmdIssues).toHaveLength(0)
  })

  it('emits low issue when no package.json exists but commands are mentioned', async () => {
    await fs.writeFile(
      path.join(tmpDir, 'AGENTS.md'),
      `# AGENTS\nRun \`pnpm test\`.\nDo not change auth.\nFinal report: files changed.`,
    )
    const result = await auditRepo(tmpDir)
    const issue = result.issues.find(
      (i) => i.category === 'command-alignment' && i.severity === 'low',
    )
    expect(issue).toBeDefined()
  })
})

describe('extractCommands accuracy', () => {
  const scripts = (content: string) => extractCommands(content).map((c) => c.script)

  it.each([
    'Use pnpm for everything.',
    'We use pnpm instead of npm.',
    'pnpm is the package manager here.',
  ])('ignores prose: %s', (line) => {
    expect(scripts(line)).toEqual([])
  })

  it.each([
    'Run `pnpm exec tsc --noEmit`.',
    'Run `pnpm dlx prettier --check .`.',
    'Run `yarn dlx eslint .`.',
    'Run `bun test` and `bun build ./src/index.ts`.',
    'Run `pnpm deploy --filter api out/`.',
  ])('ignores package-manager built-ins: %s', (line) => {
    expect(scripts(line)).toEqual([])
  })

  it.each([
    'Run `pnpm -C packages/web test`.',
    'Run `pnpm --filter web build`.',
    'Run `pnpm --filter=web build`.',
    'Run `pnpm -r lint`.',
    'Run `yarn workspace web build`.',
    'Run `npm run build --workspace=web`.',
  ])('skips scripts that live in another workspace package: %s', (line) => {
    expect(scripts(line)).toEqual([])
  })

  it('still checks root scripts after flags that do not change the package', () => {
    expect(scripts('Run `pnpm --silent lint`.')).toEqual(['lint'])
  })

  it('checks prose-like words inside code blocks', () => {
    expect(scripts('```bash\npnpm check\n```')).toEqual(['check'])
  })

  it.each([
    'Use bun.lock only in the legacy tool folder.',
    'Keep pnpm-lock.yaml and yarn.lock out of sync checks.',
    'See npm.md for details.',
  ])('ignores a manager name joined to other text: %s', (line) => {
    expect(scripts(line)).toEqual([])
  })

  it.each(['This is a pnpm monorepo.', 'It is an npm package.', 'Use the pnpm workspace layout.'])(
    'ignores a manager name after an article: %s',
    (line) => {
      expect(scripts(line)).toEqual([])
    },
  )

  it('still checks a command in code, or after a word ending in an article', () => {
    expect(scripts('Run the `pnpm lint` script.')).toEqual(['lint'])
    expect(scripts('Then pnpm lint.')).toEqual(['lint'])
  })

  it('ignores a manager name after an article and several blanks', () => {
    expect(scripts('This is a  pnpm monorepo.')).toEqual([])
    expect(scripts('This is the\t\tpnpm monorepo.')).toEqual([])
  })

  it('does not read the end of a longer word as an article', () => {
    expect(scripts(`Then bathe${' '.repeat(21)}pnpm lint.`)).toEqual(['lint'])
  })

  it.each([
    ['Run the pnpm run lint command.', 'lint'],
    ['Use the pnpm test script before pushing.', 'test'],
    ['Try a pnpm build command first.', 'build'],
    ['Use the pnpm --silent run lint command.', 'lint'],
    ['Use the pnpm --filter=web run lint command.', null],
  ])('still checks an invocation after an article: %s', (line, script) => {
    expect(scripts(line)).toEqual(script === null ? [] : [script])
  })

  it.each([
    'A `[WARN]` line is not a failure: pnpm warns when the Node version differs.',
    'Workspace packages use pnpm catalog specifiers.',
    'Since yarn installs hoisted packages, check the lockfile.',
  ])('ignores a manager name that is the subject of a sentence: %s', (line) => {
    expect(scripts(line)).toEqual([])
  })

  it('still checks those words as scripts in code and in commands', () => {
    expect(scripts('Run `pnpm catalog` to sync.')).toEqual(['catalog'])
    expect(scripts('pnpm warns')).toEqual(['warns'])
    expect(scripts('Then pnpm run warns.')).toEqual(['warns'])
  })
})

describe('make targets', () => {
  it('extracts targets from code and inline code only', () => {
    const content = [
      'Make sure the build passes.',
      'Run `make lint` before pushing.',
      '```sh',
      'make -j4 test',
      'make -C docs html',
      'make VERBOSE=1',
      '```',
    ].join('\n')
    expect(extractMakeTargets(content).map((t) => [t.script, t.line])).toEqual([
      ['lint', 2],
      ['test', 4],
    ])
  })

  it('parses Makefile targets and ignores special targets and assignments', () => {
    const makefile = [
      '.PHONY: build test',
      'VERSION := 1.0',
      'CC = gcc',
      'build: deps',
      '\tgo build ./...',
      'test lint:',
      '\tgo test ./...',
    ].join('\n')
    expect([...parseMakeTargets(makefile)].sort()).toEqual(['build', 'lint', 'test'])
  })

  it('parses double-colon rules, indented rules, and skips :: assignments', () => {
    const makefile = [
      'clean:: tidy',
      '  docs : README.md',
      'LIST ::= a b',
      'FLAGS != echo -O2',
      'out/bin\tdist/app:',
    ].join('\n')
    expect([...parseMakeTargets(makefile)].sort()).toEqual(['clean', 'dist/app', 'docs', 'out/bin'])
  })

  it('parses a 1 MB line of blanks without a colon in linear time', () => {
    const line = `a${' '.repeat(1024 * 1024)}x`
    const start = performance.now()
    expect(parseMakeTargets(`${line}\nbuild:\n`)).toEqual(new Set(['build']))
    expect(performance.now() - start).toBeLessThan(500)
  })

  it('flags missing targets and a missing Makefile', () => {
    const content = 'Run `make ship`.'
    expect(checkMakeTargets('AGENTS.md', content, new Set(['build']))[0].message).toContain(
      'missing make target: "ship"',
    )
    expect(checkMakeTargets('AGENTS.md', content, null)[0].message).toContain('no Makefile')
    expect(checkMakeTargets('AGENTS.md', content, new Set(['ship']))).toEqual([])
  })
})

describe('make targets in scope (#103)', () => {
  async function write(rel: string, content: string): Promise<void> {
    await fs.mkdir(path.dirname(path.join(tmpDir, rel)), { recursive: true })
    await fs.writeFile(path.join(tmpDir, rel), content)
  }
  const makeIssues = async () =>
    (await auditRepo(tmpDir)).issues
      .filter((i) => i.category === 'command-alignment')
      .map((i) => `${i.file}:${i.line ?? 0} ${i.message}`)

  it('reads the Makefile next to a nested instruction file', async () => {
    await write('python/Makefile', 'install:\n\tuv sync\nlint:\n\truff check\n')
    await write('python/AGENTS.md', 'Run `make install` from `python/`, then `make lint`.')
    expect(await makeIssues()).toEqual([])
  })

  it('reads the Makefile of a directory the file changes into', async () => {
    await write('Makefile', 'server:\n\tgo run .\n')
    await write('docs/Makefile', 'setup:\n\tnpm ci\nsite:\n\thugo\n')
    await write('mesheryctl/Makefile', 'lint:\n\tgolangci-lint run\n')
    await write(
      '.github/agents/docs.md',
      [
        '```bash',
        'cd meshery/docs',
        'make setup',
        'make site',
        '```',
        '- `make setup` installs dependencies',
        '- Lint the CLI: `cd mesheryctl && make lint`',
      ].join('\n'),
    )
    expect(await makeIssues()).toEqual([])
  })

  it('reads the Makefile of a directory named next to the command', async () => {
    await write('deploy/operator/Makefile', 'generate-api-docs:\n\tcrd-ref-docs\n')
    await write('docs/AGENTS.md', 'Run `make generate-api-docs` in `deploy/operator/`.')
    expect(await makeIssues()).toEqual([])
  })

  it('reads targets from included Makefiles', async () => {
    await write('Makefile', 'include install/Makefile.core.mk\nbuild:\n\tgo build\n')
    await write('install/Makefile.core.mk', 'error:\n\tgo run ./errors\n')
    await write('AGENTS.md', 'Run `make error` and `make build`.')
    expect(await makeIssues()).toEqual([])
  })

  it('still reports a target no Makefile in scope defines', async () => {
    await write('Makefile', 'server:\n\tgo run .\n')
    await write('mesheryctl/Makefile', 'lint:\n\tgolangci-lint run\n')
    await write('AGENTS.md', '```bash\nmake lint-server\ncd mesheryctl && make lint\n```')
    expect(await makeIssues()).toEqual([
      'AGENTS.md:2 Instruction references missing make target: "lint-server"',
    ])
  })

  it.each([
    'If you changed the UI, make sure to lint with `make lint-webui`.',
    'make it worthwhile.',
    'Run `make lint-webui`.',
  ])('does not read prose after "make" as a target: %s', async (line) => {
    await write('Makefile', 'lint-webui:\n\tpnpm lint\n')
    await write('AGENTS.md', line)
    expect(await makeIssues()).toEqual([])
  })

  it('does not report a missing Makefile for prose', async () => {
    await write('AGENTS.md', 'A small change should make it worthwhile.\nmake sense of the logs.')
    expect(await makeIssues()).toEqual([])
  })

  it('still reports a missing Makefile for a real target', async () => {
    await write('AGENTS.md', 'Run `make build`.')
    expect(await makeIssues()).toEqual([
      'AGENTS.md:1 Instruction references make targets but no Makefile was found',
    ])
  })

  it('does not check targets of a sibling checkout', async () => {
    await write('Makefile', 'build:\n\tgo build\n')
    await write('AGENTS.md', 'Define it in `../schemas`: `make bundle-openapi`, then `make build`.')
    expect(await makeIssues()).toEqual([])
  })

  it('does not read an include outside the repository', async () => {
    await write('Makefile', 'include ../outside.mk\nbuild:\n\tgo build\n')
    await write('AGENTS.md', 'Run `make secret`.')
    expect(await makeIssues()).toEqual([
      'AGENTS.md:1 Instruction references missing make target: "secret"',
    ])
  })
})

describe('commands without a root package.json', () => {
  async function write(rel: string, content: string): Promise<void> {
    await fs.mkdir(path.dirname(path.join(tmpDir, rel)), { recursive: true })
    await fs.writeFile(path.join(tmpDir, rel), content)
  }
  const lowIssues = async () =>
    (await auditRepo(tmpDir)).issues.filter((i) => i.message.includes('no package.json'))

  it('is not reported when a nested package has a package.json', async () => {
    await write('ui/package.json', '{"scripts":{"lint":"eslint ."}}')
    await write('AGENTS.md', 'Run `cd ui && npm run lint`.')
    expect(await lowIssues()).toEqual([])
  })

  it('is still reported when the repository has no package.json', async () => {
    await write('AGENTS.md', 'Run `npm run lint`.')
    expect((await lowIssues()).length).toBe(1)
  })
})

describe('command-alignment scope (#109 review)', () => {
  async function write(rel: string, content: string): Promise<void> {
    await fs.mkdir(path.dirname(path.join(tmpDir, rel)), { recursive: true })
    await fs.writeFile(path.join(tmpDir, rel), content)
  }
  const found = async () =>
    (await auditRepo(tmpDir)).issues
      .filter((i) => i.category === 'command-alignment')
      .map((i) => `${i.file}:${i.line ?? 0} ${i.message}`)

  it.each([
    ['consecutive lines', 'make lint\ncd docs && make lint\n'],
    ['a fenced session', '```sh\nmake lint\ncd docs && make lint\n```\n'],
  ])('checks a make target before a cd against the starting directory: %s', async (_n, text) => {
    await write('Makefile', 'build:\n\tgo build\n')
    await write('docs/Makefile', 'lint:\n\tvale .\n')
    await write('AGENTS.md', text)
    expect(await found()).toEqual([
      `AGENTS.md:${text.startsWith('```') ? 2 : 1} Instruction references missing make target: "lint"`,
    ])
  })

  it('checks a make target after a cd in the same session against that directory', async () => {
    await write('Makefile', 'lint:\n\tgolangci-lint run\n')
    await write('docs/Makefile', 'site:\n\thugo\n')
    await write('AGENTS.md', '```sh\ncd docs\nmake lint\n```\n')
    expect(await found()).toEqual([
      'AGENTS.md:3 Instruction references missing make target: "lint"',
    ])
  })

  it('checks a local make target on a line that also names a sibling checkout', async () => {
    await write('Makefile', 'build:\n\tgo build\n')
    await write('AGENTS.md', 'Run `make ship` here before comparing `../schemas`.')
    expect(await found()).toEqual([
      'AGENTS.md:1 Instruction references missing make target: "ship"',
    ])
  })

  it('checks a fenced make target whose name is an English word', async () => {
    await write('Makefile', 'build:\n\tgo build\n')
    await write('AGENTS.md', '```sh\nmake changes\n```\n')
    expect(await found()).toEqual([
      'AGENTS.md:2 Instruction references missing make target: "changes"',
    ])
  })

  it('reports the missing package.json when no nested package applies to the commands', async () => {
    await write('ui/package.json', '{"scripts":{"lint":"eslint ."}}')
    await write('AGENTS.md', 'Run `npm run lint`.')
    expect(await found()).toEqual([
      'AGENTS.md:0 Instruction references package manager commands but no package.json was found',
    ])
  })

  it('does not report the missing package.json for a file inside a package', async () => {
    await write('ui/package.json', '{"scripts":{"lint":"eslint ."}}')
    await write('ui/AGENTS.md', 'Run `npm run lint`.')
    expect(await found()).toEqual([])
  })
})

describe('extractCommands explicit invocations (#109 review)', () => {
  it('keeps "the pnpm docs command" as a command', () => {
    expect(extractCommands('Use the pnpm docs command.').map((c) => c.script)).toEqual(['docs'])
  })

  it('still ignores a package manager that is the subject of a sentence', () => {
    expect(extractCommands('Note that pnpm warns when the lockfile is stale.')).toEqual([])
  })
})

describe('command order and nested packages (#114)', () => {
  async function write(rel: string, content: string): Promise<void> {
    await fs.mkdir(path.dirname(path.join(tmpDir, rel)), { recursive: true })
    await fs.writeFile(path.join(tmpDir, rel), content)
  }
  const found = async () =>
    (await auditRepo(tmpDir)).issues
      .filter((i) => i.category === 'command-alignment')
      .map((i) => `${i.file}:${i.line ?? 0} ${i.message}`)

  it('checks a make target before a later cd on the same line where the line starts', async () => {
    await write('Makefile', 'build:\n\tgo build\n')
    await write('ui/Makefile', 'lint:\n\teslint .\n')
    await write('AGENTS.md', 'Run `make lint && cd ui`.')
    expect(await found()).toEqual([
      'AGENTS.md:1 Instruction references missing make target: "lint"',
    ])
  })

  it('still checks a make target after a cd on the same line in that directory', async () => {
    await write('Makefile', 'build:\n\tgo build\n')
    await write('ui/Makefile', 'lint:\n\teslint .\n')
    await write('AGENTS.md', 'Run `cd ui && make lint && cd .. && make build`.')
    expect(await found()).toEqual([])
  })

  it('checks `cd ui && npm run test` against ui/package.json without a root package.json', async () => {
    await write('ui/package.json', '{"scripts":{"lint":"eslint ."}}')
    await write('AGENTS.md', 'Run `cd ui && npm run test`.')
    expect(await found()).toEqual([
      'AGENTS.md:1 Instruction references missing package script: "test"',
    ])
  })

  it('accepts a script that the nested package.json defines', async () => {
    await write('ui/package.json', '{"scripts":{"test":"vitest"}}')
    await write('AGENTS.md', 'Run `cd ui && npm run test`.')
    expect(await found()).toEqual([])
  })
})

describe('cd lookup cost (#115 review)', () => {
  it('reads the cd commands of a line once, however many commands it holds', () => {
    const scripts = Array.from({ length: 54_000 }, (_, i) => `npm run s${i}`).join(' ; ')
    const makes = `\`\`\`sh\n${Array.from({ length: 64_000 }, (_, i) => `make t${i}`).join(' ; ')}\n\`\`\``
    expect(scripts.length + makes.length).toBeGreaterThan(1_700_000)
    const start = Date.now()
    expect(extractCommands(scripts)).toHaveLength(54_000)
    expect(extractMakeTargets(makes)).toHaveLength(64_000)
    expect(Date.now() - start).toBeLessThan(5_000)
  })
})

describe('nested package scripts after explicit cd commands (#115 review)', () => {
  async function write(rel: string, content: string): Promise<void> {
    await fs.mkdir(path.dirname(path.join(tmpDir, rel)), { recursive: true })
    await fs.writeFile(path.join(tmpDir, rel), content)
  }
  const found = async () =>
    (await auditRepo(tmpDir)).issues
      .filter((i) => i.category === 'command-alignment')
      .map((i) => `${i.file}:${i.line ?? 0} ${i.message} | ${i.recommendation}`)

  it('checks the same script in each directory the line changes into', async () => {
    await write('ui/package.json', '{"scripts":{"test":"vitest"}}')
    await write('api/package.json', '{"scripts":{"lint":"eslint ."}}')
    await write('AGENTS.md', 'Run `cd ui && npm run test && cd ../api && npm run test`.')
    expect(await found()).toEqual([
      'AGENTS.md:1 Instruction references missing package script: "test" | Update the instruction file or add api/package.json script "test".',
    ])
  })

  it('still reports a repeated command in one directory once', async () => {
    await write('ui/package.json', '{"scripts":{"lint":"eslint ."}}')
    await write('AGENTS.md', 'Run `cd ui && npm run test && npm run test`.')
    expect(await found()).toHaveLength(1)
  })

  it('leaves a cd out of the repository unchecked instead of using a package inside it', async () => {
    await write('ui/package.json', '{"scripts":{"lint":"eslint ."}}')
    await write('AGENTS.md', 'Run `cd ../ui && npm run test`.')
    expect((await found()).filter((f) => f.includes('missing package script'))).toEqual([])
  })

  it('resolves a cd with .. from a nested instruction file', async () => {
    await write('ui/package.json', '{"scripts":{"lint":"eslint ."}}')
    await write('docs/AGENTS.md', 'Run `cd ../ui && npm run test`.')
    expect((await found()).filter((f) => f.includes('missing package script'))).toEqual([
      'docs/AGENTS.md:1 Instruction references missing package script: "test" | Update the instruction file or add ui/package.json script "test".',
    ])
  })
})

describe('make targets that GNU make runs (#131)', () => {
  it('puts the stem only in place of the first % of a prerequisite, as GNU make does', () => {
    const rule = { target: 't%', prerequisites: ['p%.x%', 'q.txt'] }
    expect(patternPrerequisitesFor(rule, 't1')).toEqual(['p1.x%', 'q.txt'])
    expect(patternPrerequisitesFor(rule, 'x1')).toBeNull()
  })

  async function write(rel: string, content: string): Promise<void> {
    await fs.mkdir(path.dirname(path.join(tmpDir, rel)), { recursive: true })
    await fs.writeFile(path.join(tmpDir, rel), content)
  }
  const makeIssues = async () =>
    (await auditRepo(tmpDir)).issues
      .filter((i) => i.category === 'command-alignment')
      .map((i) => `${i.file}:${i.line ?? 0} ${i.message}`)

  const sphinxMakefile = [
    '# Minimal makefile for Sphinx documentation',
    'SPHINXBUILD   ?= sphinx-build',
    'SOURCEDIR     = source',
    'BUILDDIR      = build',
    '',
    'help:',
    '\t@$(SPHINXBUILD) -M help "$(SOURCEDIR)" "$(BUILDDIR)" $(SPHINXOPTS) $(O)',
    '',
    '.PHONY: help Makefile',
    '',
    '%: Makefile',
    '\t@$(SPHINXBUILD) -M $@ "$(SOURCEDIR)" "$(BUILDDIR)" $(SPHINXOPTS) $(O)',
    '',
  ].join('\n')

  it('does not follow the match-anything rule of a Sphinx Makefile', async () => {
    await write('docs/Makefile', sphinxMakefile)
    await write('AGENTS.md', '# Agents\n\n```bash\ncd docs\nmake html\n```\n')
    expect(await makeIssues()).toEqual([
      'AGENTS.md:5 Instruction references missing make target: "html"',
    ])
  })

  it('accepts a target that a named pattern rule builds', async () => {
    await write('Makefile', 'test-%:\n\tgo test ./$*/...\n')
    await write('AGENTS.md', '# Agents\n\nRun `make test-unit` before pushing.\n')
    expect(await makeIssues()).toEqual([])
  })

  it('still reports a target that no pattern matches', async () => {
    await write('Makefile', 'test-%:\n\tgo test ./$*/...\n%.o: %.c\n\tcc -c $<\n')
    await write('AGENTS.md', '# Agents\n\nRun `make lint` and `make test-` first.\n')
    expect(await makeIssues()).toEqual([
      'AGENTS.md:3 Instruction references missing make target: "lint"',
      'AGENTS.md:3 Instruction references missing make target: "test-"',
    ])
  })

  it('accepts targets of a rule whose target list continues on the next line', async () => {
    await write('Makefile', '.PHONY: all\nbuild test \\\n  lint:\n\techo $@\n')
    await write('AGENTS.md', '# Agents\n\nRun `make build`, `make test` and `make lint`.\n')
    expect(await makeIssues()).toEqual([])
  })

  it('accepts grouped targets', async () => {
    await write('Makefile', 'gen-a gen-b &: spec.yaml\n\tgen\n')
    await write('AGENTS.md', '# Agents\n\nRun `make gen-a`.\n')
    expect(await makeIssues()).toEqual([])
  })

  it.each([
    ['-f', 'make -f docker.mk image'],
    ['--file=', 'make --file=docker.mk image'],
    ['--makefile', 'make --makefile docker.mk image'],
    ['-f attached', 'make -fdocker.mk image'],
  ])('checks a command against the Makefile it names: %s', async (_n, cmd) => {
    await write('Makefile', 'build:\n\tgo build\n')
    await write('docker.mk', 'image:\n\tdocker build .\n')
    await write(
      'AGENTS.md',
      `# Agents\n\nRun \`${cmd}\` and \`${cmd.replace('image', 'build')}\`.\n`,
    )
    expect(await makeIssues()).toEqual([
      'AGENTS.md:3 Instruction references missing make target: "build"',
    ])
  })

  it.each([
    ['--directory=', 'make --directory=docs html'],
    ['-C attached', 'make -Cdocs html'],
  ])('does not check a command that changes directory: %s', async (_n, cmd) => {
    await write('Makefile', 'build:\n\tgo build\n')
    await write('AGENTS.md', `# Agents\n\nRun \`${cmd}\`.\n`)
    expect(await makeIssues()).toEqual([])
  })

  it('still checks a command whose options do not change the Makefile', async () => {
    await write('Makefile', 'build:\n\tgo build\n')
    await write('AGENTS.md', '# Agents\n\nRun `make -j4 --keep-going image`.\n')
    expect(await makeIssues()).toEqual([
      'AGENTS.md:3 Instruction references missing make target: "image"',
    ])
  })

  it('does not let the catch-all of a named directory define targets run elsewhere', async () => {
    await write('Makefile', 'test:\n\tgo test ./...\n')
    await write('docs/Makefile', sphinxMakefile)
    await write(
      'AGENTS.md',
      '# Agents\n\nBuild the docs with `cd docs && make html`.\n\nRun `make tset` before you push.\n',
    )
    expect(await makeIssues()).toEqual([
      'AGENTS.md:5 Instruction references missing make target: "tset"',
    ])
  })

  it.each([
    ['a recipe line', 'test:\n\tgo test ./...\n%:\n\t@:\n'],
    ['an inline recipe', 'test:\n\tgo test ./...\n%: ;@:\n'],
  ])('does not count a catch-all that swallows arguments: %s', async (_name, makefile) => {
    await write('Makefile', makefile)
    await write('AGENTS.md', '# Agents\n\nRun `make tset`.\n')
    expect(await makeIssues()).toEqual([
      'AGENTS.md:3 Instruction references missing make target: "tset"',
    ])
  })

  it('never counts the match-anything rule', () => {
    expect(parseMakefile('%:\n\t$(MAKE) -C sub $@\n')).toEqual({ targets: new Set(), patterns: [] })
    expect(parseMakefile('%: Makefile\n\t@sphinx-build -M $@ . _build\nbuild:\n\techo\n')).toEqual({
      targets: new Set(['build']),
      patterns: [],
    })
  })

  it('reads pattern rules with a recipe and without variables', () => {
    expect(
      parseMakefile(
        [
          'test-%: tests/test_%.py | venv',
          '\tpytest $<',
          '%.html: %.md ; pandoc $< -o $@',
          '%.o: %.c',
          '%-docker: ARCH=amd64',
          'gen-%: $(SPEC_DIR)/%.yaml',
          '\tgen $<',
          'lint-%: src/*.py',
          '\truff $^',
        ].join('\n'),
      ).patterns,
    ).toEqual([
      { target: 'test-%', prerequisites: ['tests/test_%.py', 'venv'] },
      { target: '%.html', prerequisites: ['%.md'] },
    ])
  })

  it.each([
    ['make -f Makefile lint'],
    ['make --file=./Makefile lint'],
    ['make -fGNUmakefile lint'],
  ])('checks a command that names the default Makefile: %s', async (cmd) => {
    await write('Makefile', 'build:\n\tgo build\n')
    await write('AGENTS.md', `# Agents\n\nRun \`${cmd}\`.\n`)
    expect(await makeIssues()).toEqual([
      'AGENTS.md:3 Instruction references missing make target: "lint"',
    ])
  })

  describe('targets GNU make does not run (review of #155)', () => {
    it.each([
      [
        'm1: a match-anything rule that rejects the goal',
        {
          Makefile:
            'test:\n\t@echo test\n\n%:\n\t@echo "Unknown target $@. Run make help." >&2; exit 1\n',
        },
        'Run `make tset` before pushing.',
        'tset',
      ],
      [
        'm2: a pattern whose prerequisite does not exist',
        { Makefile: '%.html: %.md\n\tpandoc $< -o $@\n', 'intro.md': '# i\n' },
        'Run `make guide.html` to build the guide.',
        'guide.html',
      ],
      [
        'm3: a pattern whose stem names no test file',
        { Makefile: 'test-%: tests/test_%.py\n\tpytest $<\n', 'tests/test_auth.py': '' },
        'Run `make test-billing` for the billing tests.',
        'test-billing',
      ],
      [
        'm4: a Makefile named with -f that does not exist',
        { Makefile: 'test:\n\t@echo t\n' },
        'Run `make -f build/old.mk image` to build the image.',
        'image',
      ],
      [
        'm5: a pattern-specific variable',
        { Makefile: 'test:\n\t@echo t\n%-docker: ARCH=amd64\n' },
        'Run `make app-docker`.',
        'app-docker',
      ],
      [
        'm6: a pattern rule with no recipe',
        { Makefile: 'test:\n\t@echo t\n%.o: %.c\n' },
        'Run `make main.o`.',
        'main.o',
      ],
    ])('%s', async (_name, files, line, target) => {
      for (const [rel, body] of Object.entries(files)) await write(rel, body)
      await write('AGENTS.md', `# Guide\n\n${line}\n`)
      expect(await makeIssues()).toEqual([
        `AGENTS.md:3 Instruction references missing make target: "${target}"`,
      ])
    })

    it('m7: a forwarding catch-all at the root hides no target, there or below', async () => {
      await write('Makefile', '%:\n\t@$(MAKE) -C build $@\n')
      await write('build/Makefile', 'test:\n\t@echo build-test\n')
      await write('services/api/Makefile', 'test:\n\t@echo api\n')
      await write('AGENTS.md', '# Guide\n\nRun `make tset` before pushing.\n')
      await write('services/api/AGENTS.md', '# API\n\nRun `make lnit` here.\n')
      expect((await makeIssues()).sort()).toEqual([
        'AGENTS.md:3 Instruction references missing make target: "tset"',
        'services/api/AGENTS.md:3 Instruction references missing make target: "lnit"',
      ])
    })

    it('does not apply a root pattern rule to a nested file', async () => {
      await write('Makefile', 'test-%:\n\tgo test ./$*/...\n')
      await write('services/api/Makefile', 'build:\n\tgo build\n')
      await write('services/api/AGENTS.md', '# API\n\nRun `make test-unit` here.\n')
      expect(await makeIssues()).toEqual([
        'services/api/AGENTS.md:3 Instruction references missing make target: "test-unit"',
      ])
    })

    it('accepts a pattern target whose prerequisite exists or is a target', async () => {
      await write(
        'Makefile',
        'test-%: tests/test_%.py\n\tpytest $<\n%.html: %.md\n\tpandoc $< -o $@\nnotes.md:\n\techo > $@\n',
      )
      await write('tests/test_auth.py', '')
      await write('intro.md', '# i\n')
      await write(
        'AGENTS.md',
        '# Guide\n\nRun `make test-auth`, `make intro.html` and `make notes.html`.\n',
      )
      expect(await makeIssues()).toEqual([])
    })
  })

  it('parses pattern, grouped and continued targets in linear time', () => {
    const start = performance.now()
    parseMakeTargets(`${'a% '.repeat(200_000)}\\\n`.repeat(4))
    parseMakeTargets(`a${' '.repeat(1024 * 1024)}&x`)
    parseMakeTargets('\\\n'.repeat(500_000))
    parseMakeTargets(`${'% '.repeat(200_000)}:\n${'\techo\n'.repeat(200_000)}`)
    parseMakefile(`${'a-% '.repeat(200_000)}: ${'export '.repeat(200_000)}x\n\techo\n`)
    parseMakefile(`${'a-%: b-%\n\techo\n'.repeat(200_000)}`)
    expect(performance.now() - start).toBeLessThan(5_000)
  })
})
