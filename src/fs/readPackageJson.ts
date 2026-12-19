import { readRepoFile } from './readRepoFile.js'

export type PackageJsonScripts = Record<string, string>

function toScripts(value: unknown): PackageJsonScripts {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return {}
  const scripts: PackageJsonScripts = {}
  for (const [name, command] of Object.entries(value)) {
    if (typeof command === 'string') scripts[name] = command
  }
  return scripts
}

/** Scripts of the package.json at the repo-relative `rel`, or null when there is none. */
export async function readPackageScripts(
  repoPath: string,
  rel = 'package.json',
): Promise<PackageJsonScripts | null> {
  const raw = await readRepoFile(repoPath, rel)
  if (raw === '') return null
  try {
    const pkg = JSON.parse(raw) as { scripts?: unknown } | null
    return toScripts(pkg?.scripts)
  } catch {
    return null
  }
}
