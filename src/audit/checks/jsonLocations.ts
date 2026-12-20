/** A property name or array index on the way to a value in a JSON document. */
export type JsonPath = readonly (string | number)[]

// Values are located only this deep; hook commands sit at depth 6.
const MAX_LOCATED_DEPTH = 12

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
 * The line of every string value in a JSON or JSONC document, by its path, so
 * a finding about a parsed value is reported where that value is written
 * rather than at the first line holding the same text, which may be a
 * comment or another property. Comments and trailing commas are skipped as
 * `stripJsonComments` skips them; a repeated key keeps its last value, as
 * `JSON.parse` does. One pass over the text, with an explicit stack, so deep
 * nesting neither recurses nor builds long paths.
 */
export function jsonStringLines(text: string): (path: JsonPath) => number | undefined {
  const lines = new Map<string, number>()
  const stack: Frame[] = []
  // The path key of each frame within MAX_LOCATED_DEPTH; null for one that
  // cannot be located.
  const keys: (string | null)[] = []
  let line = 1

  const valueKey = (): string | null => {
    const top = stack[stack.length - 1]
    if (top === undefined) return ''
    if (stack.length > MAX_LOCATED_DEPTH) return null
    const segment = top.array ? String(top.index) : top.key
    if (segment === null) return null
    const parent = keys[stack.length - 1]
    if (parent === null) return null
    return parent === '' ? segment : `${parent}\0${segment}`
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
        top.key = decodeString(text.slice(i, end + 1))
        top.expectKey = false
      } else {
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
