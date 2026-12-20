/**
 * A small YAML reader for frontmatter: block and flow mappings and sequences,
 * plain, quoted and block scalars, comments, anchors and aliases. It is not a
 * full YAML parser; it reads the shapes that tools put in frontmatter, with
 * the line of every mapping key, and never throws on malformed input.
 *
 * Every step consumes input or ends a construct, nesting is capped, and
 * aliases share the node they name instead of copying it, so reading is
 * linear in the input and an alias bomb costs no more than its text. A
 * subtree nested past the cap is passed over and read as null, and rows a
 * mapping cannot read are recorded, so a caller can say what it did not see.
 */

export type YamlEntry = { key: string; line: number; value: YamlNode }
export type YamlNode =
  | { kind: 'map'; entries: YamlEntry[] }
  | { kind: 'seq'; items: YamlNode[] }
  | { kind: 'scalar'; value: string }
  | { kind: 'null' }

export type YamlDocument = {
  root: YamlNode
  /** A subtree nested deeper than the reader follows was read as null. */
  tooDeep: boolean
  /** File lines of rows inside a mapping that were neither a key nor part of a value. */
  unread: number[]
}

const NULL: YamlNode = { kind: 'null' }
const MAX_DEPTH = 64

const isBlank = (char: string | undefined): boolean => char === ' ' || char === '\t'
const FLOW_INDICATORS = ',[]{}'

type Reader = {
  lines: string[]
  /** Line number of `lines[0]`. */
  firstLine: number
  /** Where a row's content starts when a `- ` before it was read already. */
  starts: Int32Array
  row: number
  anchors: Map<string, YamlNode>
  tooDeep: boolean
  unread: number[]
}

function indentOf(r: Reader, row: number): number {
  if (r.starts[row] >= 0) return r.starts[row]
  const line = r.lines[row]
  let i = 0
  while (line[i] === ' ') i++
  return i
}

// A row with nothing but white space or a comment from its indentation on.
function isEmptyRow(r: Reader, row: number): boolean {
  const line = r.lines[row]
  let i = indentOf(r, row)
  while (isBlank(line[i])) i++
  return i >= line.length || line[i] === '#'
}

function skipEmptyRows(r: Reader): void {
  while (r.row < r.lines.length && isEmptyRow(r, r.row)) r.row++
}

function isSequenceItem(line: string, col: number): boolean {
  return line[col] === '-' && (col + 1 >= line.length || isBlank(line[col + 1]))
}

function withoutTrailingBlanks(text: string): string {
  let end = text.length
  while (end > 0 && isBlank(text[end - 1])) end--
  return text.slice(0, end)
}

function skipBlanks(line: string, col: number): number {
  while (isBlank(line[col])) col++
  return col
}

function atLineEnd(line: string, col: number): boolean {
  return col >= line.length || (line[col] === '#' && (col === 0 || isBlank(line[col - 1])))
}

// The end of an anchor or alias name that starts at `col`.
function nameEnd(line: string, col: number): number {
  while (col < line.length && !isBlank(line[col]) && !FLOW_INDICATORS.includes(line[col])) col++
  return col
}

// The end of the anchor (`&name`) or tag (`!tag`, `!<tag:a,b>`) at `col`.
function propertyEnd(line: string, col: number): number {
  if (line[col] === '!' && line[col + 1] === '<') {
    const close = line.indexOf('>', col + 2)
    return close === -1 ? line.length : close + 1
  }
  return nameEnd(line, col + 1)
}

// The anchors and tags before a node on one line, and where the node starts.
function readProperties(line: string, col: number): { col: number; anchor?: string } {
  let anchor: string | undefined
  while (line[col] === '&' || line[col] === '!') {
    const end = propertyEnd(line, col)
    if (line[col] === '&') anchor = line.slice(col + 1, end)
    col = skipBlanks(line, end)
  }
  return anchor === undefined ? { col } : { col, anchor }
}

// `?` (explicit key) or `:` (its value) as an indicator at `col`.
function isIndicator(line: string, col: number, indicator: '?' | ':'): boolean {
  return line[col] === indicator && (col + 1 >= line.length || isBlank(line[col + 1]))
}

