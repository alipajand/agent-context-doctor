import { describe, it, expect, beforeEach, afterEach } from 'vitest'
import fs from 'node:fs/promises'
import path from 'node:path'
import os from 'node:os'
import { loadConfig } from '../src/config/loadConfig.js'
import { auditRepo } from '../src/audit/auditRepo.js'

let tmpDir: string

beforeEach(async () => {
  tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'acd-config-test-'))
})

afterEach(async () => {
  await fs.rm(tmpDir, { recursive: true, force: true })
})

// ── loadConfig ───────────────────────────────────────────────────────────────

describe('loadConfig', () => {
  it('returns null when no .acdrc exists', async () => {
    const config = await loadConfig(tmpDir)
    expect(config).toBeNull()
  })

  it('loads valid .acdrc', async () => {
    await fs.writeFile(
      path.join(tmpDir, '.acdrc'),
      JSON.stringify({
        audit: { failOn: 'high' },
        rules: { disabledChecks: ['placeholder-content'] },
      }),
    )
    const config = await loadConfig(tmpDir)
    expect(config?.audit?.failOn).toBe('high')
    expect(config?.rules?.disabledChecks).toContain('placeholder-content')
  })

  it('throws on invalid JSON', async () => {
    await fs.writeFile(path.join(tmpDir, '.acdrc'), '{ invalid json }')
    await expect(loadConfig(tmpDir)).rejects.toThrow('not valid JSON')
  })

  it('throws on invalid failOn value', async () => {
    await fs.writeFile(
      path.join(tmpDir, '.acdrc'),
      JSON.stringify({ audit: { failOn: 'critical' } }),
    )
    await expect(loadConfig(tmpDir)).rejects.toThrow('failed validation')
  })

  it('throws on unknown disabledChecks value', async () => {
    await fs.writeFile(
      path.join(tmpDir, '.acdrc'),
      JSON.stringify({ rules: { disabledChecks: ['nonexistent-check'] } }),
    )
    await expect(loadConfig(tmpDir)).rejects.toThrow('failed validation')
  })

  it('accepts partial config with only rules', async () => {
    await fs.writeFile(
      path.join(tmpDir, '.acdrc'),
      JSON.stringify({ rules: { ignoreFiles: ['docs/prompts/legacy/**'] } }),
    )
    const config = await loadConfig(tmpDir)
    expect(config?.rules?.ignoreFiles).toContain('docs/prompts/legacy/**')
  })

  it('accepts empty object as valid config', async () => {
    await fs.writeFile(path.join(tmpDir, '.acdrc'), '{}')
    const config = await loadConfig(tmpDir)
    expect(config).toBeDefined()
  })

  it('loads full audit section options', async () => {
    await fs.writeFile(
      path.join(tmpDir, '.acdrc'),
      JSON.stringify({
        audit: {
          repoPath: '.',
          output: 'docs/report.md',
          json: true,
          failOn: 'medium',
        },
      }),
    )
    const config = await loadConfig(tmpDir)
    expect(config?.audit?.repoPath).toBe('.')
    expect(config?.audit?.output).toBe('docs/report.md')
    expect(config?.audit?.json).toBe(true)
    expect(config?.audit?.failOn).toBe('medium')
  })

  it('loads allowedMissingScripts from rules', async () => {
    await fs.writeFile(
      path.join(tmpDir, '.acdrc'),
      JSON.stringify({ rules: { allowedMissingScripts: ['validate', 'deploy'] } }),
    )
    const config = await loadConfig(tmpDir)
    expect(config?.rules?.allowedMissingScripts).toEqual(['validate', 'deploy'])
  })

  it('loads allowedMissingPaths from rules and rejects unsafe patterns', async () => {
    const file = path.join(tmpDir, '.acdrc')
    await fs.writeFile(file, JSON.stringify({ rules: { allowedMissingPaths: ['.squad/log/**'] } }))
    expect((await loadConfig(tmpDir))?.rules?.allowedMissingPaths).toEqual(['.squad/log/**'])

    for (const pattern of [
      '{a,'.repeat(20) + 'a' + '}'.repeat(20),
      '{a,b}'.repeat(11),
      '{[}],a,b}'.repeat(11),
    ]) {
      await fs.writeFile(file, JSON.stringify({ rules: { allowedMissingPaths: [pattern] } }))
      await expect(loadConfig(tmpDir)).rejects.toThrow(/allowedMissingPaths\.0: pattern/)
      await expect(auditRepo(tmpDir, { allowedMissingPaths: [pattern] })).rejects.toThrow(
        /allowedMissingPaths\[0\]/,
      )
    }
  })

  it('rejects empty, long and too many allowedMissingPaths patterns', async () => {
    const file = path.join(tmpDir, '.acdrc')
    const load = async (allowedMissingPaths: string[]) => {
      await fs.writeFile(file, JSON.stringify({ rules: { allowedMissingPaths } }))
      return loadConfig(tmpDir)
    }
    const longest = 'x'.repeat(256)
    await expect(load(Array.from({ length: 1_000 }, () => longest))).resolves.toBeTruthy()

    const many = Array.from({ length: 340_000 }, () => '')
    for (const [patterns, inConfig, inApi] of [
      [['docs/**', ''], /allowedMissingPaths\.1: pattern is empty$/, /Paths\[1\] is empty$/],
      [[`${longest}x`], /\.0: pattern is longer than 256 characters$/, /Paths\[0\] is longer than/],
      [many, /allowedMissingPaths: has more than 1000 patterns$/, /Paths has more than 1000/],
    ] as const) {
      await expect(load([...patterns])).rejects.toThrow(inConfig)
      await expect(auditRepo(tmpDir, { allowedMissingPaths: [...patterns] })).rejects.toThrow(inApi)
    }
  })

  it('throws when .acdrc is not a regular file', async () => {
    await fs.mkdir(path.join(tmpDir, '.acdrc'))
    await expect(loadConfig(tmpDir)).rejects.toThrow('not a regular file')
  })
})

