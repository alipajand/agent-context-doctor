import { describe, it, expect, beforeAll, afterAll } from 'vitest'
import { spawnSync } from 'node:child_process'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { fakeBody, writeFiles } from './fixtures/credentialRepo.js'

// End to end through the CLI: credentials under bare names (#135) and in MCP
// server arguments (#127) never reach any output format, including findings
// of other checks that quote the same line.
const TSX = path.resolve('node_modules/.bin/tsx')
const CLI_SRC = path.resolve('src/cli.ts')
const CLI_TIMEOUT = 60_000

const value = (seed: number) => 'q7' + fakeBody(seed, 12)
const VALUES = {
  bareToken: value(1),
  quotedName: value(2),
  spacedAssignment: value(3),
  prose: value(4),
  jsonBlock: value(5),
  yamlBlock: value(6),
  proseFlag: value(7),
  argAfterFlag: value(8),
  argWithEquals: value(9),
  argPassword: value(10),
}

const AGENTS = [
  '# Agents',
  '',
  'Run `pnpm test` before finishing.',
  `TODO token=${VALUES.bareToken}`,
  `TODO set TOKEN="${VALUES.quotedName}" before running.`,
  `TODO configure api_key = '${VALUES.spacedAssignment}' locally.`,
  `TODO: the deploy secret=${VALUES.prose} is used by CI.`,
  `TODO start it with \`serve --api-key ${VALUES.proseFlag}\`.`,
  '```json',
  `{ "token": "${VALUES.jsonBlock}" }`,
  '```',
  '```yaml',
  `token: ${VALUES.yamlBlock}`,
  '```',
  'TODO rotate the token after use; pass token=$TOKEN, token=<your token> or ${TOKEN}.',
  '',
].join('\n')

// One server per line, unpinned, so the unpinned-package findings quote the
// lines that hold the credentials.
const MCP = [
  '{',
  '  "mcpServers": {',
  `    "a": { "command": "npx", "args": ["a-mcp", "--api-key", "${VALUES.argAfterFlag}"] },`,
  `    "b": { "command": "npx", "args": ["b-mcp", "--token=${VALUES.argWithEquals}"] },`,
  `    "c": { "command": "uvx", "args": ["c-tool", "--password", "${VALUES.argPassword}"] },`,
  '    "d": { "command": "npx", "args": ["d-mcp", "--token-file", "/run/secrets/tok", "--api-key", "$API_KEY", "--secret", "${SECRET}", "--password-stdin"] }',
  '  }',
  '}',
  '',
].join('\n')

let repo: string

beforeAll(async () => {
  repo = await fs.mkdtemp(path.join(os.tmpdir(), 'acd-cred-exposure-'))
  await writeFiles(repo, { 'AGENTS.md': AGENTS, '.mcp.json': MCP })
})

afterAll(async () => {
  await fs.rm(repo, { recursive: true, force: true })
})

function audit(args: string[]): { status: number | null; output: string } {
  const result = spawnSync(TSX, [CLI_SRC, 'audit', repo, ...args], {
    encoding: 'utf-8',
    env: { ...process.env, NO_COLOR: '1' },
  })
  return { status: result.status, output: result.stdout + result.stderr }
}

function expectNoCredential(output: string): void {
  for (const [name, credential] of Object.entries(VALUES)) {
    for (let i = 0; i + 6 <= credential.length; i++) {
      expect(output, name).not.toContain(credential.slice(i, i + 6))
    }
  }
}