/**
 * The text of a quoted scalar that opens at (`row`, `col`), folded over line
 * breaks as YAML folds it, and the position just after its closing quote (or
 * the end of the input when it is never closed).
 */
function readQuoted(
  r: Reader,
  row: number,
  col: number,
  singleLine = false,
): { value: string; row: number; col: number } {
  const quote = r.lines[row][col]
  // Text of earlier lines, folded; `out` holds the current line's text, so
  // trimming it at a line break never rescans what came before.
  const done: string[] = []
  const result = (): string => done.join('') + out
  let out = ''
  let i = col + 1
  for (;;) {
    const line = r.lines[row]
    while (i < line.length) {
      const char = line[i]
      if (quote === "'" && char === "'") {
        if (line[i + 1] !== "'") return { value: result(), row, col: i + 1 }
        out += "'"
        i += 2
      } else if (quote === '"' && char === '"') {
        return { value: result(), row, col: i + 1 }
      } else if (quote === '"' && char === '\\') {
        if (i + 1 >= line.length) {
          // An escaped line break joins the lines without a space.
          i = line.length + 1
          break
        }
        const next = line[i + 1]
        const escaped = ESCAPES[next]
        if (escaped !== undefined) {
          out += escaped
          i += 2
        } else if (next === 'x' || next === 'u' || next === 'U') {
          const digits = next === 'x' ? 2 : next === 'u' ? 4 : 8
          const hex = line.slice(i + 2, i + 2 + digits)
          const code = /^[0-9a-fA-F]+$/.test(hex) ? Number.parseInt(hex, 16) : NaN
          out += code <= 0x10ffff ? String.fromCodePoint(code) : hex
          i += 2 + hex.length
        } else {
          out += next
          i += 2
        }
      } else {
        out += char
        i++
      }
    }
    // A key is on one line; one that is not closed there is not a key, and
    // stopping here keeps probing each row for a key linear.
    if (singleLine) return { value: result(), row: row + 1, col: 0 }
    const escapedBreak = i > line.length
    row++
    if (row >= r.lines.length) return { value: result(), row: r.lines.length - 1, col: line.length }
    if (!escapedBreak) {
      done.push(withoutTrailingBlanks(out))
      out = ''
    }
    let blankLines = 0
    while (row < r.lines.length && r.lines[row].trim() === '') {
      blankLines++
      row++
    }
    if (row >= r.lines.length) return { value: result(), row: r.lines.length - 1, col: 0 }
    if (!escapedBreak) done.push(blankLines > 0 ? '\n'.repeat(blankLines) : ' ')
    i = skipBlanks(r.lines[row], 0)
  }
}

const ESCAPES: Record<string, string> = {
  '0': '\0',
  a: '\x07',
  b: '\b',
  t: '\t',
  '\t': '\t',
  n: '\n',
  v: '\v',
  f: '\f',
  r: '\r',
  e: '\x1b',
  ' ': ' ',
  '"': '"',
  '/': '/',
  '\\': '\\',
  N: '\x85',
  _: '\xa0',
}

/** A cursor over the input for flow collections, which may span lines. */
type Cursor = { row: number; col: number }

function skipFlowSpace(r: Reader, at: Cursor): void {
  while (at.row < r.lines.length) {
    const line = r.lines[at.row]
    at.col = skipBlanks(line, at.col)
    if (!atLineEnd(line, at.col)) return
    at.row++
    at.col = 0
  }
}

function flowChar(r: Reader, at: Cursor): string | undefined {
  return at.row < r.lines.length ? r.lines[at.row][at.col] : undefined
}

