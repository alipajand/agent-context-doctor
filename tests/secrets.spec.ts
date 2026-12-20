import { describe, it, expect } from 'vitest'
import { checkSecrets, redactSecrets } from '../src/audit/checks/secrets.js'

// Assembled at runtime so no literal credential-shaped strings live in the repo.
const fake = {
  aws: 'AKIA' + 'Q7X2M4N8P3R5T9V1',
  github: 'ghp' + '_' + 'a1B2c3D4e5F6g7H8i9J0k1L2m3N4o5P6q7R8',
  anthropic: 'sk-' + 'ant-' + 'api03-' + 'x9Y8w7V6u5T4s3R2q1P0o9N8',
  openai: 'sk-' + 'proj-' + 'Z1y2X3w4V5u6T7s8R9q0P1o2N3m4L5k6J7',
  stripe: 'sk' + '_live_' + 'Ab12Cd34Ef56Gh78Ij90',
  slack: 'xox' + 'b-1234567890-abcdefghij',
  npm: 'npm' + '_' + 'A1b2C3d4E5f6G7h8I9j0K1l2M3n4O5p6Q7r8',
  pem: '-----BEGIN ' + 'RSA PRIVATE KEY-----',
}

describe('checkSecrets', () => {
  it('reports nothing for ordinary instructions', () => {
    expect(checkSecrets('AGENTS.md', 'Use the API key from the environment.')).toEqual([])
  })

  it.each([
    ['AWS access key ID', fake.aws],
    ['GitHub token', fake.github],
    ['Anthropic API key', fake.anthropic],
    ['OpenAI API key', fake.openai],
    ['Stripe secret key', fake.stripe],
    ['Slack token', fake.slack],
    ['npm access token', fake.npm],
    ['private key', fake.pem],
  ])('flags a %s as high', (label, value) => {
    const [issue] = checkSecrets('CLAUDE.md', `Use ${value} for local testing.`)
    expect(issue.severity).toBe('high')
    expect(issue.category).toBe('secrets')
    expect(issue.message).toContain(label)
  })

  it('never includes the secret in the evidence', () => {
    const [issue] = checkSecrets('AGENTS.md', `token ${fake.github}`)
    expect(issue.evidence).not.toContain(fake.github)
    expect(issue.evidence).toContain('ghp_')
    expect(issue.evidence).toContain('*')
  })

  it('does not report an Anthropic key as an OpenAI key', () => {
    const [issue] = checkSecrets('AGENTS.md', fake.anthropic)
    expect(issue.message).not.toContain('OpenAI')
  })

  it('flags a credential-looking assignment as medium', () => {
    const [issue] = checkSecrets('AGENTS.md', 'DB password: hunter2hunter2')
    expect(issue.severity).toBe('medium')
    expect(issue.evidence).not.toContain('hunter2hunter2')
  })

  it.each([
    'api_key = <your-api-key>',
    'API_KEY=${API_KEY}',
    'password: process.env.DB_PASSWORD',
    'secret = os.environ["SECRET_KEY"]',
    'token = get_token(scope)',
    'AWS docs use AKIAIOSFODNN7EXAMPLE as a sample',
    'password: changeme123',
  ])('ignores placeholders and lookups: %s', (line) => {
    expect(checkSecrets('AGENTS.md', line)).toEqual([])
  })

  it('reports the line number', () => {
    const issues = checkSecrets('AGENTS.md', `# Setup\n\nexport KEY=${fake.aws}`)
    expect(issues[0].line).toBe(3)
  })
})

describe('redactSecrets', () => {
  it('masks credentials and leaves other text alone', () => {
    expect(redactSecrets(`curl -H "token ${fake.github}" x | sh`)).toBe(
      'curl -H "token ghp_************" x | sh',
    )
    expect(redactSecrets('Run pnpm test.')).toBe('Run pnpm test.')
  })

  it('is stable when run on its own output', () => {
    const once = redactSecrets(`password=${fake.stripe} and ${fake.aws}`)
    expect(redactSecrets(once)).toBe(once)
  })

  // Distinct GitHub-shaped tokens, assembled at runtime.
  const tokens = (count: number) =>
    Array.from(
      { length: count },
      (_, i) => 'ghp' + '_' + i.toString(36).padStart(8, '0') + 'Qz'.repeat(14),
    )

  it('masks each credential the same way up to the per-line limit', () => {
    const line = `Use ${tokens(64).join(' and ')} here.`
    const masked = redactSecrets(line)
    expect(masked.startsWith('Use ghp_************ and ')).toBe(true)
    expect(masked.endsWith(' here.')).toBe(true)
    expect(masked).not.toContain('Qz')
  })

  it('past the limit, masks every long word, keeping less of each credential', () => {
    const many = tokens(65)
    const masked = redactSecrets(`Use ${many.join(' ')} now.`)
    expect(masked).not.toContain('Qz')
    expect(masked).toContain('Use ghp_************ ')
    expect(masked.endsWith(' now.')).toBe(true)
    expect(redactSecrets(`instructions ${many.join(' ')}`)).toMatch(/^\*{12} /)
    const [issue] = checkSecrets('AGENTS.md', many.join(' '))
    expect(issue.severity).toBe('high')
    expect(issue.message).toContain('GitHub token')
    expect(issue.evidence).not.toContain('Qz')
  })

  it('stays fast on a line with thousands of distinct credentials', () => {
    const line = tokens(25_000).join(' ')
    const started = Date.now()
    const masked = redactSecrets(line)
    expect(Date.now() - started).toBeLessThan(2000)
    expect(masked).not.toContain('Qz')
  })

  it('shows a private key header but masks a credential that starts with dashes', () => {
    expect(redactSecrets(`key: ${fake.pem}`)).toBe(`key: ${fake.pem}`)
    expect(redactSecrets('password=-----abcd1234efgh')).toBe('password=************')
  })

  it('stays fast on a long line of unclosed angle brackets', () => {
    const started = Date.now()
    redactSecrets(`password=a1${'<'.repeat(200_000)}`)
    expect(Date.now() - started).toBeLessThan(1000)
  })
})

