import { describe, it, expect, beforeEach, afterEach } from 'vitest'
import { spawnSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

const bench = path.resolve(__dirname, '../bench/run.mjs')
let cache: string

beforeEach(() => {
  cache = fs.mkdtempSync(path.join(os.tmpdir(), 'acd-bench-args-'))
})

afterEach(() => {
  fs.rmSync(cache, { recursive: true, force: true })
})

// A throwaway cache and a timeout, so a regression fails fast instead of
// fetching the corpus.
const run = (...args: string[]) =>
  spawnSync(process.execPath, [bench, '--cache', cache, ...args], {
    encoding: 'utf8',
    timeout: 20_000,
  })

describe('bench/run.mjs arguments (#109 review)', () => {
  it.each(['--only', '--cli', '--out'])(
    'rejects %s without a value before doing any work',
    (flag) => {
      const result = run(flag)
      expect(result.status).not.toBe(0)
      expect(result.stderr).toContain(`${flag} needs a value`)
      expect(fs.readdirSync(cache)).toEqual([])
    },
  )

  it('rejects --only for a repository that is not in the corpus', () => {
    const result = run('--only', 'nobody/nothing')
    expect(result.status).not.toBe(0)
    expect(result.stderr).toContain('not in the corpus')
    expect(fs.readdirSync(cache)).toEqual([])
  })
})