// A plain scalar in a flow collection: up to a flow indicator, `: `, or a
// comment, folded over line breaks.
function readFlowPlain(r: Reader, at: Cursor): string {
  const parts: string[] = []
  for (;;) {
    const line = r.lines[at.row]
    const start = at.col
    while (at.col < line.length) {
      const char = line[at.col]
      if (FLOW_INDICATORS.includes(char)) break
      if (char === ':') {
        const next = line[at.col + 1]
        if (next === undefined || isBlank(next) || FLOW_INDICATORS.includes(next)) break
      }
      if (char === '#' && at.col > start && isBlank(line[at.col - 1])) break
      at.col++
    }
    const part = line.slice(start, at.col)
    if (at.col < line.length || at.row + 1 >= r.lines.length) {
      return [...parts, part].join(' ').trim()
    }
    const nextLine = r.lines[at.row + 1]
    const next = nextLine[skipBlanks(nextLine, 0)]
    if (next === undefined || ',]}:#'.includes(next)) return [...parts, part].join(' ').trim()
    parts.push(part.trimEnd())
    at.row++
    at.col = skipBlanks(nextLine, 0)
  }
}

/**
 * Passes over one flow node nested too deeply to read: up to a `,`, `:` or
 * closing bracket outside the brackets it opens. A quote starts quoted text
 * only where a node starts, as in the flow reader: inside a plain word
 * (`don't`, `a"b`) it is text.
 */
function skipFlowNode(r: Reader, at: Cursor): void {
  r.tooDeep = true
  let open = 0
  // At the start of a node, and just after a quoted or bracketed node, where
  // a `:` with no space after it is still a value indicator.
  let nodeStart = true
  let afterJsonNode = false
  for (;;) {
    skipFlowSpace(r, at)
    const char = flowChar(r, at)
    if (char === undefined) return
    const line = r.lines[at.row]
    if (nodeStart && (char === '"' || char === "'")) {
      const quoted = readQuoted(r, at.row, at.col)
      at.row = quoted.row
      at.col = quoted.col
      if (open === 0) return
      nodeStart = false
      afterJsonNode = true
    } else if (nodeStart && (char === '&' || char === '!')) {
      at.col = propertyEnd(line, at.col)
    } else if (nodeStart && isFlowIndicator(line, at.col, '?')) {
      at.col++
    } else if (char === '[' || char === '{') {
      open++
      at.col++
      nodeStart = true
      afterJsonNode = false
    } else if (char === ']' || char === '}') {
      if (open === 0) return
      open--
      at.col++
      if (open === 0) return
      nodeStart = false
      afterJsonNode = true
    } else if (
      char === ',' ||
      (char === ':' && (afterJsonNode || isFlowIndicator(line, at.col, ':')))
    ) {
      if (open === 0) return
      at.col++
      nodeStart = true
      afterJsonNode = false
    } else {
      at.col++
      nodeStart = false
      afterJsonNode = false
    }
  }
}

// `:` or `?` as an indicator in a flow collection, where a flow indicator may follow it.
function isFlowIndicator(line: string, col: number, indicator: ':' | '?'): boolean {
  const next = line[col + 1]
  return (
    line[col] === indicator &&
    (next === undefined || isBlank(next) || FLOW_INDICATORS.includes(next))
  )
}

// Passes over the rest of the current row and the rows indented past `indent`.
function skipBlockRows(r: Reader, indent: number): void {
  r.tooDeep = true
  r.row++
  while (r.row < r.lines.length && (isEmptyRow(r, r.row) || indentOf(r, r.row) > indent)) r.row++
}

function readFlowNode(r: Reader, at: Cursor, depth: number): YamlNode {
  if (depth > MAX_DEPTH) {
    skipFlowNode(r, at)
    return NULL
  }
  skipFlowSpace(r, at)
  let anchor: string | undefined
  for (;;) {
    const char = flowChar(r, at)
    if (char !== '&' && char !== '!') break
    const line = r.lines[at.row]
    const end = propertyEnd(line, at.col)
    if (char === '&') anchor = line.slice(at.col + 1, end)
    at.col = end
    skipFlowSpace(r, at)
  }
  const node = readFlowValue(r, at, depth)
  if (anchor) r.anchors.set(anchor, node)
  return node
}

