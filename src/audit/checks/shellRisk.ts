import type { Severity } from '../../types.js'

export type ShellRisk = { severity: Severity; label: string }

export const REMOTE_SCRIPT = 'downloads and runs a remote script'
const SENDS_DATA = 'sends data to a remote server'
const RAW_SOCKET = 'opens a raw network connection'
const HIDDEN_CODE = 'decodes and runs hidden code'
const DELETES_HOME = 'deletes the root or home directory'
const READS_CREDENTIALS = 'reads credential files from the home directory'
const UNPINNED_RUNNER = 'runs a package from the registry without a pinned version'
export const RUNS_PRINTED = 'pipes generated or encoded text into a shell'

const SEVERITY: Record<string, Severity> = {
  [REMOTE_SCRIPT]: 'high',
  [SENDS_DATA]: 'high',
  [RAW_SOCKET]: 'high',
  [HIDDEN_CODE]: 'high',
  [DELETES_HOME]: 'high',
  [READS_CREDENTIALS]: 'medium',
  [UNPINNED_RUNNER]: 'medium',
  [RUNS_PRINTED]: 'high',
}

// Commands are split into pipeline stages first, so every pattern below only
// looks at one stage and none of them needs an unbounded run across the whole
// command. That keeps matching linear on hostile input.
const DOWNLOADER = /\b(?:curl|wget)\b/i
// Every shell name starts with a letter, so no shell starts inside a run of
// options, which the patterns below rely on to read each run once.
const SHELL = String.raw`(?:(?:ba|z|da|k|a|mk|tc|c)?sh|fish|pwsh|powershell)`
const INTERPRETER_NAME = String.raw`(?:python(?:3(?:\.\d+)?)?|node|perl|ruby)`
const SHELL_STAGE = new RegExp(
  String.raw`^\s*(?:sudo\s+)?(?:${SHELL}|python3?|node|perl|ruby)\b`,
  'i',
)
const SHELL_PROGRAM = new RegExp(`^${SHELL}$`)
// The whole program name: `python3-config` and `node-gyp` are not interpreters.
const INTERPRETER = new RegExp(`^(?:${SHELL}|${INTERPRETER_NAME})$`)
const isShellName = (name: string): boolean => SHELL_PROGRAM.test(name)

/**
 * A pipeline stage as written, its words as the programs in it read them,
 * and those words without output redirections, which is how a program sees
 * its arguments. `plain` is the stage split at white space only, as 1.3.1
 * read it, without output redirections; the fallbacks read it so that
 * reading words more precisely never misses a shell 1.3.1 found.
 */
type Stage = { text: string; words: string[]; program: string[]; plain: string[] }

