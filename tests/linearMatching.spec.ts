import { describe, it, expect } from 'vitest'
import { allowRuleFindings, withoutTrailingWildcards } from '../src/audit/checks/claudeSettings.js'
import {
  extractMakeTargets,
  extractPackageManagerInvocations,
  withoutTrailingPunctuation,
} from '../src/audit/checks/commandAlignment.js'
import {
  FENCE_OPENER,
  frontmatterHooks,
  injectedCommands,
  withoutComment,
} from '../src/audit/checks/claudeArtifacts.js'
import { LIST_ITEM } from '../src/audit/checks/placeholderContent.js'
import { TEMPLATE_SEGMENT } from '../src/audit/checks/brokenReferences.js'
import { checkRiskyLanguage, pipedDownloads } from '../src/audit/checks/riskyLanguage.js'
import { findShellRisks, homeRemovalOptions } from '../src/audit/checks/shellRisk.js'
import { checkSecrets, redactSecrets } from '../src/audit/checks/secrets.js'
import { checkAgentConfig } from '../src/audit/checks/agentConfig.js'
import { getLineEvidence } from '../src/audit/evidence.js'

// Each rewrite is compared with the expression it replaced, kept only here:
// those expressions take quadratic time or worse on hostile input.
const OLD = {
  wildcards: /(?::\*|\s*\*)+\s*$/,
  punctuation: /[.,;:)!?]+$/,
  comment: /(?:^|\s+)#.*$/,
  fence: /^\s*(```+|~~~+)(.*)$/,
  listItem: /^\s*(?:(?:and|or|nor)\s+)?(?:TODO|TBD|FIXME|XXX|HACK)?\s*$/i,
  // An illustrative `my-` name may follow a date since #103 (`05-10-my-post`).
  template:
    /^(?:.*(?:N{3,}|X{3,}|YYYY).*|(?:\d{4}-)?(?:\d{1,2}-\d{1,2}-)?my[-_].+|(?:foo|bar|baz)|Component(?:Name)?(?:\.\w+)?)$/,
  pipe: /\b(?:curl|wget)\b[^|\n]*\|\s*(?:sudo\s+)?(?:ba|z)?sh\b/gi,
  rmHome: /\brm\s+((?:-\S+\s+)+)["']?(?:\/|~\/?|\$HOME\/?|\$\{HOME\}\/?)\*?["']?(?=\s|$)/,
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

const CASES = 5_000
const SPACES = [' ', '\t', '\n', '\r', ' ', ' ']

function strings(seed: number, pieces: readonly string[], maxPieces = 16): string[] {
  const next = random(seed)
  return Array.from({ length: CASES }, () => {
    let text = ''
    const length = Math.floor(next() * maxPieces)
    for (let i = 0; i < length; i++) text += pieces[Math.floor(next() * pieces.length)]
    return text
  })
}

describe('linear rewrites match the expressions they replace', () => {
  it(`withoutTrailingWildcards on ${CASES} rules`, () => {
    for (const text of strings(1, ['*', ':', ':*', 'a', 'x y', ...SPACES])) {
      expect(withoutTrailingWildcards(text), JSON.stringify(text)).toBe(
        text.replace(OLD.wildcards, ''),
      )
    }
  })

  it(`withoutTrailingPunctuation on ${CASES} tokens`, () => {
    for (const text of strings(2, [...'.,;:)!?(a-', ' '])) {
      expect(withoutTrailingPunctuation(text), JSON.stringify(text)).toBe(
        text.replace(OLD.punctuation, ''),
      )
    }
  })

  it(`withoutComment on ${CASES} values`, () => {
    for (const text of strings(3, ['#', ' #', 'a', '"', 'x#y', ...SPACES])) {
      expect(withoutComment(text), JSON.stringify(text)).toBe(text.replace(OLD.comment, ''))
    }
  })

  it(`FENCE_OPENER on ${CASES} lines`, () => {
    for (const text of strings(4, ['`', '```', '~', '~~~', 'a', '!', ...SPACES])) {
      expect(FENCE_OPENER.exec(text)?.slice(0, 3), JSON.stringify(text)).toEqual(
        OLD.fence.exec(text)?.slice(0, 3),
      )
    }
  })

  it(`LIST_ITEM on ${CASES} list parts`, () => {
    for (const text of strings(5, [
      'and',
      'OR',
      'nor',
      'TODO',
      'tbd',
      'Fixme',
      'XXX',
      'hack',
      'a',
      'n',
      ...SPACES,
    ])) {
      expect(LIST_ITEM.test(text), JSON.stringify(text)).toBe(OLD.listItem.test(text))
    }
  })

  it(`TEMPLATE_SEGMENT on ${CASES} path segments`, () => {
    const pieces = [
      'N',
      'NN',
      'X',
      'Y',
      'YYYY',
      'my',
      '05',
      '2025',
      '1',
      '-',
      '_',
      'foo',
      'bar',
      'baz',
      'Component',
      'Name',
      '.vue',
      '.',
      'a',
      ...SPACES,
    ]
    for (const text of strings(6, pieces, 8)) {
      expect(TEMPLATE_SEGMENT.test(text), JSON.stringify(text)).toBe(OLD.template.test(text))
    }
  })

  it(`pipedDownloads on ${CASES} lines`, () => {
    const pieces = [
      'curl',
      'WGET',
      'xcurl',
      ' ',
      '|',
      '| ',
      'sh',
      'bash',
      'zsh',
      'sudo ',
      'shx',
      '-',
      'a',
      '\n',
      '\t',
    ]
    for (const text of strings(7, pieces, 20)) {
      const expected = [...text.matchAll(OLD.pipe)].map((m) => [m.index, m[0]])
      expect(
        [...pipedDownloads(text)].map((m) => [m.index, m[0]]),
        JSON.stringify(text),
      ).toEqual(expected)
    }
  })

  it(`homeRemovalOptions on ${CASES} commands`, () => {
    const pieces = [
      'rm',
      'xrm',
      '-rm',
      '/rm',
      '-',
      '-rf',
      '--',
      '-r',
      '/',
      '~',
      '~/',
      '$HOME',
      '${HOME}/',
      '*',
      '"',
      "'",
      'a',
      ';',
      ...SPACES,
    ]
    for (const text of strings(8, pieces, 14)) {
      expect(homeRemovalOptions(text), JSON.stringify(text)).toBe(
        OLD.rmHome.exec(text)?.[1] ?? null,
      )
    }
  })
})

// Each input is about 1 MiB, the read cap, shaped to make the replaced
// expression backtrack: at 100,000 characters the old code took from 7 s to
// over 2 minutes on each. The budget leaves room for a heavily loaded machine.
const MIB = 1024 * 1024
const run = (text: string, n = MIB) => text.repeat(Math.ceil(n / text.length))
const frontmatter = (command: string) =>
  [
    '---',
    'hooks:',
    '  PreToolUse:',
    '    - hooks:',
    '        - type: command',
    `          command: ${command}`,
    '---',
    '',
  ].join('\n')

describe('checks on hostile input stay linear', () => {
  it.each<[string, () => unknown]>([
    ['a Bash rule ending in many wildcards', () => allowRuleFindings(`Bash(echo ${run('*')}!)`)],
    ['a Bash rule ending in spaced wildcards', () => allowRuleFindings(`Bash(echo${run(' *')}!)`)],
    [
      'a package manager token of punctuation',
      () => extractPackageManagerInvocations(`Run \`pnpm ${run(',')}a\`.`),
    ],
    [
      'a make target of punctuation',
      () => extractMakeTargets(`\`\`\`\nmake ${run(',')}a\n\`\`\`\n`),
    ],
    ['a fence of backticks before a carriage return', () => injectedCommands(`${run('`')}\r\n`)],
    [
      'a hook command with a long run of spaces',
      () => frontmatterHooks(frontmatter(`a${run(' ')}x`)),
    ],
    // The callers bound these inputs (a 120-character window, 512-character
    // targets, lines without a line terminator), so they are timed directly.
    ['a comment run before a line separator', () => withoutComment(`a${run(' #')}\u2028`)],
    ['a list part of spaces', () => LIST_ITEM.test(`${run(' ')}!`)],
    ['a template segment before a carriage return', () => TEMPLATE_SEGMENT.test(`${run('N')}\r`)],
    ['a line of downloaders and no pipe', () => checkRiskyLanguage('AGENTS.md', run('curl '))],
    ['rm options that each contain rm', () => findShellRisks(run('rm -'))],
  ])('%s', (_name, check) => {
    const started = performance.now()
    check()
    expect(performance.now() - started).toBeLessThan(5_000)
  })
})

