import type { ContextIssue, AuditScore, ScoreGrade } from '../types.js'

const DEDUCTIONS: Record<string, number> = {
  high: 20,
  medium: 8,
  low: 3,
}

function toGrade(total: number): ScoreGrade {
  if (total >= 90) return 'excellent'
  if (total >= 75) return 'good'
  if (total >= 50) return 'needs-work'
  return 'risky'
}

// With no instruction files there is nothing whose quality could earn points,
// so a single high deduction must not leave the repository graded "good".
const NO_FILES_ISSUE = 'presence-no-files'

// Medium and low findings of one category together deduct at most this much,
// so one noisy category (forty stale links) cannot outweigh every other
// signal. High findings are never capped.
export const CATEGORY_DEDUCTION_CAP = 30

export function computeScore(issues: ContextIssue[]): AuditScore {
  if (issues.some((issue) => issue.id === NO_FILES_ISSUE)) {
    return { total: 0, max: 100, grade: toGrade(0) }
  }
  let high = 0
  const capped = new Map<string, number>()
  for (const issue of issues) {
    const points = DEDUCTIONS[issue.severity] ?? 0
    if (issue.severity === 'high') high += points
    else capped.set(issue.category, (capped.get(issue.category) ?? 0) + points)
  }
  let deduction = high
  for (const points of capped.values()) deduction += Math.min(points, CATEGORY_DEDUCTION_CAP)
  const total = Math.max(0, 100 - deduction)
  return { total, max: 100, grade: toGrade(total) }
}
