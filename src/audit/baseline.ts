import { createHash } from 'node:crypto'
import { readTextFile } from '../fs/readTextFile.js'
import { describeJsonError } from '../text/jsonError.js'
import type { AuditResult, ContextIssue } from '../types.js'

/**
 * The fingerprint scheme that JSON reports record as `fingerprintVersion`.
 * A report without the field uses version 1, where credential findings that
 * masked alike in one file shared a fingerprint. Version 2 numbers those.
 */
export const FINGERPRINT_VERSION = 2

// Keeps version 2 credential fingerprints apart from every version 1 value.
const CREDENTIAL_SCHEME = 'acd-credential-fingerprint/2'

type IssueIdentity = Pick<ContextIssue, 'category' | 'file' | 'message' | 'evidence'> & {
  id?: string
}

/**
 * A finding about a credential pasted into a file: `secrets`, and the
 * `agent-config` findings for credentials in configuration. Masking leaves
 * such findings with little text of their own, so several in one file can
 * read the same.
 */
export function isCredentialFinding(
  issue: Pick<IssueIdentity, 'category' | 'message' | 'id'>,
): boolean {
  if (issue.category === 'secrets') return true
  if (issue.category !== 'agent-config') return false
  return (
    (issue.id ?? '').startsWith('agent-config-secret-') ||
    issue.message.startsWith('Claude Code settings hardcodes a credential in "') ||
    (issue.message.startsWith('MCP server "') &&
      issue.message.includes('" hardcodes a credential in "'))
  )
}

function identityKey(issue: IssueIdentity): string[] {
  return [issue.category, issue.file.replace(/\\/g, '/'), issue.message, issue.evidence ?? '']
}

/**
 * Identity of an issue that survives edits elsewhere in the file: category,
 * file, message, and evidence, but not the line number. A credential finding
 * also includes `occurrence`, its position among the credential findings of
 * its file that share all of those, in line order. Nothing derived from the
 * credential's value goes in: evidence is already masked.
 */
export function fingerprintIssue(issue: ContextIssue, occurrence = 0): string {
  const key = isCredentialFinding(issue)
    ? [CREDENTIAL_SCHEME, ...identityKey(issue), String(occurrence)]
    : identityKey(issue)
  return createHash('sha256').update(key.join('\0')).digest('hex').slice(0, 16)
}

/** The fingerprint of each issue, numbering credential findings that read alike. */
export function computeFingerprints(issues: readonly ContextIssue[]): string[] {
  const fingerprints = issues.map((issue) =>
    isCredentialFinding(issue) ? '' : fingerprintIssue(issue),
  )
  const credentials = issues
    .map((issue, index) => ({ issue, index }))
    .filter(({ issue }) => isCredentialFinding(issue))
    .sort((a, b) => (a.issue.line ?? 0) - (b.issue.line ?? 0) || a.index - b.index)
  const seen = new Map<string, number>()
  for (const { issue, index } of credentials) {
    const key = identityKey(issue).join('\0')
    const occurrence = seen.get(key) ?? 0
    seen.set(key, occurrence + 1)
    fingerprints[index] = fingerprintIssue(issue, occurrence)
  }
  return fingerprints
}

export class BaselineError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'BaselineError'
  }
}

/**
 * The fingerprints of a baseline. Each entry of the report matches at most
 * one current finding, so a finding that appears more often than the
 * baseline recorded is new. `add` records one more entry, and `delete` and
 * `clear` drop every entry of a fingerprint, so `counts` always agrees with
 * membership.
 */
export class BaselineFingerprints extends Set<string> {
  readonly #counts = new Map<string, number>()
  /**
   * Credential entries of a report written before fingerprint version 2.
   * They are left out: their fingerprints could stand for several findings.
   */
  legacyCredentialEntries = 0

  constructor(fingerprints: Iterable<string> = []) {
    // Set's constructor would call add before #counts exists.
    super()
    for (const fingerprint of fingerprints) this.add(fingerprint)
  }

  /** How many entries of the report have each fingerprint. */
  get counts(): ReadonlyMap<string, number> {
    return this.#counts
  }

  override add(fingerprint: string): this {
    super.add(fingerprint)
    this.#counts.set(fingerprint, (this.#counts.get(fingerprint) ?? 0) + 1)
    return this
  }

  override delete(fingerprint: string): boolean {
    this.#counts.delete(fingerprint)
    return super.delete(fingerprint)
  }

