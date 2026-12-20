import { describe, it, expect, beforeEach, afterEach } from 'vitest'
import { spawnSync, type SpawnSyncReturns } from 'node:child_process'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { auditRepo } from '../src/audit/auditRepo.js'
import {
  applyBaseline,
  BaselineError,
  BaselineFingerprints,
  fingerprintIssue,
  isCredentialFinding,
  loadBaseline,
} from '../src/audit/baseline.js'
import { checkAgentConfig } from '../src/audit/checks/agentConfig.js'
import { checkSecrets, redactSecrets } from '../src/audit/checks/secrets.js'
import { toJsonReport } from '../src/report/jsonReport.js'
import { toMarkdownReport } from '../src/report/markdownReport.js'
import { toSarifReport } from '../src/report/sarifReport.js'
import { toGithubAnnotations } from '../src/report/githubReport.js'
import type { AuditResult, ContextIssue } from '../src/types.js'
import {
  fakeBody,
  githubToken,
  legacyRepoFiles,
  mcpConfig,
  stripeKey,
  writeFiles,
} from './fixtures/credentialRepo.js'

const TSX = path.resolve('node_modules/.bin/tsx')
const CLI_SRC = path.resolve('src/cli.ts')
// Each CLI run starts tsx, which is slow on a loaded machine.
const CLI_TIMEOUT = 60_000
const LEGACY_BASELINE = path.resolve('tests/fixtures/baseline-1.2.2.json')

function runCli(args: string[]): SpawnSyncReturns<string> {
  return spawnSync(TSX, [CLI_SRC, ...args], { encoding: 'utf-8' })
}

const isCredential = (issue: ContextIssue): boolean =>
  issue.category === 'secrets' ||
  issue.id.startsWith('agent-config-secret-') ||
  issue.message.includes(' hardcodes a credential in "')

let repo: string
let baselineFile: string

beforeEach(async () => {
  repo = await fs.mkdtemp(path.join(os.tmpdir(), 'acd-cred-baseline-'))
  baselineFile = path.join(repo, 'baseline.json')
})

afterEach(async () => {
  await fs.rm(repo, { recursive: true, force: true })
})

async function writeBaseline(): Promise<void> {
  await fs.writeFile(baselineFile, toJsonReport(await auditRepo(repo)))
}

async function auditAgainstBaseline(): Promise<AuditResult> {
  return applyBaseline(await auditRepo(repo), await loadBaseline(baselineFile), baselineFile)
}

const agents = (...lines: string[]): Record<string, string> => ({
  'AGENTS.md': ['# Agents', '', ...lines, ''].join('\n'),
})

describe('credential fingerprints', () => {
  it('differ for credentials that mask alike in one file', async () => {
    await writeFiles(
      repo,
      agents(`GITHUB_TOKEN=${githubToken(1)}`, `GITHUB_TOKEN=${githubToken(2)}`),
    )
    const secrets = (await auditRepo(repo)).issues.filter((i) => i.category === 'secrets')
    expect(secrets.map((i) => i.evidence)).toEqual([
      'GITHUB_TOKEN=ghp_************',
      'GITHUB_TOKEN=ghp_************',
    ])
    expect(new Set(secrets.map((i) => i.fingerprint)).size).toBe(2)
  })

  it('differ for about 200 MCP servers whose evidence is fully masked', async () => {
    const keys = Array.from({ length: 200 }, (_, i) => stripeKey(100 + i))
    await writeFiles(repo, { '.mcp.json': mcpConfig(keys) })
    const secrets = (await auditRepo(repo)).issues.filter(isCredential)
    expect(secrets).toHaveLength(200)
    expect(new Set(secrets.map((i) => i.evidence))).toEqual(new Set(['************']))
    expect(new Set(secrets.map((i) => i.fingerprint)).size).toBe(200)
  })

  it('do not depend on the credential value', async () => {
    const audit = async (token: string, password: string, keys: string[]): Promise<string> => {
      await writeFiles(repo, {
        ...agents(`GITHUB_TOKEN=${token}`, `password = ${password}`),
        '.mcp.json': mcpConfig(keys),
      })
      const result = await auditRepo(repo)
      return JSON.stringify(
        result.issues.map(({ id, evidence, fingerprint }) => [id, evidence, fingerprint]),
      )
    }
    const first = await audit(githubToken(1), 'Pa55' + fakeBody(1, 6), [
      stripeKey(7, 20),
      stripeKey(8, 40),
    ])
    // Same visible prefixes, different values and lengths.
    const second = await audit(githubToken(2), 'Pa55' + fakeBody(2, 30), [
      stripeKey(9, 16),
      stripeKey(10, 64),
    ])
    expect(second).toBe(first)
  })
})

