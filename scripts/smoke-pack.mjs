#!/usr/bin/env node
process.exit(1)
// Packs this package, installs the tarball into an empty project with npm (and pnpm when it is
// on PATH), and checks what a user would get from the registry: the files in the tarball, every
// bin answering --version with the package version, the library entry point importing, and the
// type declarations being present. Publishes nothing and makes no network requests beyond the
// package manager's own resolution of the package's dependencies.
//
// Usage: node scripts/smoke-pack.mjs [--keep] [--tarball <path>]
import { spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'

const root = resolve(import.meta.dirname, '..')
const pkg = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8'))
const args = process.argv.slice(2)
const keep = args.includes('--keep')
const tarballIndex = args.indexOf('--tarball')
const tarballArg = tarballIndex === -1 ? undefined : args[tarballIndex + 1]
if (tarballIndex !== -1 && (!tarballArg || tarballArg.startsWith('--'))) {
  console.error('--tarball needs the path of a .tgz file.')
  process.exit(2)
}
const isWindows = process.platform === 'win32'
const failures = []

// npm and pnpm are .cmd shims on Windows, which Node only starts through a shell. The shell
// joins arguments with spaces, so each one is quoted there. Node itself runs without a shell.
// cmd.exe still expands %VAR% (and !VAR! with delayed expansion) inside quotes, so arguments
// with those characters are refused rather than quoted.
function quoteForCmd(arg) {
  if (/[%!]/.test(arg))
    throw new Error(`Cannot pass ${JSON.stringify(arg)} through cmd.exe safely.`)
  return /[\s"&|<>^()]/.test(arg) ? `"${arg.replace(/"/g, '""')}"` : arg
}

function run(cmd, cmdArgs, cwd) {
  const shell = isWindows && cmd !== process.execPath
  const result = shell
    ? spawnSync([cmd, ...cmdArgs].map(quoteForCmd).join(' '), {
        cwd,
        encoding: 'utf8',
        shell: true,
      })
    : spawnSync(cmd, cmdArgs, { cwd, encoding: 'utf8' })
  if (result.error) throw result.error
  return result
}

function check(ok, message) {
  if (ok) {
    console.log(`  ok   ${message}`)
  } else {
    console.log(`  FAIL ${message}`)
    failures.push(message)
  }
}

function hasCommand(name) {
  try {
    return run(name, ['--version'], root).status === 0
  } catch (err) {
    if (err.code === 'ENOENT') return false
    throw err
  }
}

const work = mkdtempSync(join(tmpdir(), 'smoke-pack-'))
try {
  let tarball = tarballArg ? resolve(tarballArg) : undefined
  if (!tarball) {
    console.log(`Packing ${pkg.name}@${pkg.version}`)
    const packed = run(
      'npm',
      ['pack', '--json', '--ignore-scripts', '--pack-destination', work],
      root,
    )
    if (packed.status !== 0) throw new Error(`npm pack failed:\n${packed.stderr}`)
    // npm 10 and 11 print an array; npm 12 prints an object keyed by package name.
    const parsed = JSON.parse(packed.stdout)
    const info = Array.isArray(parsed) ? parsed[0] : Object.values(parsed)[0]
    tarball = join(work, info.filename)
  }

  const listing = run('tar', ['-tzf', tarball], root)
  if (listing.status !== 0) throw new Error(`tar failed:\n${listing.stderr}`)
  const files = listing.stdout.split(/\r?\n/).filter(Boolean)
  console.log(`Tarball ${tarball}: ${files.length} files`)
  check(files.includes('package/package.json'), 'package.json is in the tarball')
  check(files.includes('package/LICENSE'), 'LICENSE is in the tarball')
  check(files.includes('package/README.md'), 'README.md is in the tarball')
  for (const path of Object.values(
    typeof pkg.bin === 'string' ? { [pkg.name]: pkg.bin } : (pkg.bin ?? {}),
  )) {
    check(files.includes(`package/${path.replace(/^\.\//, '')}`), `bin ${path} is in the tarball`)
  }
  if (pkg.types)
    check(
      files.includes(`package/${pkg.types.replace(/^\.\//, '')}`),
      `types ${pkg.types} are in the tarball`,
    )
  const unexpected = files.filter(
    (f) =>
      /^package\/(src|tests?|scripts|examples|fixtures|node_modules|\.github|coverage)\//.test(f) ||
      /\.(spec|test)\.[cm]?[jt]s$/.test(f) ||
      /(^|\/)\.env/.test(f),
  )
  check(
    unexpected.length === 0,
    `no source, tests, or local files are shipped${unexpected.length ? `: ${unexpected.slice(0, 5).join(', ')}` : ''}`,
  )

  const managers = ['npm', ...(hasCommand('pnpm') ? ['pnpm'] : [])]
  for (const manager of managers) {
    const project = join(work, `install-${manager}`)
    mkdirSync(project, { recursive: true })
    writeFileSync(
      join(project, 'package.json'),
      JSON.stringify({ name: 'smoke', private: true, type: 'module' }),
    )
    console.log(`Installing with ${manager}`)
    const installArgs =
      manager === 'npm' ? ['install', '--no-audit', '--no-fund', tarball] : ['add', tarball]
    const install = run(manager, installArgs, project)
    check(
      install.status === 0,
      `${manager} installs the tarball${install.status === 0 ? '' : `\n${install.stderr}`}`,
    )
    if (install.status !== 0) continue

    for (const bin of Object.keys(
      typeof pkg.bin === 'string' ? { [pkg.name.split('/').pop()]: pkg.bin } : (pkg.bin ?? {}),
    )) {
      const execArgs =
        manager === 'npm' ? ['exec', '--no', '--', bin, '--version'] : ['exec', bin, '--version']
      const version = run(manager, execArgs, project)
      const printed = version.stdout.trim().split(/\r?\n/).pop()
      check(
        version.status === 0 && printed === pkg.version,
        `${manager}: \`${bin} --version\` prints ${pkg.version} (got ${JSON.stringify(printed)})`,
      )
    }

    if (pkg.exports || pkg.main) {
      const probe = join(project, 'probe.mjs')
      writeFileSync(
        probe,
        `const m = await import(${JSON.stringify(pkg.name)});\n` +
          `const names = Object.keys(m);\n` +
          `if (names.length === 0) throw new Error('no exports');\n` +
          `if ('VERSION' in m && m.VERSION !== ${JSON.stringify(pkg.version)}) throw new Error('VERSION is ' + m.VERSION);\n` +
          `console.log(names.length);\n`,
      )
      const imported = run(process.execPath, [probe], project)
      check(
        imported.status === 0,
        `${manager}: \`import ${pkg.name}\` works (${imported.stdout.trim() || imported.stderr.trim()} exports)`,
      )
      if (pkg.types) {
        const types = join(project, 'node_modules', ...pkg.name.split('/'), pkg.types)
        check(existsSync(types), `${manager}: type declarations resolve at ${pkg.types}`)
      }
    }
  }
} finally {
  if (keep) console.log(`Kept ${work}`)
  else rmSync(work, { recursive: true, force: true })
}

if (failures.length > 0) {
  console.error(`\n${failures.length} check(s) failed.`)
  process.exit(1)
}
console.log('\nPackage smoke test passed.')
