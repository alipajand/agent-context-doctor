import type { ContextIssue } from '../../types.js'
import { getLineEvidence } from '../evidence.js'
import { CLAUSE_BREAK, afterNegationBefore, isProhibitedAfter } from '../negation.js'

export type FileReference = {
  target: string
  line: number
  /** A file name with no directory (`RELEASING.md`), taken from inline code. */
  bare?: boolean
}

const PATH_EXTENSIONS =
  /\.(?:md|mdc|mdx|txt|ts|tsx|js|jsx|mjs|cjs|json|jsonc|ya?ml|toml|py|go|rs|rb|java|kt|swift|sh|sql|css|scss|html|vue|svelte|prisma|graphql|proto)$/i

// Obvious placeholders and generated or dependency paths.
const IGNORED =
  /path\/to\/|your[-_]|<|>|\{|\}|\*|\?|\$|xxx|(?:^|\/)(?:foo|bar|baz)\.|^(?:node_modules|dist|build|coverage)\//i

const MAX_REFERENCES_PER_FILE = 200

// Longer targets are never real paths; rejecting them first also keeps the
// trailing-punctuation strip below linear on hostile input.
const MAX_TARGET_LENGTH = 512

// A bare name in inline code is a file only with a documentation or config
// extension (`RELEASING.md`, `pyproject.toml`); `index.ts` or `config.get`
// could be anything.
const BARE_FILE = /^\.?[A-Za-z0-9][\w.-]*\.(?:md|mdx|json|jsonc|ya?ml|toml|sh)$/i

// A sentence saying paths are ignored or excluded ("`.gitignore` excludes
// `.idea/`", "`out/` is ignored by git") describes what a checkout leaves
// out, not files to read. "Ignored" alone is often an unrelated verb ("the
// menu ignored `hidden`"), so it only counts in the passive or with "by".
const DESCRIBES_EXCLUDED =
  /\.gitignore\b|\bgit-?ignored\b|\b(?:is|are|be|being|stays?|remains?|kept)\s+(?:\w+\s+)?ignored\b|\bignored\s+by\b|\bexclude[sd]?\b|\bexcluding\b|\buntracked\b|\bnot\s+(?:checked\s+in|committed|tracked)\b/i

// Sentence boundaries within a line; a period inside `docs/a.md` is not one.
const SENTENCE_BREAK = /(?<=[.!?])\s+/

// A few words after a path, then a verdict that it is gone: "`docs/a.html`
// is gone", "The `setup.sh` script was deleted". A subordinate clause in
// between ("before the old flow was removed") is about something else, and a
// negation there ("never was removed") denies the removal. Words
// and the blanks between them cannot overlap, and only a bounded window is read.
const REMOVED_AFTER =
  /^[`'"*]*(?:\s+(?!(?:before|after|when|while|until|once|if|unless|because|since|where|that|which|and|or|not|never|no|nor|hardly)\b)[\w-]+){0,4}?\s+(?:(?:is|are|was|were|has\s+been|have\s+been)\s+(?:now\s+)?(?:gone|removed|deleted)|no\s+longer\s+exists?)\b/i
const REMOVED_WINDOW = 120

// Forbidding a path only means it should be absent when the verb is about
// bringing it into the repository: "Do not add `package-lock.json`", "Never
// commit `.env.local`". "Never edit `src/a.ts`" assumes the file exists, so a
// missing one is still a stale reference.
const CREATION_VERB =
  /\b(?:add(?:s|ing)?|creat(?:e|es|ing)|commit(?:s|ting)?|check(?:s|ing)?\s+in|introduc(?:e|es|ing)|generat(?:e|es|ing)|us(?:e|es|ing)|install(?:s|ing)?)\b/i
const CREATION_WINDOW = 120

// "Don't forget to add `x`" is a reminder to do it, not a prohibition.
const REMINDER = /\b(?:forget|remember)\s+to\b/i

// After a comma, only more items of a forbidden list stay in the negation's
// scope: "Do not add `a`, `b`, or `c`". Anything else starts a new clause, as
// in "Do not add dependencies, use `src/a.ts` instead".
const LIST_CONTINUATION = /^\s*(?:(?:and|or|nor)\s+|`x`\s*)*$/i

function forbidsCreating(sentence: string, start: number, end: number): boolean {
  const scope = afterNegationBefore(sentence, start, CREATION_WINDOW)
  if (scope === null) {
    const before = sentence.slice(Math.max(0, start - CREATION_WINDOW), start)
    const clause =
      before
        .replace(/`[^`]*`/g, '`x`')
        .split(CLAUSE_BREAK)
        .pop() ?? ''
    return CREATION_VERB.test(clause) && isProhibitedAfter(sentence, end)
  }
  const [first, ...rest] = scope.split(',')
  if (!rest.every((part) => LIST_CONTINUATION.test(part))) return false
  return !REMINDER.test(first) && CREATION_VERB.test(first)
}