  override clear(): void {
    this.#counts.clear()
    super.clear()
  }

  /** Same as `add`. */
  record(fingerprint: string): void {
    this.add(fingerprint)
  }
}

type BaselineIssue = IssueIdentity & Pick<ContextIssue, 'fingerprint' | 'line'>

function isBaselineIssue(value: unknown): value is BaselineIssue {
  if (typeof value !== 'object' || value === null) return false
  const issue = value as Record<string, unknown>
  return (
    typeof issue.category === 'string' &&
    typeof issue.file === 'string' &&
    typeof issue.message === 'string'
  )
}

function fingerprintVersionOf(parsed: unknown, filePath: string): number {
  const version = (parsed as { fingerprintVersion?: unknown }).fingerprintVersion
  if (version === undefined) return 1
  if (typeof version !== 'number' || !Number.isInteger(version) || version < 1) {
    throw new BaselineError(`Baseline ${filePath} has an invalid "fingerprintVersion"`)
  }
  if (version > FINGERPRINT_VERSION) {
    throw new BaselineError(
      `Baseline ${filePath} uses fingerprint version ${version}, newer than this acd reads (${FINGERPRINT_VERSION}); upgrade acd or regenerate the baseline`,
    )
  }
  return version
}

/** Read fingerprints from a report written by `acd audit --json`. */
export async function loadBaseline(filePath: string): Promise<BaselineFingerprints> {
  const raw = await readTextFile(filePath)
  if (raw === '') {
    throw new BaselineError(`Baseline ${filePath} is missing, empty, or not a regular file`)
  }

  let parsed: unknown
  try {
    parsed = JSON.parse(raw)
  } catch (err) {
    throw new BaselineError(`Baseline ${filePath} ${describeJsonError(raw, err)}`)
  }

  const issues = (parsed as { issues?: unknown } | null)?.issues
  if (!Array.isArray(issues)) {
    throw new BaselineError(
      `Baseline ${filePath} has no "issues" array; use acd audit --json output`,
    )
  }
  const version = fingerprintVersionOf(parsed, filePath)

  const fingerprints = new BaselineFingerprints()
  // Entries without a stored fingerprint, from reports written before there
  // were any, are fingerprinted together so alike credentials are numbered.
  const unfingerprinted: ContextIssue[] = []
  for (const issue of issues) {
    if (!isBaselineIssue(issue)) continue
    const id = typeof issue.id === 'string' ? issue.id : ''
    if (version < 2 && isCredentialFinding({ ...issue, id })) {
      fingerprints.legacyCredentialEntries++
      continue
    }
    if (typeof issue.fingerprint === 'string') {
      fingerprints.add(issue.fingerprint)
      continue
    }
    unfingerprinted.push({
      id,
      severity: 'low',
      category: issue.category,
      file: issue.file,
      message: issue.message,
      recommendation: '',
      ...(typeof issue.evidence === 'string' ? { evidence: issue.evidence } : {}),
      ...(typeof issue.line === 'number' ? { line: issue.line } : {}),
    })
  }
  for (const fingerprint of computeFingerprints(unfingerprinted)) fingerprints.add(fingerprint)
  return fingerprints
}

/**
 * Mark issues already present in the baseline and record the counts. Each
 * baseline entry marks at most one issue; a plain set counts each of its
 * fingerprints once.
 */
export function applyBaseline(
  result: AuditResult,
  fingerprints: ReadonlySet<string>,
  baselinePath: string,
): AuditResult {
  const remaining = new Map<string, number>()
  if (fingerprints instanceof BaselineFingerprints) {
    for (const [fingerprint, count] of fingerprints.counts) remaining.set(fingerprint, count)
  } else {
    for (const fingerprint of fingerprints) remaining.set(fingerprint, 1)
  }
  const computed = result.issues.some((issue) => issue.fingerprint === undefined)
    ? computeFingerprints(result.issues)
    : []
  const issues = result.issues.map((issue, index) => {
    const fingerprint = issue.fingerprint ?? computed[index]
    const left = remaining.get(fingerprint) ?? 0
    if (left === 0) return issue
    remaining.set(fingerprint, left - 1)
    return { ...issue, inBaseline: true }
  })
  const known = issues.filter((i) => i.inBaseline).length
  return {
    ...result,
    issues,
    baseline: { path: baselinePath, known, new: issues.length - known },
  }
}
