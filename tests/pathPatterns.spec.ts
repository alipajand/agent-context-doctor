import { describe, it, expect } from 'vitest'
import { createPathMatcher, expandBraces } from '../src/audit/pathPatterns.js'

const matches = (pattern: string, target: string) => createPathMatcher([pattern])(target)

describe('createPathMatcher', () => {
  it.each([
    ['.squad/log/**', '.squad/log', true],
    ['.squad/log/**', '.squad/log/a/b.md', true],
    ['.squad/log/**', '.squad/logs/a.md', false],
    ['.squad/log/**', 'packages/a/.squad/log/a.md', false],
    ['./out/', 'out', true],
    ['/out', 'out', true],
    ['out', 'out/a.json', false],
    ['log', 'a/log', false],
    ['**/log', 'a/.b/log', true],
    ['*.json', '.cache.json', true],
    ['bench/*.json', 'bench/a/b.json', false],
    ['bench/run-?.json', 'bench/run-1.json', true],
    ['bench/[ab].json', 'bench/c.json', false],
    ['{out,tmp/{a,b}}/**', 'tmp/b/x.md', true],
    ['{out,tmp/{a,b}}/**', 'tmp/c/x.md', false],
    ['\\{a,b}.md', 'a.md', false],
    ['\\{a,b}.md', '{a,b}.md', true],
    ['docs/{[a,b],c}.md', 'docs/a.md', true],
    ['docs/{[a,b],c}.md', 'docs/c.md', true],
    ['docs/{[a,b],c}.md', 'docs/d.md', false],
    ['docs/{[!a,],c}.md', 'docs/b.md', true],
    ['docs/{[!a,],c}.md', 'docs/a.md', false],
    ['{[]},],x}.md', '}.md', true],
    ['{[a,b}.md', '[a.md', true],
    ['{[a,b}.md', 'b.md', true],
    ['', 'a', false],
    ['**', '', false],
  ])('%s against %s: %s', (pattern, target, expected) => {
    expect(matches(pattern, target)).toBe(expected)
  })

  it('reads "!" in a class as a negation and matches a file or a directory', () => {
    expect(matches('out/[!a].json', 'out/b.json')).toBe(true)
    expect(matches('out/[!a].json', 'out/a.json')).toBe(false)
    expect(matches('!out/**', 'out/a.json')).toBe(false)
  })

  it('matches nothing more once its budget is spent', () => {
    const target = `${'a'.repeat(250)}/`.repeat(8) + 'b'
    const patterns = [...Array.from({ length: 1_000 }, () => '**/*a*a*a*a*c'), 'docs/**']
    const test = createPathMatcher(patterns)
    expect(test('docs/a.md')).toBe(true)
    for (let i = 0; i < 50; i++) test(`${target}${i}`)
    expect(test('docs/b.md')).toBe(false)
  })

  it('stays fast on hostile patterns and paths', () => {
    const path = `${'a'.repeat(250)}/`.repeat(2) + 'b'
    const start = Date.now()
    matches(`${'*a'.repeat(200_000)}c`, path)
    matches('**/a*/'.repeat(100_000), 'a/'.repeat(256))
    matches('**/'.repeat(300_000), 'a/'.repeat(256))
    matches('{a,b}'.repeat(9) + 'x'.repeat(500_000), path)
    matches('{a}'.repeat(300_000), path)
    expect(Date.now() - start).toBeLessThan(5_000)
  })

  it.each([
    ['many alternatives', Array.from({ length: 20_000 }, () => '{a,b}'.repeat(9))],
    ['many empty alternatives', Array.from({ length: 1_000 }, () => `{${','.repeat(250)}}`)],
    ['many empty patterns', Array.from({ length: 340_000 }, () => '')],
    ['many patterns without a name', Array.from({ length: 340_000 }, () => '/')],
    ['many wildcards', Array.from({ length: 1_000 }, () => '**/*a*a*b')],
    ['many open brackets', Array.from({ length: 200 }, () => '['.repeat(256))],
    ['many bracket classes', Array.from({ length: 200 }, () => '{[},],a}'.repeat(9))],
    ['a long literal', ['x'.repeat(1_000_000)]],
    ['a long literal after groups', ['{a,b}'.repeat(9) + 'x'.repeat(1_000_000)]],
  ])('stays fast on %s against many paths', (_name, patterns) => {
    const start = Date.now()
    const test = createPathMatcher(patterns)
    for (let i = 0; i < 2_000; i++) test(`docs/x${i}.md`)
    expect(Date.now() - start).toBeLessThan(5_000)
  })
})

describe('expandBraces', () => {
  it('expands comma groups and keeps the rest literal', () => {
    expect([...expandBraces('a{b,c{d,e}}f')]).toEqual(['abf', 'acdf', 'acef'])
    expect([...expandBraces('{a}{1..3}{b')]).toEqual(['{a}{1..3}{b'])
    expect([...expandBraces('{a{b,c}')]).toEqual(['{ab', '{ac'])
  })

  it('reads braces and commas in a bracket class as its members', () => {
    expect([...expandBraces('{[a,b],c}')]).toEqual(['[a,b]', 'c'])
    expect([...expandBraces('{[!}],[]},],\\[a}')]).toEqual(['[!}]', '[]},]', '\\[a'])
    expect([...expandBraces('[{a,b}]')]).toEqual(['[{a,b}]'])
    expect([...expandBraces('{[a,b}')]).toEqual(['[a', 'b'])
    expect([...expandBraces('{[a/b],c}')]).toEqual(['[a/b]', 'c'])
  })
})
