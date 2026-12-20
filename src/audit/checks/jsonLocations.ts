/** A property name or array index on the way to a value in a JSON document. */
export type JsonPath = readonly (string | number)[]

// Hook commands sit at `hooks.<event>[i].hooks[j].command`, depth 6.
const MAX_LOCATED_DEPTH = 6
// Longer property names (no event name is this long) are not located, so a
// path key stays short however long the keys in the file are.
const MAX_SEGMENT = 256

const pathKey = (path: JsonPath): string => path.map(String).join('\0')

type Frame = { array: boolean; key: string | null; index: number; expectKey: boolean }

function decodeString(literal: string): string {
  try {
    return JSON.parse(literal) as string
  } catch {
    return literal.slice(1, -1)
  }
}

/**
 * The line of every `command` string under the top-level `hooks` property of
 * a JSON or JSONC document, by its path, so a hook is reported where its own
 * command is written rather than at the first line holding the same text,
 * which may be a comment or another property. Comments and trailing commas
 * are skipped as `stripJsonComments` skips them; a repeated key keeps its last
 * value, as `JSON.parse` does.
 *
 * One pass over the text with an explicit stack. Paths are built only for
 * short keys within the depth of a hook command, and only `command` values
 * under `hooks` are recorded, so the work and memory stay linear.
 */
export function hookCommandLines(text: string): (path: JsonPath) => number | undefined {
  const lines = new Map<string, number>()
  const stack: Frame[] = []
  // The path key of each frame within MAX_LOCATED_DEPTH; null for one outside
  // `hooks` or below a long key.
  const keys: (string | null)[] = []
  let line = 1

  const segmentOf = (top: Frame): string | null => {
    if (top.array) return String(top.index)
    if (top.key === null || top.key.length > MAX_SEGMENT) return null
    return top.key
  }
  const valueKey = (): string | null => {
    const top = stack[stack.length - 1]
    if (top === undefined) return ''
    if (stack.length > MAX_LOCATED_DEPTH) return null
    const segment = segmentOf(top)
    const parent = keys[stack.length - 1]
    if (segment === null || parent === null) return null
    if (parent === '') return segment === 'hooks' ? segment : null
    return `${parent}\0${segment}`
  }

  for (let i = 0; i < text.length; i++) {
    const char = text[i]
    if (char === '\n') {
      line++
    } else if (char === '"') {
      let end = i + 1
      while (end < text.length && text[end] !== '"') {
        if (text[end] === '\n') line++
        end += text[end] === '\\' ? 2 : 1
      }
      const top = stack[stack.length - 1]
      if (top !== undefined && !top.array && top.expectKey) {
        top.key = end - i - 1 > MAX_SEGMENT * 6 ? null : decodeString(text.slice(i, end + 1))
        top.expectKey = false
      } else if (top !== undefined && !top.array && top.key === 'command') {
        const key = valueKey()
        if (key !== null) lines.set(key, line)
      }
      i = end
    } else if (char === '{' || char === '[') {
      const key = valueKey()
      stack.push({ array: char === '[', key: null, index: 0, expectKey: char === '{' })
      if (stack.length <= MAX_LOCATED_DEPTH) keys[stack.length - 1] = key
    } else if (char === '}' || char === ']') {
      stack.pop()
    } else if (char === ',') {
      const top = stack[stack.length - 1]
      if (top?.array) top.index++
      else if (top) top.expectKey = true
    } else if (char === '/' && text[i + 1] === '/') {
      while (i + 1 < text.length && text[i + 1] !== '\n') i++
    } else if (char === '/' && text[i + 1] === '*') {
      i += 2
      while (i < text.length && !(text[i] === '*' && text[i + 1] === '/')) {
        if (text[i] === '\n') line++
        i++
      }
      i++
    }
  }
  return (path) => lines.get(pathKey(path))
}