describe('baseline matching with credentials', () => {
  it('reports a credential added after a baselined one as new', async () => {
    await writeFiles(repo, agents(`GITHUB_TOKEN=${githubToken(1)}`))
    await writeBaseline()
    await writeFiles(
      repo,
      agents(`GITHUB_TOKEN=${githubToken(1)}`, `GITHUB_TOKEN=${githubToken(2)}`),
    )
    const result = await auditAgainstBaseline()
    const secrets = result.issues.filter((i) => i.category === 'secrets')
    expect(secrets.map((i) => [i.line, i.inBaseline ?? false])).toEqual([
      [3, true],
      [4, false],
    ])
  })

  it('reports one new credential when it is added before a baselined one', async () => {
    await writeFiles(repo, agents(`GITHUB_TOKEN=${githubToken(1)}`))
    await writeBaseline()
    await writeFiles(
      repo,
      agents(`GITHUB_TOKEN=${githubToken(2)}`, `GITHUB_TOKEN=${githubToken(1)}`),
    )
    const result = await auditAgainstBaseline()
    const secrets = result.issues.filter((i) => i.category === 'secrets')
    expect(secrets.filter((i) => !i.inBaseline)).toHaveLength(1)
    expect(secrets.filter((i) => i.inBaseline)).toHaveLength(1)
  })

  it(
    'fails the CLI run when a new credential hides behind a baselined one',
    async () => {
      await writeFiles(repo, agents(`GITHUB_TOKEN=${githubToken(1)}`))
      await fs.writeFile(baselineFile, runCli(['audit', repo, '--json']).stdout)
      const unchanged = runCli(['audit', repo, '--baseline', baselineFile, '--fail-on', 'high'])
      expect(unchanged.status).toBe(0)

      await writeFiles(
        repo,
        agents(`GITHUB_TOKEN=${githubToken(2)}`, `GITHUB_TOKEN=${githubToken(1)}`),
      )
      const run = runCli(['audit', repo, '--baseline', baselineFile, '--format', 'sarif'])
      const sarif = JSON.parse(run.stdout) as {
        runs: Array<{ results: Array<{ ruleId: string; baselineState: string }> }>
      }
      const states = sarif.runs[0].results
        .filter((r) => r.ruleId === 'secrets')
        .map((r) => r.baselineState)
        .sort()
      expect(states).toEqual(['new', 'unchanged'])
      const gate = runCli(['audit', repo, '--baseline', baselineFile, '--fail-on', 'high'])
      expect(gate.status).toBe(1)
    },
    CLI_TIMEOUT,
  )

  it('reports one new MCP server key among about 200 fully masked ones', async () => {
    const keys = Array.from({ length: 199 }, (_, i) => stripeKey(100 + i))
    await writeFiles(repo, { '.mcp.json': mcpConfig(keys) })
    await writeBaseline()
    await writeFiles(repo, { '.mcp.json': mcpConfig([stripeKey(999), ...keys]) })
    const result = await auditAgainstBaseline()
    const secrets = result.issues.filter(isCredential)
    expect(secrets).toHaveLength(200)
    expect(secrets.filter((i) => !i.inBaseline)).toHaveLength(1)
  })

  it('keeps every finding known when nothing changed', async () => {
    await writeFiles(repo, legacyRepoFiles())
    await writeBaseline()
    const result = await auditAgainstBaseline()
    expect(result.baseline?.new).toBe(0)
    expect(result.issues.every((i) => i.inBaseline)).toBe(true)
  })
})

describe('count-aware baseline matching', () => {
  const finding = (overrides: Partial<ContextIssue> = {}): ContextIssue => {
    const issue: ContextIssue = {
      id: 'risky-high-AGENTS.md-3-skip tests',
      severity: 'high',
      category: 'risky-language',
      file: 'AGENTS.md',
      line: 3,
      message: 'Risky instruction: "skip tests"',
      recommendation: 'Remove it.',
      evidence: 'Skip tests.',
      ...overrides,
    }
    return { ...issue, fingerprint: fingerprintIssue(issue) }
  }
  const report = (issues: ContextIssue[]): AuditResult => ({
    repoPath: '/repo',
    files: [],
    summary: { fileCount: 1, issueCount: issues.length, high: 0, medium: 0, low: 0 },
    score: { total: 80, max: 100, grade: 'good' },
    issues,
  })

  it('lets each baseline entry suppress at most one finding', async () => {
    await fs.writeFile(baselineFile, toJsonReport(report([finding(), finding({ line: 9 })])))
    const baseline = await loadBaseline(baselineFile)
    const same = applyBaseline(report([finding(), finding({ line: 9 })]), baseline, 'b')
    expect(same.baseline).toEqual({ path: 'b', known: 2, new: 0 })
    const grown = applyBaseline(
      report([finding(), finding({ line: 9 }), finding({ line: 20 })]),
      baseline,
      'b',
    )
    expect(grown.baseline).toEqual({ path: 'b', known: 2, new: 1 })
    expect(grown.issues.map((i) => i.inBaseline ?? false)).toEqual([true, true, false])
  })

  it('treats each member of a plain set as one entry', () => {
    const applied = applyBaseline(
      report([finding(), finding({ line: 9 })]),
      new Set([finding().fingerprint ?? '']),
      'b',
    )
    expect(applied.baseline).toEqual({ path: 'b', known: 1, new: 1 })
  })
})