function readFlowValue(r: Reader, at: Cursor, depth: number): YamlNode {
  const char = flowChar(r, at)
  if (char === undefined) return NULL
  if (char === '{' || char === '[') return readFlowCollection(r, at, depth)
  if (char === '*') {
    const line = r.lines[at.row]
    const end = nameEnd(line, at.col + 1)
    const name = line.slice(at.col + 1, end)
    at.col = end
    return r.anchors.get(name) ?? NULL
  }
  if (char === '"' || char === "'") {
    const quoted = readQuoted(r, at.row, at.col)
    at.row = quoted.row
    at.col = quoted.col
    return { kind: 'scalar', value: quoted.value }
  }
  if (FLOW_INDICATORS.includes(char)) return NULL
  return { kind: 'scalar', value: readFlowPlain(r, at) }
}

const scalarText = (node: YamlNode): string => (node.kind === 'scalar' ? node.value : '')

function readFlowCollection(r: Reader, at: Cursor, depth: number): YamlNode {
  const isMap = flowChar(r, at) === '{'
  const close = isMap ? '}' : ']'
  at.col++
  const entries: YamlEntry[] = []
  const items: YamlNode[] = []
  for (;;) {
    skipFlowSpace(r, at)
    const char = flowChar(r, at)
    if (char === undefined) break
    if (char === close) {
      at.col++
      break
    }
    if (char === ',' || char === '}' || char === ']') {
      at.col++
      continue
    }
    // `?` marks an explicit key, read like any other.
    if (isFlowIndicator(r.lines[at.row], at.col, '?')) {
      at.col++
      skipFlowSpace(r, at)
      if (flowChar(r, at) === undefined) break
    }
    const line = r.firstLine + at.row
    const before = `${at.row}:${at.col}`
    const first = readFlowNode(r, at, depth + 1)
    skipFlowSpace(r, at)
    let value: YamlNode | undefined
    if (flowChar(r, at) === ':') {
      at.col++
      value = readFlowNode(r, at, depth + 1)
    }
    if (isMap) {
      entries.push({ key: scalarText(first), line, value: value ?? NULL })
    } else if (value !== undefined) {
      items.push({ kind: 'map', entries: [{ key: scalarText(first), line, value }] })
    } else {
      items.push(first)
    }
    // A character no rule reads is skipped, so the loop always moves on.
    if (`${at.row}:${at.col}` === before) at.col++
  }
  return isMap ? { kind: 'map', entries } : { kind: 'seq', items }
}

/**
 * A block mapping key at `col` of a row, after any anchor or tag: plain,
 * quoted or an alias. The key and where its value starts.
 */
function keyAt(r: Reader, row: number, col: number): { key: string; valueCol: number } | null {
  const line = r.lines[row]
  const props = readProperties(line, col)
  if (props.col !== col && atLineEnd(line, props.col)) return null
  const start = props.col
  const first = line[start]
  if (first === undefined) return null
  let key: string
  let end: number
  if (first === '"' || first === "'") {
    const quoted = readQuoted(r, row, start, true)
    if (quoted.row !== row) return null
    key = quoted.value
    end = quoted.col
  } else if (first === '*') {
    end = nameEnd(line, start + 1)
    key = scalarText(r.anchors.get(line.slice(start + 1, end)) ?? NULL)
  } else {
    if ('[]{}#&*!|>%@`,?'.includes(first) || isSequenceItem(line, start)) return null
    end = -1
    for (let i = start; i < line.length && end === -1; i++) {
      if (line[i] === '#' && isBlank(line[i - 1])) return null
      if (line[i] === ':' && (i + 1 >= line.length || isBlank(line[i + 1]))) end = i
    }
    if (end === -1) return null
    key = line.slice(start, end).trim()
  }
  const colon = skipBlanks(line, end)
  if (!isIndicator(line, colon, ':')) return null
  if (props.anchor) r.anchors.set(props.anchor, { kind: 'scalar', value: key })
  return { key, valueCol: colon + 1 }
}

