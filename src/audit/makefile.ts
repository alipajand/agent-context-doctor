/** A pattern rule with a recipe: `test-%: tests/test_%.py`. */
export type MakePatternRule = { target: string; prerequisites: string[] }

/**
 * A match-anything rule (`%:`) whose recipe says which goals it builds: the
 * modes of `sphinx-build -M`, or the targets of the Makefile in `forwardTo`.
 */
export type MakeCatchAll = { prerequisites: string[]; forwardTo?: string }

export type ParsedMakefile = {
  /** Targets of explicit rules, without a leading `./`, as make compares them. */
  targets: Set<string>
  /** Pattern rules that can build a target, except the match-anything `%`. */
  patterns: MakePatternRule[]
  /** The match-anything rule, only when its recipe names the goals it builds. */
  catchAll?: MakeCatchAll
}

/** Files an `include` names, relative to where make runs; names may hold `*` and `?`. */
export type MakeInclude = { names: string[]; depth: number }

// Makefiles pull in others with `include`; a few levels are read.
const MAX_INCLUDE_DEPTH = 2
const MAX_NAMES_PER_INCLUDE = 20
// A Makefile with more pattern rules than this is read for the first ones.
const MAX_PATTERN_RULES = 100
// Variables are followed this deep, and only up to this much text for each
// value and for a whole Makefile, so `A = $(B)$(B)` chains stay bounded.
const MAX_EXPANSION_DEPTH = 10
const MAX_VALUE_LENGTH = 64 * 1024
const MAX_EXPANDED_LENGTH = 4 * 1024 * 1024
// Only the start of a match-anything rule's recipe is read.
const MAX_RECIPE_LINES = 20
const MAX_RECIPE_LINE_LENGTH = 2000

// Stand-ins in expanded text for what acd does not know. They are control
// characters, which are removed from the Makefile first.
const UNKNOWN = '\u0001'
/** The result of `$(wildcard …)`: whatever it lists exists. */
const EXISTING_FILES = '\u0002'
/** `$(CURDIR)`, the directory make runs in. */
const RUN_DIRECTORY = '\u0003'
const STAND_INS = /[\u0001-\u0003]/g
const HAS_STAND_IN = /[\u0001-\u0003]/