describe('issue ids', () => {
  it('are unique when one line quotes two different credentials', async () => {
    const [a, b] = [githubToken(1), githubToken(2)]
    await writeFiles(repo, {
      'package.json': '{"scripts":{"test":"vitest"}}\n',
      ...agents(
        `See [one](docs/${a}.md) and [two](docs/${b}.md).`,
        `Run \`npm run ${a}\` or \`npm run ${b}\`.`,
      ),
    })
    const result = await auditRepo(repo)
    const ids = result.issues.map((i) => i.id)
    expect(new Set(ids).size).toBe(ids.length)
    expect(ids).toContain('broken-references-AGENTS.md-3-docs/ghp_************.md')
    expect(ids).toContain('broken-references-AGENTS.md-3-docs/ghp_************.md-2')
    expect(ids).toContain('command-alignment-AGENTS.md-4-ghp_************')
    expect(ids).toContain('command-alignment-AGENTS.md-4-ghp_************-2')
  })

  it(
    'are unique in --json output',
    async () => {
      const files = legacyRepoFiles()
      await writeFiles(repo, {
        ...files,
        'AGENTS.md': `${files['AGENTS.md']}Run \`npm run ${githubToken(3)}\` or \`npm run ${githubToken(4)}\` or \`npm run ${githubToken(5)}\`.\n`,
        '.mcp.json': mcpConfig(Array.from({ length: 70 }, (_, i) => stripeKey(i))),
      })
      const result = JSON.parse(runCli(['audit', repo, '--json']).stdout) as AuditResult
      const ids = result.issues.map((i) => i.id)
      expect(ids.length).toBeGreaterThan(70)
      expect(new Set(ids).size).toBe(ids.length)
    },
    CLI_TIMEOUT,
  )
})

describe('fingerprints without credentials', () => {
  // Values written by 1.2.2; baselines that record these findings must keep matching.
  it('are unchanged from 1.2.2', async () => {
    await writeFiles(repo, legacyRepoFiles())
    const pinned = Object.fromEntries(
      (await auditRepo(repo)).issues
        .filter((i) => !isCredential(i))
        .map((i) => [i.id, i.fingerprint]),
    )
    expect(pinned).toEqual({
      'broken-references-AGENTS.md-6-docs/missing.md': '04ef3f933e9bddb3',
      'risky-high-AGENTS.md-4-skip tests': 'c071b7b21dd5f32b',
      'reporting-missing-AGENTS.md': 'fd5093eb9906984f',
    })
  })

  it.each([
    ['bad-context', 'risky-high-AGENTS.md-12-skip tests', '249b15fb39e0044f'],
    ['bad-context', 'placeholder-AGENTS.md-4', '96c8f598a6c1687a'],
    ['bad-context', 'contradiction-tests', 'bc1b0aa44daef511'],
    ['bad-context', 'frontmatter-.cursor/rules/project.mdc', '7da5f17668ff31cc'],
    ['good-context', 'broken-references-AGENTS.md-9-src/', '2da15eb86f063d41'],
  ])('are unchanged from 1.2.2 for examples/%s (%s)', async (example, id, fingerprint) => {
    const result = await auditRepo(path.resolve('examples', example))
    expect(result.issues.find((i) => i.id === id)?.fingerprint).toBe(fingerprint)
  })
})

describe('baselines written by 1.2.2', () => {
  it('still match findings without credentials and report credentials as new', async () => {
    await writeFiles(repo, legacyRepoFiles())
    const baseline = await loadBaseline(LEGACY_BASELINE)
    expect(baseline.legacyCredentialEntries).toBe(5)
    const result = applyBaseline(await auditRepo(repo), baseline, LEGACY_BASELINE)
    const credentials = result.issues.filter(isCredential)
    const others = result.issues.filter((i) => !isCredential(i))
    expect(credentials).toHaveLength(5)
    expect(credentials.every((i) => !i.inBaseline)).toBe(true)
    expect(others).toHaveLength(3)
    expect(others.every((i) => i.inBaseline)).toBe(true)
    expect(result.baseline).toMatchObject({ known: 3, new: 5 })
  })

  it(
    'make the CLI say why credential findings are new',
    async () => {
      await writeFiles(repo, legacyRepoFiles())
      const run = runCli(['audit', repo, '--baseline', LEGACY_BASELINE, '--json'])
      expect(run.status).toBe(0)
      expect(run.stderr).toContain('5 credential entries recorded in it were ignored')
      expect(run.stderr).toContain('any matching current findings are reported as new')
      expect(run.stderr).toContain('regenerate')
      expect((JSON.parse(run.stdout) as AuditResult).baseline).toMatchObject({ known: 3, new: 5 })
      const gate = runCli(['audit', repo, '--baseline', LEGACY_BASELINE, '--fail-on', 'high'])
      expect(gate.status).toBe(1)
    },
    CLI_TIMEOUT,
  )

  it(
    'stop being reported once the baseline is regenerated',
    async () => {
      await writeFiles(repo, legacyRepoFiles())
      await fs.writeFile(baselineFile, runCli(['audit', repo, '--json']).stdout)
      const run = runCli(['audit', repo, '--baseline', baselineFile, '--fail-on', 'high'])
      expect(run.status).toBe(0)
      expect(run.stderr).not.toContain('credential findings')
    },
    CLI_TIMEOUT,
  )
})

