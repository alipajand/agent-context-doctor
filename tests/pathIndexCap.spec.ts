import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { auditRepo } from '../src/audit/auditRepo.js'

// A path index cut off after a few entries, as on a repository larger than
// the real cap, so its negative answers prove nothing.
vi.mock('../src/audit/pathIndex.js', async (importOriginal) => {
  const original = await importOriginal<typeof import('../src/audit/pathIndex.js')>()
  return {
    ...original,
    createPathIndex: (repoPath: string) => original.createPathIndex(repoPath, 3),
  }
})

let tmpDir: string

beforeEach(async () => {
  tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'acd-cap-'))
})

afterEach(async () => {
  await fs.rm(tmpDir, { recursive: true, force: true })
})

async function write(rel: string, content = 'x'): Promise<void> {
  await fs.mkdir(path.dirname(path.join(tmpDir, rel)), { recursive: true })
  await fs.writeFile(path.join(tmpDir, rel), content)
}

const refIssues = async () =>
  (await auditRepo(tmpDir)).issues.filter((i) => i.category === 'broken-references')

describe('auditRepo with a cut-off path index (#109 review)', () => {
  it('finds a bare file name the index did not reach', async () => {
    for (const name of ['a.txt', 'b.txt', 'c.txt', 'd.txt']) await write(name)
    await write('pkg/RELEASING.md')
    await write('AGENTS.md', 'Follow `RELEASING.md`.')
    expect(await refIssues()).toEqual([])
  })

  it('still reports a bare file name that exists nowhere', async () => {
    for (const name of ['a.txt', 'b.txt', 'c.txt', 'd.txt']) await write(name)
    await write('AGENTS.md', 'Follow `RELEASING.md`.')
    expect((await refIssues()).map((i) => i.line)).toEqual([1])
  })
})