// ── ignoreFiles integration ──────────────────────────────────────────────────

describe('ignoreFiles', () => {
  it('excludes matched files from audit', async () => {
    const docsPrompts = path.join(tmpDir, 'docs', 'prompts')
    await fs.mkdir(docsPrompts, { recursive: true })
    await fs.writeFile(path.join(docsPrompts, 'legacy.md'), '# Legacy prompt\nTODO: update')
    await fs.writeFile(
      path.join(tmpDir, 'AGENTS.md'),
      'Run pnpm test. Ask before auth changes. Final report: files changed.',
    )
    await fs.writeFile(
      path.join(tmpDir, 'package.json'),
      JSON.stringify({ scripts: { test: 'vitest run' } }),
    )

    // Without ignoreFiles — legacy.md placeholder issue appears
    const withoutIgnore = await auditRepo(tmpDir)
    const legacyIssues = withoutIgnore.issues.filter((i) => i.file.includes('legacy'))
    expect(legacyIssues.length).toBeGreaterThan(0)

    // With ignoreFiles — legacy.md excluded
    const withIgnore = await auditRepo(tmpDir, { ignoreFiles: ['docs/prompts/**'] })
    const legacyIssuesAfter = withIgnore.issues.filter((i) => i.file.includes('legacy'))
    expect(legacyIssuesAfter).toHaveLength(0)
    expect(withIgnore.files.find((f) => f.path.includes('legacy'))).toBeUndefined()
  })
})

// ── disabledChecks integration ───────────────────────────────────────────────

