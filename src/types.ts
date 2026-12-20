export type Severity = 'low' | 'medium' | 'high'

export type ContextIssue = {
  id: string
  severity: Severity
  category: string
  file: string
  message: string
  recommendation: string
  line?: number
  endLine?: number
  evidence?: string
  files?: string[]
  /**
   * Stable identity used for baselines and SARIF; ignores line numbers.
   * Credential findings that read alike in one file are numbered in line order.
   */
  fingerprint?: string
  /** Set when `--baseline` already recorded this issue. */
  inBaseline?: boolean
}

export type ContextFileKind =
  | 'agents'
  | 'claude'
  | 'cursor'
  | 'copilot'
  | 'codex'
  | 'gemini'
  | 'windsurf'
  | 'cline'
  | 'roo'
  | 'kiro'
  | 'junie'
  | 'augment'
  | 'continue'
  | 'goose'
  | 'prompt'
  | 'unknown'

/**
 * Why a detected file was not read:
 * - `outside-repo`: a symlink whose target resolves outside the audited directory
 * - `not-a-file`: a broken symlink, or a link to a directory or device
 * - `too-large`: larger than the maximum auditable size
 */
export type ContextFileSkipReason = 'outside-repo' | 'not-a-file' | 'too-large'

export type ContextFile = {
  path: string
  kind: ContextFileKind
  bytes: number
  skipped?: ContextFileSkipReason
  /**
   * Set when this file is a symlink to, or a byte-identical copy of, another
   * context file in the same directory (the path given). Findings it shares
   * with that file are reported once, on that file.
   */
  aliasOf?: string
}

export type ScoreGrade = 'excellent' | 'good' | 'needs-work' | 'risky'

export type AuditScore = {
  total: number
  max: 100
  grade: ScoreGrade
}

export type AuditResult = {
  repoPath: string
  files: ContextFile[]
  summary: {
    fileCount: number
    issueCount: number
    high: number
    medium: number
    low: number
  }
  score: AuditScore
  issues: ContextIssue[]
  /**
   * Fingerprint scheme of `issues[].fingerprint`. Absent in reports written
   * by 1.2.2 and earlier, which used version 1.
   */
  fingerprintVersion?: number
  /** Present when the audit ran with `--baseline`. */
  baseline?: {
    path: string
    known: number
    new: number
  }
}
