#!/usr/bin/env node
// Records what a reference build reports on the security guard inputs, so the
// guard can require every one of those findings from later versions.
//
//   REF=f578c5ef68697497968cb11f55ad16a0652614bd
//   git worktree add --detach /tmp/acd-main $REF
//   (cd /tmp/acd-main && pnpm install --frozen-lockfile && pnpm build)
//   node bench/main-baseline.mjs --cli /tmp/acd-main/dist/cli.js --ref $REF
//
// For each case in tests/fixtures/security-guard-cases.json the inputs are
// written to a fresh temporary directory and audited with the given CLI. Every
// finding in the security categories is kept as file, category, line,
// message, and severity, and written to bench/main-baseline.json.

import { spawnSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const here = path.dirname(fileURLToPath(import.meta.url))
const root = path.resolve(here, '..')

export const SECURITY_CATEGORIES = [
  'risky-language',
  'agent-config',
  'secrets',
  'hidden-characters',
  'file-access',
  'contradictions',
]
const RANK = { low: 0, medium: 1, high: 2 }

function parseArgs(argv) {
  const args = { cli: null, ref: null, out: path.join(here, 'main-baseline.json') }
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]
    if (arg === '--cli') args.cli = path.resolve(argv[++i])
    else if (arg === '--ref') args.ref = argv[++i]
    else if (arg === '--out') args.out = path.resolve(argv[++i])
    else throw new Error(`Unknown argument: ${arg}`)
  }
  if (!args.cli || !args.ref)
    throw new Error('Usage: main-baseline.mjs --cli <dist/cli.js> --ref <full sha>')
  if (!/^[0-9a-f]{40}$/.test(args.ref)) throw new Error('--ref must be a full 40-character SHA')
  return args
}

function writeCase(dir, files) {
  for (const [rel, content] of Object.entries(files)) {
    const target = path.resolve(dir, rel)
    if (!target.startsWith(dir + path.sep)) throw new Error(`Case path escapes: ${rel}`)
    fs.mkdirSync(path.dirname(target), { recursive: true })
    fs.writeFileSync(target, content)
  }
}

function main() {
  const args = parseArgs(process.argv.slice(2))
  const fixture = path.join(root, 'tests', 'fixtures', 'security-guard-cases.json')
  const { cases } = JSON.parse(fs.readFileSync(fixture, 'utf8'))
  const version = spawnSync(process.execPath, [args.cli, '--version'], { encoding: 'utf8' })
  const baseline = {}

  for (const [name, files] of Object.entries(cases)) {
    const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'acd-guard-baseline-')))
    try {
      writeCase(dir, files)
      const run = spawnSync(process.execPath, [args.cli, 'audit', dir, '--json'], {
        encoding: 'utf8',
        maxBuffer: 64 * 1024 * 1024,
      })
      if (!run.stdout) throw new Error(`audit failed for ${name}: ${run.stderr}`)
      const findings = new Map()
      for (const issue of JSON.parse(run.stdout).issues) {
        if (!SECURITY_CATEGORIES.includes(issue.category)) continue
        const file = issue.file.replace(/\\/g, '/')
        const finding = {
          file,
          category: issue.category,
          line: issue.line ?? 0,
          message: issue.message,
          severity: issue.severity,
        }
        const key = `${file}\u0000${finding.category}\u0000${finding.line}\u0000${finding.message}`
        const previous = findings.get(key)
        if (!previous || RANK[issue.severity] > RANK[previous.severity]) findings.set(key, finding)
      }
      baseline[name] = [...findings.values()].sort(
        (a, b) =>
          a.file.localeCompare(b.file) ||
          a.line - b.line ||
          a.category.localeCompare(b.category) ||
          a.message.localeCompare(b.message),
      )
    } finally {
      fs.rmSync(dir, { recursive: true, force: true })
    }
  }

  const doc = {
    description:
      'Every finding in the security categories that the reference build reported on each security guard case: file, category, line, message, and severity. Regenerate with bench/main-baseline.mjs.',
    ref: args.ref,
    version: version.stdout.trim(),
    categories: SECURITY_CATEGORIES,
    cases: baseline,
  }
  fs.writeFileSync(args.out, `${JSON.stringify(doc, null, 2)}\n`)
  const findings = Object.values(baseline).reduce((sum, list) => sum + list.length, 0)
  console.log(`${Object.keys(baseline).length} cases, ${findings} findings -> ${args.out}`)
}

main()