describe('fingerprintVersion', () => {
  it('is recorded in reports', async () => {
    await writeFiles(repo, legacyRepoFiles())
    expect((await auditRepo(repo)).fingerprintVersion).toBe(2)
  })

  it.each([
    ['newer than this acd reads', 3, 'newer than this acd reads'],
    ['not a whole number', 1.5, 'invalid "fingerprintVersion"'],
    ['not a number', '2', 'invalid "fingerprintVersion"'],
  ])('rejects a baseline whose version is %s', async (_label, version, message) => {
    await fs.writeFile(baselineFile, JSON.stringify({ issues: [], fingerprintVersion: version }))
    await expect(loadBaseline(baselineFile)).rejects.toThrow(BaselineError)
    await expect(loadBaseline(baselineFile)).rejects.toThrow(message)
  })

  it('keeps credential entries of a version 2 baseline', async () => {
    await writeFiles(repo, legacyRepoFiles())
    await writeBaseline()
    const baseline = await loadBaseline(baselineFile)
    expect(baseline.legacyCredentialEntries).toBe(0)
    expect(baseline.size).toBe(8)
  })
})

describe('credential confidentiality', () => {
  it('keeps every credential out of JSON, SARIF, Markdown, annotations, and baselines', async () => {
    const secrets = [
      githubToken(1),
      githubToken(2),
      stripeKey(11),
      ...Array.from({ length: 70 }, (_, i) => stripeKey(200 + i)),
    ]
    const password = 'Pa55' + fakeBody(3, 12)
    await writeFiles(repo, {
      'package.json': '{"scripts":{"test":"vitest"}}\n',
      ...agents(
        `GITHUB_TOKEN=${secrets[0]}`,
        `GITHUB_TOKEN=${secrets[1]}`,
        `password = ${password}`,
        `Run \`npm run ${secrets[0]}\` or \`npm run ${secrets[1]}\`.`,
      ),
      '.mcp.json': mcpConfig(secrets.slice(2)),
    })
    await writeBaseline()
    const result = await auditAgainstBaseline()
    const outputs = [
      await fs.readFile(baselineFile, 'utf-8'),
      toJsonReport(result),
      toSarifReport(result, repo),
      toMarkdownReport(result),
      toGithubAnnotations(result, repo),
    ]
    expect(result.issues.filter((i) => i.category === 'secrets')).toHaveLength(4)
    for (const secret of secrets) {
      for (let i = 0; i + 5 <= secret.length; i++) {
        const window = secret.slice(i, i + 5)
        for (const output of outputs) expect(output).not.toContain(window)
      }
    }
    // A generic assignment keeps its first four characters visible, as before.
    for (const output of outputs) expect(output).not.toContain(password.slice(3))
  })
})

describe('credentials added to a line that holds a baselined one', () => {
  const newCredentialFindings = (result: AuditResult): ContextIssue[] =>
    result.issues.filter((i) => isCredential(i) && !i.inBaseline)

  const minified = (servers: Record<string, Record<string, string>>): string =>
    JSON.stringify({
      mcpServers: Object.fromEntries(
        Object.entries(servers).map(([name, env]) => [
          name,
          {
            command: 'node', // Long enough that later servers lie past the 160 characters of evidence.
            args: ['--config', '/opt/mcp/payments/config.json', '--log-level', 'info', 'server.js'],
            env,
          },
        ]),
      ),
    })

  it('are new when more keys join a minified .mcp.json line', async () => {
    const payments = { STRIPE_API_KEY: stripeKey(1) }
    await writeFiles(repo, { '.mcp.json': minified({ payments }) })
    await writeBaseline()
    await writeFiles(repo, {
      '.mcp.json': minified({
        payments,
        billing: { BILLING_TOKEN: stripeKey(2) },
        refunds: { REFUND_SECRET: stripeKey(3), OTHER_API_KEY: stripeKey(4) },
      }),
    })
    expect(newCredentialFindings(await auditAgainstBaseline()).length).toBeGreaterThan(0)
  })

  it('are new when a configured credential without a token format joins the line', async () => {
    const payments = { STRIPE_API_KEY: stripeKey(1) }
    await writeFiles(repo, { '.mcp.json': minified({ payments }) })
    await writeBaseline()
    await writeFiles(repo, {
      '.mcp.json': minified({ payments, search: { SEARCH_API_KEY: 'q7' + fakeBody(5, 14) } }),
    })
    expect(newCredentialFindings(await auditAgainstBaseline()).length).toBeGreaterThan(0)
  })

  it('are new when a second key joins a line of a fully masked 200-server file', async () => {
    const keys = Array.from({ length: 200 }, (_, i) => stripeKey(100 + i))
    const text = mcpConfig(keys)
    await writeFiles(repo, { '.mcp.json': text })
    await writeBaseline()
    const extended = text.replace(
      `"API_KEY": "${keys[0]}"`,
      `"API_KEY": "${keys[0]}", "API_TOKEN": "${stripeKey(999)}"`,
    )
    expect(extended).not.toBe(text)
    await writeFiles(repo, { '.mcp.json': extended })
    expect(newCredentialFindings(await auditAgainstBaseline()).length).toBeGreaterThan(0)
  })

  it('are new when the added token lies past the end of the evidence', async () => {
    const prose =
      ' Use this token only for the release workflow and never paste it into issue comments or pull request descriptions or chat transcripts ok'
    await writeFiles(repo, agents(`GITHUB_TOKEN=${githubToken(1)}${prose}`))
    await writeBaseline()
    await writeFiles(
      repo,
      agents(`GITHUB_TOKEN=${githubToken(1)}${prose} backup ${githubToken(2)}`),
    )
    const added = newCredentialFindings(await auditAgainstBaseline())
    expect(added.length).toBeGreaterThan(0)
  })

  it('are new when the added token is within the evidence', async () => {
    await writeFiles(repo, agents(`GITHUB_TOKEN=${githubToken(1)}`))
    await writeBaseline()
    await writeFiles(repo, agents(`GITHUB_TOKEN=${githubToken(1)} ${githubToken(2)}`))
    expect(newCredentialFindings(await auditAgainstBaseline()).length).toBeGreaterThan(0)
  })
})

