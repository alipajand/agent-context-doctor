import { z } from 'zod'
import { unsafeAllowedPathsReason, unsafeIgnorePatternReason } from './ignorePatterns.js'

export const VALID_CHECKS = [
  'placeholder-content',
  'safety-boundaries',
  'validation-commands',
  'final-reporting',
  'risky-language',
  'command-alignment',
  'contradictions',
  'hidden-characters',
  'secrets',
  'broken-references',
  'file-size',
  'agent-config',
  'frontmatter',
] as const

export const OUTPUT_FORMATS = ['terminal', 'json', 'markdown', 'sarif', 'github'] as const
export type OutputFormat = (typeof OUTPUT_FORMATS)[number]

export const AcdRcSchema = z.object({
  audit: z
    .object({
      repoPath: z.string().optional(),
      output: z.string().optional(),
      json: z.boolean().optional(),
      format: z.enum(OUTPUT_FORMATS).optional(),
      failOn: z.enum(['low', 'medium', 'high']).optional(),
      minScore: z.number().int().min(0).max(100).optional(),
      baseline: z.string().optional(),
    })
    .optional(),
  rules: z
    .object({
      ignoreFiles: z
        .array(
          z.string().superRefine((pattern, ctx) => {
            const reason = unsafeIgnorePatternReason(pattern)
            if (reason) ctx.addIssue({ code: 'custom', message: `pattern ${reason}` })
          }),
        )
        .optional(),
      disabledChecks: z.array(z.enum(VALID_CHECKS)).optional(),
      allowedMissingScripts: z.array(z.string()).optional(),
      allowedMissingPaths: z
        .array(z.string())
        .superRefine((patterns, ctx) => {
          const unsafe = unsafeAllowedPathsReason(patterns)
          if (!unsafe) return
          const { index, reason } = unsafe
          ctx.addIssue(
            index === undefined
              ? { code: 'custom', message: reason }
              : { code: 'custom', message: `pattern ${reason}`, path: [index] },
          )
        })
        .optional(),
      maxFileBytes: z.number().int().positive().optional(),
    })
    .optional(),
})

export type AcdRc = z.infer<typeof AcdRcSchema>
export type ValidCheck = (typeof VALID_CHECKS)[number]
