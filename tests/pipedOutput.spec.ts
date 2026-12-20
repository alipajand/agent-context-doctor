import { describe, it, expect, beforeAll, afterAll } from 'vitest'
import { spawn } from 'node:child_process'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'

// tsx's own entry run by this Node.js, so the test needs no shell and also runs on Windows.
const TSX_CLI = path.resolve('node_modules/tsx/dist/cli.mjs')
const CLI_SRC = path.resolve('src/cli.ts')

interface Run {
  code: number | null
  stdout: string
  stderr: string
}

// Reads the child's stdout through a pipe that nobody drains for the first half second, so the
// pipe fills and the CLI's writes become asynchronous, as with a slow `| consumer`.
function runSlowReader(args: string[]): Promise<Run> {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [TSX_CLI, CLI_SRC, ...args], {
      stdio: ['ignore', 'pipe', 'pipe'],
    })
    const out: Buffer[] = []
    const err: Buffer[] = []
    child.stdout.pause()
    setTimeout(() => {
      child.stdout.on('data', (chunk: Buffer) => out.push(chunk))
      child.stdout.resume()
    }, 500)
    child.stderr.on('data', (chunk: Buffer) => err.push(chunk))
    child.on('error', reject)
    child.on('close', (code) =>
      resolve({
        code,
        stdout: Buffer.concat(out).toString('utf-8'),
        stderr: Buffer.concat(err).toString('utf-8'),
      }),
    )
  })
}

let repo: string

beforeAll(async () => {
  repo = await fs.mkdtemp(path.join(os.tmpdir(), 'acd-piped-'))
  const lines = ['# Agents', '', '## Commands', '']
  for (let i = 0; i < 4000; i++) {
    lines.push(`- Read \`docs/missing-${i}.md\` and run \`npm run missing-script-${i}\`.`)
  }
  await fs.writeFile(path.join(repo, 'AGENTS.md'), lines.join('\n') + '\n')
  await fs.writeFile(
    path.join(repo, 'package.json'),
    JSON.stringify({ name: 'piped', scripts: { test: 'node --test' } }),
  )
})

afterAll(async () => {
  await fs.rm(repo, { recursive: true, force: true })
})

describe('output to a pipe', () => {
  for (const format of ['json', 'sarif', 'markdown', 'github', 'terminal']) {
    it(`writes the whole ${format} report before a failing run exits`, async () => {
      const passing = await runSlowReader(['audit', repo, '--format', format])
      const failing = await runSlowReader(['audit', repo, '--format', format, '--fail-on', 'low'])
      expect(passing.code).toBe(0)
      expect(failing.code).toBe(1)
      expect(passing.stdout.length).toBeGreaterThan(65536)
      const stable = (text: string) => text.replace(/^\*\*Generated:\*\* .*$/m, '')
      expect(stable(failing.stdout)).toBe(stable(passing.stdout))
      if (format === 'json' || format === 'sarif')
        expect(() => JSON.parse(failing.stdout)).not.toThrow()
    }, 60_000)
  }

  it('keeps exit code 1 and the message for --min-score', async () => {
    const run = await runSlowReader(['audit', repo, '--format', 'json', '--min-score', '100'])
    expect(run.code).toBe(1)
    expect(run.stderr).toMatch(/is below --min-score 100/)
    expect(() => JSON.parse(run.stdout)).not.toThrow()
  }, 60_000)

  for (const failOn of [[], ['--fail-on', 'low']]) {
    it(`keeps exit code ${failOn.length ? 1 : 0} without a stack trace when the reader closes early`, async () => {
      const run = await new Promise<Run>((resolve, reject) => {
        const child = spawn(
          process.execPath,
          [TSX_CLI, CLI_SRC, 'audit', repo, '--format', 'json', ...failOn],
          {
            stdio: ['ignore', 'pipe', 'pipe'],
          },
        )
        const err: Buffer[] = []
        child.stdout.once('data', () => child.stdout.destroy())
        child.stderr.on('data', (chunk: Buffer) => err.push(chunk))
        child.on('error', reject)
        child.on('close', (code) =>
          resolve({ code, stdout: '', stderr: Buffer.concat(err).toString('utf-8') }),
        )
      })
      expect(run.code).toBe(failOn.length ? 1 : 0)
      expect(run.stderr).toBe('')
    }, 60_000)
  }

  it('keeps exit code 1 for a config error, with nothing on stdout', async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'acd-piped-cfg-'))
    try {
      await fs.writeFile(path.join(dir, '.acdrc'), '{ not json')
      const run = await runSlowReader(['audit', dir])
      expect(run.code).toBe(1)
      expect(run.stdout).toBe('')
      expect(run.stderr).toMatch(/Config error/)
    } finally {
      await fs.rm(dir, { recursive: true, force: true })
    }
  }, 60_000)
})