function saysRemoved(sentence: string, end: number): boolean {
  const clause = sentence.slice(end, end + REMOVED_WINDOW).split(CLAUSE_BREAK)[0] ?? ''
  return REMOVED_AFTER.test(clause)
}

function normalizeTarget(raw: string): string | null {
  if (raw.length > MAX_TARGET_LENGTH) return null
  // Cursor rules link files as `mdc:docs/guide.md`.
  const withoutFragment = raw.replace(/^mdc:/i, '').replace(/[#?].*$/, '')
  let end = withoutFragment.length
  while (end > 0 && '.,;:)'.includes(withoutFragment[end - 1])) end--
  const target = withoutFragment.slice(0, end)
  if (!target || target.includes('://') || /^(?:mailto:|#|\/|~|-)/.test(target)) return null
  if (IGNORED.test(target)) return null
  return target
}

// Inline code counts as a path only when it clearly is one: it has a
// directory component and a known extension, a ./ prefix, or a trailing slash.
// Bare names such as `index.ts` could live anywhere, `../x.js` is usually an
// import specifier, and `owner/repo` or package names have no extension.
function looksLikePath(token: string): boolean {
  if (!token.includes('/') || token.startsWith('../') || token.startsWith('@')) return false
  return PATH_EXTENSIONS.test(token) || token.startsWith('./') || token.endsWith('/')
}

/**
 * Paths the text points at: Markdown link targets, inline-code paths, and
 * Claude-style `@path` imports. Fenced code blocks are skipped because they
 * usually hold example commands and output, not references, and so is inline
 * code in sentences that describe paths as ignored or excluded.
 */
export function extractFileReferences(content: string): FileReference[] {
  const refs: FileReference[] = []
  const seen = new Set<string>()
  let inFence = false

  const add = (raw: string, line: number, bare = false) => {
    if (refs.length >= MAX_REFERENCES_PER_FILE) return
    const target = normalizeTarget(raw)
    if (!target) return
    const key = `${line}:${target}`
    if (seen.has(key)) return
    seen.add(key)
    refs.push(bare ? { target, line, bare } : { target, line })
  }

  content.split('\n').forEach((text, idx) => {
    if (/^\s*(```|~~~)/.test(text)) {
      inFence = !inFence
      return
    }
    if (inFence) return
    const line = idx + 1

    // Link text, target, and title are bounded so a line of unclosed
    // brackets, parentheses, or quotes cannot make each match attempt scan
    // the rest of the line.
    for (const m of text.matchAll(
      /\[[^[\]]{0,500}\]\(\s*([^)\s]{1,512})(?:\s+"[^"]{0,500}")?\s*\)/g,
    )) {
      add(m[1], line)
    }
    for (const sentence of text.split(SENTENCE_BREAK)) {
      if (DESCRIBES_EXCLUDED.test(sentence)) continue
      for (const m of sentence.matchAll(/`([^`\s]+)`/g)) {
        const isPath = looksLikePath(m[1])
        if (!isPath && !BARE_FILE.test(m[1])) continue
        // A path the clause forbids creating or says was removed ("Do not add
        // `package-lock.json`", "`docs/old.html` is gone") is expected to be absent.
        const end = m.index + m[0].length
        if (forbidsCreating(sentence, m.index, end) || saysRemoved(sentence, end)) continue
        add(m[1], line, !isPath)
      }
    }
    for (const m of text.matchAll(/(?:^|\s)@([\w./-]+\.\w+)/g)) add(m[1], line)
  })

  return refs
}

export function checkBrokenReferences(
  filePath: string,
  content: string,
  missingTargets: ReadonlySet<string>,
): ContextIssue[] {
  return extractFileReferences(content)
    .filter((ref) => missingTargets.has(ref.target))
    .map((ref) => ({
      id: `broken-references-${filePath}-${ref.line}-${ref.target}`,
      severity: 'medium' as const,
      category: 'broken-references',
      file: filePath,
      line: ref.line,
      evidence: getLineEvidence(content, ref.line),
      message: `Instruction references a file that does not exist: "${ref.target}"`,
      recommendation:
        'Update or remove the reference. Agents follow stale paths and waste time looking for files that moved or were deleted.',
    }))
}
