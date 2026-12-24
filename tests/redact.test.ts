import { describe, expect, test } from 'bun:test'
import { isSensitiveFilePath, isSensitivePath, REDACTED, redactSecrets } from '@/security/redact'

const gh = (prefix: string): string => `${prefix}_${'A1b2C3d4E5'.repeat(4)}`

describe('redactSecrets', () => {
  test('redacts every GitHub token family', () => {
    for (const prefix of ['ghp', 'gho', 'ghu', 'ghs', 'ghr']) {
      const token = gh(prefix)
      expect(redactSecrets(`token ${token} end`)).toBe(`token ${REDACTED} end`)
    }
    const pat = `github_pat_${'11ABCDEFG0'.repeat(4)}_${'x'.repeat(30)}`
    expect(redactSecrets(`use ${pat}.`)).toBe(`use ${REDACTED}.`)
  })

  test('redacts AWS access keys and secret access keys', () => {
    expect(redactSecrets('key AKIAIOSFODNN7EXAMPLE here')).toBe(`key ${REDACTED} here`)
    expect(redactSecrets('ASIAIOSFODNN7EXAMPLE')).toBe(REDACTED)
    const secretLine = `aws_secret_access_key = "${'wJalrXUtnFEMI/K7MDENG/bPxRfiCYEXAMPLEKEY'}"`
    expect(redactSecrets(secretLine)).toBe(REDACTED)
  })

  test('redacts OpenAI / Anthropic / Google / Slack keys', () => {
    expect(redactSecrets(`sk-${'a'.repeat(32)}`)).toBe(REDACTED)
    expect(redactSecrets(`sk-proj-${'b'.repeat(40)}`)).toBe(REDACTED)
    expect(redactSecrets(`sk-ant-api03-${'c'.repeat(40)}`)).toBe(REDACTED)
    expect(redactSecrets(`AIza${'D'.repeat(35)}`)).toBe(REDACTED)
    expect(redactSecrets('xoxb-1234567890-abcdefghij')).toBe(REDACTED)
  })

  test('redacts PEM private key blocks (multi-line) but keeps surrounding text', () => {
    const pem = [
      '-----BEGIN RSA PRIVATE KEY-----',
      'MIIEowIBAAKCAQEA1234567890abcdef',
      'ghijklmnop==',
      '-----END RSA PRIVATE KEY-----'
    ].join('\n')
    expect(redactSecrets(`before\n${pem}\nafter`)).toBe(`before\n${REDACTED}\nafter`)
    expect(redactSecrets('-----BEGIN PRIVATE KEY-----\nabc')).toBe(REDACTED)
    expect(redactSecrets('-----BEGIN OPENSSH PRIVATE KEY-----\nxyz\n-----END OPENSSH PRIVATE KEY-----')).toBe(REDACTED)
  })

  test('redacts Authorization headers and bare bearer/basic credentials', () => {
    expect(redactSecrets('Authorization: Bearer abc.def.ghi')).toBe(REDACTED)
    expect(redactSecrets('authorization: Basic dXNlcjpwYXNz')).toBe(REDACTED)
    expect(redactSecrets('Proxy-Authorization: Bearer tok_123')).toBe(REDACTED)
    expect(redactSecrets('curl -H "x: Bearer abcdefghijklmnopqrstuv"')).toContain(REDACTED)
    expect(redactSecrets('Basic QWxhZGRpbjpvcGVuIHNlc2FtZQ==')).toBe(REDACTED)
  })

  test('redacts credentials embedded in URLs but keeps host', () => {
    expect(redactSecrets('git clone https://user:hunter2pw@github.com/o/r.git')).toBe(
      `git clone https://${REDACTED}@github.com/o/r.git`
    )
  })

  test('redacts generic password/token/secret/api_key assignments', () => {
    expect(redactSecrets('PASSWORD=supersecret123')).toBe(`PASSWORD=${REDACTED}`)
    expect(redactSecrets('api_key: "abcd1234efgh5678"')).toBe(`api_key: "${REDACTED}"`)
    expect(redactSecrets('"client_secret": "zzzzzzzzzzzz"')).toContain(REDACTED)
    expect(redactSecrets('DATABASE_URL=postgres://u:p@h/db')).toContain(REDACTED)
    expect(redactSecrets('token = abcdefghijkl')).toBe(`token = ${REDACTED}`)
  })

  test('leaves ordinary prose and short values untouched', () => {
    const text = 'Add a token bucket rate limiter. Set password=short to test. See sk-short and AKIA123.'
    expect(redactSecrets(text)).toBe(text)
    expect(redactSecrets('')).toBe('')
  })

  test('is idempotent and handles multiple secrets in one string', () => {
    const input = `a ${gh('ghp')} b AKIAIOSFODNN7EXAMPLE c`
    const once = redactSecrets(input)
    expect(once).toBe(`a ${REDACTED} b ${REDACTED} c`)
    expect(redactSecrets(once)).toBe(once)
  })

  test('does not redact lookalikes embedded in longer identifiers', () => {
    expect(redactSecrets('myghp_notatoken')).toBe('myghp_notatoken')
    expect(redactSecrets('task-aaaaaaaaaaaaaaaaaaaaaaaa')).toBe('task-aaaaaaaaaaaaaaaaaaaaaaaa')
  })
})

describe('isSensitivePath', () => {
  test.each([
    '.env',
    '.env.local',
    'config/.env.production',
    'prod.env',
    'certs/server.pem',
    'tls/private.key',
    'store.p12',
    'store.pfx',
    'release.jks',
    'my.keystore',
    'putty.ppk',
    'home/.ssh/id_rsa',
    'id_rsa.pub',
    'id_ed25519',
    'id_ecdsa',
    '.npmrc',
    'pkg/.pypirc',
    '.netrc',
    '.htpasswd',
    'ops/kubeconfig',
    'ops/my-kubeconfig.yaml',
    'src/Secrets.ts',
    'config/secret.yaml',
    'aws/Credentials',
    'gcp/service-account.json',
    'WIN\\dir\\.env'
  ])('flags %s', (path) => {
    expect(isSensitivePath(path)).toBe(true)
  })

  test.each([
    'src/index.ts',
    'README.md',
    'docs/environment.md',
    'src/environment.ts',
    'package.json',
    'src/keyboard.ts',
    'monkey.ts',
    'assets/icon.svg'
  ])('does not flag %s', (path) => {
    expect(isSensitivePath(path)).toBe(false)
  })

  test('isSensitiveFilePath is an alias', () => {
    expect(isSensitiveFilePath('.env')).toBe(true)
  })
})
