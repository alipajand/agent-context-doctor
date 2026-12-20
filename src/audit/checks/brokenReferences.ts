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
// (`NNNN-title.md`), illustrative names (`my-post/`, a dated `05-10-my-post/`,
// `ComponentName/`, `./Component.vue`, `foo/`), and variables (`DEPLOY_ROOT/`).
// Only a day-and-month date may come before `my-` (`2025-05-10-my-post`,
// `05-10-my-post`): `get_my_orders.py` and `2024-05-my-trip` are real names.
// The line-terminator check runs once up front, so `.*` is not tried at every
// split of a long run of `N` before a carriage return.
export const TEMPLATE_SEGMENT =
  /^(?:(?=.*$).*?(?:NNN|XXX|YYYY)|(?:\d{4}-)?(?:\d{1,2}-\d{1,2}-)?my[-_].+$|(?:foo|bar|baz)$|Component(?:Name)?(?:\.\w+)?$)/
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

// The words just before a path offer it as an illustration ("e.g. `aws.yml`",
// "a path like `docs/x.md`"), say it is absent ("There is no `scorecards/`
// directory", "NOT a `packaging/README.md`"), or name a fallback or a
// condition ("fall back to `.ai-team/team.md`", "if `x.json` exists").
const EXAMPLE_OR_ABSENT_BEFORE =
  /(?:\be\.g\.|\bi\.e\.|\bfor\s+(?:example|instance)|\bexample:|\bsuch\s+as|\blike|\bno|\bnot|\bnever|\bwithout|\bfalls?\s+back\s+to|\bfallback(?:\s+to)?|\b(?:if|whether|unless)(?:\s+there\s+is)?)\s*[,:(]?\s*(?:an?\s+|the\s+|any\s+)?[*_]*$/i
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

// The text between two code spans that offers the second as an alternative
// to the first: "`a` or `b`", "`a` / `b`", "`a` (or `b`". Separators are
// short, so longer text is never read by the pattern.
const OR_SEPARATOR = /^\s*,?\s*\(?\s*(?:or\b|\/)\s*$/i
const MAX_SEPARATOR_LENGTH = 16

// "or" alone often enumerates ("Changes to `a` or `b` need review"), so the
// second path only stands in for the first when the text right after the
// pair says it is a fallback for a file, and the clause ends there: "`a`, or
// `b` if it is missing.", "`a` or `b`, whichever exists.". A bare "if
// missing" may be about another noun ("Add the endpoint to `a` or `b` if
// missing"), and a condition the clause goes on from ("if it does not exist
// create it") belongs to what follows.
const FALLBACK_AFTER =
  /^[`*]*(?:\s*\))?(?:\s*,)?\s*(?:as\s+(?:a\s+)?fallback|whichever\s+exists|if\s+(?:it|that(?:\s+file)?|the\s+(?:file|first|former)(?:\s+one)?|`x*`)\s+(?:is\s+(?:missing|absent|not\s+present|unavailable)|(?:does\s+not|doesn't)\s+exist))\s*(?:[.;)]|$)/i
const FALLBACK_WINDOW = 80

// A lead-in to a list of candidates of which the first one present is used:
// "Use the first one found:", "first match wins:", "in precedence order:".
// An order alone ("in this order", "priority order") is a reading order.
// "First matching" needs a "found" or "exists" after it: "the first matching
// test files" are files to read. Layers that are merged in precedence order
// are all read, so each has to exist.
const CANDIDATES_LEAD =
  /\bfirst\s+(?:one\s+)?(?:found|match(?:es|ed)?|(?:that|which)\s+exists?)\b|\bfirst\s+matching\s+(?:one|file|path|entry)\s+(?:found|(?:that|which)\s+exists?)\b|\bwhichever\s+exists\b|\bprecedence\s+order\b|\border\s+of\s+precedence\b/i
const PRECEDENCE = /\bprecedence\b/i
const LAYERED =
  /\b(?:merg(?:e|es|ed|ing)|layer(?:s|ed|ing)?|combin(?:e|es|ed|ing)|appl(?:y|ies|ied|ying))\b/i

// A lead-in whose own object is the files listed: "Write these files under
// `out/`:", "Create the following files:", "Write the output to:". A
// production verb in a subordinate clause ("When writing tests, look at:")
// or with another object ("Create a PR that touches:") does not count.
const PRODUCE_LEAD =
  /^(?:then\s+|also\s+)?(?:write|create|generate|produce|save|emit)\s+(?:(?:these|the\s+following|the|all|its)\s+(?:[\w-]+\s+){0,2}?(?:files?|outputs?|artifacts?|results?)(?:\s+(?:under|into|in|to)(?:\s+`x*`)?)?(?:\s+and\s+return\s+them\s+to\s+`x*`)?|(?:the\s+(?:outputs?|results?)\s+)?(?:under|into|to)(?:\s+`x*`)?)\s*$/i
// Words one of the lead-in patterns needs; most lines ending in ":" have none.
// A heading such as "Outputs:" or "Generated files:" is not counted: those
// files are often committed or are inputs, and real outputs are usually
// listed in .gitignore.
const LEAD_WORD = /`|first|whichever|precedence|write|create|generate|produce|save|emit/i

// A directory whose first segment stands for a value supplied at run time,
// ending in `/`: `<EXP_ROOT>/final/`, `$OUT/`, `{run}/`, `DEPLOY_ROOT/x/`.
const PLACEHOLDER_DIRECTORY =
  /^(?:<([\w-]+)>|\$\{?([A-Za-z_]\w*)\}?|\{([\w-]+)\}|([A-Z][A-Z0-9]*_[A-Z0-9_]*[A-Z0-9]))\/(?:[^/]+\/)*$/
// Variables that name the repository itself, so a path under them is a
// repository path: `$REPO_ROOT/`, `$CLAUDE_PROJECT_DIR/`, `${workspaceFolder}/`.
const REPOSITORY_VARIABLE =
  /^(?:REPO(?:SITORY)?_?(?:ROOT|DIR)|PROJECT_?(?:ROOT|DIR)|CLAUDE_PROJECT_DIR|CI_PROJECT_DIR|GITHUB_WORKSPACE|BUILD_WORKSPACE_DIRECTORY|WORKSPACE(?:_?(?:ROOT|DIR))?|workspace(?:Folder|Root)|PWD|ROOT(?:_?DIR)?|SRC_?ROOT|TOP_?DIR|GIT_ROOT)$/i

function isPlaceholderDirectory(token: string): boolean {
  const m = PLACEHOLDER_DIRECTORY.exec(token)
  if (!m) return false
  return !REPOSITORY_VARIABLE.test(m[1] ?? m[2] ?? m[3] ?? m[4] ?? '')
}

// Any path whose first segment stands for a value supplied at run time:
// `<EXP_ROOT>/user_workload.yaml`, `DEPLOY_ROOT/next-candidate/`.
const PLACEHOLDER_ROOTED =
  /^(?:<([\w-]+)>|\$\{?([A-Za-z_]\w*)\}?|\{([\w-]+)\}|([A-Z][A-Z0-9]*_[A-Z0-9_]*[A-Z0-9]))\/(.+)$/
// Only a variable in upper case names a location given at run time
// (`<EXP_ROOT>`, `$OUT`, `DEPLOY_ROOT`); a lower-case placeholder such as
// `<package>/README.md` stands for each directory of a kind in the
// repository.
const RUN_TIME_VARIABLE = /^[A-Z][A-Z0-9_]*$/
// Variables that may name the repository (`$REPO`, `$TOP`, `$SRCDIR`,
// `$WORKSPACE_DIR`), and home or configuration directories, which have the
// layout of a project (`$HOME/.claude/settings.json`), say nothing about where
// a name elsewhere in the file lives.
const NOT_RUN_TIME_VARIABLE =
  /^(?:REPO|PROJECT|TOP|SRC|SOURCE|WORK|CHECKOUT|GIT|HOME$|USERPROFILE$|APPDATA$|LOCALAPPDATA$|XDG_)|(?:_HOME|CONFIG_DIR)$/
const MAX_RUN_TIME_PATHS = 200
const MAX_RUN_TIME_SEGMENTS = 8

/**
 * The parts of every path the file writes under a run-time directory, read
 * as relative to it: `<DEPLOY_ROOT>/next-candidate/deploy-draft.yaml` gives
 * the file `deploy-draft.yaml`, `next-candidate/deploy-draft.yaml`, and the
 * directory `next-candidate/`. A mention of one of them elsewhere in the file
 * is the same run-time file. Directories end in `/`. Only inline code
 * outside fenced blocks counts.
 */
function runTimeNames(lines: readonly string[], fenced: readonly boolean[]): Set<string> {
  const names = new Set<string>()
  let paths = 0
  for (const [idx, text] of lines.entries()) {
    if (fenced[idx] || !text.includes('`')) continue
    for (const m of text.matchAll(/`([^`\s]+)`/g)) {
      if (m[1].length > MAX_TARGET_LENGTH) continue
      const rooted = PLACEHOLDER_ROOTED.exec(m[1])
      if (!rooted) continue
      const variable = rooted[1] ?? rooted[2] ?? rooted[3] ?? rooted[4] ?? ''
      if (!RUN_TIME_VARIABLE.test(variable) || NOT_RUN_TIME_VARIABLE.test(variable)) continue
      if (REPOSITORY_VARIABLE.test(variable)) continue
      if (++paths > MAX_RUN_TIME_PATHS) return names
      const segments = rooted[5].replace(/\/+$/, '').split('/').slice(-MAX_RUN_TIME_SEGMENTS)
      for (let from = 0; from < segments.length; from++) {
        for (let to = from + 1; to <= segments.length; to++) {
          const run = segments.slice(from, to).join('/')
          names.add(to === segments.length ? run : `${run}/`)
        }
      }
    }
  }
  return names
}

function isRunTimeName(token: string, names: ReadonlySet<string>): boolean {
  const name = token.replace(/^\.\//, '').replace(/\/+$/, '')
  return names.has(name) || (token.endsWith('/') && names.has(`${name}/`))
}

// A list of sibling directories that ends in "etc." illustrates a naming
// pattern ("Agent folders use lowercase: `.squad/agents/lead/`,
// `.squad/agents/tester/`, etc."). Files listed before "etc." are usually
// real ones (`config/dev.yaml`, `config/prod.yaml`, etc.), so they are checked.
const LIST_COMMA = /^\s*,\s*(?:and\s+|or\s+)?$/i
const ETC_AFTER = /^[`*_)]*\s*,?\s*(?:etc\b|and\s+so\s+on\b)/i

function parentOf(target: string): string | null {
  const clean = target.replace(/^\.\//, '').replace(/\/+$/, '')
  const slash = clean.lastIndexOf('/')
  return slash <= 0 ? null : clean.slice(0, slash)
}

/** For each code span of a sentence, whether it is an item of a list of sibling directories that ends in "etc.". */
function etceteraItems(sentence: string, spans: readonly RegExpMatchArray[]): boolean[] {
  const result = spans.map(() => false)
  let first = 0
  for (let i = 0; i < spans.length; i++) {
    const end = (spans[i].index ?? 0) + spans[i][0].length
    const next = spans[i + 1]
    const between = next === undefined ? '' : sentence.slice(end, next.index ?? 0)
    if (next !== undefined && between.length <= MAX_SEPARATOR_LENGTH && LIST_COMMA.test(between)) {
      continue
    }
    const run = spans.slice(first, i + 1)
    const parent = parentOf(run[0][1])
    if (
      run.length >= 2 &&
      parent !== null &&
      run.every((span) => span[1].endsWith('/')) &&
      run.every((span) => parentOf(span[1]) === parent) &&
      ETC_AFTER.test(sentence.slice(end, end + CUE_WINDOW))
    ) {
      for (let k = first; k <= i; k++) result[k] = true
    }
    first = i + 1
  }
  return result
}

// A sentence wraps onto the next line of its paragraph or list item. These
// lines start a block of their own, so nothing wraps into them: list items,
// headings, tables, HTML, and setext underlines.
const STARTS_BLOCK = /^\s*(?:[-*+][ \t]|\d+[.)][ \t]|#|\||<|(?:=+|-+)\s*$)/
const OPENS_NO_SENTENCE = /^\s*(?:#|\||<|(?:=+|-+)\s*$)/
const QUOTED = /^\s*>/
const QUOTE_MARKERS = /^\s*(?:>\s*)*/
const ENDS_SENTENCE = /[.!?][`'"*_)\]]*\s*$/
const MARKERS = /^\s*(?:>\s*)*(?:(?:[-*+]|\d+[.)])[ \t]+)?/
// The cue windows read at most this far, so a neighbouring line is cut to it.
const WRAP_CONTEXT = 160

function backticks(text: string): number {
  let count = 0
  for (const ch of text) if (ch === '`') count++
  return count
}

/** True when `next` continues the sentence that `line` leaves open. */
function wrapsInto(line: string, next: string): boolean {
  if (line.trim() === '' || next.trim() === '') return false
  const unquoted = (text: string) => text.replace(QUOTE_MARKERS, '')
  if (OPENS_NO_SENTENCE.test(unquoted(line)) || STARTS_BLOCK.test(unquoted(next))) return false
  if (QUOTED.test(line) !== QUOTED.test(next) || ENDS_SENTENCE.test(line)) return false
  // A code span that itself wraps would pair backticks across the lines.
  return backticks(line) % 2 === 0 && backticks(next) % 2 === 0
}

/** The open sentence `line` ends with, cut to its last `WRAP_CONTEXT` characters on a span boundary. */
function openTail(line: string): string {
  let tail = (line.replace(MARKERS, '').split(SENTENCE_BREAK).pop() ?? '').slice(-WRAP_CONTEXT)
  if (backticks(tail) % 2 === 1) tail = tail.slice(tail.indexOf('`') + 1)
  return tail.trim()
}

/** The words `line` opens with up to its first sentence break, cut on a span boundary. */
function openHead(line: string): string {
  let head = (line.replace(MARKERS, '').split(SENTENCE_BREAK)[0] ?? '').slice(0, WRAP_CONTEXT)
  if (backticks(head) % 2 === 1) head = head.slice(0, head.lastIndexOf('`'))
  return head.trim()
}

// Between a placeholder directory and a name relative to it: "at `<X>/` —
// `summary.md`", "`<X>/`: `a.md`".
const DIRECTLY_AFTER = /^\s*[—–:-]?\s*$/
// Names after a placeholder directory in a sentence that copies or installs
// into it are the sources, which live in the repository: "Copy these into
// `$HOME/.claude/`:".
const COPIES_INTO =
  /\b(?:cop(?:y|ies|ied|ying)|(?:sym)?link(?:s|ed|ing)?|install(?:s|ed|ing)?|sync(?:s|ed|ing)?|mov(?:e|es|ed|ing)|deploy(?:s|ed|ing)?)\b/i

// A name with no directory before it, so it may be relative to another one:
// `perf.yaml`, `raw_aiperf/`.
const SINGLE_SEGMENT = /^[^/]+\/?$/

const LIST_ITEM = /^([ \t]*)(?:[-*+]|\d+[.)])[ \t]+/
const CONTINUATION = /^[ \t]{2,}\S/
// A paragraph line that cannot open or continue a lead-in.
const NOT_PARAGRAPH = /^[ \t]*(?:#|>|\||<)/

type ListLead = {
  /** Item paths are files the agent makes. */
  produced: boolean
  /** Single names in the items are relative to the placeholder directory the lead-in ends with. */
  placeholderBase: boolean
  /** Item paths are candidates; the number they share, or undefined. */
  candidates?: number
}

// Extensions that one file may have in different setups.
const EXTENSION_FAMILIES: readonly (readonly string[])[] = [
  ['.yml', '.yaml'],
  ['.js', '.cjs', '.mjs', '.ts', '.cts', '.mts', '.jsx', '.tsx'],
  ['.json', '.jsonc', '.json5'],
  ['.md', '.mdx'],
]

/**
 * The two paths are one file with extensions of one family: `config.yml`,
 * `config.yaml`. `schema.json` and `schema.yaml` are two files.
 */
function extensionVariants(a: string, b: string): boolean {
  const split = (target: string) => {
    const clean = target.replace(/^\.\//, '')
    const slash = clean.lastIndexOf('/')
    const name = clean.slice(slash + 1)
    const dot = name.lastIndexOf('.')
    return dot <= 0
      ? null
      : { dir: clean.slice(0, slash + 1), stem: name.slice(0, dot), ext: name.slice(dot) }
  }
  const x = split(a)
  const y = split(b)
  if (x === null || y === null || x.dir !== y.dir || x.stem !== y.stem || x.ext === y.ext) {
    return false
  }
  const first = x.ext.toLowerCase()
  const second = y.ext.toLowerCase()
  return EXTENSION_FAMILIES.some((family) => family.includes(first) && family.includes(second))
}

/** `text` without trailing blanks and emphasis markers, when it then ends with ":". */
function leadText(text: string): string | null {
  let end = text.length
  while (end > 0 && /[\s*_]/.test(text[end - 1])) end--
  return end > 0 && text[end - 1] === ':' ? text.slice(0, end - 1) : null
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
 * For each code span of a sentence, the number of the group of alternatives
 * it belongs to, or undefined. Only two spans directly joined by "or" or "/"
 * are alternatives, and only when they are one file with different
 * extensions or the text calls the second a fallback. Neither may be in a
 * negated clause ("`a` or `b` must never be modified").
 */
function inlineAlternatives(
  sentence: string,
  masked: string,
  spans: readonly RegExpMatchArray[],
  nextGroup: () => number,
): (number | undefined)[] {
  const result: (number | undefined)[] = spans.map(() => undefined)
  for (let i = 1; i < spans.length; i++) {
    const previous = spans[i - 1]
    const previousEnd = (previous.index ?? 0) + previous[0].length
    const start = spans[i].index ?? 0
    const end = start + spans[i][0].length
    const between = sentence.slice(previousEnd, start)
    if (between.length > MAX_SEPARATOR_LENGTH || !OR_SEPARATOR.test(between)) continue
    const fallback = FALLBACK_AFTER.test(masked.slice(end, end + FALLBACK_WINDOW))
    if (!fallback && !extensionVariants(previous[1], spans[i][1])) continue
    if (afterNegationBefore(sentence, previous.index ?? 0) !== null) continue
    if (isProhibitedAfter(sentence, end)) continue
    const group = result[i - 1] ?? nextGroup()
    result[i - 1] = group
    result[i] = group
  }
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
  const seen = new Map<string, number>()
  let inFence = false
  const repositories = linkedRepositories(content)
  let groups = 0
  // The previous paragraph line, for a lead-in wrapped onto two lines.
  let previousLine = ''
  let lead: ListLead | null = null
  // Indentation of the list items a lead-in applies to; deeper items do not
  // inherit it, and a blank line after an item ends the list.
  let leadIndent = -1
  let blankAfterItem = false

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
    const earlier = seen.get(key)
    if (earlier !== undefined) {
      // A plain mention of the same target on the line makes it required, so an
      // alternative that exists no longer satisfies it.
      if (alternatives === undefined) delete refs[earlier].alternatives
      return
    }
    seen.set(key, refs.length)
    refs.push({
      target,
      line,
      ...(bare ? { bare } : {}),
      ...(moduleLike ? { moduleLike } : {}),
      ...(alternatives !== undefined ? { alternatives } : {}),
    })
  }

  // Reads a paragraph that ends with ":" as the lead-in of a list after it.
  const readLead = (text: string): ListLead | null => {
    if (!LEAD_WORD.test(text)) return null
    const sentence = (text.split(SENTENCE_BREAK).pop() ?? '').trim()
    const masked = maskCodeSpans(sentence)
    const clause = (masked.split(',').pop() ?? '').trim()
    const produced = PRODUCE_LEAD.test(clause) && !COMMITTED.test(sentence)
    const last = /`([^`\s]+)`\)?$/.exec(sentence)
    const placeholderBase =
      last !== null && isPlaceholderDirectory(last[1]) && !COPIES_INTO.test(masked)
    const candidates =
      CANDIDATES_LEAD.test(sentence) && !(PRECEDENCE.test(sentence) && LAYERED.test(masked))
        ? ++groups
        : undefined
    if (!produced && !placeholderBase && candidates === undefined) return null
    return { produced, placeholderBase, ...(candidates !== undefined ? { candidates } : {}) }
  }

  const lines = content.split('\n')
  const fenced: boolean[] = []
  let fence = false
  for (const text of lines) {
    const toggles = /^\s*(```|~~~)/.test(text)
    if (toggles) fence = !fence
    fenced.push(toggles || fence)
  }
  const runTime = runTimeNames(lines, fenced)
  const prose = (idx: number): string | null =>
    idx >= 0 && idx < lines.length && !fenced[idx] ? lines[idx] : null

  lines.forEach((text, idx) => {
    if (/^\s*(```|~~~)/.test(text)) {
      inFence = !inFence
      previousLine = ''
      lead = null
      return
    }
    if (inFence) return
    const line = idx + 1

    // A list keeps its lead-in across blank lines before its first item,
    // nested items, and indented continuation lines. A blank line after an
    // item, or any other block, ends it.
    const item = LIST_ITEM.exec(text)
    let itemLead: ListLead | null = null
    let itemStart = -1
    if (text.trim() === '') {
      previousLine = ''
      if (leadIndent >= 0) blankAfterItem = true
    } else if (item) {
      previousLine = ''
      if (lead && blankAfterItem) lead = null
      if (lead) {
        const indent = item[1].length
        if (leadIndent < 0) leadIndent = indent
        if (indent === leadIndent) {
          itemLead = lead
          const rest = text.slice(item[0].length)
          const opening = /^(?:\*\*|__)?`/.exec(rest)
          if (opening) itemStart = item[0].length + opening[0].length - 1
        }
      }
    } else if (lead && leadIndent >= 0 && CONTINUATION.test(text)) {
      // Part of the current item.
    } else if (NOT_PARAGRAPH.test(text)) {
      previousLine = ''
      lead = null
    } else {
      const ending = leadText(text)
      lead = ending === null ? null : readLead(`${previousLine} ${ending}`)
      leadIndent = -1
      blankAfterItem = false
      previousLine = text.trim()
    }

    // Only a line with a backtick can hold a code span.
    const hasTick = text.includes('`')
    const insideCodeSpan = hasTick ? createCodeSpanTest(text) : () => false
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
    // Past the cap nothing more is added, so the rest is not read.
    const full = refs.length >= MAX_REFERENCES_PER_FILE
    const parts = hasTick && !full ? text.split(SENTENCE_BREAK) : []
    // A sentence wrapped across lines is read whole, so a cue on the line
    // before ("write the artifacts — ⏎ `a.sh`") or after ("`a.yml` in ⏎
    // `Org/cloud`") applies to the paths on this one.
    const previousText = prose(idx - 1)
    const nextText = prose(idx + 1)
    const opening =
      parts.length > 0 && previousText !== null && wrapsInto(previousText, text)
        ? openTail(previousText)
        : ''
    const closing =
      parts.length > 0 && nextText !== null && wrapsInto(text, nextText) ? openHead(nextText) : ''
    for (const [p, part] of parts.entries()) {
      if (refs.length >= MAX_REFERENCES_PER_FILE) break
      const offset = text.indexOf(part, sentenceStart)
      sentenceStart = offset + part.length
      const before = p === 0 && opening !== '' ? `${opening} ` : ''
      // A continuation line's own quote markers and indentation are not words.
      const markers = before === '' ? 0 : (MARKERS.exec(part)?.[0].length ?? 0)
      const after = p === parts.length - 1 && closing !== '' ? ` ${closing}` : ''
      const sentence = `${before}${part.slice(markers)}${after}`
      const shift = before.length - markers
      // These read the whole sentence rather than a window around a path, so
      // they read only this line's part of it.
      if (DESCRIBES_EXCLUDED.test(part) || mentionsOtherRepository(part)) continue
      const moduleLike = MENTIONS_MODULES.test(part)
      const masked = maskCodeSpans(sentence)
      const spans = [...sentence.matchAll(/`([^`\s]+)`/g)]
      const alternativesOf = inlineAlternatives(sentence, masked, spans, () => ++groups)
      const illustrative = etceteraItems(sentence, spans)
      spans.forEach((m, i) => {
        if (refs.length >= MAX_REFERENCES_PER_FILE) return
        // Spans on the neighbouring lines are read when those lines are.
        if (m.index < before.length) return
        const local = m.index - shift
        if (local >= part.length) return
        const end = m.index + m[0].length
        // A single name directly after a placeholder directory is relative to
        // it: "at `<EXP_ROOT>/final/` — `summary.md`".
        const previous = spans[i - 1]
        const underPlaceholder =
          previous !== undefined &&
          isPlaceholderDirectory(previous[1]) &&
          !COPIES_INTO.test(masked) &&
          m.index - (previous.index + previous[0].length) <= MAX_SEPARATOR_LENGTH &&
          DIRECTLY_AFTER.test(sentence.slice(previous.index + previous[0].length, m.index))
        const isPath = looksLikePath(m[1])
        if (!isPath && !isBareFile(m[1])) return
        if (underPlaceholder && SINGLE_SEGMENT.test(m[1])) return
        if (illustrative[i] || isRunTimeName(m[1], runTime)) return
        const leading = itemLead !== null && offset + local === itemStart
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
  existingTargets: ReadonlySet<string> = new Set(),
): ContextIssue[] {
  const refs = extractFileReferences(content)
  // Only a target found at its own path stands in for a missing alternative;
  // a bare name found elsewhere, a partial path, or an ignored file does not.
  const satisfied = new Set<number>()
  for (const ref of refs) {
    if (ref.alternatives !== undefined && existingTargets.has(ref.target)) {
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