describe('disabledChecks', () => {
  it('disables placeholder-content check', async () => {
    await fs.writeFile(
      path.join(tmpDir, 'AGENTS.md'),
      'TODO: fill this in.\nRun pnpm test.\nAsk before auth changes.\nFinal report: summary.',
    )
    await fs.writeFile(
      path.join(tmpDir, 'package.json'),
      JSON.stringify({ scripts: { test: 'vitest run' } }),
    )

    const withCheck = await auditRepo(tmpDir)
    expect(withCheck.issues.some((i) => i.category === 'placeholder-content')).toBe(true)

    const withoutCheck = await auditRepo(tmpDir, { disabledChecks: ['placeholder-content'] })
    expect(withoutCheck.issues.some((i) => i.category === 'placeholder-content')).toBe(false)
  })

  it('disables multiple checks', async () => {
    await fs.writeFile(
      path.join(tmpDir, 'AGENTS.md'),
      'TODO: fill this in.\nNo safety language here.',
    )
    await fs.writeFile(
      path.join(tmpDir, 'package.json'),
      JSON.stringify({ scripts: { test: 'vitest' } }),
    )
    const result = await auditRepo(tmpDir, {
      disabledChecks: [
        'placeholder-content',
        'safety-boundaries',
        'validation-commands',
        'final-reporting',
        'command-alignment',
      ],
    })
    const categories = result.issues.map((i) => i.category)
    expect(categories).not.toContain('placeholder-content')
    expect(categories).not.toContain('safety-boundaries')
    expect(categories).not.toContain('command-alignment')
  })
})

// ── allowedMissingScripts integration ────────────────────────────────────────

describe('allowedMissingScripts', () => {
  it('suppresses command-alignment issue for allowed missing script', async () => {
    await fs.writeFile(
      path.join(tmpDir, 'AGENTS.md'),
      'Run pnpm validate before submitting.\nAsk before auth changes.\nFinal report: files changed.',
    )
    await fs.writeFile(
      path.join(tmpDir, 'package.json'),
      JSON.stringify({ scripts: { test: 'vitest run' } }),
    )

    // Without allowedMissingScripts — issue appears
    const without = await auditRepo(tmpDir)
    expect(without.issues.some((i) => i.message.includes('validate'))).toBe(true)

    // With allowedMissingScripts — issue suppressed
    const with_ = await auditRepo(tmpDir, { allowedMissingScripts: ['validate'] })
    expect(with_.issues.some((i) => i.message.includes('validate'))).toBe(false)
  })

  it('only suppresses the listed scripts, not others', async () => {
    await fs.writeFile(
      path.join(tmpDir, 'AGENTS.md'),
      'Run pnpm validate and pnpm release.\nAsk before auth changes.\nFinal report: files changed.',
    )
    await fs.writeFile(
      path.join(tmpDir, 'package.json'),
      JSON.stringify({ scripts: { test: 'vitest run' } }),
    )

    const result = await auditRepo(tmpDir, { allowedMissingScripts: ['validate'] })
    expect(result.issues.some((i) => i.message.includes('validate'))).toBe(false)
    expect(result.issues.some((i) => i.message.includes('release'))).toBe(true)
  })
})

// ── allowedMissingPaths integration ──────────────────────────────────────────

