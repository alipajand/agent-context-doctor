import type { Severity } from '../../types.js'

export type ShellRisk = { severity: Severity; label: string }

const REMOTE_SCRIPT = 'downloads and runs a remote script'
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
const SHELL_STAGE = /^\s*(?:sudo\s+)?(?:(?:ba|z|da|k|a)?sh|python3?|node|perl|ruby)\b/i
// The whole program name: `python3-config` and `node-gyp` are not interpreters.
const INTERPRETER = /^(?:(?:ba|z|da|k|a)?sh|python(?:3(?:\.\d+)?)?|node|perl|ruby)$/

// A shell or interpreter, also behind wrappers or quoted: `| command sh`, `| 'bash'`.
function isShellStage(stage: string): boolean {
  if (SHELL_STAGE.test(stage)) return true
  const words = wordsOf(stage)
  const i = programStart(words, 0)
  return i !== -1 && INTERPRETER.test(commandName(words[i] ?? ''))
}
// A download in `$(…)`, `<(…)` or backticks that `eval`, `source`, `.` or
// `sh -c` runs: `eval "$(curl -s URL)"`, `source <(wget -qO- URL)`.
const RUNS_DOWNLOAD =
  /(?:^|[\s;&|(])(?:eval|source|\.|(?:sudo\s+)?(?:(?:\/usr)?\/bin\/)?(?:env\s+)?(?:ba|z|da|k|a)?sh(?:\s+-[a-z]+)*\s+-[a-z]*c)\s+["']?(?:\$\(|<\(|`)\s*(?:sudo\s+)?(?:curl|wget|fetch|iwr|Invoke-WebRequest)\b/i
const SHELL_OF_DOWNLOAD = /\b(?:ba|z)?sh\s+(?:-c\s+)?["']?(?:\$\(|<\()\s*(?:curl|wget)\b/i
// Any shell, after short or long options and `--`, reading a download as its
// script or its input: `dash <(curl URL)`, `bash -s -- --yes < <(curl URL)`.
// The shell starts a word or follows a `/`, so `./deploy.sh -v <(curl …)` is
// a script, not a shell. An option cannot hold a character that starts a
// shell, so each run of options is read from one start only.
const SHELL_READS_DOWNLOAD =
  /(?:^|[\s;&|(/])(?:ba|z|da|k|a)?sh(?:\s+-[a-z-]*)*\s+(?:-c\s+|<\s*)?["']?(?:\$\(|<\()\s*(?:curl|wget)\b/i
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
const SHELL_NAME = String.raw`(?:ba|z|da|k|a)?sh`
const SHELL_NAMES = new Set(['sh', 'bash', 'zsh', 'dash', 'ksh', 'ash'])
// xargs options that take their value as the next word: `xargs -I {} …`.
const XARGS_VALUE_OPTIONS = new Set(['-I', '-L', '-n', '-P', '-s', '-d', '-E', '-a'])
// An output redirection, which does not change what a shell reads as its script.
const OUTPUT_REDIRECT = /^(?:\d*>>?|&>>?|>&)/
/**
 * A shell word with its quoting removed, as the shell reads it: `\sh`,
 * `b\ash` and `"b"'ash'` are all `sh` or `bash`. An unclosed quote runs to
 * the end of the word. Each character is read once.
 */
export function unquoteWord(word: string): string {
  if (!/["'\\]/.test(word)) return word
  let out = ''
  for (let i = 0; i < word.length; i++) {
    const char = word[i]
    if (char === '\\') {
      if (i + 1 < word.length) out += word[++i]
    } else if (char === "'" || (char === '$' && word[i + 1] === "'")) {
      if (char === '$') i++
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
const commandName = (word: string): string => {
  const unquoted = unquoteWord(word)
  return (unquoted.split('/').pop() ?? unquoted).replace(/^["']|["']$/g, '').toLowerCase()
}

/**
 * How a wrapper reads its arguments before the program it runs: short options
 * whose value is the rest of the word or the next word (`sudo -iu root`,
 * `nice -n5`), long options that take the next word unless joined with `=`,
 * short options after which no program runs (`command -v sh`, `ionice -p 1`),
 * and how many operands come before the program (`timeout 5 sh`).
 */
type Wrapper = {
  values?: string
  longValues?: ReadonlySet<string>
  noProgram?: string
  operands?: number
}
const WRAPPERS: Record<string, Wrapper> = {
  sudo: {
    values: 'ugCDhprtTU',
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
    ]),
  },
  doas: { values: 'uC' },
  env: { values: 'uC', longValues: new Set(['--unset', '--chdir']) },
  exec: { values: 'a' },
  command: { noProgram: 'vV' },
  builtin: {},
  nohup: {},
  busybox: {},
  setsid: {},
  nice: { values: 'n', longValues: new Set(['--adjustment']) },
  timeout: { values: 'sk', longValues: new Set(['--signal', '--kill-after']), operands: 1 },
  stdbuf: { values: 'ioe', longValues: new Set(['--input', '--output', '--error']) },
  ionice: {
    values: 'cnpPu',
    longValues: new Set(['--class', '--classdata', '--pid', '--pgid', '--uid']),
    noProgram: 'pPu',
  },
}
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

/**
 * Index in `words` of the program that runs at `start`, past wrappers
 * (`sudo`, `env`, `nice`, `timeout` and the others in `WRAPPERS`), their
 * options and operands, and variable assignments; -1 when a wrapper runs no
 * program (`command -v sh`). Every pass consumes at least one word, so
 * however many wrappers and assignments there are, the scan stays linear.
 */
function programStart(words: readonly string[], start: number): number {
  let i = start
  while (i < words.length) {
    if (ASSIGNMENT.test(words[i])) {
      i++
      continue
    }
    const name = commandName(words[i])
    const wrapper = Object.hasOwn(WRAPPERS, name) ? WRAPPERS[name] : undefined
    if (!wrapper) break
    i++
    while (words[i]?.startsWith('-') && words[i] !== '--') {
      const arity = optionArity(wrapper, words[i])
      if (arity === -1) return -1
      i += 1 + arity
    }
    if (words[i] === '--') i++
    i += wrapper.operands ?? 0
  }
  return i
}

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
 * The words after a shell named at `start` of `words`, behind any wrappers
 * and their options: `[options, operands]`, or null when no shell runs there.
 * Words are scanned once, so matching stays linear.
 */
function shellInvocation(words: readonly string[], start: number): [string[], string[]] | null {
  let i = programStart(words, start)
  if (i === -1 || !SHELL_NAMES.has(commandName(words[i] ?? ''))) i = legacyShellStart(words, start)
  if (i === -1 || !SHELL_NAMES.has(commandName(words[i] ?? ''))) return null
  const options: string[] = []
  i++
  while (words[i]?.startsWith('-') && words[i] !== '--') options.push(words[i++])
  if (words[i] === '--') {
    options.push(words[i++])
  }
  return [options, words.slice(i)]
}

const wordsOf = (stage: string): string[] => stage.trim().split(/\s+/)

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
function isStdinShell(stage: string): boolean {
  const invocation = shellInvocation(withoutOutputRedirects(wordsOf(stage)), 0)
  if (!invocation) return false
  const [options, operands] = invocation
  if (options.some((o) => o === '-' || /^-[a-z]*s[a-z]*$/i.test(o))) return true
  if (operands[0] === '-') return true
  return operands.length === 0 && !options.includes('--')
}

/**
 * For an `xargs` stage that runs `sh -c`, the words of that script (empty
 * when the input is the script); otherwise null. `xargs -0 sh -c`.
 */
function xargsShellScript(stage: string): string[] | null {
  const words = wordsOf(stage)
  if (commandName(words[0] ?? '') !== 'xargs') return null
  for (let i = 1; i < words.length; i++) {
    if (XARGS_VALUE_OPTIONS.has(words[i])) {
      i++
      continue
    }
    if (words[i].startsWith('-')) continue
    const invocation = shellInvocation(words, i)
    if (!invocation) return null
    const [options, operands] = invocation
    return options.some((o) => /^-[a-z]*c[a-z]*$/i.test(o)) ? operands : null
  }
  return null
}

// `xargs sh -c` with no script of its own, or one built from the input (`{}`).
function xargsRunsInput(stage: string): boolean {
  const script = xargsShellScript(stage)
  return script !== null && (script.length === 0 || script.join(' ').includes('{}'))
}

const WHOLE_VARIABLE = String.raw`(?:"\$\{?\w+\}?"|'\$\{?\w+\}?'|\$\{?\w+\}?)(?=\s|$|[;&|)])`
const SHELL_C = String.raw`${SHELL_PREFIX}${SHELL_NAME}(?:\s+-[a-z]+)*\s+-[a-z]*c`
const RUNS_VARIABLE = new RegExp(
  String.raw`(?:^|[\s;&|(])(?:(?:eval|${SHELL_C})\s+${WHOLE_VARIABLE}|${SHELL_C}\s+["']?\$\()`,
  'i',
)
const SHELL_SUBSTITUTION =
  />\(\s*(?:sudo\s+)?(?:(?:\/usr)?\/bin\/)?(?:ba|z|da|k|a)?sh\b|\b(?:ba|z|da|k|a)?sh\s*(?:<\s*<\(|<<<)/i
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

function isUnpinnedRunner(stage: string): boolean {
  const spec = RUNNER.exec(stage)?.[1]?.replace(/^["']|["']$/g, '')
  if (!spec || spec.startsWith('-')) return false
  const version = /^(?:@[^/@]+\/)?[^@]+@(.+)$/.exec(spec)?.[1]
  return version === undefined || !/^\d/.test(version)
}

// A run of characters between shell separators, read as one word.
const SHELL_WORD = /[^\s|;&()<>]+/g

/**
 * The spellings of `command` that are checked: as written, with escaped
 * newlines removed (the shell joins `ba\<newline>sh` into `bash`), and with
 * quoted or escaped shell names unquoted (`\sh`, `"b"'ash'`), so patterns
 * that look for a shell by name see it. Every spelling only adds findings.
 */
function spellingsOf(command: string): Set<string> {
  const spellings = new Set([command, command.replace(/\\\r?\n/g, '')])
  if (!/["'\\]/.test(command)) return spellings
  for (const spelling of [...spellings]) {
    spellings.add(
      spelling.replace(SHELL_WORD, (word) =>
        /["'\\]/.test(word) && SHELL_NAMES.has(commandName(word)) ? unquoteWord(word) : word,
      ),
    )
  }
  return spellings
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
  if (HOME_CREDENTIALS.test(command)) labels.add(READS_CREDENTIALS)
  if (
    SHELL_OF_DOWNLOAD.test(command) ||
    SHELL_READS_DOWNLOAD.test(command) ||
    RUNS_DOWNLOAD.test(command)
  ) {
    labels.add(REMOTE_SCRIPT)
  }
  if (DEV_SOCKET.test(command)) labels.add(RAW_SOCKET)
  if (SHELL_SUBSTITUTION.test(command) || RUNS_VARIABLE.test(command)) labels.add(RUNS_PRINTED)
  if (runsFile(command, new Set(writtenFiles(command)))) labels.add(RUNS_PRINTED)

  for (const stages of stagesOf(command)) {
    const sequence = stages.join('|')
    if (/\beval\b/.test(sequence) && /base64/i.test(sequence)) labels.add(HIDDEN_CODE)
    let shellLater = false
    let stdinShellLater = false
    for (let i = stages.length - 1; i >= 0; i--) {
      const stage = stages[i]
      if (DOWNLOADER.test(stage) && shellLater) labels.add(REMOTE_SCRIPT)
      if (BASE64_DECODE.test(stage) && shellLater) labels.add(HIDDEN_CODE)
      if (stdinShellLater && !LITERAL_PRINT.test(stage) && !DOWNLOADER.test(stage)) {
        labels.add(RUNS_PRINTED)
      }
      stdinShellLater ||= isStdinShell(stage) || xargsRunsInput(stage)
      shellLater ||= isShellStage(stage) || xargsShellScript(stage) !== null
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
