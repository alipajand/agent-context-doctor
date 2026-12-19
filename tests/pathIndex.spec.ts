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
})