describe('allowedMissingPaths', () => {
  const missing = async (allowedMissingPaths?: string[]) =>
    (await auditRepo(tmpDir, { allowedMissingPaths })).issues
      .filter((i) => i.category === 'broken-references')
      .map((i) => /"(.*)"$/.exec(i.message)?.[1])
      .sort()

  beforeEach(async () => {
    await fs.mkdir(path.join(tmpDir, 'packages/a'), { recursive: true })
    await fs.writeFile(
      path.join(tmpDir, 'AGENTS.md'),
      '# Agents\n\nScan `.squad/log/` and `.squad/log/today.md`.\nSee [the guide](docs/guide.md).\n',
    )
  })

  it('skips only the missing paths a pattern matches', async () => {
    expect(await missing()).toEqual(['.squad/log/', '.squad/log/today.md', 'docs/guide.md'])
    expect(await missing(['.squad/log/**'])).toEqual(['docs/guide.md'])
    expect(await missing(['.squad/log'])).toEqual(['.squad/log/today.md', 'docs/guide.md'])
    expect(await missing(['log/**', 'guide.md', '.squad/*.md'])).toHaveLength(3)
  })

  it('matches the path resolved from the instruction file directory or the root', async () => {
    await fs.writeFile(path.join(tmpDir, 'AGENTS.md'), '# Agents\n')
    await fs.writeFile(path.join(tmpDir, 'packages/a/AGENTS.md'), 'Results are in `out/raw/`.\n')
    expect(await missing()).toEqual(['out/raw/'])
    expect(await missing(['packages/a/out/**'])).toEqual([])
    expect(await missing(['packages/b/out/**'])).toEqual(['out/raw/'])
    expect(await missing(['out/**'])).toEqual([])
  })

  it('never reports a path that exists, and leaves other checks alone', async () => {
    await fs.mkdir(path.join(tmpDir, 'docs'))
    await fs.writeFile(path.join(tmpDir, 'docs/guide.md'), '# Guide\n')
    const others = async (allowedMissingPaths?: string[]) =>
      (await auditRepo(tmpDir, { allowedMissingPaths })).issues
        .filter((i) => i.category !== 'broken-references')
        .map((i) => i.id)
    expect(await missing(['docs/**'])).toEqual(['.squad/log/', '.squad/log/today.md'])
    expect(await others(['**'])).toEqual(await others())
    expect(await missing(['**'])).toEqual([])
  })

  it('does not let an allowed path stand in for a missing alternative', async () => {
    await fs.writeFile(
      path.join(tmpDir, 'AGENTS.md'),
      '# Agents\n\nRead `conf/a.yml`, or `conf/b.yml` if it is missing.\n',
    )
    expect(await missing(['conf/b.yml'])).toEqual(['conf/a.yml'])
  })
})

describe('loadConfig — symlinked .acdrc', () => {
  let outsideDir: string

  beforeEach(async () => {
    outsideDir = await fs.mkdtemp(path.join(os.tmpdir(), 'acd-config-outside-'))
  })

  afterEach(async () => {
    await fs.rm(outsideDir, { recursive: true, force: true })
  })

  it('refuses a link that resolves outside the directory without quoting the target', async () => {
    const target = path.join(outsideDir, '.npmrc')
    await fs.writeFile(target, '//registry.npmjs.org/:_authToken=outside-secret-value\n')
    await fs.symlink(target, path.join(tmpDir, '.acdrc'))

    const error = await loadConfig(tmpDir).then(
      () => null,
      (err: unknown) => err as Error,
    )
    expect(error?.message).toContain('links outside')
    expect(error?.message).not.toContain('registry')
    expect(error?.message).not.toContain('outside-secret-value')
  })

  it('does not apply a valid JSON file linked from outside', async () => {
    const target = path.join(outsideDir, 'config.json')
    await fs.writeFile(target, JSON.stringify({ audit: { failOn: 'high' } }))
    await fs.symlink(target, path.join(tmpDir, '.acdrc'))
    await expect(loadConfig(tmpDir)).rejects.toThrow('links outside')
  })

  it('still loads a link to a file inside the directory', async () => {
    await fs.mkdir(path.join(tmpDir, 'config'))
    await fs.writeFile(
      path.join(tmpDir, 'config', 'acd.json'),
      JSON.stringify({ audit: { failOn: 'medium' } }),
    )
    await fs.symlink(path.join('config', 'acd.json'), path.join(tmpDir, '.acdrc'))
    const config = await loadConfig(tmpDir)
    expect(config?.audit?.failOn).toBe('medium')
  })

  it('treats a dangling link as no config', async () => {
    await fs.symlink(path.join(outsideDir, 'missing.json'), path.join(tmpDir, '.acdrc'))
    await expect(loadConfig(tmpDir)).resolves.toBeNull()
  })
})

describe('loadConfig — parse errors', () => {
  it('reports the position without quoting file content', async () => {
    await fs.writeFile(path.join(tmpDir, '.acdrc'), '{\n  "audit": tokenvalue123\n}')
    const error = await loadConfig(tmpDir).then(
      () => null,
      (err: unknown) => err as Error,
    )
    expect(error?.message).toContain('not valid JSON')
    expect(error?.message).not.toContain('tokenvalue')
    expect(error?.message).not.toContain('audit')
  })
})