describe('credential exposure through the CLI (#135, #127)', () => {
  it.each([['terminal'], ['json'], ['markdown'], ['sarif'], ['github']])(
    'keeps every credential out of --format %s',
    (format) => {
      const { status, output } = audit(['--format', format])
      expect(status).toBe(0)
      expect(output.length).toBeGreaterThan(0)
      expectNoCredential(output)
    },
    CLI_TIMEOUT,
  )

  it(
    'keeps every credential out of the --output report',
    async () => {
      const { status, output } = audit(['--output', 'report.md'])
      expect(status).toBe(0)
      expectNoCredential(output)
      expectNoCredential(await fs.readFile(path.join(repo, 'report.md'), 'utf-8'))
    },
    CLI_TIMEOUT,
  )

  it(
    'reports each credential once, and nothing for the references and placeholders',
    () => {
      const { output } = audit(['--format', 'json'])
      const issues = (
        JSON.parse(output) as {
          issues: { category: string; file: string; line: number; message: string }[]
        }
      ).issues
      const credentials = issues
        .filter(
          (i) =>
            i.category === 'secrets' ||
            (i.category === 'agent-config' && i.message.includes('credential')),
        )
        .map((i) => `${i.file}:${i.line} ${i.message}`)
      expect(credentials.sort()).toEqual(
        [
          'AGENTS.md:4 Possible credential assignment in an agent instruction file',
          'AGENTS.md:5 Possible credential assignment in an agent instruction file',
          'AGENTS.md:6 Possible credential assignment in an agent instruction file',
          'AGENTS.md:7 Possible credential assignment in an agent instruction file',
          'AGENTS.md:8 Possible credential argument in an agent instruction file',
          'AGENTS.md:10 Possible credential assignment in an agent instruction file',
          'AGENTS.md:13 Possible credential assignment in an agent instruction file',
          '.mcp.json:3 MCP server "a" hardcodes a credential in "--api-key"',
          '.mcp.json:4 MCP server "b" hardcodes a credential in "--token"',
          '.mcp.json:5 MCP server "c" hardcodes a credential in "--password"',
        ].sort(),
      )
    },
    CLI_TIMEOUT,
  )
})

// Escapes in configuration, a bracket after a value, and the same credential
// on another line or in another file (review of #153).
describe('credential exposure through the CLI in harder shapes', () => {
  const v = (seed: number) => 'Z' + fakeBody(seed, 10) + '3'
  const VALS = {
    escapedArg: v(21),
    slashArg: v(22),
    escapedKey: v(23),
    paren: v(24),
    link: v(25),
    rule: v(26),
    repeated: v(27),
    crossFile: v(28),
  }
  const esc = (s: string) =>
    s.slice(0, 3) + `\\u${s.charCodeAt(3).toString(16).padStart(4, '0')}` + s.slice(4)
  const slash = VALS.slashArg.slice(0, 3) + '/' + VALS.slashArg.slice(3)
  let dir: string

  beforeAll(async () => {
    dir = await fs.mkdtemp(path.join(os.tmpdir(), 'acd-cred-exposure2-'))
    await writeFiles(dir, {
      'AGENTS.md': [
        '# Agents',
        '',
        'Run `pnpm test` before finishing.',
        `TODO see (token=${VALS.paren})`,
        `TODO open [dash](https://h.example/x?token=${VALS.link})`,
        `DB_PASSWORD=${VALS.repeated}`,
        `TODO rotate ${VALS.repeated} and ${VALS.crossFile} soon`,
        '',
      ].join('\n'),
      '.mcp.json': [
        '{',
        `  "other": {"\\u0074oken": "${VALS.escapedKey}"},`,
        '  "mcpServers": {',
        `    "a": { "command": "npx", "args": ["a-mcp", "--api\\u002dkey", "${esc(VALS.escapedArg)}"] },`,
        '    "b": {',
        '      "command": "npx",',
        '      "args": [',
        '        "b-mcp",',
        '        "--api-key",',
        `        "${slash.replace('/', '\\/')}"`,
        '      ]',
        '    },',
        `    "c": { "command": "npx", "args": ["c-mcp", "--token", "${VALS.crossFile}"] }`,
        '  }',
        '}',
        '',
      ].join('\n'),
      '.claude/settings.json': `{"permissions": {"allow": ["Bash(deploy --token ${VALS.rule}:*)", "Bash(*)"]}}\n`,
    })
  })

  afterAll(async () => {
    await fs.rm(dir, { recursive: true, force: true })
  })

  it.each([['terminal'], ['json'], ['markdown'], ['sarif'], ['github']])(
    'keeps every credential out of --format %s',
    (format) => {
      const result = spawnSync(TSX, [CLI_SRC, 'audit', dir, '--format', format], {
        encoding: 'utf-8',
        env: { ...process.env, NO_COLOR: '1' },
      })
      const output = result.stdout + result.stderr
      expect(output.length).toBeGreaterThan(0)
      for (const [name, credential] of Object.entries({ ...VALS, slash })) {
        for (let i = 0; i + 5 <= credential.length; i++) {
          expect(output, name).not.toContain(credential.slice(i, i + 5))
        }
      }
    },
    CLI_TIMEOUT,
  )
})
