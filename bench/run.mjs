#!/usr/bin/env node
// Accuracy benchmark: audits the pinned public repositories in corpus.json
// with a built CLI and scores its findings against the manual labels in
// labels.json.
//
//   node bench/run.mjs [--cli dist/cli.js] [--cache <dir>] [--only owner/repo]
//                      [--out results.json] [--unlabeled]
//
// Each tree is fetched once into the cache directory (default: a folder in the
// system temp directory) with a shallow, blob-filtered fetch of the pinned
// commit, then written out from git objects. No checkout runs, so no hooks,
// filters, or LFS smudge commands from the fetched repository execute, and
// nothing from it is ever run. Blobs above the size limit are written as
// empty files, which keeps every path present for reference checks.
//
// Precision is TP / (TP + FP) over labeled findings, leaving UNCERTAIN out.
// Recall is TP found / TP known, where the known TPs are every finding
// labeled TP for any version of the tool, so it only measures recall over
// problems some version has found. Recall counts problems, not reports: a
// finding in a file that is a symlink to, or a byte-identical copy of, a
// file in the same directory (CLAUDE.md -> AGENTS.md) is the same problem as
// the one in that file, so it is known, and found, once.

import { spawnSync, execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const here = path.dirname(fileURLToPath(import.meta.url))
const root = path.resolve(here, '..')

function parseArgs(argv) {
  const args = { cli: path.join(root, 'dist/cli.js'), cache: null, only: null, out: null }
  // A flag that takes a value must have one, so `--only` at the end cannot
  // silently run the whole corpus.
  const value = (i) => {
    const next = argv[i + 1]
    if (next === undefined || next.startsWith('--')) throw new Error(`${argv[i]} needs a value`)
    return next
  }
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]
    if (arg === '--cli') args.cli = path.resolve(value(i++))
    else if (arg === '--cache') args.cache = path.resolve(value(i++))
    else if (arg === '--only') args.only = value(i++)
    else if (arg === '--out') args.out = path.resolve(value(i++))
    else if (arg === '--unlabeled') args.unlabeled = true
    else throw new Error(`Unknown argument: ${arg}`)
  }
  args.cache ??= path.join(os.tmpdir(), 'acd-bench-corpus')
  return args
}

const MAX_BLOB_BYTES = 1024 * 1024
const BLOB_BATCH = 500
const GIT_ENV = { ...process.env, GIT_TERMINAL_PROMPT: '0', GIT_NO_LAZY_FETCH: '1' }

function git(cwd, args, options = {}) {
  return execFileSync('git', ['-c', 'core.hooksPath=/dev/null', ...args], {
    cwd,
    env: GIT_ENV,
    maxBuffer: 1024 * 1024 * 1024,
    ...options,
  })
}

function safeJoin(base, rel) {
  const target = path.resolve(base, rel)
  if (target !== base && !target.startsWith(base + path.sep)) {
    throw new Error(`Tree entry escapes the checkout: ${rel}`)
  }
  return target
}

