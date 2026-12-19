import path from 'node:path'
import { glob } from 'tinyglobby'
import { reportSymlinksWithoutFollowing } from '../fs/glob.js'

/**
 * Every file and directory in a repository, by name, for questions that a
 * single path probe cannot answer: does `RELEASING.md` exist anywhere, does
 * `server/dev-server.ts` exist below some package, is there any
 * `package.json` at all. Paths are repo-relative and `/`-separated.
 */
export type PathIndex = {
  /** True when a file or directory with exactly this name exists anywhere. */
  hasName(name: string): Promise<boolean>
  /**
   * Paths whose trailing segments equal `suffix` (`server/dev-server.ts`
   * matches `packages/a/src/server/dev-server.ts`). With `directory`, only
   * directories match. At most `limit` paths are returned.
   */
  withSuffix(suffix: string, directory: boolean, limit?: number): Promise<string[]>
}

// The walk is bounded so a hostile or huge repository cannot exhaust memory:
// twelve levels (the top level is depth 0) and a fixed number of entries.
const MAX_DEPTH = 11
export const MAX_INDEXED_PATHS = 400_000

type Entries = { byName: Map<string, string[]>; directories: Set<string> }

/**
 * Builds the index on first use, walking the tree once. Symlinked directories
 * are listed but not entered, so the walk stays inside the repository.
 */
export function createPathIndex(repoPath: string): PathIndex {
  let entries: Promise<Entries> | null = null
  const load = (): Promise<Entries> => {
    entries ??= glob(['**'], {
      cwd: repoPath,
      dot: true,
      onlyFiles: false,
      followSymbolicLinks: true,
      fs: reportSymlinksWithoutFollowing,
      expandDirectories: false,
      deep: MAX_DEPTH,
      ignore: ['**/node_modules/**', '**/.git/**'],
    }).then((matches) => {
      const byName = new Map<string, string[]>()
      const directories = new Set<string>()
      for (const match of matches.slice(0, MAX_INDEXED_PATHS)) {
        const isDirectory = match.endsWith('/')
        const rel = isDirectory ? match.slice(0, -1) : match
        if (rel === '') continue
        if (isDirectory) directories.add(rel)
        const name = path.posix.basename(rel)
        const list = byName.get(name)
        if (list) list.push(rel)
        else byName.set(name, [rel])
      }
      return { byName, directories }
    })
    return entries
  }

  return {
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
  }
}