function readBlockNode(r: Reader, parentIndent: number, depth: number): YamlNode {
  skipEmptyRows(r)
  if (r.row >= r.lines.length) return NULL
  const indent = indentOf(r, r.row)
  if (indent <= parentIndent) return NULL
  if (depth > MAX_DEPTH) {
    skipBlockRows(r, parentIndent)
    return NULL
  }
  const line = r.lines[r.row]
  const { col, anchor } = readProperties(line, indent)
  let node: YamlNode
  if (col !== indent && atLineEnd(line, col)) {
    r.row++
    node = readBlockNode(r, parentIndent, depth + 1)
  } else if (keyAt(r, r.row, indent)) {
    // Properties on the row of a mapping's first key belong to that key.
    return readMapping(r, indent, depth)
  } else {
    if (col !== indent) r.starts[r.row] = col
    if (isSequenceItem(line, col)) node = readSequence(r, col, depth)
    else if (isIndicator(line, col, '?')) node = readMapping(r, col, depth)
    else node = readValue(r, col, parentIndent, depth)
  }
  if (anchor) r.anchors.set(anchor, node)
  return node
}

function readSequence(r: Reader, indent: number, depth: number): YamlNode {
  const items: YamlNode[] = []
  for (;;) {
    skipEmptyRows(r)
    if (r.row >= r.lines.length || indentOf(r, r.row) !== indent) break
    const line = r.lines[r.row]
    if (!isSequenceItem(line, indent)) break
    const content = skipBlanks(line, indent + 1)
    if (atLineEnd(line, content)) {
      r.row++
      items.push(readBlockNode(r, indent, depth + 1))
    } else {
      // `- key: value` and `- - item` start a node on the item's own row.
      r.starts[r.row] = content
      items.push(readBlockNode(r, indent, depth + 1))
    }
  }
  return { kind: 'seq', items }
}

function readMapping(r: Reader, indent: number, depth: number): YamlNode {
  const entries: YamlEntry[] = []
  for (;;) {
    skipEmptyRows(r)
    if (r.row >= r.lines.length) break
    const rowIndent = indentOf(r, r.row)
    if (rowIndent < indent) break
    const line = r.lines[r.row]
    const keyRow = r.row
    if (rowIndent === indent && isIndicator(line, indent, '?')) {
      const key = readIndicatedNode(r, indent, depth + 1)
      skipEmptyRows(r)
      const hasValue =
        r.row < r.lines.length &&
        indentOf(r, r.row) === indent &&
        isIndicator(r.lines[r.row], indent, ':')
      const value = hasValue ? readIndicatedNode(r, indent, depth + 1) : NULL
      entries.push({ key: scalarText(key), line: r.firstLine + keyRow, value })
      continue
    }
    const key = rowIndent === indent ? keyAt(r, r.row, indent) : null
    if (!key) {
      if (rowIndent === indent && isSequenceItem(line, indent)) break
      // A row that is neither a key nor part of a value is passed over.
      r.unread.push(r.firstLine + r.row)
      r.row++
      continue
    }
    const value = readValueAfterKey(r, key.valueCol, indent, depth + 1)
    entries.push({ key: key.key, line: r.firstLine + keyRow, value })
  }
  return { kind: 'map', entries }
}

// The node after a `? ` or `: ` indicator at `indent`, on its row or below it.
function readIndicatedNode(r: Reader, indent: number, depth: number): YamlNode {
  const line = r.lines[r.row]
  const content = skipBlanks(line, indent + 1)
  if (atLineEnd(line, content)) r.row++
  else r.starts[r.row] = content
  return readBlockNode(r, indent, depth)
}

function readValueAfterKey(r: Reader, col: number, mapIndent: number, depth: number): YamlNode {
  if (depth > MAX_DEPTH) {
    skipBlockRows(r, mapIndent)
    return NULL
  }
  const line = r.lines[r.row]
  const props = readProperties(line, skipBlanks(line, col))
  const anchor = props.anchor
  col = props.col
  let node: YamlNode
  if (atLineEnd(line, col)) {
    r.row++
    skipEmptyRows(r)
    const next = r.row < r.lines.length ? indentOf(r, r.row) : -1
    if (next > mapIndent) node = readBlockNode(r, mapIndent, depth + 1)
    else if (next === mapIndent && isSequenceItem(r.lines[r.row], next)) {
      node = readSequence(r, next, depth + 1)
    } else node = NULL
  } else {
    node = readValue(r, col, mapIndent, depth + 1)
  }
  if (anchor) r.anchors.set(anchor, node)
  return node
}

