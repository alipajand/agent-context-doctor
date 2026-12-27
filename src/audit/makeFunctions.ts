// The functions of GNU make whose result depends on nothing but their
// arguments. They get text without variable references and are not run by make.

export type TextFunction = {
  /** How many arguments it takes; a further comma is part of the last one. */
  arguments: number
  /** Whether every version of make takes a line break in an argument for the same. */
  takesLines?: true
  /** Whether a part that is not known only spoils the words it is in. */
  takesUnknown?: true
  /** Null when the result is too long or the arguments need escapes, which are not read. */
  apply: (args: readonly string[], limit: Work) => string | null
}

/** How long a result may be, and how many more comparisons are made for a Makefile. */
export type Work = { length: number; left: number }

function words(text: string): string[] {
  return text.split(/[ \t]+/).filter((word) => word !== '')
}

function joined(results: Iterable<string>, { length }: Work): string | null {
  let out = ''
  let separator = ''
  for (const word of results) {
    out += separator + word
    separator = ' '
    if (out.length > length) return null
  }
  return out
}

function* each(text: string, change: (word: string) => string): Generator<string> {
  for (const word of words(text)) yield change(word)
}

/** Replaces every `from`; an empty one stands for the end of the text. */
function substitute(from: string, to: string, text: string, { length }: Work): string | null {
  if (from === '') return text.length + to.length > length ? null : text + to
  let out = ''
  let start = 0
  for (let at = text.indexOf(from); at !== -1; at = text.indexOf(from, start)) {
    out += text.slice(start, at) + to
    if (out.length > length) return null
    start = at + from.length
  }
  out += text.slice(start)
  return out.length > length ? null : out
}

/**
 * Gives the stem of a word in `pattern`, which has a `%`, or null when it does
 * not match. The stem may be empty here, unlike in a pattern rule.
 */
function stemMatcher(pattern: string): (word: string) => string | null {
  const at = pattern.indexOf('%')
  const prefix = pattern.slice(0, at)
  const suffix = pattern.slice(at + 1)
  return (word) => {
    if (word.length < prefix.length + suffix.length) return null
    if (!word.startsWith(prefix) || !word.endsWith(suffix)) return null
    return word.slice(prefix.length, word.length - suffix.length)
  }
}

/** Replaces whole words that are `from`, and keeps the blanks between words as they are. */
function replaceWord(from: string, to: string, text: string, { length }: Work): string | null {
  let out = ''
  let start = 0
  for (const match of text.matchAll(/[^ \t]+/g)) {
    out += text.slice(start, match.index) + (match[0] === from ? to : match[0])
    if (out.length > length) return null
    start = match.index + match[0].length
  }
  return out + text.slice(start)
}

/** `$(patsubst pattern,replacement,text)`, and what `$(NAME:.c=.o)` does with `%` in front. */
export function replacePattern(
  pattern: string,
  replacement: string,
  text: string,
  work: Work,
): string | null {
  if (pattern.includes('\\') || replacement.includes('\\')) return null
  if (!pattern.includes('%')) {
    // Make matches such a pattern in ways of its own when it is not one word.
    if (pattern === '' || /[ \t]/.test(pattern)) return null
    return replaceWord(pattern, replacement, text, work)
  }
  const stemOf = stemMatcher(pattern)
  const at = replacement.indexOf('%')
  const [before, after] = [replacement.slice(0, at), replacement.slice(at + 1)]
  const change = (word: string): string => {
    const stem = stemOf(word)
    if (stem === null) return word
    return at === -1 ? replacement : before + stem + after
  }
  const changed = [...each(text, change)]
  // Make leaves out the blank after a word it removes, but not when the
  // replacement has a `%`: `z$(patsubst a%,%,a b)` is `z b`.
  return joined(at === -1 ? changed.filter((word) => word !== '') : changed, work)
}

function filtered(patterns: string, text: string, keep: boolean, work: Work): string | null {
  if (patterns.includes('\\')) return null
  const exact = new Set(words(patterns))
  const wild = [...exact].filter((pattern) => pattern.includes('%'))
  for (const pattern of wild) exact.delete(pattern)
  const candidates = words(text)
  work.left -= wild.length * candidates.length
  if (work.left < 0) return null
  const matchers = wild.map(stemMatcher)
  const matches = (word: string): boolean =>
    exact.has(word) || matchers.some((stemOf) => stemOf(word) !== null)
  return joined(
    candidates.filter((word) => matches(word) === keep),
    work,
  )
}

function withoutExtension(word: string): string {
  const dot = word.lastIndexOf('.')
  return dot > word.lastIndexOf('/') ? word.slice(0, dot) : word
}

const TEXT_FUNCTIONS = new Map<string, TextFunction>([
  [
    'addprefix',
    {
      arguments: 2,
      apply: ([prefix, list], w) =>
        joined(
          each(list, (x) => prefix + x),
          w,
        ),
    },
  ],
  [
    'addsuffix',
    {
      arguments: 2,
      apply: ([suffix, list], w) =>
        joined(
          each(list, (x) => x + suffix),
          w,
        ),
    },
  ],
  [
    'subst',
    {
      arguments: 3,
      takesLines: true,
      apply: ([from, to, text], w) => substitute(from, to, text, w),
    },
  ],
  ['patsubst', { arguments: 3, apply: ([from, to, text], w) => replacePattern(from, to, text, w) }],
  [
    'strip',
    {
      arguments: 1,
      takesLines: true,
      takesUnknown: true,
      apply: ([text], w) => joined(words(text.replace(/\n/g, ' ')), w),
    },
  ],
  ['sort', { arguments: 1, apply: ([list], w) => joined([...new Set(words(list))].sort(), w) }],
  ['filter', { arguments: 2, apply: ([patterns, text], w) => filtered(patterns, text, true, w) }],
  [
    'filter-out',
    { arguments: 2, apply: ([patterns, text], w) => filtered(patterns, text, false, w) },
  ],
  ['basename', { arguments: 1, apply: ([names], w) => joined(each(names, withoutExtension), w) }],
  [
    'notdir',
    {
      arguments: 1,
      apply: ([names], w) =>
        joined(
          each(names, (x) => x.slice(x.lastIndexOf('/') + 1)),
          w,
        ),
    },
  ],
  [
    'dir',
    {
      arguments: 1,
      apply: ([names], w) =>
        joined(
          each(names, (x) => x.slice(0, x.lastIndexOf('/') + 1) || './'),
          w,
        ),
    },
  ],
])

export function textFunction(name: string): TextFunction | undefined {
  return TEXT_FUNCTIONS.get(name)
}
