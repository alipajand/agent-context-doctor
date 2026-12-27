import path from 'node:path'
import fs from 'node:fs/promises'

/**
 * Every file and directory in a repository, by name, for questions that a
 * single path probe cannot answer: does `RELEASING.md` exist anywhere, does
 * `server/dev-server.ts` exist below some package, is there any
 * `package.json` at all. Paths are repo-relative and `/`-separated.
 */
export type PathIndex = {
  /**
   * True when a file or directory with exactly this name was found. False
   * only proves absence when `complete()` is true.
   */
  hasName(name: string): Promise<boolean>
  /**
   * False when the walk stopped early (the entry cap or the depth limit), so
   * absence and "exactly one match" cannot be concluded from the index.
   */
  complete(): Promise<boolean>
  /**
   * Paths whose trailing segments equal `suffix` (`server/dev-server.ts`
   * matches `packages/a/src/server/dev-server.ts`). With `directory`, only
   * directories match. At most `limit` paths are returned. When the index
   * is not complete, more matches may exist than are returned.
   */
  withSuffix(suffix: string, directory: boolean, limit?: number): Promise<string[]>
  /**
   * Paths a repo-relative pattern with `*` and `?` in its segments matches,
   * sorted, at most `limit`. As in a shell, a wildcard does not match a
   * leading dot. Not `complete` when there may be others: the pattern is over
   * a limit, or it leads into something the walk did not enter, such as a
   * symlinked directory.
   */
  matching(pattern: string, limit: number): Promise<{ paths: string[]; complete: boolean }>
  /**
   * Whether the repo-relative `/`-separated path exists, as far as the index
   * can tell without touching the disk. 'unknown' when the walk did not cover
   * it: past the depth limit or the entry cap, through a symlink (whose
   * target must be checked on disk), also one whose name differs only in
   * case, inside node_modules or .git, or with only a different-case match
   * (case-insensitive file systems would find it).
   */
  lookup(rel: string): Promise<'present' | 'absent' | 'unknown'>
}

// The entry cap bounds memory however the tree is shaped. The depth limit
// only stops pathological nesting; real repositories stay far below it, and
// a walk cut off by either limit is reported as incomplete.
const MAX_DEPTH = 63
export const MAX_INDEXED_PATHS = 400_000

type Entries = {
  byName: Map<string, string[]>
  directories: Set<string>
  all: Set<string>
  lowerCase: Set<string>
  links: Set<string>
  /** `links`, lower-cased: a case-insensitive file system follows `Manual/` through `manual`. */
  lowerCaseLinks: Set<string>
  /** Directories that are there but were not entered, `node_modules` and `.git`. */
  skipped: Set<string>
  complete: boolean
}

// What one wildcard pattern may cost on a hostile tree.
const MAX_WILDCARD_SEGMENT = 64
const MAX_WILDCARD_CANDIDATES = 20_000

/** Whether `name` matches `pattern`, where `*` is any run and `?` any one character. */
function matchesWildcard(pattern: string, name: string): boolean {
  if (name.startsWith('.') && !pattern.startsWith('.')) return false
  let p = 0
  let star = -1
  let resume = 0
  for (let n = 0; n < name.length;) {
    if (pattern[p] === '*') {
      star = p++
      resume = n
    } else if (p < pattern.length && (pattern[p] === '?' || pattern[p] === name[n])) {
      p++
      n++
    } else if (star !== -1) {
      p = star + 1
      n = ++resume
    } else return false
  }
  while (pattern[p] === '*') p++
  return p === pattern.length
}

const SKIPPED_DIRECTORIES = new Set(['node_modules', '.git'])

/**
 * Walks the tree breadth first, stopping once `maxPaths` entries are
 * held, so memory stays bounded however large the repository is. Symlinks,
 * to files or directories, are recorded as files and never entered, so the
 * walk stays inside the repository.
 */
async function walk(repoPath: string, maxPaths: number): Promise<Entries> {
  const byName = new Map<string, string[]>()
  const directories = new Set<string>()
  const all = new Set<string>()
  const lowerCase = new Set<string>()
  const links = new Set<string>()
  const lowerCaseLinks = new Set<string>()
  const skipped = new Set<string>()
  let count = 0
  // A directory that cannot be listed may hold anything, so the index no
  // longer proves absence.
  let unlisted = false
  const done = (complete: boolean): Entries => ({
    byName,
    directories,
    all,
    lowerCase,
    links,
    lowerCaseLinks,
    skipped,
    complete: complete && !unlisted,
  })
  const add = (rel: string, isDirectory: boolean): void => {
    count++
    all.add(rel)
    lowerCase.add(rel.toLowerCase())
    if (isDirectory) directories.add(rel)
    const name = path.posix.basename(rel)
    const list = byName.get(name)
    if (list) list.push(rel)
    else byName.set(name, [rel])
  }

  let level: string[] = ['']
  for (let depth = 0; depth <= MAX_DEPTH && level.length > 0; depth++) {
    const next: string[] = []
    for (const dir of level) {
      if (count >= maxPaths) return done(false)
      const handle = await fs.opendir(path.join(repoPath, dir)).catch(() => null)
      if (!handle) {
        unlisted = true
        continue
      }
      for await (const entry of handle) {
        if (count >= maxPaths) break
        const rel = dir === '' ? entry.name : `${dir}/${entry.name}`
        if (entry.isDirectory() && SKIPPED_DIRECTORIES.has(entry.name)) {
          skipped.add(rel)
          continue
        }
        const isDirectory = entry.isDirectory()
        add(rel, isDirectory)
        if (entry.isSymbolicLink()) {
          links.add(rel)
          lowerCaseLinks.add(rel.toLowerCase())
        }
        if (isDirectory) next.push(rel)
      }
    }
    if (count >= maxPaths) return done(false)
    level = next
  }
  return done(level.length === 0)
}

