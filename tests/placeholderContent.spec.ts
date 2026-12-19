import { describe, it, expect } from 'vitest'
import { checkPlaceholderContent } from '../src/audit/checks/placeholderContent.js'

describe('checkPlaceholderContent', () => {
  it('flags TODO', () => {
    const issues = checkPlaceholderContent('AGENTS.md', '# Agents\nTODO: fill this in')
    expect(issues.length).toBeGreaterThan(0)
    expect(issues[0].severity).toBe('medium')
    expect(issues[0].category).toBe('placeholder-content')
  })

  it('flags TBD', () => {
    const issues = checkPlaceholderContent('AGENTS.md', 'Status: TBD')
    expect(issues.length).toBeGreaterThan(0)
  })

  it('flags lorem ipsum', () => {
    const issues = checkPlaceholderContent('AGENTS.md', 'Lorem ipsum dolor sit amet')
    expect(issues.length).toBeGreaterThan(0)
  })

  it('flags <!-- describe', () => {
    const issues = checkPlaceholderContent('AGENTS.md', '<!-- describe your project -->')
    expect(issues.length).toBeGreaterThan(0)
  })

  it('flags list paths to read before editing', () => {
    const issues = checkPlaceholderContent('AGENTS.md', 'list paths to read before editing')
    expect(issues.length).toBeGreaterThan(0)
  })

  it('does not flag clean content', () => {
    const clean = `# AGENTS\n\nThis is a real project.\n\nRun \`pnpm test\` to test.`
    const issues = checkPlaceholderContent('AGENTS.md', clean)
    expect(issues).toHaveLength(0)
  })

  it('flags blank In scope: line', () => {
    const issues = checkPlaceholderContent('AGENTS.md', 'In scope:\nOut of scope:')
    expect(issues.some((i) => i.message.includes('In scope:'))).toBe(true)
  })

  it('does not flag In scope: with real content', () => {
    const issues = checkPlaceholderContent(
      'AGENTS.md',
      'In scope: feature A, feature B, all TypeScript changes',
    )
    expect(issues.filter((i) => i.message.includes('In scope:'))).toHaveLength(0)
  })

  it('includes line number in issue', () => {
    const issues = checkPlaceholderContent('AGENTS.md', 'line 1\nTODO: something\nline 3')
    expect(issues[0].line).toBe(2)
  })

  it('flags blank Out of scope: line', () => {
    const issues = checkPlaceholderContent(
      'AGENTS.md',
      'In scope: real project work\nOut of scope:\n',
    )
    expect(issues.some((i) => i.message.includes('Out of scope:'))).toBe(true)
  })

  it('flags <!-- list marker', () => {
    const issues = checkPlaceholderContent('AGENTS.md', '<!-- list your key files -->')
    expect(issues.length).toBeGreaterThan(0)
  })

  it('flags <!-- what problem marker', () => {
    const issues = checkPlaceholderContent('AGENTS.md', '<!-- what problem does this solve -->')
    expect(issues.length).toBeGreaterThan(0)
  })

  it('includes evidence on detected placeholder issues', () => {
    const issues = checkPlaceholderContent('AGENTS.md', 'TODO: replace this')
    expect(issues[0].evidence).toContain('TODO')
  })

  it('flags scope sections with only a dash placeholder', () => {
    const issues = checkPlaceholderContent('AGENTS.md', 'In scope: -')
    expect(issues.some((i) => i.message.includes('In scope:'))).toBe(true)
  })
})

describe('checkPlaceholderContent prohibitions', () => {
  it.each([
    '- Do not leave TODO comments or placeholder buttons.',
    'Never commit TBD sections.',
    'TODO comments are not allowed in merged code.',
  ])('does not flag a marker the instruction forbids: %s', (line) => {
    expect(checkPlaceholderContent('AGENTS.md', line)).toEqual([])
  })

  it.each(['No project description yet (TODO)', 'Not decided: TBD', 'Never mind, TODO later'])(
    'still flags a marker after a negation that does not forbid it: %s',
    (line) => {
      expect(checkPlaceholderContent('AGENTS.md', line).map((i) => i.line)).toEqual([1])
    },
  )

  it('still flags a marker after the negated clause ends', () => {
    const issues = checkPlaceholderContent('AGENTS.md', 'Do not leave TODO comments; TODO: fill in')
    expect(issues.map((i) => i.line)).toEqual([1])
  })

  it('handles a hostile line of negated markers in linear time', () => {
    const start = Date.now()
    checkPlaceholderContent('AGENTS.md', `never ${'TODO '.repeat(100_000)}`)
    expect(Date.now() - start).toBeLessThan(5_000)
  })
})