const ASSIGNMENT =
  /^[ \t]*((?:(?:override|export|private)[ \t]+)*)([^\s:#=!?+$(){}]+)[ \t]*(\?=|\+=|!=|:{0,3}=)/
// `%-docker: ARCH=amd64` sets a variable for matching targets; it is no rule.
const VARIABLE_AFTER_COLON = /^\s*(?:(?:override|export|private)\s+)*[\w.-]+\s*(?::{1,3}|[+?!])?=/
const DIRECTIVE =
  /^[ \t]*(ifeq|ifneq|ifdef|ifndef|else|endif|define|endef|undefine|export|unexport|vpath|override|private|-?s?include)(?=[ \t]|$)/
const DEFINED_NAME = /^[ \t]*(?:override[ \t]+)?define[ \t]+([^\s:#=!?+$(){}]+)/
const DEFINE_LINE = /^[ \t]*(?:override[ \t]+)?define(?=[ \t])/
const ENDEF_LINE = /^[ \t]*endef(?=[ \t#]|$)/
const SPECIAL_TARGET = /^\.[A-Z_]+$/
const VARIABLE_NAME = /^[^\s:#=,$(){}]+$/
const EVAL_REFERENCE = /\$[({](?:call[ \t]+)?([\w.-]+)/g

// Variables GNU make defines itself or that the environment normally sets, so
// a `?=` for one does not decide its value.
const PRESET_VARIABLES = new Set(
  'AR ARFLAGS AS CC CFLAGS CO CPP CPPFLAGS CURDIR CXX CXXFLAGS F77 FC FFLAGS HOME HOSTNAME LANG LD LDFLAGS LEX LINT LOGNAME M2C MAKE MAKEFILES MAKEFILE_LIST MAKEFLAGS MAKELEVEL OLDPWD OS PATH PC PWD RM SHELL SUFFIXES TERM TMPDIR USER VPATH YACC'.split(
    ' ',
  ),
)

type Variable = { text: string; simple: boolean }

type OpenRule = {
  /** Pattern targets of the rule, `%` included; explicit ones are recorded at once. */
  patterns: string[]
  /** Null when a prerequisite cannot be resolved. */
  prerequisites: string[] | null
  recipe: string[]
}

type State = {
  parsed: ParsedMakefile
  variables: Map<string, Variable>
  /** Names set in each open conditional; which branch make takes is not known. */
  conditionals: Set<string>[]
  defines: Map<string, string[]>
  catchAlls: number
  recipePrefix: string
  rule: OpenRule | null
  /** How much more text variables may expand to. */
  expandable: number
  /** Whether the lines read are those of an evaluated `define`. */
  evaluating: boolean
}

/** The index of the bracket that closes the one at `open`, or -1. */
function closingBracket(text: string, open: number): number {
  const close = text[open] === '(' ? ')' : '}'
  let depth = 0
  for (let i = open; i < text.length; i++) {
    if (text[i] === text[open]) depth++
    else if (text[i] === close && --depth === 0) return i
  }
  return -1
}

/**
 * `text` with its variable references replaced. A value that depends on a
 * function, the environment or a variable that is not set is `UNKNOWN`, which
 * only spoils the words it is part of. With `globs`, `$(wildcard a/*.mk)` is
 * its patterns, for a caller that lists files itself.
 */
function expand(state: State, text: string, globs = false, depth = 0): string {
  if (!text.includes('$')) return text
  state.expandable -= text.length
  if (depth > MAX_EXPANSION_DEPTH || state.expandable < 0) return UNKNOWN
  let out = ''
  let from = 0
  for (let at = text.indexOf('$'); at !== -1; at = text.indexOf('$', from)) {
    out += text.slice(from, at)
    const open = text[at + 1]
    let name = open ?? ''
    from = at + 2
    if (open === '(' || open === '{') {
      const end = closingBracket(text, at + 1)
      if (end === -1) return out + UNKNOWN
      name = text.slice(at + 2, end)
      from = end + 1
    }
    out += expandReference(state, name, globs, depth)
    if (out.length > MAX_VALUE_LENGTH) return UNKNOWN
  }
  out += text.slice(from)
  state.expandable -= out.length
  return out.length > MAX_VALUE_LENGTH ? UNKNOWN : out
}

function expandReference(state: State, name: string, globs: boolean, depth: number): string {
  const wildcard = /^wildcard[ \t]/.exec(name)
  if (wildcard) {
    if (!globs) return EXISTING_FILES
    return ` ${expand(state, name.slice(wildcard[0].length), globs, depth + 1)} `
  }
  if (!VARIABLE_NAME.test(name)) return UNKNOWN
  const variable = state.variables.get(name)
  if (variable === undefined) return name === 'CURDIR' ? RUN_DIRECTORY : UNKNOWN
  if (variable.simple) return variable.text
  return expand(state, variable.text, globs, depth + 1)
}

/** `text` up to its first unescaped `#`. */
function withoutComment(text: string): string {
  for (let at = text.indexOf('#'); at !== -1; at = text.indexOf('#', at + 1)) {
    if (text[at - 1] !== '\\') return text.slice(0, at)
  }
  return text
}

function words(text: string): string[] {
  return text.split(/[ \t]+/).filter((word) => word !== '')
}

/** A name as make compares it: `./bin/app` is `bin/app`. */
export function makeTargetName(name: string): string {
  let from = 0
  while (name.startsWith('./', from)) {
    from += 2
    while (name[from] === '/') from++
  }
  return from === name.length ? name : name.slice(from)
}

function assign(state: State, name: string, operator: string, text: string): void {
  if (name === '.RECIPEPREFIX') {
    // `.RECIPEPREFIX +=` is an idiom for a space.
    const prefix = expand(state, text)[0] ?? (operator === '+=' ? ' ' : '\t')
    state.recipePrefix = prefix === UNKNOWN ? '\t' : prefix
    return
  }
  state.conditionals.at(-1)?.add(name)
  const known = state.variables.get(name)
  const recursive = { text: text.length > MAX_VALUE_LENGTH ? UNKNOWN : text, simple: false }
  if (operator === '!=') {
    state.variables.set(name, { text: UNKNOWN, simple: true })
  } else if (operator === '?=') {
    if (known !== undefined) return
    const preset = PRESET_VARIABLES.has(name)
    state.variables.set(name, preset ? { text: UNKNOWN, simple: true } : recursive)
  } else if (operator === '+=') {
    if (known === undefined) {
      const preset = PRESET_VARIABLES.has(name)
      state.variables.set(name, preset ? { text: UNKNOWN, simple: true } : recursive)
      return
    }
    const joined = `${known.text} ${known.simple ? expand(state, text) : text}`
    const tooLong = joined.length > MAX_VALUE_LENGTH
    state.variables.set(name, { text: tooLong ? UNKNOWN : joined, simple: known.simple })
  } else if (operator === '=') {
    state.variables.set(name, recursive)
  } else {
    state.variables.set(name, { text: expand(state, text), simple: true })
  }
}

/**
 * The index of the colon that ends the target list of a rule, or -1 when the
 * line is no rule. Colons inside `$(SRC:.c=.o)` and escaped ones do not count.
 */
function ruleColon(line: string): number {
  for (let i = 0; i < line.length; i++) {
    const char = line[i]
    if (char === '\\') i++
    else if (char === '$') {
      if (line[i + 1] === '(' || line[i + 1] === '{') {
        i = closingBracket(line, i + 1)
        if (i === -1) return -1
      } else i++
    } else if (char === ':') return i
    else if (char === '=' || char === ';' || char === '#') return -1
  }
  return -1
}

/** Reads the rule on `line` into the state; anything else on it is ignored. */
function readRule(state: State, line: string): void {
  const colon = ruleColon(line)
  if (colon === -1) return
  const rest = line.slice(line[colon + 1] === ':' ? colon + 2 : colon + 1)
  if (/^:?=/.test(rest)) return
  // `a b &: c` builds its targets together.
  const list = line.slice(0, colon).replace(/&$/, '')
  const rule: OpenRule = { patterns: [], prerequisites: null, recipe: [] }
  state.rule = rule
  if (VARIABLE_AFTER_COLON.test(rest)) return

  for (const word of words(expand(state, list))) {
    if (HAS_STAND_IN.test(word) || SPECIAL_TARGET.test(word)) continue
    if (word.includes('%')) rule.patterns.push(word)
    else if (!/^~|[*?[]/.test(word)) {
      state.parsed.targets.add(makeTargetName(word.replace(/\\([:#])/g, '$1')))
    }
  }
  if (rule.patterns.length === 0) return
  const end = rest.search(/[#;]/)
  if (rest[end] === ';') rule.recipe.push(rest.slice(end + 1))
  rule.prerequisites = resolvedNames(state, end === -1 ? rest : rest.slice(0, end))
}

/** The prerequisites in `text`, or null when one of them is not known. */
function resolvedNames(state: State, text: string): string[] | null {
  const names: string[] = []
  for (const word of words(expand(state, text))) {
    if (word === '|' || word === EXISTING_FILES) continue
    const name = word.startsWith(`${RUN_DIRECTORY}/`) ? word.slice(2) : word
    if (HAS_STAND_IN.test(name)) return null
    names.push(name)
  }
  return names
}

/** Records the pattern targets of the open rule, now that its recipe is known. */
function closeRule(state: State): void {
  const { rule, parsed } = state
  state.rule = null
  if (rule === null || rule.prerequisites === null) return
  const { prerequisites, recipe } = rule
  for (const target of rule.patterns) {
    if (target === '%') {
      if (recipe.length === 0) continue
      // Which of several match-anything rules make takes is not worked out.
      if (++state.catchAlls > 1) delete parsed.catchAll
      else {
        const goals = catchAllGoals(recipe)
        if (goals !== null) parsed.catchAll = { prerequisites, ...goals }
      }
    } else if (recipe.length > 0) {
      if (parsed.patterns.length < MAX_PATTERN_RULES)
        parsed.patterns.push({ target, prerequisites })
    } else {
      // `%.o: %.c` without a recipe cancels the rule with that target and prerequisites.
      parsed.patterns = parsed.patterns.filter(
        (p) =>
          p.target !== target ||
          p.prerequisites.length !== prerequisites.length ||
          p.prerequisites.some((name, i) => name !== prerequisites[i]),
      )
    }
  }
}

const GOAL = String.raw`["']?\$(?:@|\(@\)|\{@\})["']?`
const SPHINX_MODE = new RegExp(String.raw`[ \t]-M[ \t]+${GOAL}(?=[ \t]|$)`)
const SPHINX_COMMAND = /\$[({]SPHINXBUILD[)}]|\bsphinx-build\b|-m[ \t]+sphinx\b/
const MAKE_OPTIONS = String.raw`(?:[ \t]+(?:-s|--silent|--no-print-directory))*`
const SUB_MAKE = String.raw`(?:\$\(MAKE\)|\$\{MAKE\}|make)`
const DIRECTORY = String.raw`["']?([\w.@][\w.@/-]*)["']?`
const FORWARDS = [
  `${SUB_MAKE}${MAKE_OPTIONS}[ \\t]+(?:-C[ \\t]*|--directory=)${DIRECTORY}${MAKE_OPTIONS}[ \\t]+${GOAL}`,
  `cd[ \\t]+${DIRECTORY}[ \\t]*&&[ \\t]*${SUB_MAKE}${MAKE_OPTIONS}[ \\t]+${GOAL}`,
].map((command) => new RegExp(`^[ \\t@+-]*${command}[ \\t]*$`))

/**
 * Which goals the recipe of a match-anything rule builds, or null when it
 * does not say: a rule that swallows, rejects or passes on every goal in any
 * other way would hide a mistyped target.
 */
function catchAllGoals(recipe: readonly string[]): { forwardTo?: string } | null {
  const lines = recipe.filter((line) => line.trim() !== '' && line.length <= MAX_RECIPE_LINE_LENGTH)
  for (const line of lines) {
    const mode = SPHINX_MODE.exec(line)
    if (mode && SPHINX_COMMAND.test(line.slice(0, mode.index))) return {}
  }
  if (recipe.length !== 1 || lines.length !== 1) return null
  for (const forward of FORWARDS) {
    const match = forward.exec(lines[0])
    if (match) return { forwardTo: match[1] }
  }
  return null
}

/**
 * What `sphinx-build -M <name>` accepts: the modes of Sphinx's make mode and
 * its other built-in builders. Builders of extensions (`spelling`) are not
 * known.
 */
export const SPHINX_MODES: ReadonlySet<string> = new Set(
  'applehelp changes clean coverage devhelp dirhtml doctest dummy epub gettext help html htmlhelp info json latex latexpdf latexpdfja linkcheck man pickle pseudoxml qthelp singlehtml texinfo text xml'.split(
    ' ',
  ),
)

/**
 * Reads a Makefile in order, as make does, so a target list holds the values
 * its variables have there. For each `include` it yields the names and is
 * resumed with the texts of the files they stand for.
 *
 * Explicit targets are those of rules, also inside either branch of a
 * conditional. A pattern rule counts only with a recipe and when all its
 * prerequisites are known. The match-anything rule `%` counts only in the
 * forms of `catchAllGoals`. Recipes are not run and functions not evaluated.
 */
export function* readMakefile(text: string): Generator<MakeInclude, ParsedMakefile, string[]> {
  const state: State = {
    parsed: { targets: new Set(), patterns: [] },
    variables: new Map(),
    conditionals: [],
    defines: new Map(),
    catchAlls: 0,
    recipePrefix: '\t',
    rule: null,
    expandable: MAX_EXPANDED_LENGTH,
    evaluating: false,
  }
  yield* readText(state, text, 0)
  closeRule(state)
  return state.parsed
}

function* readText(
  state: State,
  text: string,
  depth: number,
): Generator<MakeInclude, void, string[]> {
  const lines = text.replace(STAND_INS, '').replace(/\r\n/g, '\n').replace(/\\\n/g, ' ').split('\n')
  yield* readLines(state, lines, depth)
}

function* readLines(
  state: State,
  lines: readonly string[],
  depth: number,
): Generator<MakeInclude, void, string[]> {
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]
    const isRecipe = line.startsWith(state.recipePrefix)
    if (isRecipe && state.rule !== null) {
      if (state.rule.patterns.length > 0 && state.rule.recipe.length < MAX_RECIPE_LINES) {
        state.rule.recipe.push(line.slice(1))
      }
      continue
    }
    if (/^[ \t]*(?:#|$)/.test(line)) continue

    const assignment = ASSIGNMENT.exec(line)
    if (assignment) {
      closeRule(state)
      const value = withoutComment(line.slice(assignment[0].length)).replace(/^[ \t]+/, '')
      assign(state, assignment[2], assignment[3], value.replace(/\\#/g, '#'))
      continue
    }
    if (DEFINE_LINE.test(line)) {
      closeRule(state)
      i = readDefine(state, lines, i)
      continue
    }
    const directive = DIRECTIVE.exec(line)
    if (directive) {
      const word = directive[1]
      if (word.startsWith('if')) state.conditionals.push(new Set())
      else if (word === 'else' || word === 'endif') endBranch(state, word === 'endif')
      else {
        closeRule(state)
        const rest = line.slice(directive[0].length)
        if (word === 'undefine') state.variables.delete(rest.trim())
        if (word.endsWith('include')) yield* readIncludes(state, rest, depth)
      }
      continue
    }
    closeRule(state)
    if (/^[ \t]*\$[({]/.test(line) && line.includes('eval')) {
      yield* readEvaluated(state, line, depth)
    }
    // Make takes a line that starts with a tab for a recipe, never for a rule.
    if (!isRecipe) readRule(state, line)
  }
}

/** After a branch, a variable it set has a value only if make took the branch. */
function endBranch(state: State, closes: boolean): void {
  const branch = state.conditionals.at(-1)
  for (const name of branch ?? []) {
    state.variables.set(name, { text: UNKNOWN, simple: true })
  }
  branch?.clear()
  if (closes) state.conditionals.pop()
}

/** Skips the `define` at `start`, whose lines are text and no rules; returns its last line. */
function readDefine(state: State, lines: readonly string[], start: number): number {
  let end = start + 1
  for (let open = 1; end < lines.length; end++) {
    if (DEFINE_LINE.test(lines[end])) open++
    else if (ENDEF_LINE.test(lines[end]) && --open === 0) break
  }
  const name = DEFINED_NAME.exec(lines[start])?.[1]
  if (name !== undefined) {
    state.conditionals.at(-1)?.add(name)
    state.variables.set(name, { text: UNKNOWN, simple: true })
    state.defines.set(name, lines.slice(start + 1, end))
  }
  return end
}

/** The rules of each `define` that `$(eval $(call name,…))` on `line` instantiates, read once. */
function* readEvaluated(
  state: State,
  line: string,
  depth: number,
): Generator<MakeInclude, void, string[]> {
  if (state.evaluating) return
  state.evaluating = true
  for (const reference of line.matchAll(EVAL_REFERENCE)) {
    const body = state.defines.get(reference[1])
    if (body === undefined) continue
    state.defines.delete(reference[1])
    yield* readLines(state, body, depth)
    closeRule(state)
  }
  state.evaluating = false
}

function* readIncludes(
  state: State,
  text: string,
  depth: number,
): Generator<MakeInclude, void, string[]> {
  if (depth >= MAX_INCLUDE_DEPTH) return
  const names = words(expand(state, withoutComment(text), true))
    .map((name) => (name.startsWith(`${RUN_DIRECTORY}/`) ? name.slice(2) : name))
    .filter((name) => !HAS_STAND_IN.test(name) && !/^~|[%[]/.test(name))
    .slice(0, MAX_NAMES_PER_INCLUDE)
  if (names.length === 0) return
  for (const included of yield { names, depth }) {
    yield* readText(state, included, depth + 1)
    closeRule(state)
  }
}

/** `readMakefile` for a single file: its `include` lines are skipped. */
export function parseMakefile(text: string): ParsedMakefile {
  const steps = readMakefile(text)
  let step = steps.next()
  while (!step.done) step = steps.next([])
  return step.value
}

/**
 * The prerequisites a pattern rule needs to build `name`, with `%` replaced
 * by the stem, or null when the pattern does not match. The `%` stands for a
 * stem of at least one character.
 */
export function patternPrerequisitesFor(rule: MakePatternRule, name: string): string[] | null {
  // A pattern without a slash is matched against the file name alone, and the
  // directory goes in front of each prerequisite with a stem: `%.html:
  // src/%.md` builds `d/a.html` from `d/src/a.md`.
  const dir = rule.target.includes('/') ? '' : name.slice(0, name.lastIndexOf('/') + 1)
  const file = name.slice(dir.length)
  const at = rule.target.indexOf('%')
  const prefix = rule.target.slice(0, at)
  const suffix = rule.target.slice(at + 1)
  if (file.length <= prefix.length + suffix.length) return null
  if (!file.startsWith(prefix) || !file.endsWith(suffix)) return null
  const stem = file.slice(prefix.length, file.length - suffix.length)
  // GNU make puts the stem in place of the first `%` of each prerequisite
  // only; any later `%` is literal (`t%: p%.x%` builds `t1` from `p1.x%`).
  return rule.prerequisites.map((p) => {
    const i = p.indexOf('%')
    return i < 0 ? p : dir + p.slice(0, i) + stem + p.slice(i + 1)
  })
}
