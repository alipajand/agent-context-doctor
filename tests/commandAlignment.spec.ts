import { describe, it, expect, beforeEach, afterEach } from 'vitest'
import fs from 'node:fs/promises'
import path from 'node:path'
import os from 'node:os'
import {
  checkMakeTargets,
  extractMakeTargets,
  extractCommands,
  checkCommandAlignment,
  checkCommandsWithoutPackageJson,
} from '../src/audit/checks/commandAlignment.js'
import {
  patternPrerequisitesFor,
  readMakefile,
  type ParsedMakefile,
} from '../src/audit/makefile.js'
import { auditRepo, auditRepoWithin } from '../src/audit/auditRepo.js'

/** A Makefile whose `include` lines find no file. */
function readAlone(makefile: string): ParsedMakefile {
  const steps = readMakefile(makefile)
  let step = steps.next()
  while (!step.done) step = steps.next([])
  return step.value
}
const parseMakeTargets = (makefile: string) => readAlone(makefile).targets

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

  it('matches a pattern without a slash against the file name, as GNU make does', () => {
    const rule = { target: '%.html', prerequisites: ['src/%.md', 'q.txt'] }
    expect(patternPrerequisitesFor(rule, 'd/a.html')).toEqual(['d/src/a.md', 'q.txt'])
    expect(patternPrerequisitesFor(rule, 'd/.html')).toEqual(['d/src/.md', 'q.txt'])
    expect(patternPrerequisitesFor(rule, '.html')).toBeNull()
    expect(patternPrerequisitesFor({ ...rule, target: 'd/%.html' }, 'd/a.html')).toEqual([
      'src/a.md',
      'q.txt',
    ])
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

  it('accepts only the modes of Sphinx from the match-anything rule of its Makefile', async () => {
    await write('docs/Makefile', sphinxMakefile)
    await write(
      'AGENTS.md',
      '# Agents\n\n```bash\ncd docs\nmake html\nmake latexpdf\nmake clean\nmake htlm\n```\n',
    )
    expect(await makeIssues()).toEqual([
      'AGENTS.md:8 Instruction references missing make target: "htlm"',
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

  it('counts the match-anything rule only when its recipe names its goals', () => {
    const none = { targets: new Set(), patterns: [], variableTargets: [] }
    const catchAll = (text: string) => readAlone(text).catchAlls?.[0]
    expect(catchAll('%:\n\t@$(MAKE) -C sub $@\n')).toEqual({ prerequisites: [], forwardTo: 'sub' })
    expect(catchAll('%:\n\tcd sub && ${MAKE} -s "$@"\n')?.forwardTo).toBe('sub')
    expect(catchAll('%: Makefile\n\t@uv run sphinx-build -M $@ . _build\n')).toEqual({
      prerequisites: ['Makefile'],
    })
    for (const command of [
      '@$(SPHINXBUILD)',
      '-"${SPHINXBUILD}"',
      '.venv/bin/sphinx-build',
      'poetry run sphinx-build',
      'python -m sphinx',
      '@uv run python3 -m sphinx',
      '$(PYTHON) -m sphinx.cmd.build',
    ]) {
      expect(catchAll(`%:\n\t${command} -M $@ . _build\n`)).toEqual({ prerequisites: [] })
    }
    for (const recipe of [
      '@echo $@',
      '$(MAKE) -C $(DIR) $@',
      '$(MAKE) -C sub all',
      '$(MAKE) -C sub $@ || true',
      '$(MAKE) -C sub $@\n\t@echo done',
      'sphinx-build -M html . _build',
      'tool -M $@',
      '@echo "did you mean sphinx-build -M $@ ?"; exit 1',
      '# sphinx-build -M $@',
      'sphinx-build-wrap -M $@ . _build',
      'my-sphinx-build -M $@ . _build',
      'sphinx-build -b html . _build; tool -M $@',
    ]) {
      expect(readAlone(`%:\n\t${recipe}\n`)).toEqual(none)
    }
    expect(readAlone('%: a\n\t@:\n%:\n\t$(MAKE) -C sub $@\n')).toEqual(none)
  })

  it('reads pattern rules with a recipe and prerequisites it can resolve', () => {
    expect(
      readAlone(
        [
          'SPEC_DIR = spec',
          'test-%: tests/test_%.py | venv',
          '\tpytest $<',
          '%.html: %.md ; pandoc $< -o $@',
          '%.o: %.c',
          '%-docker: ARCH=amd64',
          'gen-%: $(SPEC_DIR)/%.yaml',
          '# a comment or a blank line may come before the recipe',
          '',
          '\tgen $<',
          'old-%: $(shell ls)/%.yaml',
          '\tgen $<',
          'env-%: $(OUT)/%.yaml',
          '\tgen $<',
          'lint-%: src/*.py $(wildcard conf/*.toml)',
          '\truff $^',
          'gone-%: %.x',
          '\techo',
          'gone-%: %.x',
        ].join('\n'),
      ).patterns,
    ).toEqual([
      { target: 'test-%', prerequisites: ['tests/test_%.py', 'venv'] },
      { target: '%.html', prerequisites: ['%.md'] },
      { target: 'gen-%', prerequisites: ['spec/%.yaml'] },
      { target: 'lint-%', prerequisites: ['src/*.py'] },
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

  // [name, files, goals make builds, goals it does not]
  it.each<[string, Record<string, string>, string[], string[]]>([
    [
      'a target list held in variables',
      {
        Makefile:
          'BIN := app\nTARGETS = lint test\nTARGETS += fmt\nDIR ?= bin\n' +
          '$(BIN) ${TARGETS} $(DIR)/$(BIN) $(BIN)-x:\n\techo $@\n',
      },
      ['app', 'lint', 'test', 'fmt', 'bin/app', 'app-x'],
      ['ap', 'lnit', 'bin/ap', 'app-y', 'BIN'],
    ],
    [
      'the value a variable has at the rule',
      {
        Makefile:
          'A = one\nB := $(A)\nC = $(A)\nA = two\n$(B)-b $(C)-c $(LATE):\n\techo\nLATE = x\n',
      },
      ['one-b', 'two-c'],
      ['two-b', 'one-c', 'x'],
    ],
    [
      'literal names next to ones acd cannot expand',
      { Makefile: 'T := lint $(shell echo x)\n$(T) $(NOPE)-build *.txt fmt:\n\techo\n' },
      ['lint', 'fmt'],
      ['x', '-build', 'build', 'lnit'],
    ],
    [
      'a variable a conditional sets, inside its branch only',
      { Makefile: 'ifdef CI\nA := app\n$(A)-ci:\n\techo\nendif\n$(A)-x lint:\n\techo\n' },
      ['app-ci', 'lint'],
      ['app-x', 'app-cj'],
    ],
    [
      'a preset variable, which ?= does not set',
      { Makefile: 'CC ?= gcc\n$(CC)-build lint:\n\techo\n' },
      ['lint'],
      ['gcc-build'],
    ],
    [
      'names with other characters, a leading dot or ./',
      { Makefile: 'foo@bar .venv ./bin/app test\\:unit:\n\techo\n.PHONY: a\n' },
      ['foo@bar', '.venv', 'bin/app', './bin/app', 'test:unit'],
      ['foo@baz', '.vnev', 'bin/ap', 'test:untt', 'test'],
    ],
    [
      'CRLF line endings',
      { Makefile: 'BIN := app\r\n$(BIN) \\\r\n  lint:\r\n\techo\r\nt-%:\r\n\techo\r\n' },
      ['app', 'lint', 't-a'],
      ['ap', 's-a'],
    ],
    [
      'a static pattern rule over a variable',
      { Makefile: 'OBJS = foo.o bar.o\n$(OBJS): %.o: %.c\n\tcc $<\n', 'foo.c': '', 'bar.c': '' },
      ['foo.o', 'bar.o'],
      ['baz.o'],
    ],
    [
      'another recipe prefix',
      { Makefile: '.RECIPEPREFIX := >\nlint:\n> echo a: b\nt-%:\n> echo\n' },
      ['lint', 't-a'],
      ['a', 'lnit'],
    ],
    [
      'include with a wildcard',
      {
        Makefile: 'include make/*.mk mods/*/rules.mk\n-include $(wildcard local/*.mk)\n',
        'make/a.mk': 'lint:\n\techo\n',
        'make/b.mk': 'test:\n\techo\n',
        'make/c.txt': 'nope:\n\techo\n',
        'make/.d.mk': 'hidden:\n\techo\n',
        'mods/x/rules.mk': 'mod:\n\techo\n',
        'local/l.mk': 'local:\n\techo\n',
      },
      ['lint', 'test', 'mod', 'local'],
      ['nope', 'hidden', 'lnit'],
    ],
    [
      'include with a variable, and variables across files',
      {
        Makefile:
          'ROOT := build\nBIN = app\ninclude $(ROOT)/common.mk $(CURDIR)/more.mk\n$(FROM):\n\techo\n',
        'build/common.mk': '$(BIN)-c:\n\techo\nFROM = inc\n',
        'more.mk': 'more:\n\techo\n',
      },
      ['app-c', 'inc', 'more'],
      ['app-d', 'icn', 'moer'],
    ],
    [
      'include through a variable from a function',
      { Makefile: 'D := $(shell echo mk)\ninclude $(D)/a.mk\n', 'mk/a.mk': 'lint:\n\techo\n' },
      [],
      ['lint'],
    ],
    [
      'pattern prerequisites with variables and wildcards',
      {
        Makefile:
          'D = spec\ngen-%: $(D)/%.yaml\n\tgen\nlint-%: src/%/*.py\n\truff\nnone-%: src/*.rb\n\techo\n',
        'spec/a.yaml': '',
        'src/a/x.py': '',
      },
      ['gen-a', 'lint-a'],
      ['gen-b', 'lint-b', 'none-a'],
    ],
    [
      'prerequisites other pattern rules build',
      {
        Makefile:
          '%.html: %.md\n\techo\n%.pdf: %.html\n\techo\n%.zip: %.pdf\n\techo\nx%: %\n\techo\n',
        'a.md': '',
      },
      ['a.pdf', 'a.zip'],
      ['b.pdf', 'b.zip', 'xxxa'],
    ],
    [
      'a match-anything rule that forwards to a directory',
      {
        Makefile: 'all: ;\n%:\n\t@$(MAKE) -C build $@\n',
        'build/Makefile': 'test:\n\techo\ngen-%:\n\techo\n',
      },
      ['all', 'test', 'gen-a'],
      ['tset', 'build'],
    ],
    [
      'a match-anything rule that forwards to a Sphinx Makefile',
      { Makefile: '%:\n\t@cd docs && $(MAKE) $@\n', 'docs/Makefile': sphinxMakefile },
      ['html'],
      ['htlm'],
    ],
    [
      'match-anything rules that forward to each other or outside',
      {
        Makefile: '%:\n\t$(MAKE) -C a $@\n',
        'a/Makefile': '%:\n\t$(MAKE) -C .. $@\n',
      },
      [],
      ['test'],
    ],
    [
      'a match-anything rule beside a pattern that matches but cannot build',
      { Makefile: `${sphinxMakefile}ht%: nofile\n\techo\n` },
      ['latexpdf'],
      ['html'],
    ],
    [
      'a Sphinx rule whose prerequisite is missing',
      { Makefile: '%: conf.py\n\tsphinx-build -M $@ . _build\nx: ;\n' },
      ['x'],
      ['html'],
    ],
    [
      'lines that look like rules but are not',
      {
        Makefile:
          'all:\n\techo\n\tinclude x.mk\n\nprod: ENV=production\ndev: export A := b\n' +
          'define HELP\nlint: runs the linter\nendef\n# doc: x\n',
        'x.mk': 'inc:\n\techo\n',
      },
      ['all'],
      ['inc', 'prod', 'dev', 'lint', 'doc'],
    ],
    [
      'a define that is evaluated',
      {
        Makefile:
          'define RULES\nlint:\n\techo\n$(1)-x:\n\techo\nendef\n$(eval $(call RULES,a))\n' +
          '$(foreach s,a b,$(eval $(call RULES,$(s))))\n',
      },
      ['lint', 'a-x', 'b-x'],
      ['lnit', 'c-x'],
    ],
    [
      'rules in the branches of a conditional',
      {
        Makefile:
          'ifeq ($(OS),Windows_NT)\nwin:\n\techo\nelse ifdef X\nmac:\n\techo\nelse\nlin:\n\techo\nendif\n',
      },
      ['win', 'mac', 'lin'],
      ['wni'],
    ],
    [
      'a name with only a variable, next to things acd reads',
      {
        Makefile:
          'BIN := app\n$(BIN) lint:\n\techo\nt-%:\n\techo\n-include local.mk extra.mk\n' +
          '$(info $(BIN) $(NOPE))\nprod: ENV=production\n',
        'extra.mk': 'extra:\n\techo\n',
      },
      ['app', 'extra'],
      ['prod'],
    ],
    [
      'a name with only a variable whose rule a function names',
      { Makefile: 'prod: ENV=production\n$(addprefix p,rod $(NOPE)):\n\techo\n' },
      ['prod'],
      ['prdo'],
    ],
    [
      'a name with only a variable whose rule is evaluated',
      {
        Makefile:
          'define R\n$(1):\n\techo\nendef\nprod: ENV=production\n' +
          '$(foreach e,prod dev,$(eval $(call R,$(e))))\n',
      },
      ['prod'],
      ['prdo'],
    ],
    [
      'a name with only a variable whose rule a conditional names',
      { Makefile: 'ifdef CI\nT := prod\nendif\n$(T):\n\techo\nprod: ENV=production\n' },
      ['prod'],
      ['prdo'],
    ],
    [
      'a name with only a variable, and includes that are not read',
      {
        Makefile: 'include a.mk\nprod: ENV=production\n',
        'a.mk': 'include b.mk\n',
        'b.mk': 'include c.mk\n',
        'c.mk': 'prod:\n\techo\n',
      },
      ['prod'],
      ['prdo'],
    ],
    [
      'a name with only a variable, and an include from a function',
      { Makefile: 'include $(shell ls *.mk)\nprod: ENV=production\n' },
      ['prod'],
      ['prdo'],
    ],
    [
      'a name with only a variable, and a pattern that is not read',
      { Makefile: 'prod-%: $(NOPE)\n\techo\nprod-a: ENV=production\n' },
      ['prod-a'],
      ['prod-b'],
    ],
    [
      'a name with only a variable, and a match-anything rule',
      { Makefile: 'prod: ENV=production\n%:\n\techo $@\n' },
      ['prod'],
      ['prdo'],
    ],
    [
      'a name with only a variable, and .DEFAULT',
      { Makefile: 'prod: ENV=production\n.DEFAULT:\n\techo $@\n' },
      ['prod'],
      ['prdo'],
    ],
    [
      'names with only a variable that built-in rules build, or that exist',
      {
        Makefile: 'prog tool main.o docs gone gone.o: LDLIBS=-lm\ntool.o:\n\tcc\n',
        'prog.c': '',
        'main.cpp': '',
        'docs/a.md': '',
      },
      ['prog', 'tool', 'main.o', 'docs'],
      ['gone', 'gone.o', 'porg'],
    ],
    [
      'a name with only a variable whose source a pattern rule builds',
      {
        Makefile:
          'gen don x-a: LDLIBS=-lm\n%n.c: %.in\n\techo\nx-%: nofile\n\techo\n%.o:: %n.c\n\techo\n',
        'ge.in': '',
      },
      ['gen'],
      ['don', 'x-a', 'gne'],
    ],
    [
      'a name with only a variable whose source vpath finds',
      { Makefile: 'prog: LDLIBS=-lm\nvpath %.c src\n', 'src/prog.c': '' },
      ['prog'],
      ['porg'],
    ],
    [
      'a name with only a variable that a variable holds, next to a list acd cannot read',
      { Makefile: 'T := prod\n$(NOPE):\n\techo\n$(T): ENV=production\ndev: ENV=x\n' },
      ['dev'],
      ['prod'],
    ],
    [
      'a phony name with only a variable',
      { Makefile: '.PHONY: prod\nprod test: ENV=production\n' },
      ['prod'],
      ['test', 'prdo'],
    ],
    [
      'a define evaluated through a variable that calls it',
      {
        Makefile: 'define TPL\nfoo: ;\nendef\nadd = $(eval $(call TPL,$(1)))\n$(call add,x)\n',
      },
      ['foo'],
      ['fooo'],
    ],
    [
      'a define evaluated through another define',
      {
        Makefile:
          'define TPL\nfoo: ;\nendef\ndefine add\n$(eval $(call TPL,$(1)))\nendef\n$(call add,x)\n',
      },
      ['foo'],
      ['fooo'],
    ],
    [
      'defines evaluated through a reference, an assignment, a prerequisite and value',
      {
        Makefile:
          'define A\na: ;\nendef\ndefine B\nb: ;\nendef\ndefine C\nc: ;\nendef\ndefine D\nd: ;\nendef\n' +
          'RA = $(eval $(A))\n$(RA)\nRB := $(eval $(B))\nRC = $(eval $(C))\nall: $(RC) a\n$(eval $(value D))\n',
      },
      ['a', 'b', 'c', 'd', 'all'],
      ['e'],
    ],
    [
      'a line that is only a reference to a rule',
      { Makefile: 'define X\nfoo: ;\nendef\nR = bar: ;\nS = $(R)\n$(X)\n$(S)\n' },
      ['foo', 'bar'],
      ['baz'],
    ],
    [
      'defines that are only printed, stored or evaluated in a recipe',
      {
        Makefile:
          'define USAGE\nlint: runs the linter\nendef\ndefine T\ntest: ;\nendef\n$(info $(USAGE) # evaluated)\n' +
          '$(eval HELP := $(USAGE))\nadd = $(eval $(T))\nall:\n\t$(add)\n',
      },
      ['all'],
      ['lint', 'test'],
    ],
    [
      'a define with a body in each branch of a conditional',
      {
        Makefile:
          'ifdef CI\ndefine X\nfoo: ;\nendef\nelse\ndefine X\nbar: ;\nendef\nendif\n$(eval $(X))\n',
      },
      ['foo', 'bar'],
      ['baz'],
    ],
    [
      'pattern rules without a recipe that cancel no other rule',
      {
        Makefile:
          't-% u-%:\n\techo\nt-%:\nv-% w-%:\n\techo\nv-% w-%:\nx-%: conf\n\techo\nx-%: | conf\n',
        conf: '',
      },
      ['t-x', 'u-x', 'v-x', 'w-x', 'x-x'],
      ['s-x'],
    ],
    [
      'pattern rules without a recipe that cancel one',
      {
        Makefile: 't-%: | conf\n\techo\nt-%: | conf\nu-%:\n\techo\nu-% v-%:\nw-%:\n\techo\n',
        conf: '',
      },
      ['w-x'],
      ['t-x', 'u-x', 'v-x'],
    ],
    [
      'pattern rules without a recipe in another branch of a conditional, or only in one',
      {
        Makefile:
          'ifdef CI\na-%: ;\nelse\na-%:\nendif\nifdef CI\nb-%:\nelse\nb-%: ;\nendif\n' +
          'c-%: ;\nifdef CI\nc-%:\nendif\nifdef CI\nd-%: ;\nelse ifdef X\nd-%:\nendif\n',
      },
      ['a-x', 'b-x', 'c-x', 'd-x'],
      ['e-x'],
    ],
    [
      'pattern rules without a recipe in the same branch or after the conditional',
      {
        Makefile:
          'ifdef CI\na-%: ;\nifdef X\nendif\na-%:\nendif\nifdef CI\nb-%: ;\nendif\nb-%:\nc-%: ;\n',
      },
      ['c-x'],
      ['a-x', 'b-x'],
    ],
    [
      'pattern rules in both branches of a conditional that a rule without a recipe cancels',
      {
        Makefile:
          'ifdef CI\na-%: ;\nelse\na-%: ;\nendif\na-%:\n' +
          'ifdef CI\nb-%: ;\nelse\nb-%: ;\nendif\nifdef X\nb-%:\nendif\n' +
          'ifdef CI\nc-%: ;\nelse\nc-%: ;\nendif\nc-%:\nc-%: ;\n',
      },
      ['b-x', 'c-x'],
      ['a-x'],
    ],
    [
      'rules in the branches of a conditional that forward to different directories',
      {
        Makefile:
          'ifdef CI\n%:\n\t$(MAKE) -C ci $@\nelse ifdef X\n%:\n\t$(MAKE) -C x $@\n' +
          'else\n%:\n\t$(MAKE) -C local $@\nendif\n',
        'ci/Makefile': 'foo: ;\n',
        'x/Makefile': 'baz: ;\n',
        'local/Makefile': 'bar: ;\n',
      },
      ['foo', 'bar', 'baz'],
      ['fooo'],
    ],
    [
      'a match-anything rule in each branch of a conditional',
      {
        Makefile: 'ifdef CI\n%:\n\techo $@\nelse\n%:\n\t$(MAKE) -C build $@\nendif\n',
        'build/Makefile': 'foo: ;\n',
      },
      ['foo'],
      ['fooo'],
    ],
    [
      'a double-colon pattern rule, whose prerequisite no pattern rule builds',
      {
        Makefile:
          '%.html:: %.md\n\techo\n%.md: %.src\n\techo\n%.pdf: %.html\n\techo\n%.txt: %.md\n\techo\n',
        'a.src': '',
        'b.md': '',
      },
      ['a.md', 'a.txt', 'b.html', 'b.pdf'],
      ['a.html', 'a.pdf'],
    ],
    [
      'a variable set with override',
      {
        Makefile:
          'override BIN := app\nBIN := web\nBIN += lib\n$(BIN):\n\techo\n' +
          'override BIN := cli\n$(BIN):\n\techo\n',
      },
      ['app', 'cli'],
      ['web', 'lib'],
    ],
    [
      'variables that evaluated text sets',
      {
        Makefile:
          'A := one\nB := two\nC := three\n$(A)-x:\n\techo\n$(eval A := web)\n' +
          '$(foreach v,a b,$(eval B := $(v)))\n$(A) $(B) $(C):\n\techo\n',
      },
      ['one-x', 'three'],
      ['one', 'two'],
    ],
    [
      'a define that uses a variable it sets',
      {
        Makefile:
          'OLD := web\ndefine X\nNAME := app\nOLD := lib\n$(NAME) $(OLD)-x: ;\nendef\n$(eval $(call X))\n',
      },
      ['web-x'],
      ['app', 'lib-x'],
    ],
    [
      'an override that does nothing, as the variable is set',
      {
        Makefile:
          'V := a\noverride V ?= b\nV := c\n$(V): ;\noverride W ?= d\nW := e\n$(W): ;\n' +
          'X := $(shell f)\noverride X ?= g\nX := h\n$(X) i: ;\n',
      },
      ['c', 'd', 'i'],
      ['a', 'b', 'e', 'g'],
    ],
    [
      'lines joined with one space for the blanks around the break',
      {
        Makefile:
          'E :=\nS := $(E) $(E)\nV := a \\\n\t   b\\\n  \\\nc\n$(subst $(S),-,$(V)): ;\n' +
          'define X\nd \\\n   e: ;\nendef\n$(eval $(subst $(S),-,$(X)))\nf:\n\t\\\n\techo g: h\n',
      },
      ['a-b-c', 'f'],
      ['a------b-c', 'a-b--c', 'g', 'echo'],
    ],
    [
      'names with only a variable, in a function that is not read as their list',
      { Makefile: '$(strip a b c) d: W = x\n$(NOPE)x: ;\n' },
      ['d'],
      ['a', 'b', 'c'],
    ],
    [
      'rules of one template that a pattern rule and a match-anything rule stand beside',
      {
        Makefile:
          'define T\nt-%: nofile ;\nu-%: ;\nendef\n$(eval $(call $(N),x))\n' +
          '%: Makefile\n\tsphinx-build -M $@ . out\n',
      },
      ['u-x', 'html'],
      ['t-x', 'htlm'],
    ],
    [
      'the first line of a template that no eval reads',
      { Makefile: 'define T\nfoo: ;\nbar: ;\nendef\n$(T)\n' },
      ['foo'],
      ['bar'],
    ],
    [
      'the variable of a foreach, which hides one of the same name',
      { Makefile: 'v := app\n$(foreach v,a b,$(eval $(v)-x: ;))\n$(v)-y: ;\n' },
      ['app-y'],
      ['app-x'],
    ],
    [
      'targets, prerequisites and includes that functions name',
      {
        Makefile:
          'SVC := api web\nSRC = src/a.c src/b.c\ninclude $(addsuffix .mk,$(addprefix mk/,$(SVC)))\n' +
          '$(addprefix build-,$(SVC)): ;\n$(SRC:.c=.o): %.o: %.c ;\n$(foreach s,$(SVC),$(s)-test): ;\n' +
          'gen-%: $(addprefix src/,%.c) ;\n',
        'mk/api.mk': 'up: ;\n',
        'mk/web.mk': 'down: ;\n',
        'src/a.c': '',
        'src/b.c': '',
      },
      ['up', 'down', 'build-api', 'build-web', 'src/a.o', 'src/b.o', 'api-test', 'gen-a'],
      ['build-ap', 'build-', 'api', 'src/c.o', 'web-tset', 'gen-c'],
    ],
    [
      'targets of a function with a part acd does not know',
      { Makefile: 'S := api\n$(addprefix build-,$(S) $(shell echo web)) all: ;\n' },
      ['all'],
      ['web', 'api', 'build-'],
    ],
    [
      'a match-anything rule that another one cancels',
      { Makefile: 'all: ;\n%:\n\t$(MAKE) -C build $@\n%:\n', 'build/Makefile': 'foo: ;\n' },
      ['all'],
      ['foo'],
    ],
    ['names with an escaped blank', { Makefile: 'a\\ b c:\n\techo\n' }, ['c'], ['a', 'b']],
    [
      'a call',
      { Makefile: 'define TPL\nbuild-$(1): ;\nendef\n$(eval $(call TPL,api))\n' },
      ['build-api'],
      ['build-apy', 'build-'],
    ],
    [
      'a loop over a list',
      {
        Makefile:
          'define TPL\nbuild-$(1): ;\nendef\n$(foreach s,api web,$(eval $(call TPL,$(s))))\n',
      },
      ['build-api', 'build-web'],
      ['build-apy', 'build-s'],
    ],
    [
      'a loop over a variable',
      {
        Makefile:
          'SERVICES := api web\ndefine TPL\nbuild-$(1): ;\nendef\n$(foreach s,$(SERVICES),$(eval $(call TPL,$(s))))\n',
      },
      ['build-api', 'build-web'],
      ['build-SERVICES', 'build-we'],
    ],
    [
      'lists that functions make',
      {
        Makefile:
          'SRC := a.c b.c\nS := api\ndefine TPL\nbuild-$(1): ;\nendef\n$(foreach s,$(addprefix x-,$(S)) $(SRC:.c=.o),$(eval $(call TPL,$(s))))\n',
      },
      ['build-x-api', 'build-a.o'],
      ['build-api', 'build-a.c'],
    ],
    [
      'several arguments and $(0)',
      { Makefile: 'define TPL\n$(1)-$(2) $(0)-$(1): ;\nendef\n$(eval $(call TPL,api,web))\n' },
      ['api-web', 'TPL-api'],
      ['api-', 'web-api', 'TPL-web'],
    ],
    [
      'an argument in the prerequisites',
      { Makefile: 'define TPL\nall-x: dep-$(1)\ndep-$(1): ;\nendef\n$(eval $(call TPL,api))\n' },
      ['all-x', 'dep-api'],
      ['dep-apy'],
    ],
    [
      'a static pattern rule',
      {
        Makefile: 'define TPL\n$(1)-a.o $(1)-b.o: $(1)-%.o: %.c ;\nendef\n$(eval $(call TPL,x))\n',
        'a.c': '',
        'b.c': '',
      },
      ['x-a.o', 'x-b.o'],
      ['x-c.o', 'a.o'],
    ],
    [
      'a pattern rule',
      { Makefile: 'define TPL\n$(1)-%: ;\nendef\n$(eval $(call TPL,api))\n' },
      ['api-foo'],
      ['web-foo', 'api-'],
    ],
    [
      'an assignment and a computed name',
      {
        Makefile:
          'define TPL\n$(1)_BIN := $(1)-bin $(1)d\n$$($(1)_BIN): ;\nendef\n$(eval $(call TPL,api))\n$(api_BIN:%=%-again): ;\n',
      },
      ['api-bin', 'apid', 'apid-again'],
      ['bin', 'api_BIN', 'apid-agan'],
    ],
    [
      'a call that passes arguments on',
      {
        Makefile:
          'define inner\nin-$(1)-$(2): ;\nendef\ndefine outer\n$(call inner,$(1),z)\nout-$(1): ;\nendef\n$(eval $(call outer,api))\n',
      },
      ['in-api-z', 'out-api'],
      ['in-api', 'in--z'],
    ],
    [
      'an eval in a template',
      {
        Makefile:
          'define inner\nin-$(1): ;\nendef\ndefine outer\n$$(eval $$(call inner,$(1)))\nout-$(1): ;\nendef\n$(eval $(call outer,api))\n',
      },
      ['in-api', 'out-api'],
      ['in-', 'in-apy'],
    ],
    [
      'an argument that an inner call does not give',
      {
        Makefile:
          'inner = $(1)-[$(2)]\ndefine outer\n$(patsubst %-[],%-none,$(call inner,$(1))): ;\nendef\n$(eval $(call outer,api,web))\n',
      },
      ['api-none'],
      ['api-web'],
    ],
    [
      'a loop in a template, whose rules share one line',
      {
        Makefile:
          'define TPL\n$(foreach t,$(2),$(1)-$(t): ;)\nendef\n$(eval $(call TPL,api,a b))\n',
      },
      ['api-a'],
      ['api-b'],
    ],
    [
      'a loop in a template with line breaks',
      {
        Makefile:
          'define nl\n\n\nendef\ndefine TPL\n$(foreach t,$(2),$(1)-$(t): ;$(nl))\nendef\n$(eval $(call TPL,api,a b))\n',
      },
      ['api-a', 'api-b'],
      ['api-c'],
    ],
    [
      'a loop that evaluates in a template',
      {
        Makefile:
          'define TPL\n$(foreach t,$(2),$(eval $(1)-$(t): ;))\nendef\n$(call TPL,api,a b)\n',
      },
      ['api-a', 'api-b'],
      ['api-c'],
    ],
    [
      'a template name as an argument',
      {
        Makefile:
          'each = $(foreach i,$(2),$(eval $(call $(1),$(i))))\ndefine TPL\nfoo-$(1): ;\nendef\n$(call each,TPL,a b)\n',
      },
      ['foo-a', 'foo-b'],
      ['foo-', 'foo-c'],
    ],
    [
      'an escaped variable',
      {
        Makefile:
          'V := new\nW := old\ndefine TPL\n$$(V)-$(1) $(W)-$(1): ;\n	@echo $$@\nendef\nW := late\n$(eval $(call TPL,x))\n',
      },
      ['new-x', 'late-x'],
      ['V-x', 'old-x'],
    ],
    [
      'an escaped argument',
      { Makefile: '1 := global\ndefine TPL\n$$(1)-$(1): ;\nendef\n$(eval $(call TPL,x))\n' },
      ['global-x'],
      ['x-x'],
    ],
    [
      'an argument that holds a dollar',
      { Makefile: 'V := api web\ndefine TPL\nbuild-$(1): ;\nendef\n$(eval $(call TPL,$$(V)))\n' },
      ['build-api', 'web'],
      ['build-web', 'api'],
    ],
    [
      'blanks in arguments',
      {
        Makefile:
          'define TPL\nbuild-$(1): ;\nendef\n$(eval $(call TPL, api))\n$(eval $(call TPL,a b))\n',
      },
      ['api', 'build-', 'build-a', 'b'],
      ['build-api', 'build-b'],
    ],
    [
      'an empty argument',
      { Makefile: 'define TPL\n$(1)cli $(1) x$(2)y: ;\nendef\n$(eval $(call TPL,))\n' },
      ['cli', 'xy'],
      ['x', 'y'],
    ],
    [
      'arguments beyond nine',
      {
        Makefile:
          'define TPL\n$(10)-$(11) $10-z: ;\nendef\n$(eval $(call TPL,a,b,c,d,e,f,g,h,i,j,k))\n',
      },
      ['j-k', 'a0-z'],
      ['a0-k', 'j-z'],
    ],
    [
      'a choice an argument decides',
      {
        Makefile:
          'define TPL\n$(if $(2),$(1)-$(2),$(1)-none): ;\nendef\n$(eval $(call TPL,a,b))\n$(eval $(call TPL,c))\n',
      },
      ['a-b', 'c-none'],
      ['a-none', 'c-'],
    ],
    [
      'a branch an argument decides',
      {
        Makefile:
          'define TPL\n$(if $(filter api,$(1)),up-$(1): ;,down-$(1): ;)\nendef\n$(eval $(call TPL,api))\n$(eval $(call TPL,web))\n',
      },
      ['up-api', 'down-web'],
      ['down-api', 'up-web'],
    ],
    [
      'a call as a target list',
      { Makefile: 'name = $(1)-$(2)\n$(call name,a,b): ;\n' },
      ['a-b'],
      ['a-', 'name'],
    ],
    [
      'a rule of a variable that is called',
      { Makefile: 'rule = $(1)-x: ;\n$(call rule,api)\n' },
      ['api-x'],
      ['x'],
    ],
    [
      'a pattern that shares its rule with a match-anything one',
      { Makefile: '% %.o: conf\n\techo\nt-%: conf\n\techo\n', conf: '' },
      ['t-x'],
      ['x.o'],
    ],
  ])('%s', async (_name, files, built, missing) => {
    for (const [rel, body] of Object.entries(files)) await write(rel, body)
    const goals = [...built, ...missing]
    await write(
      'AGENTS.md',
      `\`\`\`sh\n${goals.map((goal) => `make ${goal}`).join('\n')}\n\`\`\`\n`,
    )
    const reported = (await makeIssues()).map((issue) => /"(.*)"$/.exec(issue)?.[1])
    // A goal that starts with a dash is an option, which is never checked.
    expect(reported).toEqual(missing.filter((goal) => !goal.startsWith('-')))
  })

  it('does not follow a wildcard include out of the repository', async () => {
    const outside = await fs.mkdtemp(path.join(os.tmpdir(), 'acd-cmd-outside-'))
    try {
      await fs.writeFile(path.join(outside, 'a.mk'), 'ship:\n\techo\n')
      await write('Makefile', 'include mk/*.mk linked/*.mk ../*/a.mk\nbuild:\n\techo\n')
      await write('mk/b.mk', 'lint:\n\techo\n')
      await fs.symlink(path.join(outside, 'a.mk'), path.join(tmpDir, 'mk/a.mk'))
      await fs.symlink(outside, path.join(tmpDir, 'linked'))
      await write('AGENTS.md', 'Run `make ship` and `make lint`.\n')
      expect(await makeIssues()).toEqual([
        'AGENTS.md:1 Instruction references missing make target: "ship"',
      ])
    } finally {
      await fs.rm(outside, { recursive: true, force: true })
    }
  })

  it('caps the files a wildcard include reads', async () => {
    await write('Makefile', 'include mk/*.mk\n')
    for (let i = 10; i < 35; i++) await write(`mk/${i}.mk`, `t${i}:\n\techo\n`)
    await write('AGENTS.md', 'Run `make t10`, `make t29` and `make t30`.\n')
    expect(await makeIssues()).toEqual([
      'AGENTS.md:1 Instruction references missing make target: "t30"',
    ])
  })

  it.each([
    ['a wildcard', '-include .deps/*.d\ninclude docker.mk\n'],
    ['a wildcard function', 'include $(wildcard .deps/*.d)\ninclude docker.mk\n'],
    ['a wildcard in an included file', 'include nested.mk\n'],
    ['files that are missing', `${'-include gone.mk\n'.repeat(30)}include docker.mk\n`],
  ])('reads a named include after more than the cap of %s', async (_name, makefile) => {
    await write('Makefile', makefile)
    await write('nested.mk', 'include .deps/*.d\ninclude docker.mk\n')
    await write('docker.mk', 'up:\n\techo\n')
    for (let i = 10; i < 35; i++) await write(`.deps/${i}.d`, `t${i}.o: all\n`)
    await write('AGENTS.md', 'Run `make up` and `make pu`.\n')
    expect(await makeIssues()).toEqual([
      'AGENTS.md:1 Instruction references missing make target: "pu"',
    ])
  })

  it('accepts a name with only a variable when files of a wildcard include are not read', async () => {
    await write('Makefile', 'include mk/*.mk\nprod: ENV=production\n')
    await write('AGENTS.md', 'Run `make prod` and `make prdo`.\n')
    for (let i = 10; i < 30; i++) await write(`mk/${i}.mk`, `t${i}:\n\techo\n`)
    expect(await makeIssues()).toHaveLength(2)
    await write('mk/30.mk', 'prod:\n\techo\n')
    expect(await makeIssues()).toEqual([
      'AGENTS.md:1 Instruction references missing make target: "prdo"',
    ])
  })

  it('accepts a name with only a variable when a wildcard include is not looked up', async () => {
    const dir = 'm'.repeat(70)
    await write('AGENTS.md', 'Run `make prod` and `make prdo`.\n')
    await write('mk/a.mk', 'prod: ;\n')
    await write(`${dir}/a.mk`, 'prod: ;\n')
    await fs.symlink(path.join(tmpDir, 'mk'), path.join(tmpDir, 'linked'))
    for (const pattern of [`${dir}*/a.mk`, 'linked/*.mk']) {
      await write('Makefile', `include ${pattern}\nprod: ENV=production\n`)
      expect(await makeIssues()).toEqual([
        'AGENTS.md:1 Instruction references missing make target: "prdo"',
      ])
    }
    await write('Makefile', '-include gone/*.mk\nprod: ENV=production\n')
    expect(await makeIssues()).toHaveLength(2)
  })

  it('accepts a name with only a variable when a wildcard include may match node_modules', async () => {
    await write('AGENTS.md', 'Run `make prod` and `make prdo`.\n')
    await write('node_modules/m/a.mk', 'prod: ;\n')
    for (const pattern of ['node_*/*/a.mk', '*/m/a.mk']) {
      await write('Makefile', `include ${pattern}\nprod: ENV=production\n`)
      expect(await makeIssues()).toEqual([
        'AGENTS.md:1 Instruction references missing make target: "prdo"',
      ])
    }
  })

  it.each([
    ['a file the option names', 'make olint -f other.mk'],
    ['a file a cluster of options names', 'make olint -skf other.mk'],
    ['a file before the target', 'make -kf other.mk olint'],
    ['a quoted file', 'make olint V="a b" --file="other.mk"'],
    ['a file that may be generated', 'make lint -f build/gen.mk'],
    ['a file a variable names', 'make lint -f $FILE'],
    ['another directory', 'make dlint -s -C docs'],
    ['another directory in a cluster', 'make dlint -kCdocs'],
  ])('reads options after the target or in a cluster: %s', async (_name, command) => {
    await write('Makefile', 'lint: ;\n')
    await write('other.mk', 'olint: ;\n')
    await write('docs/Makefile', 'dlint: ;\n')
    await write('AGENTS.md', `Run \`${command}\`.\n`)
    expect(await makeIssues()).toEqual([])
  })

  it.each([
    ['make olint -f other.mk -C docs && make lnt', 'lnt'],
    ['make lnt -f other.mk', 'lnt'],
    ['make lnt -s -f Makefile', 'lnt'],
    ['make lnt -k -j 4', 'lnt'],
    ['make lnt # not -C docs', 'lnt'],
    ['make lnt; git -C docs status', 'lnt'],
    ['make lnt -- -C docs', 'lnt'],
    ['make -kf other.mk lint', 'lint'],
  ])('still checks the target of `%s`', async (command, target) => {
    await write('Makefile', 'lint: ;\n')
    await write('other.mk', 'olint: ;\n')
    await write('AGENTS.md', `Run \`${command}\`.\n`)
    expect(await makeIssues()).toEqual([
      `AGENTS.md:1 Instruction references missing make target: "${target}"`,
    ])
  })

  it.each([
    'make lnt<br>',
    'make lnt</code>',
    'make lnt<<EOF',
    'make lnt< in',
    'make lnt<file>',
    'make lnt<in.txt',
  ])('checks a goal that a `<` ends: %s', (command) => {
    expect(extractMakeTargets(`\`\`\`sh\n${command}\n\`\`\`\n`)[0]?.script).toBe('lnt')
  })

  it('reads the goal after options that take a value, and no placeholders', () => {
    const goals = (command: string) =>
      extractMakeTargets(`\`\`\`sh\n${command}\n\`\`\`\n`).map((ref) => ref.script)
    for (const options of [
      '-j 4',
      '-kj 4',
      '--jobs 4',
      '-l 2.5',
      '-l .5',
      '-kl 5.',
      '--max-load .5',
      '-l',
      '-j',
      '-I inc',
      '-o old',
      '-W new',
    ]) {
      expect(goals(`make ${options} lint`)).toEqual(['lint'])
    }
    expect(goals('make -j 4 -I inc lint test')).toEqual(['lint'])
    expect(goals('make -k -s -B -j 4 -o a -W b -l .5 lint')).toEqual(['lint'])
    expect(goals('make -j 4 -I inc && make -s lint')).toEqual(['lint'])
    expect(goals(`make ${'-k '.repeat(100_000)}lint`)).toEqual([])
    // Make takes these for goals.
    expect(goals('make -j .5 lint')).toEqual(['.5'])
    expect(goals('make -j 4.5 lint')).toEqual(['4.5'])
    expect(goals('make test-<name>')).toEqual([])
    expect(goals('make test-...')).toEqual([])
    expect(goals('make test-<service name>')).toEqual([])
    expect(goals('make test-< name>')).toEqual(['test-'])
    expect(goals('make test-<name >')).toEqual(['test-'])
    expect(goals('make test-<>')).toEqual(['test-'])
    expect(goals('make test-<<name>')).toEqual(['test-'])
    expect(goals(`make test-<${'x'.repeat(98)}>`)).toEqual([])
    expect(goals(`make test-<${'x'.repeat(99)}>`)).toEqual(['test-'])
    expect(goals('make test-<in.txt')).toEqual(['test-'])
    expect(goals('make test-<in.txt >out.txt')).toEqual(['test-'])
    expect(goals('make build/<name>')).toEqual([])
    expect(goals('make build:<name>')).toEqual([])
    expect(goals('make lint...')).toEqual(['lint'])
    expect(goals('make lint < input')).toEqual(['lint'])
    // Make reads both files, so neither alone decides.
    expect(goals('make -f a.mk -f b.mk lint')).toEqual([])
    // The command line may hold the rule.
    expect(goals('make --eval lint:all lint')).toEqual([])
    expect(goals('make --eval=lint:all lint')).toEqual([])
    expect(goals('make -E lint:all lint')).toEqual([])
    expect(goals('make -kE lint:all lint')).toEqual([])
    expect(goals('make -sElint:all lint')).toEqual([])
    expect(goals('make -s -k -B -n lint --eval=lint:')).toEqual([])
    expect(goals('make lint -k -E "lint: ;"')).toEqual([])
    // The rest of the word is the value of an option that takes one.
    expect(goals('make -fE lint')).toEqual(['lint'])
    expect(goals('make -kIE lint')).toEqual(['lint'])
    expect(goals('make -kf docker.mk lint')).toEqual(['lint'])
    expect(goals('make -kI inc lint')).toEqual(['lint'])
    expect(goals('make -ko 4 lint')).toEqual(['lint'])
    expect(goals('make -lj 4')).toEqual(['4'])
    expect(goals('make -kC docs lint')).toEqual([])
    expect(goals('make lint -C docs')).toEqual([])
    expect(goals('make lint -j 4 test')).toEqual(['lint'])
  })

  const many = (text: string, n: number) => text.repeat(n)
  // Each input is up to about 1 MiB, the read cap.
  it.each<[string, () => string]>([
    ['unclosed brackets', () => `$(${many('(', 1_000_000)}`],
    ['unclosed references', () => many('$(', 500_000)],
    ['nested functions', () => `X := ${many('$(wildcard ', 90_000)}`],
    ['a variable that refers to itself', () => `A = $(A)$(A)\n${many('$(A):\n', 150_000)}`],
    [
      'variables that double',
      () =>
        Array.from({ length: 12 }, (_, i) => `V${i} = ${many(`$(V${i + 1})`, 5_000)}\n`).join('') +
        many('$(V0):\n', 50_000),
    ],
    ['a long value', () => `X := ${many('a ', 30_000)}\n${many('$(X):\n', 150_000)}`],
    ['a value that grows', () => many('X += a\n', 150_000)],
    [
      'variables in a conditional',
      () =>
        `ifdef A\n${Array.from({ length: 40_000 }, (_, i) => `v${i}=1\n`).join('')}${many('else\n', 100_000)}`,
    ],
    ['unclosed defines', () => many('define A\n', 100_000)],
    [
      'defines that evaluate themselves',
      () => `${many('define A\n$(eval $(A))\n', 30_000)}${many('endef\n', 30_000)}$(eval $(A))\n`,
    ],
    [
      'cancelled pattern rules',
      () => `${many(`t-%: ${many('a ', 5_000)}\n\techo\n`, 100)}${many('t-%:\n', 100_000)}`,
    ],
    [
      'a define that many lines evaluate',
      () => `define A\n${many('$(B) x\n', 60_000)}endef\n${many('$(eval $(A))\n', 40_000)}`,
    ],
    [
      'variables that evaluate and refer to each other',
      () =>
        `${Array.from({ length: 12 }, (_, i) => `V${i} = $(eval x)${many(`$(V${(i + 1) % 12})`, 2_000)}\n`).join('')}${many('$(V0)\n', 100_000)}`,
    ],
    ['nested evals', () => many('$(eval ', 140_000)],
    ['closed nested evals', () => `${many('$(eval ', 70_000)}x${many(')', 70_000)}`],
    [
      'references to a long define',
      () => `define A\n${many('a\n', 200_000)}endef\n${many('$(A)\n', 100_000)}`,
    ],
    [
      'evals that set variables in a foreach',
      () => many('$(foreach a,b,$(eval c := d))\n', 35_000),
    ],
    [
      'names with only a variable',
      () => Array.from({ length: 40_000 }, (_, i) => `p${i}: A=1\n`).join(''),
    ],
    [
      'choices nested in an eval',
      () => `$(eval ${many('$(if ,,', 120_000)}a${many(')', 120_000)})`,
    ],
    [
      'templates that each call the next one twice',
      () =>
        `${Array.from({ length: 22 }, (_, i) => `define T${i}\n${many(`$(call T${i + 1})\n`, 2)}endef\n`).join('')}$(eval $(call T0))\n`,
    ],
    [
      'templates that nothing evaluates, next to an eval that is not known',
      () => `$(eval $(N))\n${many('define X\nfoo: ;\n$(eval $(X))\n$(call X)\nendef\n', 22_000)}`,
    ],
    [
      'a template with a loop for each of many words',
      () => {
        const words = Array.from({ length: 30_000 }, (_, i) => `w${i}`).join(' ')
        return `L := ${words}\ndefine T\n$(1)-$(2): ;\nendef\n${many('$(foreach i,$(L),$(foreach j,$(L),$(eval $(call T,$(i),$(j)))))\n', 10_000)}`
      },
    ],
    [
      'an or of many unknown options for each word of a list',
      () => {
        const words = Array.from({ length: 200 }, (_, i) => `w${i}`).join(' ')
        return `$(eval $(foreach i,${words},$(or ${many('$(N),', 2_000)}a$(i): ;)))\n`
      },
    ],
    ['an or of many unknown options', () => `$(eval $(or ${many('$(N),', 200_000)}a: ;))\n`],
    [
      'an or of many options that differ',
      () => {
        const options = Array.from({ length: 40_000 }, (_, i) => `$(if $(N),b${i}: ;),`)
        return `$(eval $(or ${options.join('')}a: ;))\n`
      },
    ],
    ['an and of many unknown options', () => `$(eval $(and ${many('$(N),', 200_000)}a: ;))\n`],
    [
      'choices in an or in a strip',
      () => `$(eval $(strip $(or ${many('$(and $(N),$(or $(N),b: ;)),', 30_000)}a: ;)))\n`,
    ],
    [
      'assignments to many names that are known in part',
      () => Array.from({ length: 50_000 }, (_, i) => `a${i}_B := x\n$(N)_B := y\n`).join(''),
    ],
    [
      'calls with many arguments',
      () => `T = $(call U,x)\n${many(`$(call T${many(',', 90)})\n`, 10_000)}`,
    ],
    [
      'a template that calls itself twice',
      () => 'T = $(call T,$(1)a)$(call T,$(1)b)\n$(call T,x)\n',
    ],
    ['nested choices', () => `$(eval ${many('$(if $(X),a: ;,', 60_000)}b: ;${many(')', 60_000)})`],
    ['many choices', () => `$(eval ${many('$(if $(X),a: ;,b: ;) ', 45_000)})`],
    ['blanks between choices', () => `$(eval ${many(`$(if $(X),a: ;)${many(' ', 5_000)}`, 200)})`],
    ['calls of computed names', () => `X = $(eval a: b)\n${many('$(call $(X),x)\n', 60_000)}`],
    ['long blanks around line breaks', () => many(`a${many(' ', 5_000)}\\\n`, 200)],
    ['blanks without a line break', () => many(`x${many(' ', 5_000)}`, 200)],
    ['nested text functions', () => `X := ${many('$(strip ', 140_000)}`],
    ['closed nested functions', () => `X := ${many('$(sort ', 130_000)}a${many(')', 130_000)}`],
    [
      'a replacement that grows the text',
      () => `A := ${many('a', 60_000)}\n${many('$(subst a,$(A),$(A)):\n', 40_000)}`,
    ],
    [
      'prefixes that grow the text',
      () => `A := ${many('a ', 30_000)}\n${many('$(addprefix $(A),$(A)):\n', 40_000)}`,
    ],
    [
      'many patterns and many words',
      () =>
        `A := ${many('%a ', 20_000)}\nB := ${many('b ', 30_000)}\n${many('$(filter $(A),$(B)):\n', 30_000)}`,
    ],
    [
      'nested loops',
      () =>
        `A := ${many('a ', 30_000)}\n${many('$(foreach a,$(A),$(foreach b,$(A),$(foreach c,$(A),$(c)))):\n', 12_000)}`,
    ],
    ['a loop over a long text', () => `$(foreach a,${many('a ', 10_000)},${many('b', 900_000)}):`],
    [
      'a long pattern and many words',
      () =>
        `A := ${many('a ', 30_000)}\nB := ${many('a', 30_000)}%\n${many('$(patsubst $(B),x,$(A)):\n', 35_000)}`,
    ],
    ['commas', () => `X := $(foreach ${many(',', 1_000_000)})`],
    ['a substitution without an end', () => `X := $(A:${many('$(', 400_000)}`],
    ['escaped comments', () => `X := ${many('\\#', 400_000)}`],
    ['modifiers after a colon', () => `x: ${many('export ', 140_000)}`],
    ['modifiers and no name', () => `${many('override ', 110_000)}!`],
    ['escaped colons', () => many('\\:', 500_000)],
    ['blanks after a name', () => `A${many(' ', 1_000_000)}y`],
    ['many includes', () => `include ${many('a.mk ', 200_000)}`],
    [
      'the recipe of a match-anything rule',
      () => `%:\n\t${many('$(SPHINXBUILD) -M ', 100)}\n${many('\t-M $@\n', 100_000)}`,
    ],
    ['long paths before sphinx-build', () => many(`%:\n${many(`\t${many('a/', 990)}\n`, 20)}`, 25)],
  ])('reads a Makefile in linear time: %s', (_name, makefile) => {
    const text = makefile()
    const start = performance.now()
    readAlone(text)
    expect(performance.now() - start).toBeLessThan(5_000)
  })

  it('bounds the work of pattern rules that need each other', async () => {
    const needs = Array.from({ length: 50 }, (_, i) => `r${i}-%`).join(' ')
    const rules = Array.from({ length: 50 }, (_, i) => `r${i}-%: ${needs}\n\techo\n`).join('')
    await write('Makefile', rules)
    const goals = Array.from({ length: 200 }, (_, i) => `make r${i % 50}-g${i}`)
    await write('AGENTS.md', `\`\`\`sh\n${goals.join('\n')}\n\`\`\`\n`)
    const start = performance.now()
    expect(await makeIssues()).toHaveLength(200)
    expect(performance.now() - start).toBeLessThan(5_000)
  })

  // [target list, what GNU make makes of it], with V = a.c src/b.c lib and P = pre-.
  it.each<[string, string[]]>([
    ['$(addprefix $(P),a b)', ['pre-a', 'pre-b']],
    ['$(addsuffix -x,$(V))', ['a.c-x', 'src/b.c-x', 'lib-x']],
    ['$(V:.c=.o)', ['a.o', 'src/b.o', 'lib']],
    ['${V:src/%.c=bin/%}', ['a.c', 'bin/b', 'lib']],
    ['$(V:%=x-%)', ['x-a.c', 'x-src/b.c', 'x-lib']],
    ['$(patsubst %.c,out/%.o,$(V))', ['out/a.o', 'out/src/b.o', 'lib']],
    ['$(patsubst lib,all,$(V))', ['a.c', 'src/b.c', 'all']],
    ['$(subst .c,,$(V))', ['a', 'src/b', 'lib']],
    ['$(subst ,-end,a b)', ['a', 'b-end']],
    ['p-$(strip   a   b  )-s', ['p-a', 'b-s']],
    ['$(sort b a b)', ['a', 'b']],
    ['$(filter %.c x lib,$(V) y)', ['a.c', 'src/b.c', 'lib']],
    ['$(filter-out %.c,$(V) y)', ['lib', 'y']],
    ['$(basename $(V) x.y/z .hid)', ['a', 'src/b', 'lib', 'x.y/z']],
    ['$(notdir $(V))', ['a.c', 'b.c', 'lib']],
    ['$(dir $(V))one', ['./', 'src/', 'one']],
    [
      '$(foreach v,$(V) z,do-$(v) $(v:.c=.d))',
      ['do-a.c', 'a.d', 'do-src/b.c', 'src/b.d', 'do-lib', 'lib', 'do-z', 'z'],
    ],
    ['$(addprefix t-,$(notdir $(basename $(filter %.c,$(V)))))', ['t-a', 't-b']],
    ['$(addprefix {,a) $(addprefix p,a,b)', ['{a', 'pa,b']],
    // Unknown in any part, so nothing but the plain name next to it is known.
    ['$(addprefix p-,$(NOPE) a) ok', ['ok']],
    ['$(V:.c=$(NOPE)) ok', ['ok']],
    ['$(NOPE:.c=.o) ok', ['ok']],
    ['$(patsubst %,x-%,$(shell ls) a) ok', ['ok']],
    ['$(notdir $(wildcard src/*.c)) ok', ['ok']],
    ['$(foreach v,a b,$(shell echo $(v))) ok', ['ok']],
    ['$(foreach v,a b,$(call T,$(v))x) ok', ['ok']],
    ['$(foreach $(NOPE),a b,x) ok', ['ok']],
    ['$(if a,b,c)$(if ,d)-x $(if  ,e,f) $(if $(P), g)', ['b-x', 'f', 'g']],
    ['$(or ,h,$(NOPE)) $(and a,i) $(and a,,j)k', ['h', 'i', 'k']],
    ['$(if $(NOPE),a,b) $(or $(NOPE),a) $(and $(NOPE),a) ok', ['ok']],
    ['$(firstword a b) $(origin V) $(suffix a.c) ok', ['ok']],
    ['$(call twice,a) $(call $(TW)ce,b c)', ['a-a', 'b', 'c-b', 'c']],
    ['$(call addprefix,p-,a b) $(call if,a,b) $(call $(NOPE),a) ok', ['p-a', 'p-b', 'ok']],
    ['$(call twice,$(NOPE) d) ok', ['d', 'ok']],
    ['$(call edges,$(NOPE)) ok', ['e', 'f', 'ok']],
    ['$($(TW)_X) $($(TW)_X:%=%-y) $($(NOPE)_X) ok', ['tx', 'tx-y', 'ok']],
    ['a$$b $(info x)c$(eval d: ;)', ['c', 'd']],
    ['$(patsubst a,b) $(subst a,b) $(foreach v,a) ok', ['ok']],
    ['$(patsubst \\%,x,% a) ok', ['ok']],
    ['$(patsubst ,x,a b) $(patsubst a b,x,a b) $(patsubst a ,x,a) ok', ['ok']],
    ['z$(patsubst a%,%,a b)-x', ['z', 'b-x']],
    ['z$(patsubst a%,,a b)-x', ['zb-x']],
    ['z$(patsubst a,,a b)-x', ['z', 'b-x']],
    ['pre$(addprefix $(NOPE),a)-x ok', ['ok']],
  ])('reads the functions of a target list: %s', (list, targets) => {
    const makefile =
      'V = a.c src/b.c lib\nP := pre-\ntwice = $(1)-$(1)\nedges = e $(1) f\nTW := twi\ntwi_X = tx\n' +
      `${list}: ;\nv-$(v): ;\n`
    expect([...parseMakeTargets(makefile)].sort()).toEqual([...new Set(targets)].sort())
  })

  const inner = 'define inner\nclean-all: clean-$(1)\nclean-$(1): ;\nendef\n'
  const unused = 'define USAGE\nlint: runs the linter\nendef\n'
  const eachModule = '$(foreach m,a b,$(eval $(call outer,$(m))))\n'

  it.each([
    ['a call in a define', `define outer\n$(call inner,$(1))\nendef\n${eachModule}`],
    ['a call next to rules', `define outer\nx-$(1): ;\n$(call inner,$(1))\nendef\n${eachModule}`],
    ['a call in a variable', `outer = $(call inner,$(1))\n${eachModule}`],
    ['a call without arguments', 'outer = $(call inner,x)\n$(eval $(outer))\n'],
    ['a nested eval', `define outer\n$$(eval $$(call inner,$(1)))\nendef\n${eachModule}`],
    [
      'a nested loop',
      `define outer\n$$(foreach i,x y,$$(eval $$(call inner,$$(i))))\nendef\n${eachModule}`,
    ],
    ['a loop over lines', '$(eval $(foreach m,a b,\\\n$(call inner,$(m))))\n'],
    ['a choice', '$(eval $(if $(X),,$(or $(strip $(call inner,x)),)))\n'],
    ['a choice of lines', 'outer = $(if $(X),$(inner),$(call inner,y))\n$(eval $(outer))\n'],
    ['a call that calls itself', 'outer = $(inner)$(call outer,x)\n$(eval $(call outer,x))\n'],
    ['a name a variable holds', 'N := inner\n$(eval $(call $(N),x))\n$(eval $($(N)))\n'],
    ['a line in a known variable', 'N := add\nadd = $(eval $(call inner,x))\n$($(N))\n'],
    ['a loop over names', '$(foreach t,inner,$(eval $(call $(t),x)))\n'],
    ['a loop over parts of names', '$(foreach t,in,$(eval $(call $(t)ner,x)))\n'],
    ['an argument', 'each = $(foreach i,$(2),$(eval $(call $(1),$(i))))\n$(call each,inner,a b)\n'],
    [
      'an argument of a define',
      'define each\n$(foreach i,$(2),$(eval $(call $(1),$(i))))\nendef\n$(call each,inner,a b)\n',
    ],
    ['a function applied to it', '$(eval $(subst Q,foo,$(inner)))\n'],
    ['a simple variable', 'R := $(call inner,x)\n$(eval $(R))\n'],
    ['a loop over a list that is not known', '$(foreach m,$(LATE),$(eval $(call inner,$(m))))\n'],
  ])('reads a template that %s evaluates, and no other', (_name, makefile) => {
    const targets = parseMakeTargets(`${inner}${unused}${makefile}`)
    expect(targets).toContain('clean-all')
    expect(targets).not.toContain('lint')
  })

  it.each(['my/tpl', 'tpl@x', 'my.tpl-x'])('reads a template named %s', (name) => {
    const makefile = `define ${name}\nfoo: ;\nendef\n${unused}$(eval $(call ${name},1))\n`
    expect([...parseMakeTargets(makefile)]).toEqual(['foo'])
  })

  it('reads a template that is defined after the variable that calls it', () => {
    const makefile = `R = $(call inner,x)\n${inner}${unused}$(eval $(R))\n`
    expect([...parseMakeTargets(makefile)]).toEqual(['clean-all', 'clean-x'])
  })

  it.each([
    ['a name that is not known', '$(eval $(call $(N),x))\n'],
    ['a name of a loop that is not known', '$(foreach t,$(N),$(eval $(call $(t),x)))\n'],
    ['a part of a name that is not known', '$(foreach t,$(N),$(eval $(call $(t)ner,x)))\n'],
    ['a reference in a reference', '$(eval $($(N)))\n'],
    ['an argument that is not known', 'each = $(eval $(call $(1),x))\n$(call each,$(N))\n'],
    ['the argument of a caller', 'run = $(call $(1),x)\nadd = $(eval $(x))\n$(call run,add)\n'],
    ['a function that is not in the Makefile', '$(call add_rules,inner)\n'],
    ['a line that is not known', '$($(N))\n'],
    ['a function applied to it', '$(eval $(sort $(inner)))\n'],
    ['a variable that is not known', 'R := $(shell cat rules)\n$(eval $(R))\n'],
    ['templates that nest too deep', 'deep = $(call deep,$(1)x)\n$(eval $(call deep,x))\n'],
  ])('counts the names of every template when an eval reads %s', (_name, makefile) => {
    const targets = [...parseMakeTargets(`${inner}${unused}${makefile}`)].sort()
    expect(targets).toEqual(['clean-all', 'lint'])
  })

  it('counts the names of a template that was only looked through for evals', () => {
    const makefile = `N := inner\n${inner}add = $(eval x: ;)\nV := $(add)$($(N))\n$(eval $(M))\n`
    expect([...parseMakeTargets(makefile)].sort()).toEqual(['clean-all', 'x'])
  })

  it('counts the names of a template with a computed name', () => {
    const makefile = `define $(X)_T\nfoo: ;\nendef\n${inner}$(eval $(call inner,x))\n`
    expect([...parseMakeTargets(makefile)]).toEqual(['clean-all', 'clean-x'])
    expect([...parseMakeTargets(`${makefile}$(eval $($(X)_T))\n`)].sort()).toEqual([
      'clean-all',
      'clean-x',
      'foo',
    ])
  })

  // Each argument is unknown to acd, so `build-…` stays unknown and `lint` does not.
  it.each([
    ['a shell command', '$(eval $(call TPL,$(shell echo api)))\n'],
    ['files', '$(eval $(call TPL,$(wildcard api)))\n'],
    ['a variable of the environment', '$(eval $(call TPL,$(SERVICE)))\n'],
    ['a variable set in a conditional', 'ifdef CI\nS := api\nendif\n$(eval $(call TPL,$(S)))\n'],
    ['a loop over a shell command', '$(foreach s,$(shell echo api),$(eval $(call TPL,$(s))))\n'],
    ['a list with one such part', '$(eval $(call TPL,$(addprefix a,pi $(NOPE))))\n'],
    ['a function that is not read', '$(eval $(call TPL,$(firstword api web)))\n'],
    ['a call passing it on', 'outer = $(call TPL,$(1))\n$(eval $(call outer,$(shell echo api)))\n'],
    ['more arguments than are read', `$(eval $(call TPL,api${',x'.repeat(100)}))\n`],
  ])('keeps names from an argument unknown that comes from %s', async (_name, makefile) => {
    const template = 'define TPL\nlint build-$(1) $(1)-t: ;\nx$(1): ;\n%-$(1): ;\nendef\n'
    await write('Makefile', template + makefile)
    const goals = ['lint', 'build-api', 'build-apy', 'build-', 'api-t', '-t', 'xapi', 'x', 'q-api']
    await write(
      'AGENTS.md',
      `\`\`\`sh\n${goals.map((goal) => `make ${goal}`).join('\n')}\n\`\`\`\n`,
    )
    const reported = (await makeIssues()).map((issue) => /"(.*)"$/.exec(issue)?.[1])
    expect(reported).toEqual(goals.filter((goal) => goal !== 'lint' && !goal.startsWith('-')))
  })

  // `lit` is a rule whatever the unknown part is.
  it.each([
    ['a variable', 'V = lit: ; echo $(shell date)\n$(eval $(strip $(V)))\n', ['lit']],
    ['its own argument', '$(eval $(strip lit: $(NOPE) ;))\n', ['lit']],
    ['a choice', '$(eval $(strip $(if $(NOPE),aa: ;,lit: ;)))\n', ['aa', 'lit']],
    ['a call', 'R = $(1): ; echo $(NOPE)\n$(eval $(strip $(call R,lit)))\n', ['lit']],
    ['a line', '$(strip lit $(NOPE)-x: ;)\n', ['lit']],
    [
      'a long define',
      `define V\nlit: ; ${'x '.repeat(40_000)}\nendef\n$(eval $(strip $(V)))\n`,
      ['lit'],
    ],
  ])('keeps what is known in a strip of %s', (_name, makefile, targets) => {
    expect([...parseMakeTargets(makefile)].sort()).toEqual(targets)
  })

  it('reads both sides of a choice that is a line of its own', () => {
    expect([...parseMakeTargets('$(if $(NOPE),aa: ;,bb: ;)\n$(or $(NOPE),cc: ;)\n')]).toEqual([
      'aa',
      'bb',
      'cc',
    ])
    const value = 'V = $(if $(NOPE),aa: ;,bb: ;)\n$(eval $(value V))\n'
    expect([...parseMakeTargets(value)]).toEqual(['aa', 'bb'])
    expect([...parseMakeTargets('x$(if $(NOPE),aa: ;,bb: ;)\n')]).toEqual([])
    const assigns = 'V := old\n$(if $(NOPE),V := new,aa: ;)\n$(V): ;\n'
    expect([...parseMakeTargets(assigns)]).toEqual(['aa', 'old'])
  })

  it.each([
    [
      'a loop',
      '$(foreach s,a b,$(eval s := z)$(eval x-$(s): ;))\n$(s)-z: ;\n',
      ['x-a', 'x-b', 'z-z'],
    ],
    [
      'a loop, which it adds to',
      't := G\n$(foreach t,a b,$(eval t += z)$(eval x-$(t): ;))\n$(t): ;\n',
      ['b', 'x-a', 'x-b', 'z'],
    ],
    [
      'a loop, unless it is set',
      '$(foreach s,a b,$(eval s ?= z)$(eval x-$$(s): ;))\n',
      ['x-a', 'x-b'],
    ],
    ['a call', 'f = $(eval 1 := z)$(eval x-$(1): ;)\n$(call f,a)\ng-$(1): ;\n', ['g-z', 'x-a']],
    [
      'a loop named like a define',
      'define T\nlit: ;\nendef\n$(foreach T,a b,$(eval x-$(T): ;))\n$(eval $(T))\n',
      ['lit', 'x-a', 'x-b'],
    ],
  ])(
    'gives a variable its value outside when text assigns it in %s',
    (_name, makefile, targets) => {
      expect([...parseMakeTargets(makefile)].sort()).toEqual(targets)
    },
  )

  it.each([
    ['a known one', 'P := x\n$(P)_BIN := app\n', ['app']],
    ['one with modifiers', 'P := x\nexport override $(P)_BIN = $(L)\nL := app\n', ['app']],
    ['one that is added to', 'P := x\n$(P)_BIN += app\n', ['app', 'old']],
    ['one that is set already', 'P := x\n$(P)_BIN ?= app\n', ['old']],
    ['another', 'P := y\n$(P)_BIN := app\n', ['old']],
    ['one that is known in part', 'P := $(shell echo x)\n$(P)_BIN := app\n', ['old']],
    ['one that is not known at all', '$(P) := app\n', ['old']],
  ])('assigns to a computed name: %s', (_name, makefile, targets) => {
    expect([...parseMakeTargets(`x_BIN := old\n${makefile}$(x_BIN): ;\n`)].sort()).toEqual(targets)
  })

  it('keeps the value of a variable that an unknown computed name may be', async () => {
    await write('Makefile', 'x_BIN := old\n$(PKG)_BIN := app\n$(x_BIN): ;\n')
    await write('AGENTS.md', 'Run `make old` and `make odl`.\n')
    expect(await makeIssues()).toEqual([
      'AGENTS.md:1 Instruction references missing make target: "odl"',
    ])
  })

  it('reads the known words of a list next to ones it does not know', () => {
    const makefile =
      'define T\nrun-$(1): ;\nendef\n$(foreach s,api $(shell echo web),$(eval $(call T,$(s))))\n'
    expect([...parseMakeTargets(makefile)]).toEqual(['run-api'])
  })

  it('does not know a variable that text sets which make may not evaluate', () => {
    const makefile = 'A := a\nB := b\n$(if $(X),$(eval A := c))\n$(eval B := d)\n$(A)-x $(B)-x: ;\n'
    expect([...parseMakeTargets(makefile)]).toEqual(['d-x'])
  })

  it('checks nothing against a Makefile whose templates write more than is read', async () => {
    const words = Array.from({ length: 1_000 }, (_, i) => `w${i}`).join(' ')
    const loops = (outer: string, inner: string) =>
      `L := ${words}\nS := a b\ndefine T\n$(1)-$(2): ;\nendef\nlint: ;\n` +
      `$(foreach i,$(${outer}),$(foreach j,$(${inner}),$(eval $(call T,$(i),$(j)))))\n`
    await write('AGENTS.md', 'Run `make lint`, `make w1-b` and `make gone`.\n')
    await write('Makefile', loops('L', 'S'))
    expect(await makeIssues()).toEqual([
      'AGENTS.md:1 Instruction references missing make target: "gone"',
    ])
    await write('Makefile', loops('L', 'L'))
    expect(await makeIssues()).toEqual([])
    await write('Makefile', 'T = $(call T,$(1)a)$(call T,$(1)b)\n$(eval $(call T,x))\n')
    expect(await makeIssues()).toEqual([])
  })

  it('does not read a template that nothing evaluates', () => {
    const makefile = `${inner}${unused}$(eval V := $(shell date))\n$(1)_X = y\n$(info $(USAGE))\nall: ;\n`
    expect([...parseMakeTargets(makefile)]).toEqual(['all'])
  })

  it('does not check commands of a Makefile past the limit of an audit', async () => {
    const rules = `${'# filler\n'.repeat(100)}lint: ;\n`
    await write('common.mk', rules)
    await write('AGENTS.md', 'Run `make lint`, `make gone` and `make -f a/Makefile gone`.\n')
    await write('Makefile', 'include common.mk\n')
    await write('a/Makefile', 'include common.mk\n')
    await write('a/AGENTS.md', 'Run `make lint` and `make gone`.\n')
    await write('b/GNUmakefile', 'include common.mk\n')
    await write('b/Makefile', 'other: ;\n')
    await write('b/AGENTS.md', 'Run `make gone`.\n')
    const missing = async (makefileText?: number) => {
      const { issues } = await (makefileText === undefined
        ? auditRepo(tmpDir)
        : auditRepoWithin({ makefileText }, tmpDir))
      return issues
        .filter((i) => i.category === 'command-alignment')
        .map((i) => `${i.file} ${i.message}`)
        .sort()
    }
    const gone = 'Instruction references missing make target: "gone"'
    const all = ['AGENTS.md', 'AGENTS.md', 'a/AGENTS.md', 'b/AGENTS.md'].map((f) => `${f} ${gone}`)
    expect(await missing()).toEqual(all)
    expect(await missing(3 * (rules.length + 20))).toEqual(all)
    // Room for one Makefile with what it includes, and then for none.
    expect(await missing(rules.length + 20)).toEqual([all[0]])
    expect(await missing(rules.length)).toEqual([])
    expect(await missing(0)).toEqual([])
  })

  it('counts the bytes of a Makefile, not its characters', async () => {
    const makefile = '#éééé\nall: ;\n'
    await write('Makefile', makefile)
    await write('AGENTS.md', 'Run `make gone`.\n')
    const issues = async (makefileText: number) =>
      (await auditRepoWithin({ makefileText }, tmpDir)).issues.filter(
        (i) => i.category === 'command-alignment',
      )
    expect(await issues(17)).toHaveLength(1)
    expect(await issues(makefile.length)).toEqual([])
  })

  it('stops at two levels of includes', () => {
    const steps = readMakefile('include a.mk\n')
    let step = steps.next()
    const depths: number[] = []
    while (!step.done) {
      depths.push(step.value.depth)
      step = steps.next(['include a.mk\n'])
    }
    expect(depths).toEqual([0, 1])
  })

  it('parses pattern, grouped and continued targets in linear time', () => {
    const start = performance.now()
    parseMakeTargets(`${'a% '.repeat(200_000)}\\\n`.repeat(4))
    parseMakeTargets(`a${' '.repeat(1024 * 1024)}&x`)
    parseMakeTargets('\\\n'.repeat(500_000))
    parseMakeTargets(`${'% '.repeat(200_000)}:\n${'\techo\n'.repeat(200_000)}`)
    readAlone(`${'a-% '.repeat(200_000)}: ${'export '.repeat(200_000)}x\n\techo\n`)
    readAlone(`${'a-%: b-%\n\techo\n'.repeat(200_000)}`)
    expect(performance.now() - start).toBeLessThan(5_000)
  })
})