describe('masking', () => {
  it('hides a whole value that overlaps a token', () => {
    const password = 'Zq9Dmj6iyr3j'
    const masked = redactSecrets(`password=${password}-${githubToken(1)}`)
    expect(masked).toBe('password=************')
    for (let i = 0; i + 4 <= password.length; i++) {
      expect(masked).not.toContain(password.slice(i, i + 4))
    }
  })

  it('hides the key material after a private key header on the same line', () => {
    const body = 'MIIEvQIBADANBgkqhkiG9w0BAQEFAASC' + fakeBody(9, 120)
    const line = `{"private_key": "-----BEGIN PRIVATE KEY-----\\n${body}\\n-----END PRIVATE KEY-----\\n"}`
    const masked = redactSecrets(line)
    expect(masked).toContain('-----BEGIN PRIVATE KEY-----')
    expect(masked).toContain('-----END PRIVATE KEY-----')
    for (let i = 0; i + 5 <= body.length; i += 5) expect(masked).not.toContain(body.slice(i, i + 5))
    const unterminated = redactSecrets(`key: -----BEGIN RSA PRIVATE KEY----- ${body}`)
    expect(unterminated).not.toContain(body.slice(0, 5))
    const [issue] = checkSecrets('AGENTS.md', line)
    expect(issue.evidence).not.toContain(body.slice(0, 5))
  })

  it('stays fast on a line of many private key headers', () => {
    const started = Date.now()
    redactSecrets(('-----BEGIN PRIVATE KEY----- ' + 'a'.repeat(20)).repeat(20_000))
    redactSecrets('-----BEGIN PRIVATE KEY-----x-----END PRIVATE KEY-----'.repeat(15_000))
    expect(Date.now() - started).toBeLessThan(2_000)
  })

  it('shows no token prefix for a generic assignment that only starts like one', () => {
    expect(redactSecrets(`password=AKIA${'zq9' + fakeBody(4, 9)}`)).toBe('password=************')
    expect(redactSecrets(`api_key: ghp_${fakeBody(5, 10)}`)).toBe('api_key: ************')
  })

  it('still shows the prefix of a token assigned to a generic name', () => {
    expect(redactSecrets(`api_key=${githubToken(1)}`)).toBe('api_key=ghp_************')
  })
})

describe('BaselineFingerprints', () => {
  const issue: ContextIssue = {
    id: 'a',
    severity: 'high',
    category: 'risky-language',
    file: 'AGENTS.md',
    line: 1,
    message: 'm',
    recommendation: '',
    evidence: 'e',
    fingerprint: 'f1',
  }
  const result: AuditResult = {
    repoPath: '/repo',
    files: [],
    summary: { fileCount: 1, issueCount: 1, high: 1, medium: 0, low: 0 },
    score: { total: 80, max: 100, grade: 'good' },
    issues: [issue],
  }
  const known = (fingerprints: ReadonlySet<string>): number =>
    applyBaseline(result, fingerprints, 'b').baseline?.known ?? -1

  it('keeps counts in step with membership', () => {
    const deleted = new BaselineFingerprints()
    deleted.add('f1')
    expect(deleted.delete('f1')).toBe(true)
    expect(known(deleted)).toBe(0)
    expect(deleted.counts.get('f1')).toBeUndefined()

    const cleared = new BaselineFingerprints()
    cleared.add('f1')
    cleared.clear()
    expect(known(cleared)).toBe(0)
    expect(cleared.counts.size).toBe(0)

    const added = new BaselineFingerprints()
    added.add('f1')
    expect(known(added)).toBe(1)
    expect(added.counts.get('f1')).toBe(1)

    const built = new BaselineFingerprints(['f1', 'f1'])
    expect(built.size).toBe(1)
    expect(built.counts.get('f1')).toBe(2)
    expect(known(built)).toBe(1)
  })
})

describe('version 2 baselines without fingerprints', () => {
  it('number identical credential entries in order', async () => {
    await writeFiles(
      repo,
      agents(`GITHUB_TOKEN=${githubToken(1)}`, `GITHUB_TOKEN=${githubToken(2)}`),
    )
    const report = await auditRepo(repo)
    await fs.writeFile(
      baselineFile,
      JSON.stringify({
        ...report,
        issues: report.issues.map(({ fingerprint: _fingerprint, ...rest }) => rest),
      }),
    )
    const result = applyBaseline(await auditRepo(repo), await loadBaseline(baselineFile), 'b')
    expect(result.baseline).toMatchObject({ new: 0 })
  })
})

