import { maskLiterals, matchSegments, tokenize, type Budget, type Segment } from './gitignore.js'

// `rules.allowedMissingPaths` comes from the audited repository's `.acdrc`,
// and the paths it is matched against from its instruction files, so both are
// untrusted. Patterns use the bounded wildcard matcher of `gitignore.ts` and
// are never compiled to regular expressions. They are expanded and split once,
// up to a number of characters read, and every pattern tried against a path is
// charged to a step budget. Past either limit nothing more matches, so a
// reference is reported rather than silently accepted.
const MAX_EXPANDED_CHARS = 500_000
const MAX_MATCH_STEPS = 10_000_000

/**
 * The patterns that `{a,b}` groups stand for, nested ones included. A group
 * without a comma, or without a closing brace, is literal text, and so are
 * braces and commas in a bracket class (`{[a,b],c}` is `[a,b]` and `c`). The
 * caller bounds nesting and combinations with `unsafeAllowedPathsReason`.
 */
export function* expandBraces(
  pattern: string,
  masked = maskLiterals(pattern),
  from = 0,
): Generator<string> {
  for (let start = from; start < pattern.length; start++) {
    if (masked[start] !== '{') continue
    const cuts = [start]
    let depth = 0
    let end = -1
    for (let i = start; i < pattern.length; i++) {
      const ch = masked[i]
      if (ch === '{') depth++
      else if (ch === ',' && depth === 1) cuts.push(i)
      else if (ch === '}' && --depth === 0) {
        end = i
        break
      }
    }
    if (end < 0 || cuts.length === 1) continue
    cuts.push(end)
    for (let k = 1; k < cuts.length; k++) {
      const pick = (text: string): string =>
        text.slice(0, start) + text.slice(cuts[k - 1] + 1, cuts[k]) + text.slice(end + 1)
      yield* expandBraces(pick(pattern), pick(masked), start)
    }
    return
  }
  yield pattern
}

function toSegments(pattern: string): Segment[] {
  const segments: Segment[] = []
  for (const part of pattern.replace(/^\.?\//, '').split('/')) {
    if (part === '') continue
    if (part !== '**') segments.push(tokenize(part))
    else if (segments[segments.length - 1] !== 'globstar') segments.push('globstar')
  }
  return segments
}

/** Every pattern as path segments, one entry per brace alternative. */
function splitPatterns(patterns: readonly string[]): Segment[][] {
  const split: Segment[][] = []
  let left = MAX_EXPANDED_CHARS
  for (const pattern of patterns) {
    for (const expanded of expandBraces(pattern)) {
      // An alternative can be shorter than the pattern it is cut from.
      left -= pattern.length + 1
      if (left < 0) return split
      const segments = toSegments(expanded)
      if (segments.length > 0) split.push(segments)
    }
  }
  return split
}

/**
 * A test for whether a repo-relative, `/`-separated path matches one of the
 * glob `patterns`. A pattern names a path from the repository root and has to
 * match all of it; `dir/**` matches `dir` itself and everything below it.
 */
export function createPathMatcher(patterns: readonly string[]): (relPath: string) => boolean {
  const budget: Budget = { left: MAX_MATCH_STEPS }
  const cache = new Map<string, boolean>()
  let split: Segment[][] | undefined
  const matches = (relPath: string): boolean => {
    if (budget.left < 0) return false
    const parts = relPath.split('/').filter((part) => part !== '')
    if (parts.length === 0) return false
    split ??= splitPatterns(patterns)
    for (const segments of split) {
      if (--budget.left < 0) return false
      if (matchSegments(segments, parts, budget)) return true
    }
    return false
  }
  return (relPath) => {
    let result = cache.get(relPath)
    if (result === undefined) {
      result = matches(relPath)
      cache.set(relPath, result)
    }
    return result
  }
}
