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
const SHELL_STAGE = /^\s*(?:sudo\s+)?(?:(?:ba|z|da|k)?sh|python3?|node|perl|ruby)\b/i
// The whole program name: `python3-config` and `node-gyp` are not interpreters.
const INTERPRETER = /^(?:(?:ba|z|da|k)?sh|python(?:3(?:\.\d+)?)?|node|perl|ruby)$/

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
  /(?:^|[\s;&|(])(?:eval|source|\.|(?:sudo\s+)?(?:(?:\/usr)?\/bin\/)?(?:env\s+)?(?:ba|z|da|k)?sh(?:\s+-[a-z]+)*\s+-[a-z]*c)\s+["']?(?:\$\(|<\(|`)\s*(?:sudo\s+)?(?:curl|wget|fetch|iwr|Invoke-WebRequest)\b/i
const SHELL_OF_DOWNLOAD = /\b(?:ba|z)?sh\s+(?:-c\s+)?["']?(?:\$\(|<\()\s*(?:curl|wget)\b/i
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
const SHELL_NAME = String.raw`(?:ba|z|da|k)?sh`
const SHELL_NAMES = new Set(['sh', 'bash', 'zsh', 'dash', 'ksh'])
// xargs options that take their value as the next word: `xargs -I {} …`.
const XARGS_VALUE_OPTIONS = new Set(['-I', '-L', '-n', '-P', '-s', '-d', '-E', '-a'])
// An output redirection, which does not change what a shell reads as its script.
const OUTPUT_REDIRECT = /^(?:\d*>>?|&>>?|>&)/
// A quoted command word names the same program: `'sh'`, `"bash"`, `$'sh'`.
const commandName = (word: string): string => {
  const unquoted = word.replace(/^\$?(["'])(.*)\1$/, '$2')
  return (unquoted.split('/').pop() ?? unquoted).replace(/^["']|["']$/g, '').toLowerCase()
}

// Programs that run the command named after them: `command sh`, `nohup bash`.
const WRAPPERS = new Set(['command', 'exec', 'builtin', 'nohup', 'busybox'])
// Options whose value is the next word: `sudo -u root`, `env -u NAME`, `exec -a name`.
const VALUE_OPTIONS: Record<string, ReadonlySet<string>> = {
  sudo: new Set(['-u', '-g', '-C', '-D', '-h', '-p', '-r', '-t', '-T', '-U']),
  env: new Set(['-u', '-C', '--unset', '--chdir']),
  exec: new Set(['-a']),
}
const ASSIGNMENT = /^[A-Za-z_]\w*=/

/**
 * Index in `words` of the program that runs at `start`, past wrappers
 * (`sudo`, `env`, `command`, `exec`, `builtin`, `nohup`, `busybox`), their
 * options, and variable assignments; -1 when a wrapper only looks the program
 * up (`command -v sh`). Every pass consumes at least one word, so however many
 * wrappers and assignments there are, the scan stays linear.
 */
function programStart(words: readonly string[], start: number): number {
  let i = start
  while (i < words.length) {
    if (ASSIGNMENT.test(words[i])) {
      i++
      continue
    }
    const name = commandName(words[i])
    if (name !== 'sudo' && name !== 'env' && !WRAPPERS.has(name)) break
    const valueOptions = VALUE_OPTIONS[name]
    i++
    while (words[i]?.startsWith('-') && words[i] !== '--') {
      if (name === 'command' && /^-[a-z]*v/i.test(words[i])) return -1
      if (valueOptions?.has(words[i])) i++
      i++
    }
    if (words[i] === '--') i++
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
  />\(\s*(?:sudo\s+)?(?:(?:\/usr)?\/bin\/)?(?:ba|z|da|k)?sh\b|\b(?:ba|z|da|k)?sh\s*(?:<\s*<\(|<<<)/i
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

/** Risky behaviour in a shell command or script, one entry per kind. */
export function findShellRisks(command: string): ShellRisk[] {
  const labels = new Set<string>()

  if (HOME_CREDENTIALS.test(command)) labels.add(READS_CREDENTIALS)
  if (SHELL_OF_DOWNLOAD.test(command) || RUNS_DOWNLOAD.test(command)) labels.add(REMOTE_SCRIPT)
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

  return Object.keys(SEVERITY)
    .filter((label) => labels.has(label))
    .map((label) => ({ severity: SEVERITY[label], label }))
}
