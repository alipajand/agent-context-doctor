import type { ContextIssue } from '../../types.js'
import { getLineEvidence } from '../evidence.js'
import { CLAUSE_BREAK, afterNegationBefore, isProhibitedAfter } from '../negation.js'
import { createCodeSpanTest } from '../lineContext.js'

export type FileReference = {
  target: string
  line: number
  /** A file name with no directory (`RELEASING.md`), taken from inline code. */
  bare?: boolean
  /**
   * The sentence talks about imports or modules, so the target may be a
   * module specifier (`next/navigation.js`) rather than a repository path.
   */
  moduleLike?: boolean
  /**
   * References offered as alternatives to one another ("`a.yml` or
   * `b.yml`", a list of candidates tried in order) share a number. A
   * missing one is only stale when none of them exists.
   */
  alternatives?: number
}

const PATH_EXTENSIONS =
  /\.(?:md|mdc|mdx|txt|ts|tsx|js|jsx|mjs|cjs|json|jsonc|ya?ml|toml|py|go|rs|rb|java|kt|swift|sh|sql|css|scss|html|vue|svelte|prisma|graphql|proto)$/i

// Obvious placeholders and generated or dependency paths.
const IGNORED =
  /path\/to\/|your[-_]|<|>|\{|\}|\*|\?|\$|xxx|(?:^|\/)(?:foo|bar|baz)\.|^(?:node_modules|dist|build|coverage)\//i

// Link targets that are placeholders in an example: `[Workflow](url)`, `![alt](path)`.
const PLACEHOLDER_LINK = /^(?:url|uri|link|path|href|target|file|filename)$/i

// Path segments that stand for a name rather than being one: naming templates
// (`NNNN-title.md`), illustrative names (`my-post/`, `05-10-my-post/`,
// `ComponentName/`, `./Component.vue`, `foo/`), and variables (`DEPLOY_ROOT/`).
// The line-terminator check runs once up front, so `.*` is not tried at every
// split of a long run of `N` before a carriage return.
export const TEMPLATE_SEGMENT =
  /^(?:(?=.*$).*?(?:NNN|XXX|YYYY)|(?:[\w.-]*?[-_])??my[-_].+$|(?:foo|bar|baz)$|Component(?:Name)?(?:\.\w+)?$)/
// In an explicit link the author wrote a real target, so an upper-case name
// such as `CI_CD/` is a directory there, not a variable.
const VARIABLE_SEGMENT = /^[A-Z][A-Z0-9]*_[A-Z0-9_]*[A-Z0-9]$/

// A host name or an elision is part of a URL, and `//` is a build-target
// cell (`fbcode//`), not a path.
const NOT_A_PATH = /…|\/\/|^[\w-]+(?:\.[\w-]+)*\.(?:com|org|net|io|dev|app|ai|co)(?:\/|$)/i

const MAX_REFERENCES_PER_FILE = 200

// Longer targets are never real paths; rejecting them first also keeps the
// trailing-punctuation strip below linear on hostile input.
const MAX_TARGET_LENGTH = 512

// A bare name in inline code is a file only with a documentation or config
// extension (`RELEASING.md`, `pyproject.toml`); `index.ts` or `config.get`
// could be anything. Lower-case Markdown names (`plan.md`, `report.md`) and
// JSON names (`stats.json`) are almost always files a tool or agent writes,
// so only upper-case documents and well-known config files count.
const BARE_FILE = /^\.?[A-Za-z0-9][\w.-]*\.(?:md|mdx|json|jsonc|ya?ml|toml|sh)$/i
const BARE_DATA_FILE = /\.(?:mdx?|jsonc?)$/i
const BARE_DOCUMENT = /^[A-Z][A-Z0-9_-]*\.mdx?$/
const BARE_CONFIG_JSON =
  /^(?:package|composer|deno|turbo|nx|lerna|renovate|biome|vercel|angular|app|manifest|tsconfig(?:\.[\w-]+)?|jsconfig|\.[\w-]*rc|[\w.-]*config)\.jsonc?$/i