describe('configured credentials behind an auth scheme', () => {
  it.each(['token', 'Bot', 'Bearer'])(
    'are reported once for an Authorization header with the %s scheme',
    async (scheme) => {
      await writeFiles(repo, {
        '.mcp.json': `${JSON.stringify(
          {
            mcpServers: {
              gh: {
                type: 'http',
                url: 'https://api.example.com/mcp',
                headers: { Authorization: `${scheme} ${githubToken(1)}` },
              },
            },
          },
          null,
          2,
        )}\n`,
      })
      const credentials = (await auditRepo(repo)).issues.filter(isCredential)
      expect(credentials).toHaveLength(1)
    },
  )

  it('are reported once for a private key inside a JSON value', async () => {
    const credentials = JSON.stringify({
      private_key: `-----BEGIN PRIVATE KEY-----\n${fakeBody(3, 64)}\n-----END PRIVATE KEY-----\n`,
    })
    await writeFiles(repo, {
      '.mcp.json': `${JSON.stringify(
        {
          mcpServers: {
            g: { command: 'node', args: ['x'], env: { GOOGLE_CREDENTIALS_JSON: credentials } },
          },
        },
        null,
        2,
      )}\n`,
    })
    expect((await auditRepo(repo)).issues.filter(isCredential)).toHaveLength(1)
  })
})

describe('duplicate keys in agent configuration', () => {
  const values = ['Old' + fakeBody(21, 10) + '7', 'New' + fakeBody(22, 10) + '8']
  const header = ['Hdr' + fakeBody(23, 10) + '5', 'Hdx' + fakeBody(24, 10) + '6']

  async function outputs(): Promise<string[]> {
    await writeBaseline()
    const result = await auditAgainstBaseline()
    return [
      await fs.readFile(baselineFile, 'utf-8'),
      toJsonReport(result),
      toSarifReport(result, repo),
      toMarkdownReport(result),
      toGithubAnnotations(result, repo),
    ]
  }

  function expectHidden(texts: string[]): void {
    for (const secret of [...values, ...header]) {
      for (let i = 0; i + 5 <= secret.length; i++) {
        for (const text of texts) expect(text).not.toContain(secret.slice(i, i + 5))
      }
    }
  }

  it('never print a credential that a later duplicate key hides, in JSON', async () => {
    await writeFiles(repo, {
      '.mcp.json': `{"mcpServers":{"a":{"command":"npx","args":["pkg"],"env":{"API_KEY":"${values[0]}","API_KEY":"${values[1]}"},"headers":{"X-Api-Key":"${header[0]}","X-Api-Key":"${header[1]}"}}}}\n`,
    })
    expectHidden(await outputs())
    const messages = (await auditRepo(repo)).issues.filter(isCredential).map((i) => i.message)
    expect(
      messages.filter((m) => m === 'MCP server "a" hardcodes a credential in "API_KEY"'),
    ).toHaveLength(2)
    expect(
      messages.filter((m) => m === 'MCP server "a" hardcodes a credential in "X-Api-Key"'),
    ).toHaveLength(2)
  })

  it('never print a credential that a later duplicate key hides, in JSONC', async () => {
    await writeFiles(repo, {
      '.vscode/mcp.json': [
        '{',
        '  // servers for this workspace',
        '  "servers": {',
        '    "a": {',
        '      "command": "npx", /* runner */',
        `      "env": { "API_KEY": "${values[0]}", "API_KEY": "${values[1]}", },`,
        `      "headers": {`,
        `        "X-Api-Key": "${header[0]}",`,
        `        "X-Api-Key": "${header[1]}",`,
        '      },',
        '    },',
        '  },',
        '}',
        '',
      ].join('\n'),
    })
    expectHidden(await outputs())
    const messages = (await auditRepo(repo)).issues.filter(isCredential).map((i) => i.message)
    expect(messages.filter((m) => m.endsWith('hardcodes a credential in "API_KEY"'))).toHaveLength(
      2,
    )
    expect(
      messages.filter((m) => m.endsWith('hardcodes a credential in "X-Api-Key"')),
    ).toHaveLength(2)
  })
})

describe('duplicate keys at scale', () => {
  it('reads many duplicate and deeply nested keys in linear time', () => {
    const wide = `{"mcpServers":{"a":{"env":{${Array.from(
      { length: 20_000 },
      (_, i) => `"API_KEY":"abcd1234ef${i}"`,
    ).join(',')}}}}}`
    const deep = `${'{"x":'.repeat(20_000)}{"env":{"API_KEY":"abcd1234efgh"}}${'}'.repeat(20_000)}`
    const started = Date.now()
    expect(checkAgentConfig('.mcp.json', wide).filter((i) => isCredential(i))).toHaveLength(20_000)
    checkAgentConfig('.mcp.json', deep)
    expect(Date.now() - started).toBeLessThan(5_000)
  })
})