/** Writes the tree of `sha` to `dir` from git objects, without a checkout. */
function materialize(repo, sha, dir) {
  const gitDir = `${dir}.git`
  fs.rmSync(dir, { recursive: true, force: true })
  fs.rmSync(gitDir, { recursive: true, force: true })
  fs.mkdirSync(gitDir, { recursive: true })
  git(gitDir, ['init', '--quiet', '--bare'])
  git(gitDir, [
    'fetch',
    '--quiet',
    '--depth=1',
    `--filter=blob:limit=${MAX_BLOB_BYTES}`,
    `https://github.com/${repo}.git`,
    sha,
  ])

  const missing = new Set()
  const objects = git(gitDir, ['rev-list', '--objects', '--missing=print', sha], {
    encoding: 'utf8',
  })
  for (const line of objects.split('\n')) if (line.startsWith('?')) missing.add(line.slice(1))

  const entries = git(gitDir, ['ls-tree', '-r', '-z', '--full-tree', sha], { encoding: 'utf8' })
    .split('\0')
    .filter(Boolean)
    .map((entry) => {
      const tab = entry.indexOf('\t')
      const [mode, type, oid] = entry.slice(0, tab).split(' ')
      return { mode, type, oid, file: entry.slice(tab + 1) }
    })

  const blobs = entries.filter((e) => e.type === 'blob' && !missing.has(e.oid))
  const contents = new Map()
  const readBlobs = (oids) => {
    const out = git(gitDir, ['cat-file', '--batch'], { input: oids.join('\n') + '\n' })
    let offset = 0
    while (offset < out.length) {
      const newline = out.indexOf(10, offset)
      const [oid, , size] = out.subarray(offset, newline).toString('utf8').split(' ')
      const start = newline + 1
      const end = start + Number(size)
      contents.set(oid, Buffer.from(out.subarray(start, end)))
      offset = end + 1
    }
  }
  const unique = [...new Set(blobs.map((b) => b.oid))]
  for (let i = 0; i < unique.length; i += BLOB_BATCH) readBlobs(unique.slice(i, i + BLOB_BATCH))

  fs.mkdirSync(dir, { recursive: true })
  const realDir = fs.realpathSync(dir)
  // Every write goes to a directory whose real path is inside the checkout,
  // and links are created only after all regular files, so a link in the tree
  // can never redirect a later write outside it.
  const parentInside = (target) => {
    fs.mkdirSync(path.dirname(target), { recursive: true })
    const realParent = fs.realpathSync(path.dirname(target))
    if (realParent !== realDir && !realParent.startsWith(realDir + path.sep)) {
      throw new Error(`Tree entry escapes the checkout: ${path.relative(dir, target)}`)
    }
  }
  const links = []
  for (const entry of entries) {
    const target = safeJoin(dir, entry.file)
    if (entry.mode === '120000') {
      links.push({ entry, target })
      continue
    }
    parentInside(target)
    if (entry.type === 'commit') fs.mkdirSync(target, { recursive: true })
    else fs.writeFileSync(target, contents.get(entry.oid) ?? '')
  }
  for (const { entry, target } of links) {
    parentInside(target)
    const link = contents.get(entry.oid)
    if (link) fs.symlinkSync(link.toString('utf8'), target)
  }
  fs.rmSync(gitDir, { recursive: true, force: true })
  fs.writeFileSync(path.join(path.dirname(dir), `${path.basename(dir)}.ok`), sha)
}

function ensureTree(cache, { repo, sha }) {
  const dir = path.join(cache, `${repo.replace('/', '__')}@${sha.slice(0, 12)}`)
  const marker = path.join(cache, `${path.basename(dir)}.ok`)
  if (!fs.existsSync(marker)) {
    process.stderr.write(`fetching ${repo}@${sha.slice(0, 12)}\n`)
    materialize(repo, sha, dir)
  }
  return dir
}

export function messageHash(message) {
  return createHash('sha256').update(message).digest('hex').slice(0, 12)
}

function audit(cli, dir) {
  const run = spawnSync(process.execPath, [cli, 'audit', dir, '--json'], {
    encoding: 'utf8',
    maxBuffer: 256 * 1024 * 1024,
  })
  if (!run.stdout) throw new Error(`audit failed for ${dir}: ${run.stderr}`)
  return JSON.parse(run.stdout)
}

function findingKey(f) {
  return `${f.file}\u0000${f.line ?? 0}\u0000${f.rule}\u0000${f.hash}`
}

// The bytes of a file that resolves inside `dir`, or null. A link is only
// read when it resolves inside the tree; the file is read once, not checked
// and then read.
function readInside(dir, abs) {
  try {
    const real = fs.realpathSync(abs)
    return real.startsWith(fs.realpathSync(dir) + path.sep) ? fs.readFileSync(real) : null
  } catch {
    return null
  }
}

// The file a mirrored instruction file stands for: the sorted-first real file
// in its directory with the same bytes, or the file itself.
function canonicalFile(dir, file, cache) {
  if (cache.has(file)) return cache.get(file)
  let canonical = file
  const abs = path.join(dir, file)
  const content = readInside(dir, abs)
  if (content !== null && content.length > 0) {
    const folder = path.posix.dirname(file)
    const siblings = fs
      .readdirSync(path.dirname(abs), { withFileTypes: true })
      .filter(
        (e) => e.isFile() && !e.isSymbolicLink() && /\.(?:md|mdc|txt)$|^\.[\w-]+$/i.test(e.name),
      )
      .map((e) => e.name)
      .sort()
    for (const name of siblings) {
      const candidate = folder === '.' ? name : `${folder}/${name}`
      if (readInside(dir, path.join(path.dirname(abs), name))?.equals(content)) {
        canonical = candidate
        break
      }
    }
  }
  cache.set(file, canonical)
  return canonical
}

function pct(n, d) {
  return d === 0 ? '   -  ' : `${((100 * n) / d).toFixed(1).padStart(5)}%`
}

