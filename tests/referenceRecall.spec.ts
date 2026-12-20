import { describe, it, expect, beforeEach, afterEach } from 'vitest'
import { readFileSync } from 'node:fs'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { auditRepo } from '../src/audit/auditRepo.js'

type RecallCase = { name: string; files: Record<string, string>; expected: string[] }

const here = path.dirname(fileURLToPath(import.meta.url))
const cases = (
  JSON.parse(readFileSync(path.join(here, 'fixtures', 'reference-recall-cases.json'), 'utf8')) as {
    cases: RecallCase[]
  }
).cases

describe('narrowed false-positive rules keep real findings (#103)', () => {
  let tmpDir: string

  beforeEach(async () => {
    tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'acd-recall-'))
  })

  afterEach(async () => {
    await fs.rm(tmpDir, { recursive: true, force: true })
  })

  it.each(cases.map((c) => [c.name, c] as const))('still reports %s', async (_name, c) => {
    for (const [rel, body] of Object.entries(c.files)) {
      const full = path.join(tmpDir, rel)
      await fs.mkdir(path.dirname(full), { recursive: true })
      await fs.writeFile(full, body)
    }
    const found = (await auditRepo(tmpDir)).issues
      .filter((i) => i.category === 'broken-references' || i.category === 'placeholder-content')
      .map((i) =>
        i.category === 'placeholder-content'
          ? `${i.file}:${i.line} PH`
          : `${i.file}:${i.line} ${/"(.*)"$/.exec(i.message)?.[1] ?? ''}`,
      )
      .sort()
    expect(found).toEqual(c.expected)
  })
})