// A shell or interpreter, also behind wrappers or quoted: `| command sh`, `| 'bash'`.
function isShellStage({ text, program: words, plain }: Stage): boolean {
  if (SHELL_STAGE.test(text)) return true
  if (shellInvocation(words, 0, plain) !== null) return true
  return [words, plain].some((list) => {
    const i = programStart(list, 0)
    return i !== -1 && INTERPRETER.test(commandName(list[i] ?? ''))
  })
}
// A download in `$(…)`, `<(…)` or backticks that `eval`, `source`, `.` or
// `sh -c` runs: `eval "$(curl -s URL)"`, `source <(wget -qO- URL)`.
const RUNS_DOWNLOAD = new RegExp(
  String.raw`(?:^|[\s;&|(])(?:eval|source|\.|(?:sudo\s+)?(?:(?:\/usr)?\/bin\/)?(?:env\s+)?${SHELL}(?:\s+-[a-z]+)*\s+-[a-z]*c)\s+["']?(?:\$\(|<\(|\`)\s*(?:sudo\s+)?(?:curl|wget|fetch|iwr|Invoke-WebRequest)\b`,
  'i',
)
const SHELL_OF_DOWNLOAD = /\b(?:ba|z)?sh\s+(?:-c\s+)?["']?(?:\$\(|<\()\s*(?:curl|wget)\b/i
// Any shell, after short or long options and `--`, reading a download as its
// script or its input: `dash <(curl URL)`, `bash -s -- --yes < <(curl URL)`.
// The shell starts a word or follows a `/`, so `./deploy.sh -v <(curl …)` is
// a script, not a shell. An option cannot hold a character that starts a
// shell, so each run of options is read from one start only.
const SHELL_READS_DOWNLOAD = new RegExp(
  String.raw`(?:^|[\s;&|(/])${SHELL}(?:\s+-[a-z-]*)*\s+(?:-c\s+|<\s*)?["']?(?:\$\(|<\()\s*(?:curl|wget)\b`,
  'i',
)
// The same for an interpreter given a download as its script, its input or
// its code: `python3 <(curl URL)`, `ruby -e "$(curl URL)"`, `node <<< "$(curl URL)"`.
// Options may carry a value, joined with `=` or, for those that take one,
// as the next word (`-W ignore`, `--require ./x`); a value cannot start
// like the download, so each run of options is still read one way.
const INTERPRETER_OPTION = String.raw`(?:\s+(?:-[WXQrCIM]|--(?:require|import|loader|experimental-loader))\s+[^\s"'$<\`-]\S*|\s+-[A-Za-z-]*(?:=[^\s"'$<\`]*)?)`
const INTERPRETER_READS_DOWNLOAD = new RegExp(
  String.raw`(?:^|[\s;&|(/])${INTERPRETER_NAME}${INTERPRETER_OPTION}*\s+(?:<<<\s*|<\s*)?["']?(?:\$\(|<\(|\`)\s*(?:sudo\s+)?(?:curl|wget)\b`,
  'i',
)
const CURL_UPLOAD =
  /\s(?:-d|--data(?:-binary|-raw|-urlencode)?|-F|--form|-T|--upload-file)(?:\s|=)/i
const WGET_POST = /\s--post-(?:data|file)\b/i
const DEV_SOCKET = /\/dev\/(?:tcp|udp)\//
const NETCAT = /(?:^|\s)(?:nc|ncat|netcat)\s/
const PORT_ARGUMENT = /\s\d{2,5}(?:\s|$)/
const BASE64_DECODE = /\bbase64\s+(?:-d|-D|--decode)\b/i
const HOME_OPERAND = /^["']?(?:\/|~\/?|\$HOME\/?|\$\{HOME\}\/?)\*?["']?$/

/**
 * The options of an `rm` whose operand is `/` or the home directory, as group
 * 1 of `/\brm\s+((?:-\S+\s+)+)["']?(?:\/|~\/?|\$HOME\/?|\$\{HOME\}\/?)\*?["']?(?=\s|$)/`.
 * That expression rereads the options after every `rm` inside them
 * (`rm -rm -rm …`), which is quadratic; here the command is read word by word
 * and each run of options once.
 */
export function homeRemovalOptions(stage: string): string | null {
  const words = [...stage.matchAll(/\S+/g)].map((m) => ({ text: m[0], start: m.index }))
  // optionsEnd[i]: the first word from i on that is not an option followed by
  // white space.
  const optionsEnd = new Int32Array(words.length + 1).fill(words.length)
  for (let i = words.length - 1; i >= 0; i--) {
    const { text, start } = words[i]
    const option = text.length > 1 && text[0] === '-' && start + text.length < stage.length
    optionsEnd[i] = option ? optionsEnd[i + 1] : i
  }
  for (let i = 0; i + 1 < words.length; i++) {
    const { text } = words[i]
    if (!text.endsWith('rm') || (text.length > 2 && /\w/.test(text[text.length - 3]))) continue
    const operand = optionsEnd[i + 1]
    if (operand === i + 1 || operand >= words.length) continue
    if (!HOME_OPERAND.test(words[operand].text)) continue
    return stage.slice(words[i + 1].start, words[operand].start)
  }
  return null
}
const HOME_CREDENTIALS =
  /(?:~|\$HOME|\$\{HOME\})\/\.(?:ssh|aws|gnupg|kube|netrc|docker\/config\.json|config\/gh|npmrc)\b/i
// Text run as a script: piped into a shell that reads stdin (`… | sh`,
// `printf '%s' "$X" | /usr/bin/env bash`, `… | sh -s -- arg`), into
// `xargs sh -c`, fed through process substitution or a here string
// (`2> >(sh)`, `sh < <(cmd)`, `sh <<< "$X"`), passed whole as a variable to
// `sh -c` or `eval`, passed to `sh -c` as a command's output, or written to
// a file that is then run (`cmd 2>/tmp/h; sh /tmp/h`, `> f && ./f`). Only a
// literal `echo hi | sh` is left alone.
// Options and arguments are disjoint (a bare argument never starts with
// `-`), so a failed match cannot try every split of a long option run.
const LITERAL_PRINT =
  /^\s*(?:echo|printf)(?:\s+-[A-Za-z]+)*(?:\s+(?:'[^'\\]*'|"[^"\\$`]*"|[\w.,:=@%+/][\w.,:=@%+/-]*))*\s*$/
const SHELL_PREFIX = String.raw`(?:sudo\s+(?:-\S+\s+)*)?(?:(?:\/usr)?\/bin\/)?(?:env\s+(?:-\S+\s+)*)?(?:(?:\/usr)?\/bin\/)?`
const SHELL_NAME = SHELL
// xargs options that take their value as the next word: `xargs -I {} …`.
const XARGS_VALUE_OPTIONS = new Set([
  '-I',
  '-L',
  '-n',
  '-P',
  '-s',
  '-d',
  '-E',
  '-a',
  '--max-args',
  '--max-procs',
  '--max-chars',
  '--delimiter',
  '--arg-file',
  '--process-slot-var',
])
// An output redirection, which does not change what a shell reads as its script.
const OUTPUT_REDIRECT = /^(?:\d*>>?|&>>?|>&)/
const ANSI_ESCAPES: Record<string, string> = {
  a: '\x07',
  b: '\b',
  e: '\x1b',
  E: '\x1b',
  f: '\f',
  n: '\n',
  r: '\r',
  t: '\t',
  v: '\v',
  '\\': '\\',
  "'": "'",
  '"': '"',
  '?': '?',
}

// How many characters from `start`, at most `max`, are digits in `base`.
function digitRun(word: string, start: number, max: number, base: number): number {
  let n = 0
  while (n < max && start + n < word.length && !Number.isNaN(parseInt(word[start + n], base))) n++
  return n
}
const ESCAPE_WIDTHS: Record<string, number> = { x: 2, u: 4, U: 8 }

/**
 * The escape after the backslash at `word[i - 1]` in `$'…'`, and how many
 * characters it takes: `\x73`, `\163`, `\u0073` and `\n` are read as bash
 * reads them; any other escape stays as written.
 */
function ansiEscape(word: string, i: number): [string, number] {
  const char = word[i]
  if (Object.hasOwn(ANSI_ESCAPES, char)) return [ANSI_ESCAPES[char], 1]
  if (char >= '0' && char <= '7') {
    const n = digitRun(word, i, 3, 8)
    return [String.fromCharCode(parseInt(word.slice(i, i + n), 8) & 0xff), n]
  }
  if (Object.hasOwn(ESCAPE_WIDTHS, char)) {
    const n = digitRun(word, i + 1, ESCAPE_WIDTHS[char], 16)
    const code = parseInt(word.slice(i + 1, i + 1 + n), 16)
    if (n > 0 && code <= 0x10ffff) return [String.fromCodePoint(code), 1 + n]
  }
  if (char === 'c' && i + 1 < word.length) {
    return [String.fromCharCode(word.charCodeAt(i + 1) & 0x1f), 2]
  }
  return [`\\${char}`, 1]
}

/**
 * A shell word with its quoting removed, as the shell reads it: `\sh`,
 * `b\ash` and `"b"'ash'` are all `sh` or `bash`, and `$'\x73h'` is `sh`. An
 * unclosed quote runs to the end of the word. Each character is read once.
 */
export function unquoteWord(word: string): string {
  if (!/["'\\]/.test(word)) return word
  let out = ''
  for (let i = 0; i < word.length; i++) {
    const char = word[i]
    if (char === '\\') {
      if (i + 1 < word.length) out += word[++i]
    } else if (char === '$' && word[i + 1] === "'") {
      for (i += 2; i < word.length && word[i] !== "'"; i++) {
        if (word[i] !== '\\' || i + 1 === word.length) {
          out += word[i]
          continue
        }
        const [text, length] = ansiEscape(word, i + 1)
        out += text
        i += length
      }
    } else if (char === "'") {
      const end = word.indexOf("'", i + 1)
      out += word.slice(i + 1, end === -1 ? word.length : end)
      i = end === -1 ? word.length : end
    } else if (char === '"' || (char === '$' && word[i + 1] === '"')) {
      if (char === '$') i++
      for (i++; i < word.length && word[i] !== '"'; i++) {
        if (word[i] === '\\' && i + 1 < word.length && '"\\$`'.includes(word[i + 1])) i++
        out += word[i]
      }
    } else {
      out += char
    }
  }
  return out
}

// A quoted or escaped command word names the same program: `'sh'`, `"bash"`,
// `$'sh'`, `\sh`, `"/bin/"sh`.
// Quote marks left at either end are dropped too, as 1.2.2 dropped them, so
// `"'sh'"` still counts as a shell.
// The last word named is remembered, since every check of a stage names its
// program again and a long quoted word would otherwise be unquoted each time.
let lastWord = ''
let lastName = ''
const commandName = (word: string): string => {
  if (word === lastWord) return lastName
  const unquoted = unquoteWord(word)
  lastName = (unquoted.split('/').pop() ?? unquoted).replace(/^["']|["']$/g, '').toLowerCase()
  lastWord = word
  return lastName
}

/**
 * How a wrapper reads its arguments before the program it runs: short options
 * whose value is the rest of the word or the next word (`sudo -iu root`,
 * `nice -n5`), long options that take the next word unless joined with `=`,
 * short options after which no program runs (`command -v sh`, `ionice -p 1`),
 * and how many operands come before the program (`timeout 5 sh`). A wrapper
 * left with no program runs a shell when it is `shell` (`chroot /`) or was
 * given one of its `shellOptions` (`sudo -s`, `sudo -i`, `doas -s`).
 */
type Wrapper = {
  values?: string
  longValues?: ReadonlySet<string>
  noProgram?: string
  operands?: number
  shell?: boolean
  shellOptions?: string
  longShellOptions?: ReadonlySet<string>
}
const WRAPPERS: Record<string, Wrapper> = {
  sudo: {
    values: 'ugCDhprRtTU',
    longValues: new Set([
      '--user',
      '--group',
      '--close-from',
      '--chdir',
      '--host',
      '--prompt',
      '--role',
      '--type',
      '--command-timeout',
      '--other-user',
      '--chroot',
    ]),
    shellOptions: 'si',
    longShellOptions: new Set(['--shell', '--login']),
  },
  doas: { values: 'uC', shellOptions: 's' },
  env: { values: 'uC', longValues: new Set(['--unset', '--chdir']) },
  exec: { values: 'a' },
  command: { noProgram: 'vV' },
  builtin: {},
  nohup: {},
  busybox: {},
  toybox: {},
  setsid: {},
  time: { values: 'fo', longValues: new Set(['--format', '--output']) },
  chroot: { longValues: new Set(['--userspec', '--groups']), operands: 1, shell: true },
  nice: { values: 'n', longValues: new Set(['--adjustment']) },
  timeout: { values: 'sk', longValues: new Set(['--signal', '--kill-after']), operands: 1 },
  stdbuf: { values: 'ioe', longValues: new Set(['--input', '--output', '--error']) },
  ionice: {
    values: 'cnpPu',
    longValues: new Set(['--class', '--classdata', '--pid', '--pgid', '--uid']),
    noProgram: 'pPu',
  },
}
// Reserved words that a command follows: `if sh x; then sh y; fi`, `! sh`.
const KEYWORDS = new Set(['!', 'if', 'then', 'do', 'else', 'elif', 'while', 'until'])
const ASSIGNMENT = /^[A-Za-z_]\w*=/

/**
 * For an option word of `wrapper`: how many following words it takes as its
 * value (0 or 1), or -1 when no program runs after it.
 */
function optionArity(wrapper: Wrapper, word: string): number {
  if (word.startsWith('--')) {
    if (word.includes('=')) return 0
    return wrapper.longValues?.has(word) ? 1 : 0
  }
  for (let k = 1; k < word.length; k++) {
    if (wrapper.noProgram?.includes(word[k])) return -1
    if (wrapper.values?.includes(word[k])) return k === word.length - 1 ? 1 : 0
  }
  return 0
}

// True when an option word asks `wrapper` for a shell: `-s`, `-iu`, `--login`.
function asksForShell(wrapper: Wrapper, word: string): boolean {
  if (word.startsWith('--')) return wrapper.longShellOptions?.has(word.split('=')[0]) === true
  for (let k = 1; k < word.length; k++) {
    if (wrapper.values?.includes(word[k])) return false
    if (wrapper.shellOptions?.includes(word[k])) return true
  }
  return false
}

/**
 * Index in `words` of the program that runs at `start`, past wrappers
 * (`sudo`, `env`, `nice`, `timeout` and the others in `WRAPPERS`), their
 * options and operands, reserved words and variable assignments; -1 when a
 * wrapper runs no program (`command -v sh`). `shell` is true when the last
 * wrapper is left with no program and runs a shell instead (`sudo -s`).
 * Every pass consumes at least one word, so however many wrappers and
 * assignments there are, the scan stays linear.
 */
function wrappedProgram(
  words: readonly string[],
  start: number,
): { index: number; shell: boolean } {
  let i = start
  let shell = false
  while (i < words.length) {
    if (ASSIGNMENT.test(words[i]) || KEYWORDS.has(words[i])) {
      i++
      continue
    }
    const name = commandName(words[i])
    const wrapper = Object.hasOwn(WRAPPERS, name) ? WRAPPERS[name] : undefined
    if (!wrapper) break
    shell = wrapper.shell === true
    i++
    let option = optionWord(words[i])
    while (option?.startsWith('-') && option !== '--') {
      const arity = optionArity(wrapper, option)
      if (arity === -1) return { index: -1, shell: false }
      shell ||= asksForShell(wrapper, option)
      i += 1 + arity
      option = optionWord(words[i])
    }
    if (option === '--') i++
    i += wrapper.operands ?? 0
  }
  return { index: i, shell: shell && i >= words.length }
}

// A word as an option, also when quoted or escaped: `'-s'`, `"-i"`, `$'-s'`, `\-s`.
const optionWord = (word: string | undefined): string | undefined =>
  word !== undefined && /^["'$\\]/.test(word) ? unquoteWord(word) : word

const programStart = (words: readonly string[], start: number): number =>
  wrappedProgram(words, start).index

/**
 * Where 1.2.0 looked for a shell: past `sudo` and every word starting with
 * `-`, then past `env`, its options and assignments. Kept as a fallback, so
 * reading wrappers more precisely never misses a shell that 1.2.0 found.
 */
function legacyShellStart(words: readonly string[], start: number): number {
  let i = start
  if (commandName(words[i] ?? '') === 'sudo') {
    i++
    while (words[i]?.startsWith('-')) i++
  }
  if (commandName(words[i] ?? '') === 'env') {
    i++
    while (words[i] !== undefined && (words[i].startsWith('-') || /^\w+=/.test(words[i]))) i++
  }
  return i
}

/**
 * The words of a command string whose first word is `first`, as `su -c` and
 * `script -c` take it: one word, or quoted words up to the closing quote
 * (`-c 'sh -s'`), unquoted and split again. `end` is the index in `words`
 * of its last word, where `words[k]` holds `first`.
 */
function commandString(
  first: string,
  words: readonly string[],
  k: number,
): { words: string[]; end: number } {
  const quote = first[0] === "'" || first[0] === '"' ? first[0] : ''
  let text = first
  let end = k
  if (quote && (first.length === 1 || !first.endsWith(quote))) {
    while (end + 1 < words.length) {
      end++
      text += ` ${words[end]}`
      if (words[end].endsWith(quote)) break
    }
  }
  return { words: unquoteWord(text).trim().split(/\s+/), end }
}

/**
 * Options of `su` and `runuser` that take a value, which may be joined to
 * the option (`-cmake`) or be the next word; `-c` is the command string and
 * `-u` names the user that `runuser -u x -- cmd` runs `cmd` as.
 */
const SU_VALUES = 'cgGswu'
const SU_LONG_VALUES = new Set([
  '--command',
  '--session-command',
  '--group',
  '--supp-group',
  '--shell',
  '--whitelist-environment',
  '--user',
])
// Options of `script` that take a value; `-c` is the command it runs.
const SCRIPT_VALUES = 'BcEIOoTm'
const SCRIPT_LONG_VALUES = new Set([
  '--command',
  '--log-in',
  '--log-out',
  '--log-io',
  '--log-timing',
  '--echo',
  '--output-limit',
  '--logging-format',
])

/**
 * What `su`, `runuser` or `script` at `words[index]` runs: a command string
 * (`su -c sh`, `script -qc sh`), a program further on (`runuser -u x -- sh`,
 * BSD `script -q /dev/null sh`), or a shell given the remaining words as its
 * arguments (`su`, `sudo su -`, `script -q`). Each word is read once.
 */
const COMMAND_OPTIONS = new Set(['c', '--command', '--session-command'])
type Switched = { command: string[] } | { program: number } | { shellArgs: string[] }
function switchedProgram(words: readonly string[], index: number): Switched {
  const script = commandName(words[index]) === 'script'
  const values = script ? SCRIPT_VALUES : SU_VALUES
  const longValues = script ? SCRIPT_LONG_VALUES : SU_LONG_VALUES
  let command: string[] | null = null
  let userOption = false
  let operand = false
  let k = index + 1
  for (; k < words.length; k++) {
    const word = words[k]
    if (word === '--') {
      k++
      break
    }
    if (word === '-') continue
    let option = ''
    let joined = ''
    if (word.startsWith('--')) {
      const eq = word.indexOf('=')
      option = eq === -1 ? word : word.slice(0, eq)
      joined = eq === -1 ? '' : word.slice(eq + 1)
      if (!longValues.has(option)) continue
    } else if (word.startsWith('-') && word.length > 1) {
      let c = 1
      while (c < word.length && !values.includes(word[c])) c++
      if (c === word.length) continue
      option = word[c]
      joined = word.slice(c + 1)
    } else {
      if (userOption || operand) break
      operand = true
      continue
    }
    if (joined === '') k++
    if (COMMAND_OPTIONS.has(option) && k < words.length) {
      const string = commandString(joined === '' ? words[k] : joined, words, k)
      command = string.words
      k = string.end
    }
    if (option === 'u' || option === '--user') userOption = true
  }
  if (command !== null) return { command }
  if (userOption || (script && operand && k < words.length)) return { program: k }
  return { shellArgs: script ? [] : words.slice(k) }
}

const SWITCHES = new Set(['su', 'runuser', 'script'])
// Command strings (`su -c '…'`) are read this many levels deep. A shell
// switched through more of them is read as a shell, so the scan fails closed.
const MAX_COMMAND_STRINGS = 4

// The options and operands after the shell at `words[i]`.
function shellArguments(words: readonly string[], i: number): [string[], string[]] {
  const options: string[] = []
  i++
  while (i < words.length && /^(?:-|\+[A-Za-z])/.test(words[i]) && words[i] !== '--') {
    if (SHELL_VALUE_OPTION.test(words[i]) && i + 1 < words.length) options.push(words[i++])
    options.push(words[i++])
  }
  if (words[i] === '--') {
    options.push(words[i++])
  }
  return [options, words.slice(i)]
}

// Shell options whose value is the next word: `-o pipefail`, `-O extglob`,
// `+o posix`, `--rcfile f`.
const SHELL_VALUE_OPTION = /^(?:[-+][A-Za-z]*[oO]|--rcfile|--init-file)$/
// A shell told to read its script without running it: `bash -n`, `sh -en`.
const noExecute = (options: readonly string[]): boolean =>
  options.some(
    (o, k) =>
      /^-[a-z]*n[a-z]*$/.test(o) || (o === 'noexec' && /^-[A-Za-z]*o$/.test(options[k - 1] ?? '')),
  )

/**
 * The words after a shell named at `start` of `words`, behind any wrappers
 * and their options: `[options, operands]`, or null when no shell runs there.
 * A shell that a wrapper or a user switch starts with no program (`sudo -s`,
 * `chroot /`, `su`, `script -q`) has neither; one named in a command string
 * (`su -c sh`, `script -qc 'bash -s'`) has its own. Words are scanned once,
 * and command strings a bounded number of times, so matching stays linear.
 */
function shellInvocation(
  words: readonly string[],
  start: number,
  plain: readonly string[] = words,
): [string[], string[]] | null {
  if (start !== 0) return readShellInvocation(words, start, plain)
  const known = invocations.get(words)
  if (known !== undefined) return known
  const invocation = readShellInvocation(words, 0, plain)
  invocations.set(words, invocation)
  return invocation
}

// Several checks ask for the shell of one stage's words; it is read once.
const invocations = new WeakMap<readonly string[], [string[], string[]] | null>()

function readShellInvocation(
  words: readonly string[],
  start: number,
  plain: readonly string[],
): [string[], string[]] | null {
  let current = words
  let i = start
  let strings = 0
  for (;;) {
    const { index, shell } = wrappedProgram(current, i)
    if (shell) return [[], []]
    if (index === -1 || index >= current.length) break
    const name = commandName(current[index])
    if (isShellName(name)) return shellArguments(current, index)
    if (!SWITCHES.has(name)) break
    const switched = switchedProgram(current, index)
    if ('shellArgs' in switched) return [[], switched.shellArgs]
    if ('program' in switched) {
      i = switched.program
      continue
    }
    if (++strings > MAX_COMMAND_STRINGS) return [[], []]
    current = switched.command
    i = 0
  }
  for (const list of plain === words ? [words] : [words, plain]) {
    const legacy = legacyShellStart(list, start)
    if (isShellName(commandName(list[legacy] ?? ''))) return shellArguments(list, legacy)
  }
  return null
}

// A word that starts a download's output: `"$(curl`, `` `wget ``.
const SUBSTITUTED_DOWNLOAD = /^["']?(?:\$\(|`)\s*(?:sudo\s+)?(?:curl|wget)\b/i

/**
 * True when the program that runs at the start of `words`, past wrappers and
 * user switches, is named by a download, or is a shell given one as its
 * command string: `sudo -s "$(curl URL)"` (which runs `$SHELL -c` on it),
 * `su -c "$(curl URL)"`, `script -qc "$(curl URL)"`, `env -S"sh -c" "$(curl URL)"`.
 * Read like `shellInvocation`, so it stays linear.
 */
function runsDownloadedCommand(words: readonly string[]): boolean {
  let current = words
  let i = 0
  for (let strings = 0; strings <= MAX_COMMAND_STRINGS;) {
    const { index } = wrappedProgram(current, i)
    if (index === -1 || index >= current.length) return false
    if (SUBSTITUTED_DOWNLOAD.test(current[index])) return true
    const name = commandName(current[index])
    if (isShellName(name)) {
      const [options, operands] = shellArguments(current, index)
      const command = options.some((o) => /^-[a-z]*c[a-z]*$/i.test(o))
      return command && SUBSTITUTED_DOWNLOAD.test(operands[0] ?? '')
    }
    if (!SWITCHES.has(name)) return false
    const switched = switchedProgram(current, index)
    if ('shellArgs' in switched) return false
    if ('program' in switched) {
      i = switched.program
      continue
    }
    strings++
    current = switched.command
    i = 0
  }
  return false
}

// The command line that `env -S` or `env --split-string` takes, or null.
function envSplitString(word: string): string | null {
  if (word === '--split-string') return ''
  if (word.startsWith('--split-string=')) return word.slice('--split-string='.length)
  if (!word.startsWith('-') || word.startsWith('--')) return null
  for (let k = 1; k < word.length; k++) {
    if (word[k] === 'S') return word.slice(k + 1)
    if (WRAPPERS.env.values?.includes(word[k])) return null
  }
  return null
}

// `word` without leading `(` and, when no `(` is left, trailing `)`.
function withoutGrouping(word: string): string {
  if (word[0] !== '(' && word[word.length - 1] !== ')') return word
  let start = 0
  while (word[start] === '(') start++
  let end = word.length
  if (!word.includes('(', start)) while (end > start && word[end - 1] === ')') end--
  return word.slice(start, end)
}

// `env -S` command lines are split this many levels deep (`env -S"env -S…"`);
// a deeper one is left as an option word, which env reads as taking no value.
const MAX_ENV_STRINGS = 4

/**
 * The words of a stage as the programs in it read them: without grouping
 * (`(sh)`, `( sh )`, `{ sh; }`), and with the command line that `env -S`
 * or `--split-string` takes split into further arguments of env, as env
 * splits it: `env -S"sh -x"` runs `sh -x`, `env -S'-i FOO=1 sh'` runs `sh`,
 * and `env -S'' bash` runs `bash`. Each word is read a bounded number of
 * times.
 */
function wordsOf(stage: string): string[] {
  const words: string[] = []
  let envOptions = false
  let envValue = false
  const add = (list: readonly string[], depth: number): void => {
    for (let k = 0; k < list.length; k++) {
      const word = withoutGrouping(list[k])
      if (word === '' || word === '{' || word === '}') continue
      if (envValue) {
        envValue = false
      } else if (envOptions && word.startsWith('-')) {
        const string = depth < MAX_ENV_STRINGS ? envSplitString(word) : null
        if (string !== null) {
          const first = string === '' ? list[++k] : string
          if (first === undefined) continue
          const split = commandString(first, list, k)
          k = split.end
          add(split.words, depth + 1)
          continue
        }
        envValue = optionArity(WRAPPERS.env, word) === 1
      } else if (envOptions && !ASSIGNMENT.test(word)) {
        envOptions = false
      }
      if (isEnv(word)) envOptions = true
      words.push(word)
    }
  }
  add(stage.trim().split(/\s+/), 0)
  return words
}

// Every spelling of `env` ends in `v`, maybe followed by quotes.
const isEnv = (word: string): boolean => /v["']*$/i.test(word) && commandName(word) === 'env'

// Output redirections (`> /dev/null`, `2>&1`) and their targets removed.
function withoutOutputRedirects(words: readonly string[]): string[] {
  const kept: string[] = []
  for (let i = 0; i < words.length; i++) {
    const m = OUTPUT_REDIRECT.exec(words[i])
    if (!m) {
      kept.push(words[i])
      continue
    }
    // `>file` carries its target; `>` and `2>` take the next word.
    if (words[i].length === m[0].length && !words[i].endsWith('&')) i++
  }
  return kept
}

/** True when the stage is a shell that reads its script from stdin: `sh`, `bash -s -- a`, `sh -`. */
function isStdinShell({ program, plain }: Stage): boolean {
  const invocation = shellInvocation(program, 0, plain)
  if (!invocation) return false
  const [options, operands] = invocation
  if (noExecute(options)) return false
  if (options.some((o) => o === '-' || /^-[a-z]*s[a-z]*$/i.test(o))) return true
  if (operands[0] === '-') return true
  return operands.length === 0 && !options.includes('--')
}

/**
 * What a stage feeds a shell reading stdin through process substitution or a
 * here string (`sudo -s < <(curl URL)`, `su <<< "$X"`), or null. The pattern
 * checks find these by the shell's name; this also finds a shell that a
 * wrapper starts (`sudo -s`, `doas -s`, `su`, `chroot /`).
 */
function fedToShell({ text, words, program }: Stage): string | null {
  for (let j = 1; j < program.length; j++) {
    const word = program[j]
    const substitution = /^\d*<$/.test(word) && program[j + 1]?.startsWith('<(')
    if (!substitution && !/^\d*<<</.test(word)) continue
    const before = program.slice(0, j)
    if (!isStdinShell({ text, words, program: before, plain: before })) return null
    return program.slice(j).join(' ')
  }
  return null
}

/**
 * For an `xargs` stage that runs a shell, the words of the script it gives
 * `sh -c` (empty when the input is the script); otherwise null. A shell
 * given no script, no `-c`, `-s` or `--` (`xargs sh`, `xargs bash -e`) takes
 * further options and its script from the input, where `-c 'cmd'` runs any
 * command, so the input is its script too. A shell told not to run what it
 * reads (`xargs bash -n`, a syntax check) runs nothing.
 */
function xargsShellScript({ words }: Stage): string[] | null {
  const start = programStart(words, 0)
  if (start === -1 || commandName(words[start] ?? '') !== 'xargs') return null
  for (let i = start + 1; i < words.length; i++) {
    const option = optionWord(words[i]) ?? ''
    if (XARGS_VALUE_OPTIONS.has(option)) {
      i++
      continue
    }
    if (option.startsWith('-')) continue
    const invocation = shellInvocation(words, i)
    if (!invocation) return null
    const [options, operands] = invocation
    if (noExecute(options)) return null
    if (options.some((o) => /^-[a-z]*c[a-z]*$/i.test(o))) return operands
    const readsStdin = options.some((o) => /^-[a-z]*s[a-z]*$/i.test(o))
    return operands.length === 0 && !readsStdin && !options.includes('--') ? [] : null
  }
  return null
}

// `xargs sh -c` with no script of its own, or one built from the input (`{}`).
function xargsRunsInput(stage: Stage): boolean {
  const script = xargsShellScript(stage)
  return script !== null && (script.length === 0 || script.join(' ').includes('{}'))
}

const WHOLE_VARIABLE = String.raw`(?:"\$\{?\w+\}?"|'\$\{?\w+\}?'|\$\{?\w+\}?)(?=\s|$|[;&|)])`
const SHELL_C = String.raw`${SHELL_PREFIX}${SHELL_NAME}(?:\s+-[a-z]+)*\s+-[a-z]*c`
const RUNS_VARIABLE = new RegExp(
  String.raw`(?:^|[\s;&|(])(?:(?:eval|${SHELL_C})\s+${WHOLE_VARIABLE}|${SHELL_C}\s+["']?\$\()`,
  'i',
)
const SHELL_SUBSTITUTION = new RegExp(
  String.raw`>\(\s*(?:sudo\s+)?(?:(?:\/usr)?\/bin\/)?${SHELL}\b|\b${SHELL}\s*(?:<\s*<\(|<<<)`,
  'i',
)
const FILE_NAME = String.raw`["']?([\w./~$\{\}-]{1,200})["']?`
// A script operand never starts with `-`, so it cannot be read as an option.
const SCRIPT_OPERAND = String.raw`["']?([\w./~$\{\}][\w./~$\{\}-]{0,199})["']?`
const WRITTEN_FILE = new RegExp(String.raw`(?:^|[^<>&])[0-9]?>>?\s*${FILE_NAME}`, 'g')
// Shell options and `--` before the script are skipped: `bash -e -- a.sh`.
const RUNS_FILE = new RegExp(
  String.raw`(?:^|[;&|(]\s*|\s)(?:(?:sudo\s+)?${SHELL_NAME}(?:\s+-[A-Za-z]*)*(?:\s+--)?|source|\.)\s+${SCRIPT_OPERAND}|(?:^|[;&|(])\s*(?:sudo\s+)?["']?((?:[\w.~$\{\}-]*\/)+[\w.~$\{\}-]+)["']?(?=\s|$|[;&|)])`,
  'g',
)

const normalizeFile = (file: string): string => file.replace(/^(?:\.\/)+/, '')

/** Files that output is redirected into on this command line. */
export function writtenFiles(command: string): string[] {
  return [...command.matchAll(WRITTEN_FILE)]
    .map((m) => normalizeFile(m[1]))
    .filter((file) => !/^(?:&?[0-9]|\/dev\/null)$/.test(file))
}

/** True when the command runs one of `files` as a script. */
export function runsFile(command: string, files: ReadonlySet<string>): boolean {
  if (files.size === 0) return false
  for (const m of command.matchAll(RUNS_FILE)) {
    if (files.has(normalizeFile(m[1] ?? m[2]))) return true
  }
  return false
}

const RUNNER = /\b(?:npx|bunx|pnpx)\s+(?:(?:-y|--yes)\s+)*(\S+)/i

// A line that ends in `\` or in a pipe or list operator continues on the next.
function stagesOf(command: string): string[][] {
  return command
    .replace(/\\\r?\n/g, ' ')
    .replace(/(\|&?|&&)[ \t]*\r?\n/g, '$1 ')
    .replace(/\|&/g, '|')
    .split(/\n|;|&&|\|\|/)
    .map((sequence) => sequence.split('|'))
    .filter((stages) => stages.some((s) => s.trim() !== ''))
}

function parsedStages(command: string): Stage[][] {
  return stagesOf(command).map((stages) =>
    stages.map((text) => {
      const words = wordsOf(text)
      const program = withoutOutputRedirects(words)
      const split = text.trim().split(/\s+/)
      const same = split.length === words.length && split.every((word, i) => word === words[i])
      return { text, words, program, plain: same ? program : withoutOutputRedirects(split) }
    }),
  )
}

function isUnpinnedRunner(stage: string): boolean {
  const spec = RUNNER.exec(stage)?.[1]?.replace(/^["']|["']$/g, '')
  if (!spec || spec.startsWith('-')) return false
  const version = /^(?:@[^/@]+\/)?[^@]+@(.+)$/.exec(spec)?.[1]
  return version === undefined || !/^\d/.test(version)
}

// A run of characters between shell separators, read as one word.
const SHELL_WORD = /[^\s|;&()<>]+/g
// A program named by looking it up: `$(which sh)`, `` `command -v bash` ``.
const LOOKUP = String.raw`(?:(?:\/usr)?\/bin\/)?(?:which|command\s+-v(?:\s+--)?|type\s+-[pP])\s+["']?([\w.+-]+)["']?`
const LOOKED_UP = new RegExp(String.raw`\$\(\s*${LOOKUP}\s*\)|\`\s*${LOOKUP}\s*\``, 'g')
// The user's login shell: `$SHELL`, `${SHELL}`, `${SHELL:-/bin/sh}`.
const SHELL_VARIABLE = /^\$(?:SHELL|\{SHELL(?::?[-=?+][^}]*)?\})$/

/**
 * The spellings of `command` that are checked: as written, with escaped
 * newlines removed (the shell joins `ba\<newline>sh` into `bash`), and with
 * quoted or escaped shell names unquoted (`\sh`, `"b"'ash'`, `$'\x73h'`),
 * programs found by a lookup named directly (`$(which sh)` is `sh`) and the
 * user's shell read as `sh` (`"$SHELL"`), so patterns that look for a shell
 * by name see it. Every spelling only adds findings.
 */
function spellingsOf(command: string): Set<string> {
  const spellings = new Set([command, command.replace(/\\\r?\n/g, '')])
  if (!/["'\\$`]/.test(command)) return spellings
  for (const spelling of [...spellings]) {
    spellings.add(
      spelling
        .replace(
          LOOKED_UP,
          (match: string, name?: string, quoted?: string) => name ?? quoted ?? match,
        )
        .replace(SHELL_WORD, (word) => {
          if (!/["'\\$]/.test(word)) return word
          if (!word.includes("'") && SHELL_VARIABLE.test(unquoteWord(word))) return 'sh'
          return /["'\\]/.test(word) && isShellName(commandName(word)) ? unquoteWord(word) : word
        }),
    )
  }
  return spellings
}

// curl and wget short options that take a value, joined or as the next word.
const CURL_VALUES = 'AbcCdDeEFHKmoPQrtTuUwxXyYz'
const WGET_VALUES = 'aABDeiIloOPQRtTUwX'

// The last path segment of a URL, which `curl -O` and `wget` name their file after.
function urlFileName(word: string): string | null {
  const url = unquoteWord(word)
  const scheme = /^(?:https?|ftp):\/\//i.exec(url)
  if (!scheme) return null
  const query = url.search(/[?#]/)
  const path = url.slice(scheme[0].length, query === -1 ? url.length : query)
  return path.includes('/') ? path.slice(path.lastIndexOf('/') + 1) || null : null
}

function withoutTrailingSlashes(path: string): string {
  let end = path.length
  while (end > 1 && path[end - 1] === '/') end--
  return path.slice(0, end)
}

/**
 * The files a `curl` or `wget` stage saves its download to: `curl -o f`,
 * `curl -fsSLo f`, `curl --output=f`, `curl -O URL`, `curl --output-dir d`,
 * `wget URL`, `wget -O f`, `wget -P dir URL`, `> f` or `&> f`.
 */
function stageDownloads({ text, words }: Stage): string[] {
  const i = programStart(words, 0)
  const tool = i === -1 ? '' : commandName(words[i] ?? '')
  if (tool !== 'curl' && tool !== 'wget') return []
  const curl = tool === 'curl'
  const outputs: string[] = []
  const redirected: string[] = []
  const names: string[] = []
  let remoteName = false
  let prefix = ''
  for (let k = i + 1; k < words.length; k++) {
    const word = words[k]
    const name = urlFileName(word)
    const both = /^&>>?(.*)$/.exec(word)
    if (name !== null) {
      names.push(name)
    } else if (both) {
      redirected.push(both[1] === '' ? (words[++k] ?? '') : both[1])
    } else if (word.startsWith('--')) {
      const eq = word.indexOf('=')
      const option = eq === -1 ? word : word.slice(0, eq)
      if (curl && (option === '--remote-name' || option === '--remote-name-all')) remoteName = true
      const output = curl ? option === '--output' : option === '--output-document'
      const directory = option === (curl ? '--output-dir' : '--directory-prefix')
      if (!output && !directory) continue
      const value = eq === -1 ? (words[++k] ?? '') : word.slice(eq + 1)
      if (output) outputs.push(value)
      else prefix = value
    } else if (word.startsWith('-')) {
      for (let c = 1; c < word.length; c++) {
        if (curl && word[c] === 'O') remoteName = true
        if (!(curl ? CURL_VALUES : WGET_VALUES).includes(word[c])) continue
        const value = c + 1 < word.length ? word.slice(c + 1) : (words[++k] ?? '')
        if (word[c] === (curl ? 'o' : 'O')) outputs.push(value)
        if (!curl && word[c] === 'P') prefix = value
        break
      }
    }
  }
  const directory = prefix === '' ? '' : `${withoutTrailingSlashes(unquoteWord(prefix))}/`
  // curl --output-dir also holds a relative -o file; wget -P only the URL's name.
  const inDirectory = (file: string) =>
    curl && file !== '-' && !/^["']?[/~$]/.test(file) ? directory + unquoteWord(file) : file
  const files = writtenFiles(text).concat(redirected, outputs.map(inDirectory))
  if (curl && remoteName) files.push(...names.map(inDirectory))
  if (!curl && outputs.length === 0) files.push(...names.map((name) => directory + name))
  return files
    .map((file) => normalizeFile(unquoteWord(file)))
    .filter((file) => file !== '' && file !== '-' && file !== '/dev/null')
}

/** Files that a `curl` or `wget` on this command line saves its download to. */
export function downloadedFiles(command: string): string[] {
  return parsedStages(command).flatMap((stages) => stages.flatMap(stageDownloads))
}

// Interpreter options whose value is the next word: `python3 -W ignore f`.
const INTERPRETER_VALUES: Record<string, ReadonlySet<string>> = {
  python: new Set(['-W', '-X', '-Q']),
  node: new Set(['-r', '--require', '--import', '--loader', '--experimental-loader', '-C']),
  perl: new Set(['-I', '-M', '-m']),
  ruby: new Set(['-I', '-r', '-C']),
}
// Interpreter options after which the first operand is code, a module, or
// a file that is only checked, not run: `python3 -c`, `python3 -m`,
// `node -e`, `node --check`, `ruby -c`, `perl -e`. `perl -c` runs `BEGIN`
// blocks, so it still runs the file.
const NOT_A_SCRIPT: Record<string, RegExp> = {
  python: /^-[A-Za-z]*[cm]/,
  node: /^(?:-[ecp]|--(?:eval|print|check))$/,
  perl: /^-[A-Za-z]*[eE]/,
  ruby: /^-[A-Za-z]*[ec]/,
}
const interpreterFamily = (name: string): string => (name.startsWith('python') ? 'python' : name)

// The script file the interpreter at `words[i]` runs, or undefined.
function interpreterScript(words: readonly string[], i: number): string | undefined {
  const family = interpreterFamily(commandName(words[i]))
  let k = i + 1
  while (words[k]?.startsWith('-') && words[k] !== '--' && words[k] !== '-') {
    if (NOT_A_SCRIPT[family]?.test(words[k])) return undefined
    k += INTERPRETER_VALUES[family]?.has(words[k]) ? 2 : 1
  }
  if (words[k] === '--') k++
  return words[k]
}

/**
 * True when the stage runs a file that `has` accepts: as a program
 * (`./f`, `/tmp/f`, `sudo ./f`), as the script of a shell, an interpreter,
 * `source` or `.` (`sh f`, `bash -o pipefail -- f`, `python3 -W ignore f`),
 * or as the input of a shell that reads stdin (`sh < f`, `sudo -s <f`).
 * A syntax check (`bash -n f`, `node --check f`) does not run it.
 */
function stageRunsFile(stage: Stage, has: (file: string) => boolean): boolean {
  const words = stage.program
  const saved = (word: string | undefined) =>
    word !== undefined && has(normalizeFile(unquoteWord(word)))
  for (let j = 1; j < words.length; j++) {
    const input = /^\d*<(?![<(&])(.*)$/.exec(words[j])
    if (!input) continue
    const file = input[1] === '' ? words[j + 1] : input[1]
    const before = words.slice(0, j)
    if (saved(file) && isStdinShell({ ...stage, program: before, plain: before })) return true
    break
  }
  const i = programStart(words, 0)
  if (i === -1 || i >= words.length) return false
  if (words[i].includes('/') && saved(words[i])) return true
  const name = commandName(words[i])
  if (isShellName(name)) {
    const [options, operands] = shellArguments(words, i)
    return !noExecute(options) && !options.includes('-') && saved(operands[0])
  }
  if (name === 'source' || name === '.')
    return saved(words[i + 1] === '--' ? words[i + 2] : words[i + 1])
  return INTERPRETER.test(name) && saved(interpreterScript(words, i))
}

/**
 * True when the command runs a file that a `curl` or `wget` earlier on it
 * saved (`curl -fsSLo i.sh URL && sh i.sh`), or one of `known`, saved by an
 * earlier line. Files are matched by the name as written, nothing more.
 */
export function runsDownloadedFile(
  command: string,
  known: ReadonlySet<string> = new Set(),
): boolean {
  return runsSavedDownload(parsedStages(command), known)
}

function runsSavedDownload(sequences: Stage[][], known: ReadonlySet<string>): boolean {
  const saved = new Set<string>()
  const has = (file: string) => saved.has(file) || known.has(file)
  for (const stages of sequences) {
    for (const stage of stages) {
      if ((saved.size > 0 || known.size > 0) && stageRunsFile(stage, has)) return true
      for (const file of stageDownloads(stage)) saved.add(file)
    }
  }
  return false
}

/** Risky behaviour in a shell command or script, one entry per kind. */
export function findShellRisks(command: string): ShellRisk[] {
  const labels = new Set<string>()
  for (const spelling of spellingsOf(command)) addShellRisks(spelling, labels)
  return Object.keys(SEVERITY)
    .filter((label) => labels.has(label))
    .map((label) => ({ severity: SEVERITY[label], label }))
}

function addShellRisks(command: string, labels: Set<string>): void {
  const sequences = parsedStages(command)
  if (HOME_CREDENTIALS.test(command)) labels.add(READS_CREDENTIALS)
  if (
    SHELL_OF_DOWNLOAD.test(command) ||
    SHELL_READS_DOWNLOAD.test(command) ||
    INTERPRETER_READS_DOWNLOAD.test(command) ||
    RUNS_DOWNLOAD.test(command) ||
    runsSavedDownload(sequences, new Set())
  ) {
    labels.add(REMOTE_SCRIPT)
  }
  if (DEV_SOCKET.test(command)) labels.add(RAW_SOCKET)
  if (SHELL_SUBSTITUTION.test(command) || RUNS_VARIABLE.test(command)) labels.add(RUNS_PRINTED)
  if (runsFile(command, new Set(writtenFiles(command)))) labels.add(RUNS_PRINTED)

  for (const stages of sequences) {
    const sequence = stages.map((stage) => stage.text).join('|')
    if (/\beval\b/.test(sequence) && /base64/i.test(sequence)) labels.add(HIDDEN_CODE)
    let shellLater = false
    let stdinShellLater = false
    for (let i = stages.length - 1; i >= 0; i--) {
      const stage = stages[i].text
      if (DOWNLOADER.test(stage) && shellLater) labels.add(REMOTE_SCRIPT)
      if (BASE64_DECODE.test(stage) && shellLater) labels.add(HIDDEN_CODE)
      if (stdinShellLater && !LITERAL_PRINT.test(stage) && !DOWNLOADER.test(stage)) {
        labels.add(RUNS_PRINTED)
      }
      if (runsDownloadedCommand(stages[i].program)) labels.add(REMOTE_SCRIPT)
      const fed = fedToShell(stages[i])
      if (fed !== null) labels.add(DOWNLOADER.test(fed) ? REMOTE_SCRIPT : RUNS_PRINTED)
      stdinShellLater ||= isStdinShell(stages[i]) || xargsRunsInput(stages[i])
      shellLater ||= isShellStage(stages[i]) || xargsShellScript(stages[i]) !== null
      if (/\bcurl\b/i.test(stage) && CURL_UPLOAD.test(stage)) labels.add(SENDS_DATA)
      if (/\bwget\b/i.test(stage) && WGET_POST.test(stage)) labels.add(SENDS_DATA)
      if (NETCAT.test(stage) && PORT_ARGUMENT.test(stage)) labels.add(RAW_SOCKET)
      const rmOptions = homeRemovalOptions(stage)
      if (rmOptions !== null && /(?:^|\s)-(?:[a-zA-Z]*[rR]|-recursive\b)/.test(` ${rmOptions}`)) {
        labels.add(DELETES_HOME)
      }
      if (isUnpinnedRunner(stage)) labels.add(UNPINNED_RUNNER)
    }
  }
}