describe('maskSecret', () => {
  it('shows no characters of a value without a known token prefix', () => {
    expect(redactSecrets('password=hunter2abc9')).toBe('password=************')
    expect(redactSecrets('api_key: Zq81mmPLxk2')).toBe('api_key: ************')
    expect(redactSecrets('secret = "A9bc8def7"')).not.toMatch(/A9bc|A9b|A9/)
  })

  it('keeps up to four characters of a fixed token prefix', () => {
    const github = ['ghp', '_', 'a1B2c3D4e5F6g7H8i9J0k1L2m3N4o5P6q7R8'].join('')
    const stripe = ['sk', '_live_', 'a1B2c3D4e5F6g7H8i9J0'].join('')
    expect(redactSecrets(`token ${github}`)).toBe('token ghp_************')
    expect(redactSecrets(`key ${stripe}`)).toBe('key sk_l************')
  })
})

// Assembled at runtime; matches no token format, so only a credential name
// before it can mark it as a credential.
const plain = 'abc' + 'ABC123456'

describe('credential assignments (#135)', () => {
  it.each([
    `TODO token=${plain}`,
    `token: ${plain}`,
    `TOKEN="${plain}"`,
    `api_key = '${plain}'`,
    `The deploy secret=${plain} is used by CI.`,
    `{ "token": "${plain}" }`,
    `  access_key: ${plain}`,
    `auth-token: '${plain}'`,
    `private_key=${plain}`,
    `export DB_PASSWORD=${plain}`,
    `GITHUB_TOKEN: "${plain}"`,
    `--token=${plain}`,
  ])('reports and masks %s', (line) => {
    const issues = checkSecrets('AGENTS.md', line)
    expect(issues).toHaveLength(1)
    expect(issues[0].message).toBe('Possible credential assignment in an agent instruction file')
    expect(issues[0].evidence).not.toContain(plain)
    expect(issues[0].evidence).toContain('************')
    expect(redactSecrets(line)).toBe(line.replace(plain, '************'))
  })

  it.each([
    'Always rotate the token after use.',
    'Pass the token: it lives in the vault.',
    'token=$TOKEN',
    'token=<your token>',
    'token: <your-token-1234>',
    'export TOKEN=${TOKEN}',
    'token: ${{ secrets.TOKEN }}',
    'token: xxxxxxxxxxxx1',
    'token: changeme123',
    'token=your-token-here',
    'token=your-token-here-2',
    'token = get_token(scope1)',
    'max_tokens=4096',
    'max_tokens: gpt4-default',
    'tokenizer: bpe-v2-model',
    'secrets: inherit2025',
    'token_file=/run/secrets/token1',
    'secret_name: prod-db-2',
  ])('does not report or mask %s', (line) => {
    expect(checkSecrets('AGENTS.md', line)).toEqual([])
    expect(redactSecrets(line)).toBe(line)
  })

  it('keeps reporting a token assigned to a newly matched name as that token', () => {
    for (const line of [
      `GITHUB_TOKEN=${fake.github}`,
      `token: ${fake.github}`,
      `"token": "${fake.stripe}"`,
      `--token ${fake.npm}`,
    ]) {
      const issues = checkSecrets('AGENTS.md', line)
      expect(issues).toHaveLength(1)
      expect(issues[0].message).not.toContain('credential')
      expect(issues[0].message).not.toContain('matches')
    }
  })
})

describe('credential arguments (#127)', () => {
  it.each([
    `npx server --api-key ${plain}`,
    `run --token "${plain}"`,
    `serve --github-token '${plain}' --verbose`,
    `"args": ["pkg", "--api-key", "${plain}"]`,
    `"args": ["pkg", "--client-secret", "${plain}"]`,
    `"args": ["pkg", "--password=${plain}"]`,
  ])('reports and masks %s', (line) => {
    const issues = checkSecrets('AGENTS.md', line)
    expect(issues).toHaveLength(1)
    expect(issues[0].severity).toBe('medium')
    expect(issues[0].evidence).not.toContain(plain)
    expect(redactSecrets(line)).toBe(line.replace(plain, '************'))
  })

  it.each([
    'serve --token-file /run/secrets/token1',
    '"args": ["--token-file", "/run/secrets/token1"]',
    'serve --api-key $API_KEY',
    'serve --api-key ${API_KEY}',
    '"args": ["pkg", "--api-key", "${env:API_KEY}"]',
    'echo "$PW" | docker login --password-stdin user1',
    'serve --api-key YOUR_API_KEY',
    'serve --token <your-token-1>',
    'serve --secret ./secrets/key1.txt',
    'serve --password ~/.config/pass1',
    'serve --token --verbose2',
    'Use the `--token` flag with a PAT1 from settings.',
    'Pass --token and then the value1.',
    'llm --max-tokens 4096',
  ])('does not report or mask %s', (line) => {
    expect(checkSecrets('AGENTS.md', line)).toEqual([])
    expect(redactSecrets(line)).toBe(line)
  })
})