function main() {
  const args = parseArgs(process.argv.slice(2))
  const corpus = JSON.parse(fs.readFileSync(path.join(here, 'corpus.json'), 'utf8')).repos
  if (args.only && !corpus.some((entry) => entry.repo === args.only)) {
    throw new Error(`--only ${args.only} is not in the corpus`)
  }
  const labelsFile = path.join(here, 'labels.json')
  const labels = fs.existsSync(labelsFile)
    ? JSON.parse(fs.readFileSync(labelsFile, 'utf8')).repos
    : {}
  fs.mkdirSync(args.cache, { recursive: true })

  const byRule = new Map()
  const tally = (rule) => {
    if (!byRule.has(rule)) {
      byRule.set(rule, { TP: 0, FP: 0, UNCERTAIN: 0, unlabeled: 0, known: 0, found: 0 })
    }
    return byRule.get(rule)
  }
  const results = []
  const unlabeled = []

  for (const entry of corpus) {
    if (args.only && entry.repo !== args.only) continue
    const dir = ensureTree(args.cache, entry)
    const report = audit(args.cli, dir)
    const repoLabels = labels[entry.repo] ?? []
    const labelByKey = new Map(repoLabels.map((l) => [findingKey(l), l]))
    const canonicalCache = new Map()
    const problemKey = (f) => findingKey({ ...f, file: canonicalFile(dir, f.file, canonicalCache) })
    const knownTP = new Map()
    for (const l of repoLabels) if (l.label === 'TP') knownTP.set(problemKey(l), l.rule)
    for (const rule of knownTP.values()) tally(rule).known++
    const foundTP = new Set()

    const findings = report.issues.map((issue) => ({
      rule: issue.category,
      severity: issue.severity,
      file: issue.file.replace(/\\/g, '/'),
      line: issue.line ?? 0,
      hash: messageHash(issue.message),
      message: issue.message,
      evidence: issue.evidence,
    }))
    const counts = { TP: 0, FP: 0, UNCERTAIN: 0, unlabeled: 0 }
    for (const f of findings) {
      const label = labelByKey.get(findingKey(f))?.label ?? 'unlabeled'
      counts[label]++
      tally(f.rule)[label]++
      if (label === 'unlabeled') unlabeled.push({ repo: entry.repo, ...f })
      const problem = problemKey(f)
      if (knownTP.has(problem) && !foundTP.has(problem)) {
        foundTP.add(problem)
        tally(f.rule).found++
      }
    }
    results.push({
      repo: entry.repo,
      score: report.score.total,
      grade: report.score.grade,
      findings: findings.length,
      ...counts,
      issues: findings.map(({ message, evidence, ...rest }) => ({
        ...rest,
        label: labelByKey.get(findingKey(rest))?.label ?? 'unlabeled',
      })),
    })
  }

  const rows = results.map(
    (r) =>
      `${r.repo.padEnd(28)} ${String(r.score).padStart(3)} ${r.grade.padEnd(10)} ` +
      `${String(r.findings).padStart(4)} TP ${String(r.TP).padStart(3)} FP ${String(r.FP).padStart(3)} ` +
      `UNC ${String(r.UNCERTAIN).padStart(3)} unlabeled ${r.unlabeled}`,
  )
  console.log(`cli: ${path.relative(process.cwd(), args.cli) || args.cli}\n`)
  console.log(rows.join('\n'))

  console.log(`\n${'rule'.padEnd(22)}   TP   FP  UNC  unl  precision  recall (of known TPs)`)
  const total = { TP: 0, FP: 0, UNCERTAIN: 0, unlabeled: 0, known: 0, found: 0 }
  for (const [rule, t] of [...byRule].sort()) {
    for (const k of Object.keys(total)) total[k] += t[k]
    console.log(
      `${rule.padEnd(22)} ${[t.TP, t.FP, t.UNCERTAIN, t.unlabeled].map((n) => String(n).padStart(4)).join(' ')}` +
        `     ${pct(t.TP, t.TP + t.FP)}   ${pct(t.found, t.known)} (${t.found}/${t.known})`,
    )
  }
  console.log(
    `${'overall'.padEnd(22)} ${[total.TP, total.FP, total.UNCERTAIN, total.unlabeled].map((n) => String(n).padStart(4)).join(' ')}` +
      `     ${pct(total.TP, total.TP + total.FP)}   ${pct(total.found, total.known)} (${total.found}/${total.known})`,
  )

  if (args.unlabeled) {
    for (const f of unlabeled) console.log(JSON.stringify(f))
  }
  if (args.out) fs.writeFileSync(args.out, JSON.stringify({ cli: args.cli, results }, null, 2))
}

main()
