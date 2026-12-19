import { describe, it, expect, beforeEach, afterEach } from 'vitest'
import fs from 'node:fs/promises'
import path from 'node:path'
import os from 'node:os'
import {
  checkMakeTargets,
  extractMakeTargets,
  parseMakeTargets,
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
  ])('still checks an invocation after an article: %s', (line, script) => {
    expect(scripts(line)).toEqual([script])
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
