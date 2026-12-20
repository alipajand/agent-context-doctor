import { toDisplayText } from '../text/displayText.js'
import {
  createMaskLookup,
  maskedValuesOn,
  MAX_VALUES_PER_LINE,
  maskLine,
  maskWholeLine,
} from './checks/secrets.js'

const MAX_EVIDENCE_LENGTH = 160

// Checks ask for evidence one finding at a time, often many times for the
// same file and line. Splitting the file once and masking each line once keeps
// the total work linear in the file's size.
let cachedContent: string | undefined
let cachedLines: string[] = []
let cachedMasks: ((line: string) => string[]) | undefined
const cachedEvidence = new Map<number, string>()

function linesOf(content: string): string[] {
  if (content !== cachedContent) {
    cachedContent = content
    cachedLines = content.split('\n')
    cachedMasks = undefined
    cachedEvidence.clear()
  }
  return cachedLines
}

/** Every credential the patterns find anywhere in `content`. */
export function credentialValuesIn(content: string): string[] {
  const values = new Set<string>()
  for (const line of content.split('\n')) {
    for (const value of maskedValuesOn(line)) values.add(value)
  }
  return [...values]
}

// A credential found on one line of a file is masked on every line of it,
// where the patterns alone would miss it ("rotate <value> soon").
function fileMasksFor(content: string, line: string): string[] {
  linesOf(content)
  cachedMasks ??= createMaskLookup(credentialValuesIn(content))
  return cachedMasks(line)
}

function format(masked: string): string {
  return toDisplayText(masked.replace(/\s+/g, ' ').trim()).slice(0, MAX_EVIDENCE_LENGTH)
}

/**
 * Line `line` of `content` with every credential found in the file masked,
 * and each of `secrets`, values to mask that the patterns would not find,
 * such as a configured env value. Past MAX_VALUES_PER_LINE values the whole
 * line is hidden but for at most four characters of a token it starts with.
 */
export function maskedLineOf(content: string, line: number, secrets: string[] = []): string {
  const raw = linesOf(content)[line - 1] ?? ''
  const found = fileMasksFor(content, raw)
  if (secrets.length > MAX_VALUES_PER_LINE || found.length > MAX_VALUES_PER_LINE) {
    return maskWholeLine(raw)
  }
  const extra = [...new Set([...secrets, ...found])]
  if (extra.length > MAX_VALUES_PER_LINE) return maskWholeLine(raw)
  // Credentials the patterns find are located on the original line too: once
  // part of one is masked, the patterns skip what is left of it.
  return maskLine(raw, extra)
}

/**
 * One line of an audited file, ready to show as evidence. Credentials are
 * masked before the line is shortened, so truncation cannot cut a token down
 * to a prefix the patterns no longer recognize. `secrets` lists extra values
 * to mask that the patterns would not find, such as a configured env value.
 */
export function getLineEvidence(content: string, line: number, secrets: string[] = []): string {
  linesOf(content)
  if (secrets.length === 0) {
    let evidence = cachedEvidence.get(line)
    if (evidence === undefined) {
      evidence = format(maskedLineOf(content, line))
      cachedEvidence.set(line, evidence)
    }
    return evidence
  }
  return format(maskedLineOf(content, line, secrets))
}