// A block scalar header: `|`, `>-`, `|2+`.
const BLOCK_HEADER = /^[|>](?:[1-9][-+]?|[-+][1-9]?)?$/

/** A value that starts at `col` of the current row, which may continue on rows indented past `parentIndent`. */
function readValue(r: Reader, col: number, parentIndent: number, depth: number): YamlNode {
  const line = r.lines[r.row]
  const char = line[col]
  // An alias followed by more text is not valid YAML; it is read as plain
  // text, as the line-by-line reader read it.
  const aliasEnd = char === '*' ? nameEnd(line, col + 1) : -1
  if (aliasEnd !== -1 && atLineEnd(line, skipBlanks(line, aliasEnd))) {
    const name = line.slice(col + 1, aliasEnd)
    r.row++
    return r.anchors.get(name) ?? NULL
  }
  if (char === '{' || char === '[' || char === '"' || char === "'") {
    const at = { row: r.row, col }
    const node = readFlowValue(r, at, depth)
    r.row = at.row + 1
    return node
  }
  const end = line.length
  let textEnd = col
  while (textEnd < end && !(line[textEnd] === '#' && isBlank(line[textEnd - 1]))) textEnd++
  const text = line.slice(col, textEnd).trim()
  r.row++
  if (BLOCK_HEADER.test(text))
    return { kind: 'scalar', value: readBlockScalar(r, text, parentIndent) }
  let value = text
  let breaks = 0
  while (r.row < r.lines.length) {
    const next = r.lines[r.row]
    if (next.trim() === '') {
      breaks++
      r.row++
      continue
    }
    if (indentOf(r, r.row) <= parentIndent || next.trimStart().startsWith('#')) break
    value += breaks > 0 ? '\n'.repeat(breaks) : ' '
    value += withoutTrailingComment(next).trim()
    breaks = 0
    r.row++
  }
  return { kind: 'scalar', value }
}

function withoutTrailingComment(line: string): string {
  for (let i = 1; i < line.length; i++) {
    if (line[i] === '#' && isBlank(line[i - 1])) return line.slice(0, i)
  }
  return line
}

function readBlockScalar(r: Reader, header: string, parentIndent: number): string {
  const explicit = /[1-9]/.exec(header)
  let indent = explicit ? Math.max(0, parentIndent) + Number(explicit[0]) : -1
  const body: string[] = []
  while (r.row < r.lines.length) {
    const line = r.lines[r.row]
    if (line.trim() === '') {
      body.push('')
      r.row++
      continue
    }
    const lineIndent = line.length - line.trimStart().length
    if (lineIndent <= parentIndent) break
    if (indent === -1) indent = lineIndent
    body.push(line.slice(Math.min(indent, lineIndent)))
    r.row++
  }
  while (body.length > 0 && body[body.length - 1] === '') body.pop()
  const text = header.startsWith('>') ? body.join(' ') : body.join('\n')
  return header.includes('-') ? text : `${text}\n`
}

/** The YAML document in `lines`, whose first line is line `firstLine` of the file. */
export function readYaml(lines: readonly string[], firstLine: number): YamlDocument {
  const reader: Reader = {
    lines: lines.map((line) => line.replace(/\r$/, '')),
    firstLine,
    starts: new Int32Array(lines.length).fill(-1),
    row: 0,
    anchors: new Map(),
    tooDeep: false,
    unread: [],
  }
  try {
    const root = readBlockNode(reader, -1, 0)
    return { root, tooDeep: reader.tooDeep, unread: reader.unread }
  } catch (error) {
    if (error instanceof RangeError) return { root: NULL, tooDeep: true, unread: [] }
    throw error
  }
}