function isBareFile(token: string): boolean {
  if (!BARE_FILE.test(token)) return false
  if (!BARE_DATA_FILE.test(token)) return true
  return BARE_DOCUMENT.test(token) || BARE_CONFIG_JSON.test(token)
}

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

function forbidsCreating(sentence: string, masked: string, start: number, end: number): boolean {
  const scope = afterNegationBefore(sentence, start, CREATION_WINDOW)
  if (scope === null) {
    const clause = clauseBefore(masked, start, CREATION_WINDOW)
    return CREATION_VERB.test(clause) && isProhibitedAfter(sentence, end)
  }
  const [first, ...rest] = scope.split(',')
  if (!rest.every((part) => LIST_CONTINUATION.test(part))) return false
  return !REMINDER.test(first) && CREATION_VERB.test(first)
}

// The words just before a path say where code came from ("derived from
// `org/repo/cache.go`"), offer it as an illustration ("e.g. `aws.yml`",
// "a path like `docs/x.md`"), say it is absent ("There is no `scorecards/`
// directory", "NOT a `packaging/README.md`"), or name a fallback or a
// condition ("fall back to `.ai-team/team.md`", "if `x.json` exists").
const EXAMPLE_OR_ABSENT_BEFORE =
  /(?:\b(?:derived|copied|ported|adapted|forked|vendored|borrowed)\s+from|\be\.g\.|\bi\.e\.|\bfor\s+(?:example|instance)|\bexample:|\bsuch\s+as|\blike|\bno|\bnot|\bnever|\bwithout|\bfalls?\s+back\s+to|\bfallback(?:\s+to)?|\b(?:if|whether|unless)(?:\s+there\s+is)?)\s*[,:(]?\s*(?:an?\s+|the\s+|any\s+)?[*_]*$/i
const CUE_WINDOW = 40

// In the clause before a path, a verb that makes the file rather than
// pointing at it: "Write the evidence to `knowledge-consult.md`", "create a
// `next-candidate/` directory", "`release_scope.py` → `scope.json`".
// "Write-through" and "generated-code" are adjectives, not the verb.
const PRODUCES_BEFORE =
  /\b(?:creat(?:e|es|ed|ing)|writ(?:e|es|ing|ten)|generat(?:e|es|ed|ing)|produc(?:e|es|ed|ing)|sav(?:e|es|ed|ing)|emit(?:s|ted|ting)?|render(?:s|ed|ing)?|scaffold(?:s|ed|ing)?)\b(?!-)|→|->/i

// After a path: it is made at run time ("`report.md` re-renders on every
// command", "is generated"), exists only conditionally ("if `x` exists",
// "(if present)"), lives in another repository ("in `Org/cloud`"), or the
// name is a file type ("generated `.lock.yml` files").
const GENERATED_AFTER =
  /^[`'"*)]*\s*(?:is|are|will\s+be|gets?)\s+(?:re)?(?:generated|created|written|produced|rendered)\b/i
// A generated file the text says to commit is expected to exist.
const COMMITTED = /\bcommit(?:s|ted|ting)?\b|\bchecked\s+in\b/i
const AFTER_CUE =
  /^[`'"*)]*\s*(?:(?:re-?)?renders?\b|\(if\s+(?:it\s+)?(?:exists|present)\)|(?:in|from)\s+`[\w.-]+\/[\w.-]+`(?!\/)|files\b)/i
// "exists" only makes a path optional after a condition: "if `x` exists",
// not "Verify `x` exists".
const EXISTS_AFTER = /^[`'"*)]*\s*(?:exists?|is\s+present|is\s+missing)\b/i
const CONDITION_BEFORE =
  /\b(?:if|when|whether|unless|in\s+case)\s+(?:(?:a|an|the)\s+)?(?:file\s+)?[`'"*(]*$/i

// A sentence about another repository: "search the Next.js repo's `test/e2e/`".
// The name before "repo" is read from a bounded window so a long run of word
// characters cannot make the match quadratic.
const REPOSITORY_WORD = /\b(?:repo|repository)\b/gi
// Words between a qualifier and "repository" that say nothing about which
// one: "this Git repository", "the GitHub repo".
const GENERIC_BEFORE = /(?:\b(?:git|github|gitlab|code|source|project)\s+){1,3}$/i
const NAMED_BEFORE =
  /(?:^|[^\w.@-])(?!(?:this|our|the|same|your|current|main|local|its|their|each|every|a|an|that|which|whole|entire|monorepo)\b)[\w.@-]{1,60}(?:'s)?\s+$/i
const MAX_REPOSITORY_WORDS = 8

function mentionsOtherRepository(sentence: string): boolean {
  let seen = 0
  for (const m of sentence.matchAll(REPOSITORY_WORD)) {
    if (++seen > MAX_REPOSITORY_WORDS) break
    const before = sentence.slice(Math.max(0, m.index - 96), m.index).replace(GENERIC_BEFORE, '')
    if (NAMED_BEFORE.test(before.slice(-64))) return true
  }
  return false
}

// Words that make a path-like token a module specifier: `next/navigation.js`.
const MENTIONS_MODULES = /\b(?:imports?|imported|importing|specifiers?|modules?)\b/i

/**
 * `text` with the contents of each code span replaced by `x`s of the same
 * length, so a window cut from it never starts inside a span and pairs that
 * span's closing backtick with the next opening one.
 */
function maskCodeSpans(text: string): string {
  return text.replace(/`[^`]*`/g, (span) => `\`${'x'.repeat(span.length - 2)}\``)
}

/** The clause that ends at `index` of a masked sentence, from a bounded window. */
function clauseBefore(masked: string, index: number, window: number): string {
  return (
    masked
      .slice(Math.max(0, index - window), index)
      .split(CLAUSE_BREAK)
      .pop() ?? ''
  )
}

/** True when the clause makes a file rather than pointing at one: "Write the results to". */
function producesIn(clause: string, sentence: string): boolean {
  const produced = PRODUCES_BEFORE.exec(clause)
  if (!produced) return false
  // "Before writing code, read `x`": the path is read, not produced.
  if (READS.test(clause.slice(produced.index + produced[0].length))) return false
  return !COMMITTED.test(sentence)
}

function cueBefore(sentence: string, masked: string, start: number): boolean {
  const before = sentence.slice(Math.max(0, start - CUE_WINDOW), start)
  if (EXAMPLE_OR_ABSENT_BEFORE.test(before)) return true
  return producesIn(clauseBefore(masked, start, CREATION_WINDOW), sentence)
}

// A verb that uses an existing file, between a production verb and a path.
const READS = /\b(?:read|see|open|consult|follow|check|load|review|edit|update|modify|run|use)\b/i

function cueAfter(sentence: string, start: number, end: number): boolean {
  const after = sentence.slice(end, end + CUE_WINDOW)
  if (GENERATED_AFTER.test(after)) return !COMMITTED.test(sentence)
  if (EXISTS_AFTER.test(after)) {
    return CONDITION_BEFORE.test(sentence.slice(Math.max(0, start - CUE_WINDOW), start))
  }
  return AFTER_CUE.test(after)
}

const MAX_LINKED_REPOSITORIES = 50

/**
 * `owner/repo` of the GitHub repositories the file links to, lower-cased, so
 * that `meshery/schemas/AGENTS.md` next to a link to github.com/meshery/schemas
 * is read as a file in that repository.
 */
function linkedRepositories(content: string): Set<string> {
  const repositories = new Set<string>()
  for (const m of content.matchAll(/github\.com\/([\w.-]{1,100})\/([\w.-]{1,100})/gi)) {
    if (repositories.size >= MAX_LINKED_REPOSITORIES) break
    repositories.add(`${m[1]}/${m[2].replace(/\.git$/i, '')}`.toLowerCase())
  }
  return repositories
}

function inLinkedRepository(target: string, repositories: ReadonlySet<string>): boolean {
  const [owner, repo] = target.split('/')
  return repo !== undefined && repositories.has(`${owner}/${repo}`.toLowerCase())
}

function saysRemoved(sentence: string, end: number): boolean {
  const clause = sentence.slice(end, end + REMOVED_WINDOW).split(CLAUSE_BREAK)[0] ?? ''
  return REMOVED_AFTER.test(clause)
}

// The text between two code spans that makes them alternatives: "`a` or
// `b`", "`a` / `b`", "`a` (or `b`". A bare comma continues a list whose last
// separator decides: "`a`, `b`, or `c`" are alternatives, "`a`, `b`, and
// `c`" are not.
// Separators are short, so longer text is never read by these patterns.
const OR_SEPARATOR = /^\s*,?\s*\(?\s*(?:or\b|\/)\s*$/i
const COMMA_SEPARATOR = /^\s*,\s*$/
const MAX_SEPARATOR_LENGTH = 16

// A lead-in to a list of candidates of which the first one present is used:
// "Use the first one found:", "Check these directories in precedence order:".
const CANDIDATES_LEAD =
  /\bfirst\s+(?:one\s+)?(?:found|match(?:ed|ing)?|(?:that|which)\s+exists?)\b|\b(?:precedence|priority)\s+order\b|\border\s+of\s+(?:precedence|priority)\b|\bin\s+(?:this|that|the\s+following)\s+order\b|\bwhichever\s+exists\b/i

// A directory whose first segment stands for a value supplied at run time:
// `<EXP_ROOT>/final/`, `$OUT/`, `{run}/`, `DEPLOY_ROOT/next-candidate/`.
const PLACEHOLDER_BASE =
  /^(?:<[\w-]+>|\$\{?[A-Za-z_]\w*\}?|\{[\w-]+\}|[A-Z][A-Z0-9]*_[A-Z0-9_]*[A-Z0-9])\//

// A name with no directory before it, so it may be relative to another one:
// `perf.yaml`, `raw_aiperf/`.
const SINGLE_SEGMENT = /^[^/]+\/?$/

const LIST_ITEM = /^[ \t]*(?:[-*+]|\d+[.)])[ \t]+/
const CONTINUATION = /^[ \t]{2,}\S/
// A paragraph line that cannot open or continue a lead-in.
const NOT_PARAGRAPH = /^[ \t]*(?:#|>|\||<)/
// Enough of a wrapped lead-in to read its last clause.
const LEAD_WINDOW = 400

type ListLead = {
  /** Item paths are files the agent makes. */
  produced: boolean
  /** Single names in the items are relative to a placeholder directory. */
  placeholderBase: boolean
  /** Item paths are candidates; the number they share, or undefined. */
  candidates?: number
}

function normalizeTarget(raw: string, explicitLink = false): string | null {
  if (raw.length > MAX_TARGET_LENGTH) return null
  // Cursor rules link files as `mdc:docs/guide.md`.
  const withoutFragment = raw.replace(/^mdc:/i, '').replace(/[#?].*$/, '')
  let end = withoutFragment.length
  while (end > 0 && '.,;:)'.includes(withoutFragment[end - 1])) end--
  const target = withoutFragment.slice(0, end)
  if (!target || target.includes('://') || /^(?:mailto:|#|\/|~|-)/.test(target)) return null
  if (IGNORED.test(target) || NOT_A_PATH.test(target)) return null
  const placeholder = (segment: string): boolean =>
    TEMPLATE_SEGMENT.test(segment) || (!explicitLink && VARIABLE_SEGMENT.test(segment))
  if (target.split('/').some(placeholder)) return null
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
 * For each code span of a sentence, the number of the run of alternatives it
 * belongs to ("`a` or `b`", "`a`, `b`, or `c`"), or undefined. A run in a
 * negated clause is not one.
 */
function inlineAlternatives(
  sentence: string,
  spans: readonly RegExpMatchArray[],
  nextGroup: () => number,
): (number | undefined)[] {
  const result: (number | undefined)[] = spans.map(() => undefined)
  let runStart = 0
  let hasOr = false
  // "Do not edit `a` or `b`" forbids both, so each is expected to exist.
  const close = (endExclusive: number) => {
    if (
      hasOr &&
      endExclusive - runStart > 1 &&
      afterNegationBefore(sentence, spans[runStart].index ?? 0) === null
    ) {
      const group = nextGroup()
      for (let k = runStart; k < endExclusive; k++) result[k] = group
    }
  }
  for (let i = 1; i < spans.length; i++) {
    const previous = spans[i - 1]
    const between = sentence.slice((previous.index ?? 0) + previous[0].length, spans[i].index)
    const short = between.length <= MAX_SEPARATOR_LENGTH
    if (short && OR_SEPARATOR.test(between)) {
      hasOr = true
    } else if (!short || !COMMA_SEPARATOR.test(between)) {
      close(i)
      runStart = i
      hasOr = false
    }
  }
  close(spans.length)
  return result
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
  const repositories = linkedRepositories(content)
  let groups = 0
  let paragraph = ''
  let lead: ListLead | null = null

  const add = (
    raw: string,
    line: number,
    bare = false,
    moduleLike = false,
    link = false,
    alternatives?: number,
  ) => {
    if (refs.length >= MAX_REFERENCES_PER_FILE) return
    const target = normalizeTarget(raw, link)
    if (!target) return
    const key = `${line}:${target}`
    if (seen.has(key)) return
    seen.add(key)
    refs.push({
      target,
      line,
      ...(bare ? { bare } : {}),
      ...(moduleLike ? { moduleLike } : {}),
      ...(alternatives !== undefined ? { alternatives } : {}),
    })
  }

  // Reads the paragraph a line ends as the lead-in of a list that follows it.
  const readLead = (text: string): ListLead | null => {
    if (!/:[*_]*\s*$/.test(text)) return null
    const sentence =
      text
        .replace(/:[*_]*\s*$/, '')
        .split(SENTENCE_BREAK)
        .pop() ?? ''
    const masked = maskCodeSpans(sentence)
    const produced = producesIn(clauseBefore(masked, masked.length, CREATION_WINDOW), sentence)
    const placeholderBase = [...sentence.matchAll(/`([^`\s]+)`/g)].some((m) =>
      PLACEHOLDER_BASE.test(m[1]),
    )
    const candidates = CANDIDATES_LEAD.test(sentence) ? ++groups : undefined
    if (!produced && !placeholderBase && candidates === undefined) return null
    return { produced, placeholderBase, ...(candidates !== undefined ? { candidates } : {}) }
  }

  content.split('\n').forEach((text, idx) => {
    if (/^\s*(```|~~~)/.test(text)) {
      inFence = !inFence
      paragraph = ''
      lead = null
      return
    }
    if (inFence) return
    const line = idx + 1

    // A list keeps its lead-in across blank lines, nested items, and
    // indented continuation lines; any other block ends it.
    const item = LIST_ITEM.exec(text)
    let itemLead: ListLead | null = null
    let itemStart = -1
    if (text.trim() === '') {
      paragraph = ''
    } else if (item) {
      paragraph = ''
      if (lead) {
        itemLead = lead
        const rest = text.slice(item[0].length)
        const opening = /^(?:\*\*|__)?`/.exec(rest)
        if (opening) itemStart = item[0].length + opening[0].length - 1
      }
    } else if (lead && CONTINUATION.test(text)) {
      // Part of the current item.
    } else if (NOT_PARAGRAPH.test(text)) {
      paragraph = ''
      lead = null
    } else {
      paragraph = `${paragraph} ${text.trim()}`.slice(-LEAD_WINDOW)
      lead = readLead(paragraph)
    }

    const insideCodeSpan = createCodeSpanTest(text)
    // Link text, target, and title are bounded so a line of unclosed
    // brackets, parentheses, or quotes cannot make each match attempt scan
    // the rest of the line.
    for (const m of text.matchAll(
      /\[[^[\]]{0,500}\]\(\s*([^)\s]{1,512})(?:\s+"[^"]{0,500}")?\s*\)/g,
    )) {
      // Link syntax in a code span is an example of a link, not one.
      if (PLACEHOLDER_LINK.test(m[1]) || insideCodeSpan(m.index)) continue
      add(m[1], line, false, false, true)
    }
    let sentenceStart = 0
    for (const sentence of text.split(SENTENCE_BREAK)) {
      const offset = text.indexOf(sentence, sentenceStart)
      sentenceStart = offset + sentence.length
      if (DESCRIBES_EXCLUDED.test(sentence) || mentionsOtherRepository(sentence)) continue
      const moduleLike = MENTIONS_MODULES.test(sentence)
      const masked = maskCodeSpans(sentence)
      const spans = [...sentence.matchAll(/`([^`\s]+)`/g)]
      const alternativesOf = inlineAlternatives(sentence, spans, () => ++groups)
      let underPlaceholder = false
      let previousEnd = 0
      spans.forEach((m, i) => {
        const end = m.index + m[0].length
        // A single name after a placeholder directory in the same clause is
        // relative to it: "at `<EXP_ROOT>/final/` — `summary.md`". Each
        // stretch between spans is read once.
        if (underPlaceholder && CLAUSE_BREAK.test(masked.slice(previousEnd, m.index))) {
          underPlaceholder = false
        }
        previousEnd = end
        const startsUnderPlaceholder = underPlaceholder
        if (PLACEHOLDER_BASE.test(m[1])) underPlaceholder = true
        const isPath = looksLikePath(m[1])
        if (!isPath && !isBareFile(m[1])) return
        if (startsUnderPlaceholder && SINGLE_SEGMENT.test(m[1])) return
        const leading = itemLead !== null && offset + m.index === itemStart
        if (leading && itemLead?.produced) return
        if (leading && itemLead?.placeholderBase && SINGLE_SEGMENT.test(m[1])) return
        // A path the clause forbids creating or says was removed ("Do not add
        // `package-lock.json`", "`docs/old.html` is gone") is expected to be
        // absent, and so is one it offers as an example, a fallback, or
        // something to produce.
        if (forbidsCreating(sentence, masked, m.index, end) || saysRemoved(sentence, end)) return
        if (cueBefore(sentence, masked, m.index) || cueAfter(sentence, m.index, end)) return
        if (inLinkedRepository(m[1], repositories)) return
        const alternatives = leading ? itemLead?.candidates : alternativesOf[i]
        add(m[1], line, !isPath, moduleLike && !m[1].startsWith('.'), false, alternatives)
      })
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
  const refs = extractFileReferences(content)
  // A target that climbs out of its directory is never probed, so its
  // absence from `missingTargets` does not show that it exists.
  const satisfied = new Set<number>()
  for (const ref of refs) {
    if (
      ref.alternatives !== undefined &&
      !missingTargets.has(ref.target) &&
      !ref.target.split('/').includes('..')
    ) {
      satisfied.add(ref.alternatives)
    }
  }
  return refs
    .filter((ref) => missingTargets.has(ref.target))
    .filter((ref) => ref.alternatives === undefined || !satisfied.has(ref.alternatives))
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