/** Builds the index on first use, walking the tree once. */
export function createPathIndex(repoPath: string, maxPaths = MAX_INDEXED_PATHS): PathIndex {
  let entries: Promise<Entries> | null = null
  const load = (): Promise<Entries> => {
    entries ??= walk(repoPath, maxPaths)
    return entries
  }
  let namesByDirectory: Promise<Map<string, string[]>> | null = null
  const loadNames = (): Promise<Map<string, string[]>> => {
    namesByDirectory ??= load().then(({ all }) => {
      const names = new Map<string, string[]>()
      for (const rel of all) {
        const slash = rel.lastIndexOf('/')
        const dir = rel.slice(0, Math.max(0, slash))
        const list = names.get(dir)
        if (list) list.push(rel.slice(slash + 1))
        else names.set(dir, [rel.slice(slash + 1)])
      }
      return names
    })
    return namesByDirectory
  }

  return {
    async lookup(rel) {
      const entries = await load()
      const segments = rel.split('/').filter((segment) => segment !== '' && segment !== '.')
      if (!entries.complete && segments.length > MAX_DEPTH + 1) return 'unknown'
      if (segments.some((segment) => segment === '..' || SKIPPED_DIRECTORIES.has(segment))) {
        return 'unknown'
      }
      if (segments.length === 0) return 'present'
      let prefix = ''
      for (const segment of segments) {
        prefix = prefix === '' ? segment : `${prefix}/${segment}`
        if (entries.links.has(prefix) || entries.lowerCaseLinks.has(prefix.toLowerCase())) {
          return 'unknown'
        }
      }
      if (entries.all.has(prefix)) return 'present'
      if (!entries.complete || entries.lowerCase.has(prefix.toLowerCase())) return 'unknown'
      return 'absent'
    },
    async complete() {
      return (await load()).complete
    },
    async hasName(name) {
      return (await load()).byName.has(name)
    },
    async withSuffix(suffix, directory, limit = Number.POSITIVE_INFINITY) {
      const { byName, directories } = await load()
      const segments = suffix.split('/').filter(Boolean)
      const name = segments[segments.length - 1]
      if (name === undefined) return []
      const tail = segments.join('/')
      const found: string[] = []
      for (const candidate of byName.get(name) ?? []) {
        if (candidate !== tail && !candidate.endsWith(`/${tail}`)) continue
        if (directory && !directories.has(candidate)) continue
        found.push(candidate)
        if (found.length >= limit) break
      }
      return found
    },
    async matching(pattern, limit) {
      const { all, links, skipped, complete: walked } = await load()
      const names = await loadNames()
      let complete = walked
      let candidates = 0
      let dirs = ['']
      for (const segment of pattern.split('/')) {
        const wildcard = /[*?]/.test(segment)
        if (wildcard && segment.length > MAX_WILDCARD_SEGMENT) return { paths: [], complete: false }
        const unseen = [...SKIPPED_DIRECTORIES].filter((name) => matchesWildcard(segment, name))
        // `node_*` means such a directory, which an install may still create; `*` may not.
        if (unseen.length > 0 && /[^*?]/.test(segment)) complete = false
        const next: string[] = []
        for (const dir of dirs) {
          if (links.has(dir)) complete = false
          if (unseen.some((name) => skipped.has(dir === '' ? name : `${dir}/${name}`))) {
            complete = false
          }
          const matches = !wildcard
            ? [segment]
            : (names.get(dir) ?? []).filter(
                (name) => ++candidates <= MAX_WILDCARD_CANDIDATES && matchesWildcard(segment, name),
              )
          for (const name of matches) next.push(dir === '' ? name : `${dir}/${name}`)
        }
        dirs = next
      }
      const found = dirs.filter((rel) => all.has(rel)).sort()
      return {
        paths: found.slice(0, limit),
        complete: complete && candidates <= MAX_WILDCARD_CANDIDATES && found.length <= limit,
      }
    },
  }
}