describe('match counts', () => {
  it('do not reveal whether two tokens on a line are equal', async () => {
    const audit = async (second: string): Promise<string> => {
      await writeFiles(repo, agents(`A=${githubToken(1)} B=${second}`))
      const [issue] = (await auditRepo(repo)).issues.filter((i) => i.category === 'secrets')
      return JSON.stringify([issue.message, issue.evidence, issue.fingerprint])
    }
    expect(await audit(githubToken(1))).toBe(await audit(githubToken(2)))
  })
})

describe('agent configuration that hides credentials from a plain text search', () => {
  const literal = 'Pq' + fakeBody(31, 10) + '7z'
  const token = githubToken(32)
  const server = (env: string, args = '"pkg"'): string =>
    `{"mcpServers":{"a":{"command":"npx","args":[${args}],"env":{${env}}}}}\n`
  const hex = (char: string): string => char.charCodeAt(0).toString(16).padStart(4, '0')

  async function outputsFor(mcp: string): Promise<{ texts: string[]; result: AuditResult }> {
    await writeFiles(repo, { '.mcp.json': mcp })
    await writeBaseline()
    const result = await auditAgainstBaseline()
    const texts = [
      await fs.readFile(baselineFile, 'utf-8'),
      toJsonReport(result),
      toSarifReport(result, repo),
      toMarkdownReport(result),
      toGithubAnnotations(result, repo),
    ]
    return { texts, result }
  }

  function expectHidden(texts: string[], ...secrets: string[]): void {
    for (const secret of secrets) {
      for (let i = 0; i + 5 <= secret.length; i++) {
        for (const text of texts) expect(text).not.toContain(secret.slice(i, i + 5))
      }
    }
  }

  it.each([
    [
      'a \\u escape in a generic value',
      `"API_KEY":"${literal.slice(0, 4)}\\u${hex(literal[4])}${literal.slice(5)}"`,
    ],
    [
      'an escaped slash in a generic value',
      `"API_KEY":"${literal.slice(0, 4)}\\/${literal.slice(4)}"`,
    ],
    [
      'mixed escapes in a generic value',
      `"API_KEY":"\\u${hex(literal[0])}${literal.slice(1, 6)}\\/${literal.slice(6, 9)}\\u${hex(literal[9])}${literal.slice(10)}"`,
    ],
  ])('masks and reports %s', async (_label, env) => {
    const { texts, result } = await outputsFor(server(env))
    expectHidden(texts, literal, literal.slice(5), literal.slice(10))
    expect(result.issues.filter(isCredential).length).toBeGreaterThan(0)
  })

  it.each([
    ['in env', server(`"GITHUB_TOKEN":"gh\\u0070_${token.slice(4)}"`)],
    ['in args', server('"X":"y"', `"pkg","--token","ghp\\u005f${token.slice(4)}"`)],
  ])('masks and reports an escaped token %s', async (_label, mcp) => {
    const { texts, result } = await outputsFor(mcp)
    expectHidden(texts, token.slice(4))
    expect(
      result.issues.filter((i) => isCredential(i) && i.message.includes('GitHub token')),
    ).toHaveLength(1)
  })

  it.each([
    ['a later number', server(`"API_KEY":"${literal}","API_KEY":123`)],
    ['a later object', server(`"API_KEY":"${literal}","API_KEY":{"v":1}`)],
    [
      'a duplicate server',
      `{"mcpServers":{"a":{"command":"npx","args":["pkg"],"env":{"API_KEY":"${literal}"}},"a":{"command":"npx","args":["pkg"]}}}\n`,
    ],
    [
      'a duplicate env',
      `{"mcpServers":{"a":{"command":"npx","args":["pkg"],"env":{"API_KEY":"${literal}"},"env":{}}}}\n`,
    ],
    [
      'a duplicate mcpServers',
      `{"mcpServers":{"a":{"command":"npx","args":["pkg"],"env":{"API_KEY":"${literal}"}}},"mcpServers":{}}\n`,
    ],
  ])('reports a credential hidden by %s', async (_label, mcp) => {
    const { texts, result } = await outputsFor(mcp)
    expectHidden(texts, literal)
    expect(
      result.issues.filter(
        (i) => i.message === 'MCP server "a" hardcodes a credential in "API_KEY"',
      ),
    ).toHaveLength(1)
  })

  it('scans a file that is not valid JSON for credentials', async () => {
    const { texts, result } = await outputsFor(
      `{"mcpServers":{"a":{"command":"node","env":{"GITHUB_TOKEN":"${token}"}}}} oops\n`,
    )
    expectHidden(texts, token.slice(4))
    const messages = result.issues.filter((i) => i.file === '.mcp.json').map((i) => i.message)
    expect(messages).toContain('Agent configuration file is not valid JSON')
    expect(messages).toContain('Possible GitHub token in agent configuration')
    expect(
      result.issues.filter((i) => i.file === '.mcp.json' && i.severity === 'high'),
    ).toHaveLength(1)
  })

  const second = githubToken(33)
  const escaped = (value: string): string =>
    `${value.slice(0, 2)}\\u${hex(value[2])}${value.slice(3)}`

  it.each([
    [
      'an escaped and a plain token in a file missing its last brace',
      `{"mcpServers":{"a":{"command":"node","env":{"GITHUB_TOKEN":"${escaped(token)}","BACKUP_TOKEN":"${second}"}}}\n`,
    ],
    [
      'an escaped token in a file that does not parse',
      `{"env":{"GITHUB_TOKEN":"${escaped(token)}"} oops\n`,
    ],
    [
      'an escaped token next to a comment that breaks the file',
      `{"mcpServers":{"a":{"command":"npx","args":["pkg"],"env":{"A":"c:\\\\","GITHUB_TOKEN":"${escaped(token)}"} // tail "${second}}}}\n`,
    ],
  ])('reports and hides %s', async (_label, mcp) => {
    const { texts, result } = await outputsFor(mcp)
    expectHidden(texts, token.slice(4), second.slice(4))
    const messages = result.issues.filter((i) => i.file === '.mcp.json').map((i) => i.message)
    expect(messages).toContain('Agent configuration file is not valid JSON')
    expect(messages.some((m) => m.startsWith('Possible GitHub token'))).toBe(true)
  })

  it('hides an escaped token used as a key', async () => {
    const { texts, result } = await outputsFor(server(`"${escaped(token)}":"x1234567"`))
    expectHidden(texts, token.slice(4))
    expect(result.issues.filter((i) => i.message.startsWith('Possible GitHub token'))).toHaveLength(
      1,
    )
  })

  it('reads a configuration file that starts with a byte order mark', async () => {
    const { result } = await outputsFor(
      '\uFEFF{\n  "mcpServers": {\n    "a": { "command": "npx", "args": ["pkg"] }\n  }\n}\n',
    )
    const config = result.issues.filter((i) => i.file === '.mcp.json')
    expect(config.map((i) => i.message)).not.toContain('Agent configuration file is not valid JSON')
    expect(config.find((i) => i.message.includes('without a pinned version'))?.line).toBe(3)
  })
})

