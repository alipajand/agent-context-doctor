import { replacePattern, textFunction, type Work } from './makeFunctions.js'

/** A pattern rule with a recipe: `test-%: tests/test_%.py`. */
export type MakePatternRule = {
  target: string
  prerequisites: string[]
  /** A `::` rule: make does not build its prerequisites through other pattern rules. */
  terminal?: true
  /** From a template acd did not see evaluated: make may have the rule or not. */
  assumed?: true
}

/**
 * A match-anything rule (`%:`) whose recipe says which goals it builds: the
 * modes of `sphinx-build -M`, or the targets of the Makefile in `forwardTo`.
 */
export type MakeCatchAll = { prerequisites: string[]; terminal?: true; forwardTo?: string }

export type ParsedMakefile = {
  /** Targets of explicit rules, without a leading `./`, as make compares them. */
  targets: Set<string>
  /** Pattern rules that can build a target, except the match-anything `%`. */
  patterns: MakePatternRule[]
  /**
   * The match-anything rule, only when its recipe names the goals it builds:
   * one for each branch of a conditional that has it, of which make takes one.
   */
  catchAlls?: MakeCatchAll[]
  /**
   * Names that are only given a variable (`prod: ENV=production`). They have
   * no rule in the Makefile, but make's built-in rules may build them.
   */
  variableTargets: string[]
  /** Set when a limit kept part of the Makefile from being read. */
  incomplete?: true
}

/** Files an `include` names, relative to where make runs; names may hold `*` and `?`. */
export type MakeInclude = { names: string[]; depth: number }

/** The texts of included files; null for one that is there but was not read. */
export type IncludedTexts = readonly (string | null)[]

