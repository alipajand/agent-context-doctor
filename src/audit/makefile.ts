import { replacePattern, textFunction, type TextFunction, type Work } from './makeFunctions.js'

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
  /** The match-anything rule, only when its recipe names the goals it builds. */
  catchAll?: MakeCatchAll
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
// A `$(call …)` with more arguments than this is not known.
const MAX_CALL_ARGUMENTS = 100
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
// Evaluated text that is one of two, as in `$(if $(X),a,b)`: around and between them.
const EITHER = '\u0004'
const OR = '\u0005'
const END_EITHER = '\u0006'
const CHOICE_MARKS = /[\u0004-\u0006]/g
const CHOICE_LINE = /^(?:ifdef \u0001|else|endif)$/
const STAND_INS = /[\u0001-\u0006]/g
const HAS_STAND_IN = /[\u0001-\u0006]/
// A `$` is left for make's secondary expansion, and what a line break in a
// list does differs between versions of make.
const UNREADABLE_NAME = /[\u0001-\u0006$\n]/
const UNREADABLE_LIST = /[\u0001-\u0006\n]/

const ASSIGNMENT =
  /^[ \t]*((?:(?:override|export|private)[ \t]+)*)([^\s:#=!?+$(){}]+)[ \t]*(\?=|\+=|!=|:{0,3}=)/
// `%-docker: ARCH=amd64` sets a variable for matching targets; it is no rule.
const VARIABLE_AFTER_COLON = /^\s*(?:(?:override|export|private)\s+)*[\w.-]+\s*(?::{1,3}|[+?!])?=/
const DIRECTIVE =
  /^[ \t]*(ifeq|ifneq|ifdef|ifndef|else|endif|define|endef|undefine|export|unexport|vpath|override|private|-?s?include)(?=[ \t]|$)/
const DEFINED_NAME = /^[ \t]*(?:override[ \t]+)?define[ \t]+([^\s:#=!?+$(){}]+)[ \t]*([^\s#]?)/
const DEFINE_LINE = /^[ \t]*(?:override[ \t]+)?define(?=[ \t])/
const ENDEF_LINE = /^[ \t]*endef(?=[ \t#]|$)/
const SPECIAL_TARGET = /^\.[A-Z_]+$/
const MODIFIERS = /^[ \t]*((?:(?:override|export|private)[ \t]+)*)/
const VARIABLE_NAME = /^[^\s:#=,$(){}]+$/
const EVAL = /\$[({]eval[ \t]/
const FUNCTION = /^([a-z-]+)[ \t]+/
// Functions of GNU make 3.81 that are not in `makeFunctions.ts`.
const OTHER_FUNCTIONS = new Set(
  'abspath and call error eval findstring firstword flavor foreach if info join lastword or origin realpath shell suffix value warning wildcard word wordlist words'.split(
    ' ',
  ),
)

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
  /** The calls being expanded and texts being read, so one that repeats itself is followed once. */
  active: Set<string>
  /** The most arguments that a `$(call …)` around the text being expanded has. */
  callArguments: number
  includeDepth: number
  /** Whether the text of a variable holds an `$(eval …)`. */
  variablesEvaluate: boolean
  /** Names given a target-specific variable, and whether a line holds them as they are. */
  variableTargets: Map<string, boolean>
  phony: Set<string>
  /** Loop variables and arguments of a call, which hide variables of the same name. */
  scope: Map<string, Variable>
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
 * What an expansion is for: a part of a line, or the names of an `include`,
 * where `$(wildcard a/*.mk)` is its patterns, for a caller that lists files
 * itself. The others also read what each `$(eval …)` in the text evaluates:
 * for an argument, a line with nothing but the text, or text that
 * `$(eval …)` reads.
 */
type Purpose = 'value' | 'include' | 'argument' | 'line' | 'code'

type Expansion = Generator<MakeInclude, string, IncludedTexts>

const evaluates = (purpose: Purpose): boolean => purpose !== 'value' && purpose !== 'include'
const isText = (purpose: Purpose): boolean => purpose === 'line' || purpose === 'code'
const forArgument = (purpose: Purpose): Purpose => (evaluates(purpose) ? 'argument' : 'value')

/** `text` with its references replaced, without reading what it evaluates. */
function expand(state: State, text: string, purpose: 'value' | 'include' = 'value'): string {
  if (!text.includes('$')) return text
  const step = expansion(state, text, purpose, 0).next()
  return step.done ? step.value : UNKNOWN
}

/** Counts text against the limit for what it is for; false past that limit. */
function charge(state: State, purpose: Purpose, length: number): boolean {
  if (!evaluates(purpose)) return (state.expandable -= length + 1) >= 0
  state.evaluable -= length + 1
  if (state.evaluable < 0) state.unread = true
  return state.evaluable >= 0
}

/**
 * `text` with its references replaced. A value that depends on a function
 * that is not read, the environment or a variable that is not set is
 * `UNKNOWN`, which only spoils the words it is part of.
 */
function* expansion(state: State, text: string, purpose: Purpose, depth: number): Expansion {
  if (!charge(state, purpose, text.length)) return UNKNOWN
  if (!text.includes('$')) return text
  if (depth > (evaluates(purpose) ? MAX_EVAL_DEPTH : MAX_EXPANSION_DEPTH)) {
    if (isText(purpose)) setUnresolved(state)
    else if (evaluates(purpose)) state.unread = true
    return UNKNOWN
  }
  let out = ''
  let from = 0
  for (let at = text.indexOf('$'); at !== -1; at = text.indexOf('$', from)) {
    out += text.slice(from, at)
    const open = text[at + 1] ?? ''
    let reference = open
    from = at + 2
    if (open === '(' || open === '{') {
      const end = closingBracket(text, at + 1)
      if (end === -1) return out + UNKNOWN
      reference = text.slice(at + 2, end)
      from = end + 1
    }
    out += yield* expandReference(state, reference, open, purpose, depth)
    if (evaluates(purpose) ? state.evaluable < 0 : out.length > MAX_VALUE_LENGTH) return UNKNOWN
  }
  out += text.slice(from)
  return out.length > MAX_VALUE_LENGTH && !isText(purpose) ? UNKNOWN : out
}

function* expandReference(
  state: State,
  reference: string,
  open: string,
  purpose: Purpose,
  depth: number,
): Expansion {
  if (open === '$') return '$'
  const called = FUNCTION.exec(reference)
  if (called && (OTHER_FUNCTIONS.has(called[1]) || textFunction(called[1]))) {
    const text = reference.slice(called[0].length)
    return yield* expandFunction(state, called[1], text, open, purpose, depth)
  }
  const computed = reference.includes('$')
  // Make expands the whole reference before it looks for the `:` and `=` of a substitution.
  const name = computed
    ? yield* expansion(state, reference, forArgument(purpose), depth + 1)
    : reference
  const substitution = /^([^:]+):([^=]*)=(.*)$/s.exec(name)
  if (substitution) {
    if (HAS_STAND_IN.test(name)) return UNKNOWN
    const [, variable, from, to] = substitution
    const text = yield* expandVariable(state, variable, forArgument(purpose), depth + 1)
    if (UNREADABLE_LIST.test(text)) return UNKNOWN
    const replaced = from.includes('%')
      ? replacePattern(from, to, text, state.work)
      : replacePattern(`%${from}`, `%${to}`, text, state.work)
    return charged(state, purpose, replaced)
  }
  if (computed && HAS_STAND_IN.test(name) && purpose === 'line' && depth === 0) {
    setUnresolved(state)
  }
  return yield* expandVariable(state, name, purpose, depth + 1)
}

/** A result that was not expanded from text already counted. */
function charged(state: State, purpose: Purpose, text: string | null): string {
  return text !== null && charge(state, purpose, text.length) ? text : UNKNOWN
}

function lookup(state: State, name: string): Variable | undefined {
  return state.scope.get(name) ?? state.variables.get(name)
}

/** The lines of the `define` that `name` stands for here. */
function bodyOf(state: State, name: string): string[] | undefined {
  return state.scope.has(name) ? undefined : state.defines.get(name)
}

/** The value of a variable whose text is expanded at `depth`. */
function* expandVariable(state: State, name: string, purpose: Purpose, depth: number): Expansion {
  if (!VARIABLE_NAME.test(name) || HAS_STAND_IN.test(name)) return UNKNOWN
  const variable = lookup(state, name)
  if (variable === undefined) {
    if (name === 'CURDIR') return RUN_DIRECTORY
    // An argument that a call does not give is empty.
    return /^\d+$/.test(name) && !state.assuming ? '' : UNKNOWN
  }
  const body = bodyOf(state, name)
  if (body !== undefined && purpose === 'code') state.unevaluated.delete(body)
  if (variable.text === UNKNOWN && body !== undefined && evaluates(purpose)) {
    const text = yield* ifTaken(state, expansion(state, body.join('\n'), purpose, depth))
    return purpose === 'line' ? text : either(state, purpose, [text, ''])
  }
  if (variable.simple) return charged(state, purpose, variable.text)
  return yield* expansion(state, variable.text, purpose, depth)
}

/** A function called with `text`, which is not expanded yet. */
function* expandFunction(
  state: State,
  name: string,
  text: string,
  open: string,
  purpose: Purpose,
  depth: number,
): Expansion {
  const inner = depth + 1
  switch (name) {
    case 'call':
      return yield* expandCall(state, splitArguments(text, open, Infinity), purpose, depth)
    case 'foreach':
      return yield* expandForeach(state, splitArguments(text, open, 3), purpose, inner)
    case 'if':
      return yield* expandIf(state, splitArguments(text, open, 3), purpose, inner)
    case 'or':
      return yield* expandOr(state, splitArguments(text, open, Infinity), purpose, inner)
    case 'and':
      return yield* expandAnd(state, splitArguments(text, open, Infinity), purpose, inner)
    case 'eval':
      if (evaluates(purpose)) yield* readCode(state, yield* expansion(state, text, 'code', inner))
      return ''
    case 'info':
    case 'warning':
    case 'error':
      if (evaluates(purpose)) yield* expansion(state, text, 'argument', inner)
      return ''
    case 'wildcard': {
      if (purpose === 'include') return ` ${yield* expansion(state, text, purpose, inner)} `
      if (!evaluates(purpose)) return EXISTING_FILES
      const names = yield* expansion(state, text, 'argument', inner)
      // An `include` in evaluated text looks the files up.
      return purpose === 'code' && !/[$()]/.test(names) ? `$(wildcard ${names})` : EXISTING_FILES
    }
    case 'value': {
      const variable = yield* expansion(state, text, forArgument(purpose), inner)
      const body = bodyOf(state, variable)
      if (body !== undefined && purpose === 'code') state.unevaluated.delete(body)
      const value = lookup(state, variable)?.text ?? UNKNOWN
      if (value !== UNKNOWN || body === undefined) return charged(state, purpose, value)
      return either(state, purpose, [charged(state, purpose, body.join('\n')), ''])
    }
  }
  const known = textFunction(name)
  if (known === undefined && !evaluates(purpose)) return UNKNOWN
  const values: string[] = []
  // `$(strip $(TPL))` gives lines to read, which may hold a choice.
  const argumentPurpose = known?.takesUnknown && isText(purpose) ? purpose : forArgument(purpose)
  for (const argument of splitArguments(text, open, known?.arguments ?? Infinity)) {
    values.push(yield* expansion(state, argument, argumentPurpose, inner))
  }
  return known === undefined ? UNKNOWN : applyFunction(state, known, values, purpose)
}

function applyFunction(
  state: State,
  known: TextFunction,
  values: readonly string[],
  purpose: Purpose,
): string {
  if (values.length < known.arguments) return UNKNOWN
  if (!known.takesUnknown && values.some((v) => HAS_STAND_IN.test(v))) return UNKNOWN
  if (!known.takesLines && values.some((v) => v.includes('\n'))) return UNKNOWN
  // Lines to read may be longer than a value; they count against their own limit.
  const isLines = known.takesUnknown && isText(purpose)
  const work = isLines ? { ...state.work, length: Infinity } : state.work
  return charged(state, purpose, known.apply(values, work))
}

/** `$(call name,…)`: the text of a variable with `$(0)`, `$(1)` and so on set. */
function* expandCall(
  state: State,
  parts: readonly string[],
  purpose: Purpose,
  depth: number,
): Expansion {
  const values: string[] = []
  for (const part of parts) {
    values.push(yield* expansion(state, part, forArgument(purpose), depth + 1))
  }
  const name = values[0].trim()
  values[0] = name
  const known = textFunction(name)
  if (known) return applyFunction(state, known, values.slice(1), purpose)
  const isUnknown = HAS_STAND_IN.test(name) || OTHER_FUNCTIONS.has(name)
  if (isUnknown || values.length > MAX_CALL_ARGUMENTS) {
    if (evaluates(purpose)) setUnresolved(state)
    return UNKNOWN
  }
  if ((lookup(state, name)?.text ?? UNKNOWN) === UNKNOWN && !bodyOf(state, name)) {
    if (purpose === 'line' && depth === 0) setUnresolved(state)
    return UNKNOWN
  }
  const key = values.join('\0')
  if (state.active.has(key)) return ''
  // In a call made by another one, arguments it does not give hide those of that one.
  const count = Math.max(values.length, state.callArguments)
  while (values.length < count) values.push('')
  if (!charge(state, purpose, count)) return UNKNOWN
  const outerCount = state.callArguments
  const release = values.map((text, i) => bind(state, String(i), { text, simple: true }))
  state.callArguments = count
  state.active.add(key)
  const out = yield* expandVariable(state, name, purpose, depth + 1)
  state.active.delete(key)
  state.callArguments = outerCount
  for (const restore of release) restore()
  return out
}

/**
 * Gives a name a value until the result is called. Text evaluated meanwhile
 * sees that value, but what it assigns to the name is seen only afterwards.
 */
function bind(state: State, name: string, variable: Variable): () => void {
  const outer = state.scope.get(name)
  state.scope.set(name, variable)
  return () => {
    if (outer === undefined) state.scope.delete(name)
    else state.scope.set(name, outer)
  }
}

/** `$(foreach name,list,text)`. For a word that is not known, `text` is still looked through. */
function* expandForeach(
  state: State,
  [variable, list, text]: string[],
  purpose: Purpose,
  depth: number,
): Expansion {
  if (text === undefined) return UNKNOWN
  const name = (yield* expansion(state, variable, forArgument(purpose), depth)).trimStart()
  const values = yield* expansion(state, list, forArgument(purpose), depth)
  const isKnown = VARIABLE_NAME.test(name) && !HAS_STAND_IN.test(name) && !values.includes('\n')
  if (!evaluates(purpose) && (!isKnown || HAS_STAND_IN.test(values))) return UNKNOWN
  let out = ''
  let separator = ''
  for (const word of isKnown ? words(values) : [UNKNOWN]) {
    const isWord = !HAS_STAND_IN.test(word)
    const restore = bind(state, name, { text: isWord ? word : UNKNOWN, simple: true })
    const run = expansion(state, text, purpose === 'include' ? 'value' : purpose, depth)
    out += separator
    out += isWord ? yield* run : either(state, purpose, [yield* ifTaken(state, run), ''])
    separator = ' '
    restore()
    if (evaluates(purpose) ? state.evaluable < 0 : out.length > MAX_VALUE_LENGTH) return UNKNOWN
  }
  return out
}

/** Whether make takes `text` for true, or null when that is not known. */
function truth(text: string): boolean | null {
  if (text === '') return false
  if (text.includes(EITHER) || text.includes('$(wildcard ')) return null
  return text.replace(STAND_INS, '') === '' ? null : true
}

function* expandIf(
  state: State,
  [condition, yes, no = '']: string[],
  purpose: Purpose,
  depth: number,
): Expansion {
  if (yes === undefined) return UNKNOWN
  const holds = truth(yield* expansion(state, condition.trim(), forArgument(purpose), depth))
  if (holds !== null) return yield* expansion(state, holds ? yes : no, purpose, depth)
  if (!evaluates(purpose)) return UNKNOWN
  const first = yield* ifTaken(state, expansion(state, yes, purpose, depth))
  const second = yield* ifTaken(state, expansion(state, no, purpose, depth))
  return either(state, purpose, [first, second])
}

/** The first argument that is not empty. */
function* expandOr(
  state: State,
  options: readonly string[],
  purpose: Purpose,
  depth: number,
): Expansion {
  const possible: string[] = []
  for (const option of options) {
    const run = expansion(state, option.trim(), purpose, depth)
    const value = possible.length > 0 ? yield* ifTaken(state, run) : yield* run
    const holds = truth(value)
    if (holds !== false) possible.push(value)
    if (holds) break
  }
  return either(state, purpose, possible)
}

/** The last argument, when none is empty. */
function* expandAnd(
  state: State,
  options: readonly string[],
  purpose: Purpose,
  depth: number,
): Expansion {
  let value = ''
  let isSure = true
  for (const [i, option] of options.entries()) {
    const run = expansion(state, option.trim(), purpose, depth)
    value = isSure ? yield* run : yield* ifTaken(state, run)
    const holds = truth(value)
    if (holds === false) return ''
    if (holds === null && i < options.length - 1) isSure = false
  }
  return isSure ? value : either(state, purpose, [value, ''])
}

/** Expands text that make may not expand, so what it sets is not known afterwards. */
function* ifTaken(state: State, run: Expansion): Expansion {
  state.conditionals.push({ names: new Set(), start: state.rules })
  const out = yield* run
  endBranch(state, true)
  return out
}

/** The result of an expansion that is one of several texts. */
function either(state: State, purpose: Purpose, texts: readonly string[]): string {
  const [first = '', ...others] = new Set(texts)
  if (others.length === 0) return first
  if (first.trim() === '' && others.every((text) => text.trim() === '')) return ''
  if (!isText(purpose)) return UNKNOWN
  const last = others.pop() ?? ''
  const before = [first, ...others].map((text) => EITHER + text + OR).join('')
  return charged(state, purpose, before + last + END_EITHER.repeat(others.length + 1))
}

/**
 * The lines of evaluated text. A choice that takes up lines of its own is a
 * conditional whose branch is not known; one inside a line is not known.
 */
function codeLines(state: State, text: string): string[] {
  if (!text.includes(EITHER)) return text.split('\n')
  const ends = new Map<number, number>()
  const open: number[] = []
  for (const { 0: mark, index } of text.matchAll(CHOICE_MARKS)) {
    if (mark === EITHER) open.push(index)
    else if (mark === END_EITHER) ends.set(open.pop() ?? -1, index + 1)
  }
  const code: string[] = []
  let from = 0
  for (const { 0: mark, index } of text.matchAll(CHOICE_MARKS)) {
    if (index < from) continue
    code.push(text.slice(from, index))
    from = index + 1
    if (mark === OR) code.push('\nelse\n')
    else if (mark === END_EITHER) code.push('\nendif\n')
    else {
      const end = ends.get(index) ?? text.length
      if (fillsLine(text, index, end)) code.push(`\nifdef ${UNKNOWN}\n`)
      else {
        code.push(UNKNOWN)
        from = end
      }
    }
  }
  code.push(text.slice(from))
  return charged(state, 'code', code.join('')).split('\n')
}

/** Whether only blanks and other choices share the lines from `start` to `end`. */
function fillsLine(text: string, start: number, end: number): boolean {
  const isBlank = (i: number): boolean => text[i] === ' ' || text[i] === '\t'
  let before = start - 1
  while (isBlank(before)) before--
  // After a tab, it is a part of a recipe.
  if (before + 1 < start && text[before + 1] === '\t') return false
  let after = end
  while (isBlank(after)) after++
  return (
    /^[\n\u0004-\u0006]?$/.test(text[before] ?? '') &&
    /^[\n\u0004-\u0006]?$/.test(text[after] ?? '')
  )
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

/** An assignment to a name with references (`$(PKG)_BIN := app`), matched as by `ASSIGNMENT`. */
function computedAssignment(line: string): [string, string, string, string] | null {
  if (!line.includes('$')) return null
  const [before, modifiers] = MODIFIERS.exec(line) ?? ['', '']
  const rest = line.slice(before.length)
  const end = endOfNames(rest)
  let from = end
  let operator = '='
  if (rest[end] === ':') operator = /^:{1,3}=/.exec(rest.slice(end, end + 4))?.[0] ?? ''
  else if (rest[end] !== '=') return null
  else if (end > 0 && '?+!'.includes(rest[end - 1])) operator = `${rest[--from]}=`
  const written = rest.slice(0, from).trimEnd()
  if (operator === '' || !written.includes('$')) return null
  if (/[ \t]/.test(withoutReferences(written))) return null
  return [before + rest.slice(0, from + operator.length), modifiers, written, operator]
}

/**
 * Forgets the values of the variables that `name`, which is known in part, may
 * be. One of which nothing is known at the start or end may be any variable;
 * those keep their values.
 */
function forgetVariables(state: State, name: string): void {
  const parts = name.split(STAND_INS)
  const [start] = parts
  const end = parts.at(-1) ?? ''
  if (start === '' && end === '') return
  if (!charge(state, 'value', state.variables.size)) return
  for (const variable of state.variables.keys()) {
    if (variable.length < start.length + end.length || state.overridden.has(variable)) continue
    if (variable.startsWith(start) && variable.endsWith(end)) {
      state.variables.set(variable, UNKNOWN_VALUE)
    }
  }
}

function assign(
  state: State,
  name: string,
  operator: string,
  text: string,
  override = false,
): void {
  if (!VARIABLE_NAME.test(name)) return
  if (name === '.RECIPEPREFIX') {
    // `.RECIPEPREFIX +=` is an idiom for a space.
    const prefix = expand(state, text)[0] ?? (operator === '+=' ? ' ' : '\t')
    state.recipePrefix = prefix === UNKNOWN ? '\t' : prefix
    return
  }
  if (state.overridden.has(name) && !override) return
  const before = lookup(state, name)
  // `override V ?= b` does nothing when V is set. When it is not known whether
  // it is, V stays unknown whatever a later line assigns.
  if (override && (operator !== '?=' || before === undefined || before.text === UNKNOWN)) {
    state.overridden.add(name)
  }
  if (name === 'VPATH') state.unread = true
  state.conditionals.at(-1)?.names.add(name)
  state.defines.delete(name)
  if (EVAL.test(text)) state.variablesEvaluate = true
  const known = lookup(state, name)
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
function endOfNames(line: string, ends = ':=;#'): number {
  for (let i = 0; i < line.length; i++) {
    const char = line[i]
    if (char === '\\') i++
    else if (char === '$') {
      if (line[i + 1] === '(' || line[i + 1] === '{') {
        i = closingBracket(line, i + 1)
        if (i === -1) return -1
      } else i++
    } else if (ends.includes(char)) return i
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
    if (UNREADABLE_NAME.test(word)) state.unread = true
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
    if (UNREADABLE_NAME.test(word)) state.unread = true
    else state.phony.add(makeTargetName(word))
  }
}

/** The names of prerequisites, or null when one of them is not known. */
function resolvedNames(expanded: readonly string[]): string[] | null {
  const names: string[] = []
  for (const word of expanded) {
    if (word === '|' || word === EXISTING_FILES) continue
    const name = word.startsWith(`${RUN_DIRECTORY}/`) ? word.slice(2) : word
    if (UNREADABLE_NAME.test(name)) return null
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
  const replaced = state.implicit.findIndex(
    (old) =>
      old.order >= rule.branchStart &&
      old.written === written &&
      old.patterns.every((p) => p === old.patterns[0]) &&
      patterns.includes(old.patterns[0]),
  )
  if (replaced !== -1) {
    state.implicitTargets -= state.implicit[replaced].patterns.length
    state.implicit.splice(replaced, 1)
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
  if (state.evaluable < 0 || state.expandable < 0) parsed.incomplete = true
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
    parsed.catchAll ??= { prerequisites, ...(terminal ? { terminal } : {}), ...goals }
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
 * and functions that look outside the Makefile not evaluated, so a name that a
 * template builds from what such a function gives is not known. A name that is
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
    active: new Set(),
    scope: new Map(),
    callArguments: 0,
    includeDepth: 0,
    variablesEvaluate: false,
    variableTargets: new Map(),
    phony: new Set(),
    unread: false,
    unresolved: false,
    assuming: false,
  }
  yield* readText(state, text)
  closeRule(state)
  if (state.unresolved) yield* readUnevaluated(state)
  return finish(state)
}

type Reading = Generator<MakeInclude, void, IncludedTexts>

function* readText(state: State, text: string): Reading {
  const lines = text.replace(STAND_INS, '').replace(/\r\n/g, '\n').split('\n')
  yield* readLines(state, joinContinued(lines))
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

function* readLines(state: State, lines: readonly string[]): Reading {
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

    const assignment = ASSIGNMENT.exec(line) ?? computedAssignment(line)
    if (assignment) {
      closeRule(state)
      const [matched, modifiers, written, operator] = assignment
      const value = withoutComment(line.slice(matched.length)).replace(/^[ \t]+/, '')
      if (written.includes('$')) yield* readEvaluated(state, written)
      const name = expand(state, written)
      if (HAS_STAND_IN.test(name)) {
        yield* readEvaluated(state, value)
        if (operator !== '?=') forgetVariables(state, name)
        continue
      }
      // `=` and `?=` keep the text; the others expand it here.
      const expands = operator === '+=' ? lookup(state, name)?.simple : !/^\??=$/.test(operator)
      if (expands) yield* readEvaluated(state, value)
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
      yield* readEvaluated(state, line)
      yield* readDirective(state, directive[1], line.slice(directive[0].length))
      continue
    }
    closeRule(state)
    const rule = yield* ruleOn(state, line)
    // Make takes a line that starts with a tab for a recipe, never for a rule.
    if (rule === null || isRecipe || readRule(state, rule)) continue
    if (HAS_STAND_IN.test(line)) setUnresolved(state)
    else if (HAS_STAND_IN.test(rule)) state.unread = true
  }
}

/**
 * Reads what `line` evaluates and gives the rule on it, or null when nothing
 * is left. Where the names end only once it is expanded, as for `$(RULE)`,
 * make reads the result as one line: a rule in its first, and no other rules.
 */
function* ruleOn(state: State, line: string): Generator<MakeInclude, string | null, IncludedTexts> {
  if (!line.includes('$')) return line
  const end = endOfNames(line)
  if (line[end] === ':' || line[end] === '=') {
    const recipe = endOfNames(line, ';#')
    yield* readEvaluated(state, recipe === -1 ? line : line.slice(0, recipe))
    return line
  }
  const text = yield* expansion(state, end === -1 ? line : line.slice(0, end), 'line', 0)
  if (text.includes(EITHER)) {
    state.unread = true
    // Make looks for directives and assignments before it expands a line.
    const lines = codeLines(state, text).filter(
      (part) => CHOICE_LINE.test(part) || (endOfNames(part) !== -1 && !ASSIGNMENT.test(part)),
    )
    yield* readLines(
      state,
      lines.map((part) => part.replace(/\$/g, '$$$$')),
    )
    return null
  }
  const first = text.split('\n').find((part) => part.trim() !== '')
  return first === undefined ? null : first.replace(/\$/g, '$$$$')
}

/** Reads each `define` that was not seen to be evaluated, for the rules make may read there. */
function* readUnevaluated(state: State): Reading {
  state.assuming = true
  for (const lines of state.unevaluated) {
    if (state.evaluable < 0) break
    const text = yield* ifTaken(state, expansion(state, lines.join('\n'), 'code', 0))
    yield* readCode(state, text)
  }
}

function setUnresolved(state: State): void {
  state.unread = true
  state.unresolved = true
}

function* readDirective(state: State, word: string, rest: string): Reading {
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
    if (word.endsWith('include')) yield* readIncludes(state, rest)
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
  const [, written, operator] = DEFINED_NAME.exec(lines[start]) ?? []
  const name = written !== undefined && HAS_STAND_IN.test(written) ? undefined : written
  if (name === undefined) state.unevaluated.add(lines.slice(start + 1, end))
  const override = lines[start].trimStart().startsWith('override')
  if (name !== undefined && (override || !state.overridden.has(name))) {
    if (override) state.overridden.add(name)
    const inBranch = state.conditionals.at(-1)
    inBranch?.names.add(name)
    const body = lines.slice(start + 1, end)
    // `define X :=`, `+=` and the like are not a text of their own.
    const isText = operator === '' || operator === '='
    state.variables.set(name, isText ? { text: body.join('\n'), simple: false } : UNKNOWN_VALUE)
    const other = state.defines.get(name)
    // Either branch of a conditional may be the one that defines it.
    if (inBranch !== undefined && other !== undefined) for (const line of body) other.push(line)
    else state.defines.set(name, body)
    state.unevaluated.add(state.defines.get(name) ?? body)
    state.variablesEvaluate ||= body.some((line) => EVAL.test(line))
  }
  return end
}

/** Reads what each `$(eval …)` evaluates that make runs when it expands `text`. */
function* readEvaluated(state: State, text: string): Reading {
  if (!text.includes('$') || (!state.variablesEvaluate && !EVAL.test(text))) return
  yield* expansion(state, text, 'argument', 0)
}

/** Reads the text an `$(eval …)` evaluates, which is expanded once already. */
function* readCode(state: State, text: string): Reading {
  closeRule(state)
  const key = `=${text}`
  if (state.evaluable < 0 || state.active.has(key)) return
  if (state.evalDepth >= MAX_EVAL_DEPTH) {
    setUnresolved(state)
    return
  }
  state.evalDepth++
  state.active.add(key)
  yield* readLines(state, codeLines(state, text))
  closeRule(state)
  state.active.delete(key)
  state.evalDepth--
}

function* readIncludes(state: State, text: string): Reading {
  const listed = words(expand(state, withoutComment(text), 'include'))
  const names = listed
    .map((name) => (name.startsWith(`${RUN_DIRECTORY}/`) ? name.slice(2) : name))
    .filter((name) => !UNREADABLE_NAME.test(name) && !/^~|[%[]/.test(name))
    .slice(0, MAX_NAMES_PER_INCLUDE)
  if (names.length < listed.length) state.unread = true
  if (names.length === 0) return
  const depth = state.includeDepth
  if (depth >= MAX_INCLUDE_DEPTH) {
    state.unread = true
    return
  }
  const texts = yield { names, depth }
  state.includeDepth++
  for (const included of texts) {
    if (included === null) state.unread = true
    else yield* readText(state, included)
    closeRule(state)
  }
  state.includeDepth--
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