describe('credentials under bare names and in arguments (#135, #127)', () => {
  const argsConfig = (servers: Record<string, string[]>): string =>
    `${JSON.stringify(
      {
        mcpServers: Object.fromEntries(
          Object.entries(servers).map(([name, args]) => [name, { command: 'npx', args }]),
        ),
      },
      null,
      2,
    )}\n`
  const files = (values: string[]): Record<string, string> => ({
    ...agents(
      `TODO token=${values[0]}`,
      `export API_TOKEN="${values[1]}"`,
      `Start it with \`serve --api-key ${values[2]}\`.`,
    ),
    '.mcp.json': argsConfig({
      a: ['a-mcp@1.0.0', '--api-key', values[3]],
      b: ['b-mcp@1.0.0', `--token=${values[4]}`],
    }),
  })
  const values = (seed: number, length: number): string[] =>
    Array.from({ length: 5 }, (_, i) => 'q7' + fakeBody(seed * 10 + i, length))

  it('are credential findings whose fingerprints do not depend on the value', async () => {
    const audit = async (vals: string[]): Promise<string> => {
      await writeFiles(repo, files(vals))
      const result = await auditRepo(repo)
      expect(result.issues.filter(isCredential)).toHaveLength(5)
      for (const issue of result.issues.filter(isCredential)) {
        expect(isCredentialFinding(issue)).toBe(true)
      }
      return JSON.stringify(
        result.issues.map(({ id, message, evidence, fingerprint }) => [
          id,
          message,
          evidence,
          fingerprint,
        ]),
      )
    }
    expect(await audit(values(2, 30))).toBe(await audit(values(1, 10)))
  })

  it('are new when added after baselined ones', async () => {
    await writeFiles(repo, files(values(1, 12)))
    await writeBaseline()
    const more = files(values(1, 12))
    more['AGENTS.md'] = more['AGENTS.md'].replace(
      '# Agents\n',
      `# Agents\n\ntoken: ${'q7' + fakeBody(77, 12)}\n`,
    )
    // A server added before the others leaves their lines as they were.
    more['.mcp.json'] = more['.mcp.json'].replace(
      '"mcpServers": {\n',
      `"mcpServers": {\n    "c": { "command": "npx", "args": ["c-mcp@1.0.0", "--password", "${'q7' + fakeBody(78, 12)}"] },\n`,
    )
    await writeFiles(repo, more)
    const result = await auditAgainstBaseline()
    const fresh = result.issues.filter((i) => isCredential(i) && !i.inBaseline)
    expect(fresh.map((i) => i.file).sort()).toEqual(['.mcp.json', 'AGENTS.md'])
  })

  it('never reach JSON, SARIF, Markdown, annotations, or baselines', async () => {
    const vals = values(3, 14)
    await writeFiles(repo, files(vals))
    await writeBaseline()
    const result = await auditAgainstBaseline()
    const outputs = [
      await fs.readFile(baselineFile, 'utf-8'),
      toJsonReport(result),
      toSarifReport(result, repo),
      toMarkdownReport(result),
      toGithubAnnotations(result, repo),
    ]
    for (const value of vals) {
      for (let i = 0; i + 5 <= value.length; i++) {
        for (const output of outputs) expect(output).not.toContain(value.slice(i, i + 5))
      }
    }
  })
})