// Credential names and flags (#135, #127): every shape that would make the
// name, separator, or flag segments backtrack, about 1 MiB each.
describe('credential patterns on hostile input stay linear', () => {
  const secrets = (line: string) => () => {
    checkSecrets('AGENTS.md', line)
    redactSecrets(line)
  }
  const mcpArgs = (args: string[]) => () =>
    checkAgentConfig('.mcp.json', JSON.stringify({ mcpServers: { s: { command: 'npx', args } } }))

  it.each<[string, () => unknown]>([
    ['repeated assignments', secrets(run('token='))],
    ['repeated assignments with short values', secrets(run('token=a1 '))],
    ['repeated quoted names', secrets(run('"token":'))],
    ['a name followed by spaces and no separator', secrets(`token${run(' ')}!`)],
    ['a separator followed by spaces and no value', secrets(`token=${run(' ')}`)],
    ['underscore-joined names', secrets(run('_token'))],
    ['underscore-joined names with separators', secrets(run('a_secret_'))],
    ['a long key-like word', secrets(run('a1B2'))],
    ['one flag of many segments', secrets(` --${run('a-')}x 1234abcd`)],
    ['many flags of many segments', secrets(run(' --a-b-c-d'))],
    ['repeated credential flags', secrets(run(' --token'))],
    ['repeated credential flags with spaces', secrets(run(' --token  '))],
    ['repeated array separators', secrets(run('"--token", '))],
    ['dashes', secrets(run('-'))],
    ['MCP arguments of one long flag', mcpArgs([`--${run('a-')}token`, 'Zq81mmPLxk2a'])],
    ['MCP arguments of many credential flags', mcpArgs(Array(100_000).fill('--token'))],
    [
      'MCP arguments of many credentials',
      mcpArgs(Array.from({ length: 50_000 }, (_, i) => (i % 2 ? `Zq81mm${i}` : '--api-key'))),
    ],
    // Closing brackets, paths, and masking across a file (review of #153).
    ['a value followed by closing brackets', secrets(`token=a1${run(')')}`)],
    ['a value of closing brackets then a letter', secrets(`token=a1${run(')')}x`)],
    ['repeated bracketed assignments', secrets(run('(token=a1b2c3d4) '))],
    ['a value of slashes ending in an extension', secrets(`token=a1${run('/')}.md`)],
    ['a value of dots', secrets(`token=a1${run('.')}`)],
    ['a value of dotted segments', secrets(`token=a1${run('.ab')}`)],
    ['repeated named non-credential tokens', secrets(run('next_page_token=a1b2c3d4 '))],
    [
      'evidence for every line of a file of distinct credentials',
      () => {
        const content = Array.from(
          { length: 20_000 },
          (_, i) =>
            `token=Zq81mm${i.toString(36).padStart(6, '0')} and Zq81mm${(i + 1).toString(36).padStart(6, '0')}`,
        ).join('\n')
        for (let line = 1; line <= 20_000; line++) getLineEvidence(content, line)
      },
    ],
    [
      'MCP arguments of many escaped credentials',
      () =>
        checkAgentConfig(
          '.mcp.json',
          `{"mcpServers": {"s": {"command": "npx", "args": [${Array.from(
            { length: 20_000 },
            (_, i) => `"--api-key", "Zq\\u0038${i.toString(36).padStart(8, '0')}"`,
          ).join(', ')}]}}}`,
        ),
    ],
  ])('%s', (_name, check) => {
    const started = performance.now()
    check()
    expect(performance.now() - started).toBeLessThan(5_000)
  })
})
