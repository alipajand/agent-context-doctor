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

describe('checkPlaceholderContent words that are not placeholders (#103)', () => {
  it.each([
    ['a Rust macro', 'Return an error instead of `todo!()` or `unimplemented!()`.'],
    ['a Go context', 'Pass ctx, never context.TODO() in handlers.'],
    ['a tool name', 'tools:\n  - search\n  - todo'],
    ['a todo list', '# 3. Create todo list showing all 8 steps'],
    ['an example test name', '#### 1.1 Add Valid Todo'],
    ['a pytest marker', 'Markers: `high_memory`, `polars`, `todo`, `smoke`.'],
    ['a marker in code', 'Mark unknowns `[TODO: verify]` and keep going.'],
    [
      'a rule against markers',
      '- No internal refs (JIRA IDs, hosts, secrets, TODO/FIXME) in docs.',
    ],
    ['markers named in code', '- Use forward-looking language (`TODO`, `FIXME`) in comments.'],
    ['a marker as a noun', '- **features** is a TODO for code never written.'],
    ['a marker in a list of nouns', 'The comment links a ticket, TODO, or ADR.'],
    ['an example in a fenced block', '```rust\n// TODO(v1.5): Remove after the window.\n```'],
    ['an example comment to insert', '```mdx\n{/* TODO: Generate image */}\n```'],
  ])('does not flag %s', (_name, content) => {
    expect(checkPlaceholderContent('AGENTS.md', content)).toEqual([])
  })

  it.each([
    'TODO: describe the release process.',
    '## Testing\n\nTODO',
    '- TODO',
    'Deployment steps (TODO)',
    'todo: write this section',
    'Owner: TBD',
  ])('still flags a placeholder: %s', (content) => {
    expect(checkPlaceholderContent('AGENTS.md', content).length).toBe(1)
  })
})

describe('checkPlaceholderContent negation scope (#106)', () => {
  it('flags a marker after a comma that starts a new clause', () => {
    const issues = checkPlaceholderContent(
      'AGENTS.md',
      'Do not add dependencies, TODO: document setup',
    )
    expect(issues.map((i) => i.line)).toEqual([1])
  })

  it.each([
    'Never leave TODO comments.',
    'Do not leave TODO, TBD, or FIXME markers in merged code.',
    'Do not commit TODO or TBD sections.',
  ])('still does not flag a forbidden list of markers: %s', (line) => {
    expect(checkPlaceholderContent('AGENTS.md', line)).toEqual([])
  })

  it('handles a hostile line of code spans and markers in linear time', () => {
    const start = Date.now()
    checkPlaceholderContent('AGENTS.md', '`a` TODO '.repeat(100_000))
    expect(Date.now() - start).toBeLessThan(5_000)
  })
})

describe('checkPlaceholderContent fences (#109 review)', () => {
  const lines = (content: string) =>
    checkPlaceholderContent('AGENTS.md', content).map((i) => i.line)

  it.each([
    ['a shorter fence inside a longer one', '````text\n```\n````\nTODO: write deployment steps.'],
    ['a fence of the other character', '```text\n~~~\n```\nTODO: write deployment steps.'],
    [
      'a marker with text after it',
      '~~~markdown\n~~~not-a-close\n~~~\nTODO: write deployment steps.',
    ],
  ])('reports a TODO after %s', (_name, content) => {
    expect(lines(content)).toContain(4)
  })

  it('does not report a TODO inside a fence that a longer marker closes', () => {
    expect(lines('```sh\n# TODO: example\n````\n')).toEqual([])
  })
})

describe('checkPlaceholderContent with CRLF line endings (#114)', () => {
  it('reads prose after a closing fence on a CRLF line as prose', () => {
    const content = ['```ts', '// TODO: example', '```', 'TODO: write this section', ''].join(
      '\r\n',
    )
    expect(checkPlaceholderContent('AGENTS.md', content).map((i) => i.line)).toEqual([4])
  })
})

describe('checkPlaceholderContent marker names joined by a conjunction (#103)', () => {
  const lines = (content: string) =>
    checkPlaceholderContent('AGENTS.md', content).map((i) => i.line)

  it.each([
    'Use TODO or FIXME markers for follow-ups.',
    'Leave TBD or TODO notes only in drafts.',
    'Search for TODO and FIXME comments before you finish.',
  ])('does not report a sentence about markers: %s', (line) => {
    expect(lines(line)).toEqual([])
  })

  it.each([
    'TODO: write the deploy steps or ask the team.',
    'TODO or later: decide the release process.',
    'Deploy: TODO and then document it.',
    'Release process: TBD and owners TODO.',
    'Deploy steps: TODO or TBD',
    'Owner: TBD or TODO',
    'TODO and FIXME: write this section.',
    'Mark follow-ups with FIXME or TODO.',
  ])('still reports a placeholder next to a conjunction: %s', (line) => {
    expect(lines(line)).toContain(1)
  })
})