// Makefiles pull in others with `include`; a few levels are read.
const MAX_INCLUDE_DEPTH = 2
const MAX_NAMES_PER_INCLUDE = 20
// A Makefile with more pattern rules than this is read for the first ones.
const MAX_PATTERN_RULES = 100
// Variables and functions are followed this deep, and only up to this much text
// for each value and for a whole Makefile, so `A = $(B)$(B)` chains stay bounded.
const MAX_EXPANSION_DEPTH = 10
const MAX_VALUE_LENGTH = 64 * 1024
const MAX_EXPANDED_LENGTH = 4 * 1024 * 1024
// How deep `$(eval …)` is followed through references and into text that evaluates more.
const MAX_EVAL_DEPTH = 20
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
const SUBSTITUTION = /^[^\s:#=,$(){}]+:/
const REFERENCE = /\$(?:[({](?:(?:call|value)[ \t]+)?([^\s:#=,$(){}]+)|([^\s:#=,$(){}]))/g
const ONLY_REFERENCE = /^\$[({](?:(?:call|value)[ \t]+)?([^\s:#=,$(){}]+)[,)}]/
// `$(call $(1),x)` and `$($(NAME))`: which variable it reads depends on another one.
const COMPUTED = /\$[({](?:(?:call|value)[ \t]+)?[^\s:#=,$(){}]*\$/g
const EVAL = /\$[({]eval[ \t]/
const FOREACH_VARIABLE = /\$[({]foreach[ \t]+([^\s:#=,$(){}]+)[ \t]*,/g
// A line that only prints.
const PRINTS = /^[ \t]*\$[({](?:info|warning|error)[ \t]/

// Variables GNU make defines itself or that the environment normally sets, so
// a `?=` for one does not decide its value.
const PRESET_VARIABLES = new Set(
  'AR ARFLAGS AS CC CFLAGS CO CPP CPPFLAGS CURDIR CXX CXXFLAGS F77 FC FFLAGS HOME HOSTNAME LANG LD LDFLAGS LEX LINT LOGNAME M2C MAKE MAKEFILES MAKEFILE_LIST MAKEFLAGS MAKELEVEL OLDPWD OS PATH PC PWD RM SHELL SUFFIXES TERM TMPDIR USER VPATH YACC'.split(
    ' ',
  ),
)

type Variable = { text: string; simple: boolean }

const UNKNOWN_VALUE: Variable = { text: UNKNOWN, simple: true }

type OpenRule = {
  /** Pattern targets of the rule, `%` included; explicit ones are recorded at once. */
  patterns: string[]
  /** Null when a prerequisite cannot be resolved. */
  prerequisites: string[] | null
  /** The prerequisites with the `|` before order-only ones, as make compares rules. */
  written: string
  terminal: boolean
  recipe: string[]
  /** How many rules came before it, and before the branch of a conditional it is in. */
  order: number
  branchStart: number
}

/** A branch of a conditional: the names it sets and how many rules came before it. */
type Branch = { names: Set<string>; start: number }

type State = {
  parsed: ParsedMakefile
  /** Pattern rules with a recipe, in order. */
  implicit: (OpenRule & { prerequisites: string[] })[]
  implicitTargets: number
  variables: Map<string, Variable>
  /** Variables set with `override`, which later assignments without it do not change. */
  overridden: Set<string>
  /** The open conditionals; which branch make takes is not known. */
  conditionals: Branch[]
  /** How many rules were read. */
  rules: number
  defines: Map<string, string[]>
  /** The text of each `define` that no `$(eval …)` was seen to read. */
  unevaluated: Set<string[]>
  recipePrefix: string
  rule: OpenRule | null
  /** How much more text variables may expand to. */
  expandable: number
  /** Bounds of what functions return and compare. */
  work: Work
  /** How much more text may be looked through and read for `$(eval …)`. */
  evaluable: number
  evalDepth: number
  /** The texts being read, so one that calls itself is read once. */
  reading: Set<string>
  /** Whether the text of a variable holds an `$(eval …)`. */
  variablesEvaluate: boolean
  /** Names set by the evaluated text being read, or null outside of one. */
  assigned: Set<string> | null
  /** Names given a target-specific variable, and whether a line holds them as they are. */
  variableTargets: Map<string, boolean>
  phony: Set<string>
  /** Whether something that may define any target could not be read. */
  unread: boolean
  /** Whether an `$(eval …)` reads text acd cannot tell, so maybe that of any `define`. */
  unresolved: boolean
  /** Whether the text being read is a `define` that make may not evaluate. */
  assuming: boolean
}

/**
 * The arguments of a function in `text`, at most `count`: a further comma is
 * part of the last one. Only brackets of the kind around the call nest.
 */
function splitArguments(text: string, open: string, count: number): string[] {
  const close = open === '(' ? ')' : '}'
  const found: string[] = []
  let depth = 0
  let from = 0
  for (let i = 0; i < text.length && found.length < count - 1; i++) {
    if (text[i] === open) depth++
    else if (text[i] === close) depth--
    else if (text[i] === ',' && depth === 0) {
      found.push(text.slice(from, i))
      from = i + 1
    }
  }
  return [...found, text.slice(from)]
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
 * function other than those of `makeFunctions.ts` and `foreach`, the
 * environment or a variable that is not set is `UNKNOWN`, which only spoils
 * the words it is part of. With `globs`, `$(wildcard a/*.mk)` is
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
    out += expandReference(state, name, open, globs, depth)
    if (out.length > MAX_VALUE_LENGTH) return UNKNOWN
  }
  out += text.slice(from)
  state.expandable -= out.length
  return out.length > MAX_VALUE_LENGTH ? UNKNOWN : out
}

function expandReference(
  state: State,
  name: string,
  open: string,
  globs: boolean,
  depth: number,
): string {
  const call = /^([a-z-]+)[ \t]+/.exec(name)
  if (call) {
    const text = name.slice(call[0].length)
    if (call[1] === 'wildcard') {
      return globs ? ` ${expand(state, text, globs, depth + 1)} ` : EXISTING_FILES
    }
    if (call[1] === 'foreach') return expandForeach(state, splitArguments(text, open, 3), depth)
    const known = textFunction(call[1])
    if (known === undefined) return UNKNOWN
    const values = splitArguments(text, open, known.arguments).map((argument) =>
      expand(state, argument, false, depth + 1),
    )
    if (values.length < known.arguments || values.some((v) => HAS_STAND_IN.test(v))) return UNKNOWN
    return known.apply(values, state.work) ?? UNKNOWN
  }
  if (SUBSTITUTION.test(name)) return expandSubstitution(state, name, depth)
  if (!VARIABLE_NAME.test(name)) return UNKNOWN
  const variable = state.variables.get(name)
  if (variable === undefined) return name === 'CURDIR' ? RUN_DIRECTORY : UNKNOWN
  if (variable.simple) return variable.text
  return expand(state, variable.text, globs, depth + 1)
}

/** `$(NAME:.c=.o)` and `$(NAME:%.c=%.o)`. */
function expandSubstitution(state: State, reference: string, depth: number): string {
  // Make expands the whole reference before it looks for the `=`.
  const expanded = expand(state, reference, false, depth + 1)
  const parts = /^([^:]+):([^=]*)=(.*)$/s.exec(expanded)
  if (HAS_STAND_IN.test(expanded) || parts === null) return UNKNOWN
  const [, name, from, to] = parts
  const text = expandReference(state, name, '(', false, depth)
  if (HAS_STAND_IN.test(text)) return UNKNOWN
  const replaced = from.includes('%')
    ? replacePattern(from, to, text, state.work)
    : replacePattern(`%${from}`, `%${to}`, text, state.work)
  return replaced ?? UNKNOWN
}

/** `$(foreach name,list,text)`, unless `text` uses something that is not known. */
function expandForeach(state: State, [variable, list, text]: string[], depth: number): string {
  if (text === undefined) return UNKNOWN
  const name = expand(state, variable, false, depth + 1).trimStart()
  const values = expand(state, list, false, depth + 1)
  if (!VARIABLE_NAME.test(name) || HAS_STAND_IN.test(name + values)) return UNKNOWN
  const outer = state.variables.get(name)
  let out = ''
  let separator = ''
  for (const value of words(values)) {
    state.expandable -= text.length + 1
    state.variables.set(name, { text: value, simple: true })
    const expanded = expand(state, text, false, depth + 1)
    out += separator + expanded
    separator = ' '
    if (HAS_STAND_IN.test(expanded) || out.length > MAX_VALUE_LENGTH || state.expandable < 0) {
      out = UNKNOWN
      break
    }
  }
  if (outer === undefined) state.variables.delete(name)
  else state.variables.set(name, outer)
  return out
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

function assign(
  state: State,
  name: string,
  operator: string,
  text: string,
  override = false,
): void {
  if (name === '.RECIPEPREFIX') {
    // `.RECIPEPREFIX +=` is an idiom for a space.
    const prefix = expand(state, text)[0] ?? (operator === '+=' ? ' ' : '\t')
    state.recipePrefix = prefix === UNKNOWN ? '\t' : prefix
    return
  }
  if (state.overridden.has(name) && !override) return
  const before = state.variables.get(name)
  // `override V ?= b` does nothing when V is set. When it is not known whether
  // it is, V stays unknown whatever a later line assigns.
  if (override && (operator !== '?=' || before === undefined || before.text === UNKNOWN)) {
    state.overridden.add(name)
  }
  // Make expands evaluated text before it sets what the text assigns, so the
  // rest of that text still sees the old value.
  if (state.assigned !== null) {
    state.assigned.add(name)
    return
  }
  if (name === 'VPATH') state.unread = true
  state.conditionals.at(-1)?.names.add(name)
  state.defines.delete(name)
  if (EVAL.test(text)) state.variablesEvaluate = true
  const known = state.variables.get(name)
  const recursive = { text: text.length > MAX_VALUE_LENGTH ? UNKNOWN : text, simple: false }
  if (operator === '!=') {
    state.variables.set(name, UNKNOWN_VALUE)
  } else if (operator === '?=') {
    if (known !== undefined) return
    const preset = PRESET_VARIABLES.has(name)
    state.variables.set(name, preset ? UNKNOWN_VALUE : recursive)
  } else if (operator === '+=') {
    if (known === undefined) {
      const preset = PRESET_VARIABLES.has(name)
      state.variables.set(name, preset ? UNKNOWN_VALUE : recursive)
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
 * The index of the character that ends the names at the start of `line`: the
 * colon of a rule, the `=` of an assignment, `;` or `#`; -1 without one.
 * Those inside `$(SRC:.c=.o)` and escaped ones do not count.
 */
function endOfNames(line: string): number {
  for (let i = 0; i < line.length; i++) {
    const char = line[i]
    if (char === '\\') i++
    else if (char === '$') {
      if (line[i + 1] === '(' || line[i + 1] === '{') {
        i = closingBracket(line, i + 1)
        if (i === -1) return -1
      } else i++
    } else if (char === ':' || char === '=' || char === ';' || char === '#') return i
  }
  return -1
}

/** `text` with each reference replaced by `UNKNOWN`. */
function withoutReferences(text: string): string {
  let out = ''
  let from = 0
  for (let at = text.indexOf('$'); at !== -1; at = text.indexOf('$', from)) {
    out += text.slice(from, at) + UNKNOWN
    const end = /[({]/.test(text[at + 1] ?? '') ? closingBracket(text, at + 1) : at + 1
    if (end === -1) return out
    from = end + 1
  }
  return out + text.slice(from)
}

/** Reads the rule on `line`, if it is one; false when `line` is no assignment either. */
function readRule(state: State, line: string): boolean {
  const colon = endOfNames(line)
  if (line[colon] === '=') return true
  if (line[colon] !== ':') return false
  const terminal = line[colon + 1] === ':'
  const rest = line.slice(terminal ? colon + 2 : colon + 1)
  if (/^:?=/.test(rest)) return true
  const rule: OpenRule = {
    patterns: [],
    prerequisites: null,
    written: '',
    terminal,
    recipe: [],
    order: state.rules++,
    branchStart: state.conditionals.at(-1)?.start ?? 0,
  }
  state.rule = rule
  const setsVariable = VARIABLE_AFTER_COLON.test(rest)
  const end = rest.search(/[#;]/)
  const needs = end === -1 ? rest : rest.slice(0, end)

  // `a b &: c` builds its targets together, and `a\ b` is one name, which no
  // goal acd reads can be.
  const list = line
    .slice(0, colon)
    .replace(/&$/, '')
    .replace(/\\[ \t]/g, UNKNOWN)
  const literal = setsVariable && new Set(words(withoutReferences(list)))
  for (const word of words(expand(state, list))) {
    if (HAS_STAND_IN.test(word)) state.unread = true
    else if (word === '.PHONY') readPhony(state, needs)
    else if (SPECIAL_TARGET.test(word)) state.unread ||= word === '.DEFAULT'
    else if (word.includes('%')) {
      if (!setsVariable) rule.patterns.push(word)
    } else if (!/^~|[*?[]/.test(word)) {
      const name = makeTargetName(word.replace(/\\([:#])/g, '$1'))
      if (literal) {
        const seen = state.variableTargets.get(name) ?? false
        state.variableTargets.set(name, seen || literal.has(word))
      } else state.parsed.targets.add(name)
    }
  }
  if (rule.patterns.length === 0) return true
  if (rest[end] === ';') rule.recipe.push(rest.slice(end + 1))
  const expanded = words(expand(state, needs))
  rule.written = expanded.join(' ')
  rule.prerequisites = resolvedNames(expanded)
  return true
}

function readPhony(state: State, needs: string): void {
  for (const word of words(expand(state, needs))) {
    if (HAS_STAND_IN.test(word)) state.unread = true
    else state.phony.add(makeTargetName(word))
  }
}

/** The names of prerequisites, or null when one of them is not known. */
function resolvedNames(expanded: readonly string[]): string[] | null {
  const names: string[] = []
  for (const word of expanded) {
    if (word === '|' || word === EXISTING_FILES) continue
    const name = word.startsWith(`${RUN_DIRECTORY}/`) ? word.slice(2) : word
    if (HAS_STAND_IN.test(name)) return null
    names.push(name)
  }
  return names
}

/** Records the pattern targets of the open rule, now that its recipe is known. */
function closeRule(state: State): void {
  const { rule } = state
  state.rule = null
  if (rule === null || rule.patterns.length === 0) return
  const { patterns, prerequisites, written, recipe } = rule
  if (recipe.length > 0 && patterns.includes('%')) state.unread = true
  if (prerequisites === null) {
    state.unread = true
    return
  }
  if (state.assuming) {
    if (recipe.length === 0 || patterns.includes('%')) return
    for (const target of patterns) {
      if (++state.implicitTargets > MAX_PATTERN_RULES) return
      state.parsed.patterns.push({ target, prerequisites, assumed: true })
    }
    return
  }
  // A rule takes the place of the first one with the same prerequisites and
  // one of its patterns as the only target; without a recipe it cancels it.
  // Inside a conditional it may not, unless the first one is in the same branch.
  const isReplaced = (old: OpenRule): boolean =>
    old.order >= rule.branchStart &&
    old.written === written &&
    old.patterns.every((p) => p === old.patterns[0]) &&
    patterns.includes(old.patterns[0])
  const pattern = state.implicit.find(isReplaced)?.patterns[0]
  if (pattern !== undefined) {
    // More than one only from branches of a conditional, of which make took one.
    state.implicit = state.implicit.filter((old) => {
      if (!isReplaced(old) || old.patterns[0] !== pattern) return true
      state.implicitTargets -= old.patterns.length
      return false
    })
  }
  if (recipe.length === 0) return
  state.implicitTargets += patterns.length
  if (state.implicitTargets > MAX_PATTERN_RULES) {
    state.implicitTargets -= patterns.length
    state.unread = true
  } else {
    state.implicit.push({ ...rule, prerequisites })
  }
}

/** The result, once the whole Makefile is read. */
function finish(state: State): ParsedMakefile {
  const { parsed } = state
  if (state.evaluable < 0) parsed.incomplete = true
  const catchAlls = state.implicit.filter((rule) => rule.patterns.includes('%'))
  for (const { patterns, prerequisites, terminal } of state.implicit) {
    // Make drops a match-anything rule for a name that a more specific
    // pattern matches, also when that is another target of the same rule.
    if (patterns.includes('%') && !terminal) continue
    for (const target of patterns) {
      if (target === '%') continue
      parsed.patterns.push({ target, prerequisites, ...(terminal ? { terminal } : {}) })
    }
  }
  // Which of several match-anything rules make takes is not worked out, except
  // that only one of the branches of a conditional has it.
  const alternatives = catchAlls.every(
    ({ patterns, written }) => patterns.length === 1 && written === catchAlls[0].written,
  )
  for (const { prerequisites, terminal, recipe } of alternatives ? catchAlls : []) {
    const goals = catchAllGoals(recipe)
    if (goals === null) continue
    parsed.catchAlls ??= []
    parsed.catchAlls.push({ prerequisites, ...(terminal ? { terminal } : {}), ...goals })
  }
  for (const [name, literal] of state.variableTargets) {
    if (parsed.targets.has(name)) continue
    // Make has nothing to do for a phony target without a rule, and the rule
    // may be in what acd could not read.
    if ((state.unread && literal) || state.phony.has(name)) parsed.targets.add(name)
    else parsed.variableTargets.push(name)
  }
  return parsed
}

const GOAL = String.raw`["']?\$(?:@|\(@\)|\{@\})["']?`
const PYTHON = String.raw`(?:python3?|\$\(PYTHON3?\)|\$\{PYTHON3?\})`
// `sphinx-build` reads `-M` only as its first argument.
const SPHINX_MODE = new RegExp(
  String.raw`^[ \t@+-]*(?:(?:uv|poetry)[ \t]+run[ \t]+)?(?:["']?(?:\$\(SPHINXBUILD\)|\$\{SPHINXBUILD\}|(?:[\w.$(){}/-]*/)?sphinx-build)["']?|${PYTHON}[ \t]+-m[ \t]+sphinx(?:[.]cmd[.]build)?)[ \t]+-M[ \t]+${GOAL}(?=[ \t]|$)`,
)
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
  if (lines.some((line) => SPHINX_MODE.test(line))) return {}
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
 * conditional and in text that `$(eval …)` reads. A pattern rule counts only
 * with a recipe and when all its prerequisites are known. The match-anything
 * rule `%` counts only in the forms of `catchAllGoals`. Recipes are not run
 * and functions that look outside the Makefile not evaluated. A name that is
 * only given a variable counts when its rule may be in something that could not
 * be read, and the text of a `define` that is not seen to be evaluated when an
 * `$(eval …)` reads something acd cannot tell.
 */
export function* readMakefile(text: string): Generator<MakeInclude, ParsedMakefile, IncludedTexts> {
  const state: State = {
    parsed: { targets: new Set(), patterns: [], variableTargets: [] },
    implicit: [],
    implicitTargets: 0,
    variables: new Map(),
    overridden: new Set(),
    conditionals: [],
    rules: 0,
    defines: new Map(),
    unevaluated: new Set(),
    recipePrefix: '\t',
    rule: null,
    expandable: MAX_EXPANDED_LENGTH,
    work: { length: MAX_VALUE_LENGTH, left: MAX_EXPANDED_LENGTH },
    evaluable: MAX_EXPANDED_LENGTH,
    evalDepth: 0,
    reading: new Set(),
    variablesEvaluate: false,
    assigned: null,
    variableTargets: new Map(),
    phony: new Set(),
    unread: false,
    unresolved: false,
    assuming: false,
  }
  yield* readText(state, text, 0)
  closeRule(state)
  if (state.unresolved) yield* readUnevaluated(state)
  return finish(state)
}

type Reading = Generator<MakeInclude, void, IncludedTexts>

function* readText(state: State, text: string, depth: number): Reading {
  const lines = text.replace(STAND_INS, '').replace(/\r\n/g, '\n').split('\n')
  yield* readLines(state, joinContinued(lines), depth)
}

/**
 * Joins lines that end in `\`, with one space for the blanks around the break.
 * Make keeps those blanks in a recipe, where they make no difference here.
 */
function joinContinued(lines: readonly string[]): string[] {
  const joined: string[] = []
  for (let i = 0; i < lines.length; i++) {
    const parts: string[] = []
    for (; ; i++) {
      const line = parts.length === 0 ? lines[i] : lines[i].replace(/^[ \t]+/, '')
      let end = line.length
      while (line[end - 1] === '\\') end--
      const slashes = line.length - end
      if (slashes % 2 === 0 || i === lines.length - 1) {
        parts.push(line)
        break
      }
      // An escaped `\` stays, and so does the tab a recipe line starts with.
      if (slashes > 1) end += (slashes - 1) / 2
      else while (end > 1 && (line[end - 1] === ' ' || line[end - 1] === '\t')) end--
      if (end > 0 || parts.length === 0) parts.push(line.slice(0, end))
    }
    joined.push(parts.join(' '))
  }
  return joined
}

function* readLines(state: State, lines: readonly string[], depth: number): Reading {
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
      const [matched, modifiers, name, operator] = assignment
      const value = withoutComment(line.slice(matched.length)).replace(/^[ \t]+/, '')
      // `=` and `?=` keep the text; the others expand it here.
      const expands =
        operator === '+=' ? state.variables.get(name)?.simple : !/^\??=$/.test(operator)
      if (expands) yield* readEvaluated(state, value, depth)
      assign(state, name, operator, value.replace(/\\#/g, '#'), modifiers.includes('override'))
      continue
    }
    if (DEFINE_LINE.test(line)) {
      closeRule(state)
      i = readDefine(state, lines, i)
      continue
    }
    const directive = DIRECTIVE.exec(line)
    if (directive) {
      yield* readEvaluated(state, line, depth)
      yield* readDirective(state, directive[1], line.slice(directive[0].length), depth)
      continue
    }
    // Make expands evaluated text before it reads the lines, so there a
    // reference may stand for several, also for the recipe of the rule above.
    const lineReferences = state.assigned === null || isRecipe ? null : onlyReferences(line)
    if (lineReferences !== null) {
      yield* readReferences(state, lineReferences, depth)
      continue
    }
    closeRule(state)
    const evaluated = yield* readEvaluated(state, line, depth)
    // Make takes a line that starts with a tab for a recipe, never for a rule.
    if (isRecipe) continue
    // `$(RULE)` is read as the line it stands for.
    const rule = lineBehind(state, line)
    if (readRule(state, rule) || PRINTS.test(rule)) continue
    if (state.assigned !== null || HAS_STAND_IN.test(rule)) setUnresolved(state)
    else if (!evaluated && rule.includes('$')) {
      state.unread = true
      const calls =
        onlyReferences(rule)?.filter(({ text }) => /^(?:call[ \t]|[^\s:,]*\$)/.test(text)) ?? []
      if (calls.some(({ text }) => calledText(state, text) === null)) setUnresolved(state)
    }
  }
}

/** Reads each `define` that was not seen to be evaluated, for the rules make may read there. */
function* readUnevaluated(state: State): Reading {
  state.assuming = true
  state.assigned = new Set()
  for (const lines of state.unevaluated) {
    const length = lines.reduce((sum, line) => sum + line.length + 1, 0)
    if (!spend(state, length)) break
    yield* readLines(state, lines, 0)
    closeRule(state)
  }
}

function setUnresolved(state: State): void {
  state.unread = true
  state.unresolved = true
}

function* readDirective(state: State, word: string, rest: string, depth: number): Reading {
  if (word.startsWith('if')) state.conditionals.push({ names: new Set(), start: state.rules })
  else if (word === 'else' || word === 'endif') endBranch(state, word === 'endif')
  else {
    closeRule(state)
    const undefines = /^[ \t]+undefine[ \t]+(.*)/.exec(rest)
    if (word === 'override' && undefines) state.variables.delete(undefines[1].trim())
    if (word === 'undefine' && !state.overridden.has(rest.trim())) {
      state.variables.delete(rest.trim())
      state.defines.delete(rest.trim())
    }
    // Built-in rules then also find their sources in other directories.
    if (word === 'vpath') state.unread = true
    if (word.endsWith('include')) yield* readIncludes(state, rest, depth)
  }
}

/** After a branch, a variable it set has a value only if make took the branch. */
function endBranch(state: State, closes: boolean): void {
  const branch = state.conditionals.at(-1)
  for (const name of branch?.names ?? []) state.variables.set(name, UNKNOWN_VALUE)
  if (closes) state.conditionals.pop()
  else if (branch !== undefined) {
    branch.names.clear()
    branch.start = state.rules
  }
}

/** Skips the `define` at `start`, whose lines are text and no rules; returns its last line. */
function readDefine(state: State, lines: readonly string[], start: number): number {
  let end = start + 1
  for (let open = 1; end < lines.length; end++) {
    if (DEFINE_LINE.test(lines[end])) open++
    else if (ENDEF_LINE.test(lines[end]) && --open === 0) break
  }
  const name = DEFINED_NAME.exec(lines[start])?.[1]
  if (name === undefined) state.unevaluated.add(lines.slice(start + 1, end))
  const override = lines[start].trimStart().startsWith('override')
  if (name !== undefined && (override || !state.overridden.has(name))) {
    if (override) state.overridden.add(name)
    const inBranch = state.conditionals.at(-1)
    inBranch?.names.add(name)
    state.variables.set(name, UNKNOWN_VALUE)
    const body = lines.slice(start + 1, end)
    const other = state.defines.get(name)
    // Either branch of a conditional may be the one that defines it.
    if (inBranch !== undefined && other !== undefined) for (const line of body) other.push(line)
    else state.defines.set(name, body)
    state.unevaluated.add(state.defines.get(name) ?? body)
    state.variablesEvaluate ||= body.some((line) => EVAL.test(line))
  }
  return end
}

/** The text of a variable before it is expanded, or null when it is not known. */
function textOf(state: State, name: string): string | null {
  if (state.evaluable < 0) return null
  const text = state.defines.get(name)?.join('\n') ?? state.variables.get(name)?.text ?? UNKNOWN
  return text !== UNKNOWN && spend(state, text.length) ? text : null
}

function spend(state: State, length: number): boolean {
  state.evaluable -= length + 1
  if (state.evaluable < 0) state.unread = true
  return state.evaluable >= 0
}

/**
 * The text a line that is only `$(NAME)` stands for, or the line itself. Make
 * reads that as one line: a rule in its first, and no other rules.
 */
function lineBehind(state: State, line: string): string {
  let text = line
  for (let depth = 0; depth < MAX_EXPANSION_DEPTH; depth++) {
    const reference = text.trim()
    const name = ONLY_REFERENCE.exec(reference)?.[1]
    if (name === undefined || closingBracket(reference, 1) !== reference.length - 1) return text
    const first = textOf(state, name)
      ?.split('\n')
      .find((l) => l.trim() !== '')
    if (first === undefined) return text
    text = first
  }
  return line
}

/**
 * Reads what each `$(eval …)` evaluates that make runs when it expands
 * `text`, also through the variables in it, and says whether there is any.
 */
function* readEvaluated(
  state: State,
  text: string,
  depth: number,
  followed = 0,
): Generator<MakeInclude, boolean, IncludedTexts> {
  if (!text.includes('$') || (!state.variablesEvaluate && !EVAL.test(text))) return false
  if (!spend(state, text.length)) return true
  if (followed > MAX_EXPANSION_DEPTH) {
    state.unread = true
    return true
  }
  const restore = hideLoopVariables(state, text)
  let evaluates = false
  let around = ''
  let from = 0
  for (const match of text.matchAll(new RegExp(EVAL, 'g'))) {
    if (match.index < from) continue
    const end = closingBracket(text, match.index + 1)
    if (end === -1) break
    around += text.slice(from, match.index)
    from = end + 1
    evaluates = true
    yield* readCode(state, text.slice(match.index + match[0].length, end), depth)
  }
  if (state.variablesEvaluate) {
    around += text.slice(from)
    for (const call of around.matchAll(COMPUTED)) {
      const end = closingBracket(around, call.index + 1)
      if (end === -1 || !spend(state, end - call.index)) break
      const behind = calledText(state, around.slice(call.index + 2, end))
      if (behind === null) {
        // Any other unknown name is far more often that of a plain value.
        if (call[0].includes('call')) setUnresolved(state)
      } else if (yield* readEvaluated(state, behind, depth, followed + 1)) evaluates = true
    }
    for (const [, name, letter] of around.matchAll(REFERENCE)) {
      const behind = textOf(state, name ?? letter)
      if (behind !== null && (yield* readEvaluated(state, behind, depth, followed + 1))) {
        evaluates = true
      }
    }
  }

  restore()
  return evaluates
}

/** Makes the variables that `$(foreach …)` sets in `text` unknown, until the result is called. */
function hideLoopVariables(state: State, text: string): () => void {
  const hidden: Variable = { text: UNKNOWN, simple: true }
  const outer = new Map<string, Variable | undefined>()
  for (const [, name] of text.matchAll(FOREACH_VARIABLE)) {
    if (outer.has(name)) continue
    outer.set(name, state.variables.get(name))
    state.variables.set(name, hidden)
  }
  return () => {
    for (const [name, variable] of outer) {
      if (state.variables.get(name) !== hidden) continue
      if (variable === undefined) state.variables.delete(name)
      else state.variables.set(name, variable)
    }
  }
}

/** Reads the argument of an `$(eval …)`. */
function* readCode(state: State, code: string, depth: number): Reading {
  const outer = state.assigned
  state.assigned = new Set()
  closeRule(state)
  yield* readExpanded(state, code, depth)
  closeRule(state)
  forgetAssigned(state)
  state.assigned = outer
}

/** Reads the lines that evaluated `text` holds or that its references stand for. */
function* readExpanded(state: State, text: string, depth: number): Reading {
  if (state.evalDepth >= MAX_EVAL_DEPTH || !spend(state, text.length)) {
    setUnresolved(state)
    return
  }
  state.evalDepth++
  const references = onlyReferences(text)
  if (references === null) yield* readLines(state, text.split('\n'), depth)
  else yield* readReferences(state, references, depth)
  state.evalDepth--
}

type Reference = { open: string; text: string }

// Functions whose result is one of their arguments, or several: how many come
// before those, and how many arguments there are.
const RESULTS = new Map([
  ['foreach', [2, 3]],
  ['if', [1, 3]],
  ['or', [0, 20]],
  ['and', [0, 20]],
  ['strip', [0, 1]],
])

/**
 * The outermost references of `text`, without their brackets, or null when it
 * holds anything else. `$$(` counts too: the text is expanded more than once.
 */
function onlyReferences(text: string): Reference[] | null {
  const found: Reference[] = []
  for (let i = 0; i < text.length; i++) {
    if (text[i] === ' ' || text[i] === '\t' || text[i] === '\n') continue
    if (text[i] !== '$' || i === text.length - 1) return null
    const open = text[i + 1]
    if (open === '$') continue
    const end = open === '(' || open === '{' ? closingBracket(text, i + 1) : i + 1
    if (end === -1) return null
    found.push({ open, text: end === i + 1 ? open : text.slice(i + 2, end) })
    i = end
  }
  return found
}

/** The variable that `NAME` or `call NAME,…` refers to, or null when that is not known. */
function calledName(state: State, reference: string): string | null {
  const [called] = splitArguments(reference.replace(/^(?:call|value)[ \t]+/, ''), '(', 2)
  const name = expand(state, called).trim()
  return VARIABLE_NAME.test(name) && !HAS_STAND_IN.test(name) ? name : null
}

function calledText(state: State, reference: string): string | null {
  const name = calledName(state, reference)
  return name === null ? null : textOf(state, name)
}

/** Reads the text that each reference in evaluated text stands for. */
function* readReferences(state: State, references: readonly Reference[], depth: number): Reading {
  for (const { open, text } of references) {
    const [matched, name] = /^([a-z-]+)[ \t]+/.exec(text) ?? ['', 'call']
    const rest = text.slice(matched.length)
    if (/^(?:info|warning|error)$/.test(name)) continue
    if (name === 'eval') yield* readCode(state, rest, depth)
    else if (matched !== '' && RESULTS.has(name)) {
      const [skipped, count] = RESULTS.get(name) ?? [0, 1]
      const restore = hideLoopVariables(state, `$(${text})`)
      for (const result of splitArguments(rest, open, count).slice(skipped)) {
        yield* readExpanded(state, result, depth)
      }
      restore()
    } else {
      const called = /^(?:call|value)$/.test(name) ? calledName(state, text) : null
      const behind = called === null ? null : textOf(state, called)
      const lines = called === null ? undefined : state.defines.get(called)
      if (lines !== undefined) state.unevaluated.delete(lines)
      if (behind === null) setUnresolved(state)
      else if (!state.reading.has(behind)) {
        state.reading.add(behind)
        yield* readExpanded(state, behind, depth)
        state.reading.delete(behind)
      }
    }
  }
}

/** How often and in which order evaluated text sets a variable is not worked out. */
function forgetAssigned(state: State): void {
  for (const name of state.assigned ?? []) {
    state.conditionals.at(-1)?.names.add(name)
    state.variables.set(name, UNKNOWN_VALUE)
    state.defines.delete(name)
  }
}

function* readIncludes(state: State, text: string, depth: number): Reading {
  forgetAssigned(state)
  const listed = words(expand(state, withoutComment(text), true))
  const names = listed
    .map((name) => (name.startsWith(`${RUN_DIRECTORY}/`) ? name.slice(2) : name))
    .filter((name) => !HAS_STAND_IN.test(name) && !/^~|[%[]/.test(name))
    .slice(0, MAX_NAMES_PER_INCLUDE)
  if (names.length < listed.length) state.unread = true
  if (names.length === 0) return
  if (depth >= MAX_INCLUDE_DEPTH) {
    state.unread = true
    return
  }
  for (const included of yield { names, depth }) {
    if (included === null) state.unread = true
    else yield* readText(state, included, depth + 1)
    closeRule(state)
  }
}

/**
 * The prerequisites a pattern rule needs to build `name`, with `%` replaced
 * by the stem, or null when the pattern does not match. The `%` stands for at
 * least one character, which may be that of the directory: `%-x` builds `d/-x`.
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
  const fixed = prefix.length + suffix.length
  if (file.length < fixed || name.length === fixed) return null
  if (!file.startsWith(prefix) || !file.endsWith(suffix)) return null
  const stem = file.slice(prefix.length, file.length - suffix.length)
  // GNU make puts the stem in place of the first `%` of each prerequisite
  // only; any later `%` is literal (`t%: p%.x%` builds `t1` from `p1.x%`).
  return rule.prerequisites.map((p) => {
    const i = p.indexOf('%')
    return i < 0 ? p : dir + p.slice(0, i) + stem + p.slice(i + 1)
  })
}
