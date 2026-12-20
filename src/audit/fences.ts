// Fenced code blocks as CommonMark reads them: an opening run of three or more
// backticks or tildes, closed only by a run of the same character that is at
// least as long and followed by nothing but spaces or tabs. Lines split on
// `\n` alone keep the `\r` of a CRLF ending, which is not part of the line.
const OPENING_FENCE = /^ {0,3}(`{3,}|~{3,})/
const CLOSING_FENCE = /^ {0,3}(`+|~+)[ \t]*\r?$/

/** The fence `line` opens, such as "```" or "~~~~", or null. */
export function openingFence(line: string): string | null {
  return OPENING_FENCE.exec(line)?.[1] ?? null
}

/** True when `line` closes a block opened by `fence`. */
export function isClosingFence(line: string, fence: string): boolean {
  const m = CLOSING_FENCE.exec(line)
  return m !== null && m[1][0] === fence[0] && m[1].length >= fence.length
}

/** Indexes of the lines inside fenced code blocks, fences included. */
export function fencedLines(lines: readonly string[]): Set<number> {
  const fenced = new Set<number>()
  let fence: string | null = null
  lines.forEach((line, idx) => {
    if (fence !== null) {
      fenced.add(idx)
      if (isClosingFence(line, fence)) fence = null
      return
    }
    fence = openingFence(line)
    if (fence !== null) fenced.add(idx)
  })
  return fenced
}
