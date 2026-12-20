import { describe, it, expect } from 'vitest'
import path from 'node:path'
import { scriptTokens, scriptsRunBy } from '../src/audit/checks/claudeSettings.js'

// The expression scriptTokens replaces. It backtracks for minutes on a long
// run of path characters, so it is kept only here, to compare against.
const SCRIPT_TOKEN =
  /(?:["']?\$\{?CLAUDE_PROJECT_DIR\}?["']?\/|\.\/)?((?:[\w.-]+\/)*[\w.-]+\.(?:sh|bash|zsh|py|js|mjs|cjs|ts|rb|pl))\b/g

const regexTokens = (text: string) =>
  [...text.matchAll(SCRIPT_TOKEN)].map((m) => ({
    index: m.index,
    end: m.index + m[0].length,
    path: m[1],
  }))

// scriptsRunBy as it was with the expression.
const PLUGIN_ROOT_BEFORE = /\$\{?CLAUDE_PLUGIN_ROOT\}?["']?\/$/
function regexScriptsRunBy(commands: readonly string[], pluginRoot?: string): string[] {
  const scripts = new Set<string>()
  for (const command of commands) {
    for (const match of command.matchAll(SCRIPT_TOKEN)) {
      const before = command.slice(0, match.index)
      let rel = match[1].replace(/^\.\//, '')
      if (pluginRoot !== undefined && PLUGIN_ROOT_BEFORE.test(before)) {
        rel = path.posix.normalize(path.posix.join(pluginRoot, rel))
      } else if (/(?:^|[\s"'=])(?:\/|~)$/.test(before) || /(?:~|\$HOME)\/?$/.test(before)) {
        continue
      }
      if (!rel.startsWith('..') && !rel.startsWith('/')) scripts.add(rel)
    }
  }
  return [...scripts]
}

// mulberry32: a small seeded generator, so a failure can be replayed.
function random(seed: number): () => number {
  let state = seed >>> 0
  return () => {
    state = (state + 0x6d2b79f5) >>> 0
    let t = state
    t = Math.imul(t ^ (t >>> 15), t | 1)
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61)
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296
  }
}

const PIECES = [
  ...'a/.-_$"\'{}x shA9=~é\t',
  'sh',
  'bash',
  'zsh',
  'py',
  'js',
  'mjs',
  'cjs',
  'ts',
  'rb',
  'pl',
  '.sh',
  '.bash',
  '.zsh',
  '.py',
  '.js',
  '.mjs',
  '.cjs',
  '.ts',
  '.rb',
  '.pl',
  './',
  '../',
  'CLAUDE_PROJECT_DIR',
  '$CLAUDE_PROJECT_DIR',
  '${CLAUDE_PROJECT_DIR}',
  '"$CLAUDE_PROJECT_DIR"/',
  '${CLAUDE_PLUGIN_ROOT}/',
  '$HOME',
]

function randomCommand(next: () => number): string {
  const length = Math.floor(next() * 24)
  let text = ''
  for (let i = 0; i < length; i++) text += PIECES[Math.floor(next() * PIECES.length)]
  return text
}

const CASES = 20_000

describe('scriptTokens', () => {
  it(`finds what the expression finds on ${CASES} random commands`, () => {
    const next = random(0x5eed)
    let withTokens = 0
    for (let i = 0; i < CASES; i++) {
      const command = randomCommand(next)
      const expected = regexTokens(command)
      if (expected.length > 0) withTokens++
      expect(scriptTokens(command), JSON.stringify(command)).toEqual(expected)
    }
    expect(withTokens).toBeGreaterThan(CASES / 4)
  })

  it(`reports the same scripts as before on ${CASES} random commands`, () => {
    const next = random(0xc1a0de)
    for (let i = 0; i < CASES; i++) {
      const commands = [randomCommand(next), randomCommand(next)]
      const pluginRoot = next() < 0.5 ? 'plugins/p' : undefined
      expect(scriptsRunBy(commands, pluginRoot), JSON.stringify(commands)).toEqual(
        regexScriptsRunBy(commands, pluginRoot),
      )
    }
  })

  it.each([
    [
      'a project path',
      '"$CLAUDE_PROJECT_DIR"/.claude/hooks/format.sh',
      '.claude/hooks/format.sh',
      0,
    ],
    ['a braced project path', 'bash ${CLAUDE_PROJECT_DIR}/x.py', 'x.py', 5],
    ['a relative path', 'node ./scripts/a.mjs --fix', 'scripts/a.mjs', 5],
    ['the last extension of a segment', 'x.sh-y.py', 'x.sh-y.py', 0],
    ['an extension before a dash', 'x.sh-', 'x.sh', 0],
    ['the deepest segment with an extension', 'a.sh/b.py/c', 'a.sh/b.py', 0],
  ])('reads %s like the expression', (_name, command, script, index) => {
    expect(scriptTokens(command)[0]).toMatchObject({ index, path: script })
    expect(regexTokens(command)[0]).toMatchObject({ index, path: script })
  })
})

// Each input is 1 MiB, the read cap. The expression took about half an hour
// on the first; the budget leaves room for a heavily loaded machine.
const MIB = 1024 * 1024
const HOSTILE: [string, string][] = [
  ['a run of path characters', 'a'.repeat(MIB)],
  ['a run that ends in a slash and a script', 'a'.repeat(MIB - 7) + '/' + '/x.sh-'],
  ['dots between letters', 'a.'.repeat(MIB / 2)],
  ['a script and then a run', 'x.sh-' + 'a'.repeat(MIB - 5)],
  ['quotes, dollars and braces in a run', `a"$b{c}'d`.repeat(MIB / 9)],
  ['project prefixes', '"$CLAUDE_PROJECT_DIR"/a'.repeat(MIB / 23)],
  ['braced prefixes before a run', '${CLAUDE_PROJECT_DIR}/' + 'a/'.repeat(MIB / 2 - 11)],
  ['segments with extensions', 'a.sh/'.repeat(MIB / 5)],
  ['scripts separated by spaces', 'a.sh '.repeat(MIB / 5)],
]

describe('scriptTokens on hostile input', () => {
  it.each(HOSTILE)('stays linear on %s', (_name, command) => {
    const started = performance.now()
    scriptTokens(command)
    scriptsRunBy([command], 'plugins/p')
    expect(performance.now() - started).toBeLessThan(5_000)
  })
})
