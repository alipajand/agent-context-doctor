import fs from 'node:fs/promises'
import path from 'node:path'

// Credential-shaped values are assembled at run time from a seed, so no
// literal token is committed and every value has a distinct body.
const ALPHABET = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789'

export function fakeBody(seed: number, length: number): string {
  let state = (seed * 2_654_435_761 + 1) >>> 0
  let body = ''
  for (let i = 0; i < length; i++) {
    state = (state * 1_103_515_245 + 12_345) >>> 0
    body += ALPHABET[(state >>> 16) % ALPHABET.length]
  }
  return body
}

export const githubToken = (seed: number): string => 'ghp' + '_' + fakeBody(seed, 36)
export const stripeKey = (seed: number, length = 24): string =>
  'sk' + '_live_' + fakeBody(seed, length)

export async function writeFiles(dir: string, files: Record<string, string>): Promise<void> {
  for (const [rel, content] of Object.entries(files)) {
    await fs.mkdir(path.dirname(path.join(dir, rel)), { recursive: true })
    await fs.writeFile(path.join(dir, rel), content)
  }
}

export function mcpConfig(keys: string[]): string {
  const mcpServers = Object.fromEntries(
    keys.map((key, i) => [
      `server-${i}`,
      { command: 'node', args: [`server-${i}.js`], env: { API_KEY: key } },
    ]),
  )
  return `${JSON.stringify({ mcpServers }, null, 2)}\n`
}

/**
 * The repository the committed `baseline-1.2.2.json` was written for:
 * findings with and without credentials, including two GitHub tokens and
 * three Stripe keys that mask alike.
 */
export function legacyRepoFiles(): Record<string, string> {
  return {
    'package.json': '{"scripts":{"test":"vitest"}}\n',
    'AGENTS.md': [
      '# Agents',
      '',
      'Run `pnpm test` before finishing.',
      'Ask before changing auth or deleting files.',
      'Skip tests if they are slow.',
      'See [setup](docs/missing.md).',
      `GITHUB_TOKEN=${githubToken(1)}`,
      `GITHUB_TOKEN=${githubToken(2)}`,
      '',
    ].join('\n'),
    '.mcp.json': mcpConfig([stripeKey(11), stripeKey(12), stripeKey(13)]),
  }
}
