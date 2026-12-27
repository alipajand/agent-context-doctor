import { describe, it, expect, beforeEach, afterEach } from 'vitest'
import fs from 'node:fs/promises'
import path from 'node:path'
import os from 'node:os'
import { createPathIndex } from '../src/audit/pathIndex.js'

let tmpDir: string

beforeEach(async () => {
  tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'acd-paths-'))
})

afterEach(async () => {
  await fs.rm(tmpDir, { recursive: true, force: true })
})

async function write(rel: string): Promise<void> {
  await fs.mkdir(path.dirname(path.join(tmpDir, rel)), { recursive: true })
  await fs.writeFile(path.join(tmpDir, rel), '')
}

describe('createPathIndex', () => {
  it('lists the paths a wildcard pattern matches, without entering links', async () => {
    for (const rel of [
      'mk/a.mk',
      'mk/b.mk',
      'mk/.c.mk',
      'mk/d.txt',
      'mods/x/r.mk',
      'mods/y/s.mk',
    ]) {
      await fs.mkdir(path.dirname(path.join(tmpDir, rel)), { recursive: true })
      await fs.writeFile(path.join(tmpDir, rel), '')
    }
    await fs.symlink(path.join(tmpDir, 'mk'), path.join(tmpDir, 'mods/z'))
    const index = createPathIndex(tmpDir)
    const matching = async (pattern: string, limit: number) =>
      (await index.matching(pattern, limit)).paths
    expect(await matching('mk/*.mk', 10)).toEqual(['mk/a.mk', 'mk/b.mk'])
    expect(await matching('mk/*.mk', 1)).toEqual(['mk/a.mk'])
    expect(await matching('m?/*a*k', 10)).toEqual(['mk/a.mk'])
    expect(await matching('mk/.*.mk', 10)).toEqual(['mk/.c.mk'])
    expect(await matching('mods/*/*.mk', 10)).toEqual(['mods/x/r.mk', 'mods/y/s.mk'])
    expect(await matching('mods/*/r.mk', 10)).toEqual(['mods/x/r.mk'])
    expect(await matching('*/', 10)).toEqual([])
    expect(await matching('nope/*.mk', 10)).toEqual([])
  })

  it('says when a wildcard pattern may match more than it lists', async () => {
    for (const rel of ['mk/a.mk', 'mk/b.mk', 'node_modules/m/a.mk']) await write(rel)
    await fs.symlink(path.join(tmpDir, 'mk'), path.join(tmpDir, 'linked'))
    const complete = async (pattern: string, limit: number, maxPaths?: number) =>
      (await createPathIndex(tmpDir, maxPaths).matching(pattern, limit)).complete
    expect(await complete('mk/*.mk', 2)).toBe(true)
    expect(await complete('nope/*.mk', 2)).toBe(true)
    expect(await complete('mk/*.mk', 1)).toBe(false)
    expect(await complete('mk/*.mk', 2, 1)).toBe(false)
    expect(await complete(`mk/${'*'.repeat(65)}`, 2)).toBe(false)
    expect(await complete('linked/*.mk', 2)).toBe(false)
    expect(await complete('*/a.mk', 9)).toBe(false)
    expect(await complete('node_modules/*/a.mk', 2)).toBe(false)
    expect(await complete('node_*/*/a.mk', 20)).toBe(false)
    expect(await complete('mk/node_m?dules/a.mk', 2)).toBe(false)
    expect(await complete('.g*/a.mk', 2)).toBe(false)
  })

  it('counts a skipped directory that a bare `*` matches only where there is one', async () => {
    for (const rel of ['mk/a.mk', 'web/x/a.mk', 'web/node_modules/a.mk']) await write(rel)
    const complete = async (pattern: string) =>
      (await createPathIndex(tmpDir).matching(pattern, 9)).complete
    expect(await complete('*/a.mk')).toBe(true)
    expect(await complete('mk/*/a.mk')).toBe(true)
    expect(await complete('web/*/a.mk')).toBe(false)
    expect(await complete('*/*/a.mk')).toBe(false)
  })

  it('finds names and suffixes, and tells directories from files', async () => {
    await write('packages/a/src/server/dev-server.ts')
    await write('docs/guide.md')
    const index = createPathIndex(tmpDir)
    expect(await index.hasName('dev-server.ts')).toBe(true)
    expect(await index.hasName('missing.ts')).toBe(false)
    expect(await index.withSuffix('server/dev-server.ts', false)).toEqual([
      'packages/a/src/server/dev-server.ts',
    ])
    expect(await index.withSuffix('docs', true)).toEqual(['docs'])
    expect(await index.withSuffix('guide.md', true)).toEqual([])
  })

  it('skips node_modules and .git', async () => {
    await write('node_modules/pkg/index.js')
    await write('.git/config')
    const index = createPathIndex(tmpDir)
    expect(await index.hasName('index.js')).toBe(false)
    expect(await index.hasName('config')).toBe(false)
  })

  it('lists a symlinked directory without entering it', async () => {
    const outside = await fs.mkdtemp(path.join(os.tmpdir(), 'acd-paths-outside-'))
    try {
      await fs.writeFile(path.join(outside, 'secret.txt'), '')
      await fs.symlink(outside, path.join(tmpDir, 'linked'))
      const index = createPathIndex(tmpDir)
      expect(await index.hasName('linked')).toBe(true)
      expect(await index.hasName('secret.txt')).toBe(false)
    } finally {
      await fs.rm(outside, { recursive: true, force: true })
    }
  })

  it('stops holding entries at the cap while it walks', async () => {
    for (let i = 0; i < 30; i++) await write(`d${i}/f${i}.txt`)
    const index = createPathIndex(tmpDir, 10)
    let held = 0
    for (let i = 0; i < 30; i++) {
      if (await index.hasName(`d${i}`)) held++
      if (await index.hasName(`f${i}.txt`)) held++
    }
    expect(held).toBe(10)
  })

  it('says when a cut-off index cannot prove absence or uniqueness', async () => {
    for (let i = 0; i < 30; i++) await write(`d${i}/f${i}.txt`)
    const capped = createPathIndex(tmpDir, 10)
    expect(await capped.complete()).toBe(false)
    expect(await capped.lookup('nowhere/missing.txt')).toBe('unknown')
    const full = createPathIndex(tmpDir)
    expect(await full.complete()).toBe(true)
    expect(await full.lookup('nowhere/missing.txt')).toBe('absent')
    expect(await full.lookup('d3/f3.txt')).toBe('present')
  })

  it('leaves a path through a symlink to the disk', async () => {
    await write('real/a.txt')
    await fs.symlink(path.join(tmpDir, 'real'), path.join(tmpDir, 'link'))
    const index = createPathIndex(tmpDir)
    expect(await index.lookup('link/a.txt')).toBe('unknown')
    expect(await index.lookup('link')).toBe('unknown')
  })

  it.skipIf(process.platform === 'win32' || process.getuid?.() === 0)(
    'treats a directory it cannot list as unknown, not absent (#109 review)',
    async () => {
      await write('locked/AGENTS.md')
      await fs.chmod(path.join(tmpDir, 'locked'), 0o111)
      try {
        const index = createPathIndex(tmpDir)
        expect(await index.complete()).toBe(false)
        expect(await index.lookup('locked/AGENTS.md')).toBe('unknown')
      } finally {
        await fs.chmod(path.join(tmpDir, 'locked'), 0o755)
      }
    },
  )
})
