export const REDACTED = '[REDACTED_SECRET]'

const SENSITIVE_EXTENSIONS: ReadonlySet<string> = new Set(['pem', 'key', 'p12', 'pfx', 'jks', 'keystore', 'ppk', 'env'])

const SENSITIVE_BASENAMES: ReadonlySet<string> = new Set(['.npmrc', '.pypirc', '.netrc', '.htpasswd', '.env'])

const SENSITIVE_BASENAME_PREFIXES: readonly string[] = ['.env.', 'id_rsa', 'id_ed25519', 'id_ecdsa', 'id_dsa']

const SENSITIVE_SUBSTRINGS: readonly string[] = ['secret', 'credential', 'service-account', 'kubeconfig']

/**
 * True for paths whose contents must never be sent to the LLM or quoted
 * (`.env*`, key material, package-registry auth files, anything named
 * `*secret*` / `*credential*` / `*service-account*`, ...).
 */
export function isSensitivePath(filePath: string): boolean {
  const normalized = filePath.replace(/\\/g, '/').toLowerCase()
  const basename = normalized.slice(normalized.lastIndexOf('/') + 1)
  const dot = basename.lastIndexOf('.')
  const extension = dot >= 0 ? basename.slice(dot + 1) : ''
  return (
    SENSITIVE_BASENAMES.has(basename) ||
    SENSITIVE_EXTENSIONS.has(extension) ||
    SENSITIVE_BASENAME_PREFIXES.some((prefix) => basename.startsWith(prefix)) ||
    SENSITIVE_SUBSTRINGS.some((needle) => normalized.includes(needle))
  )
}

/** Alias with the more explicit name. */
export const isSensitiveFilePath = isSensitivePath

type Rule = readonly [pattern: RegExp, replace: string | ((substring: string, ...groups: string[]) => string)]

// Order matters: block-level / most specific patterns first.
const RULES: readonly Rule[] = [
  // PEM private key blocks (also an unterminated BEGIN block up to end of input)
  [/-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\s\S]*?(?:-----END [A-Z0-9 ]*PRIVATE KEY-----|$)/g, REDACTED],
  // GitHub tokens
  [/(?<![A-Za-z0-9])github_pat_[A-Za-z0-9_]{20,}/g, REDACTED],
  [/(?<![A-Za-z0-9])gh[pousr]_[A-Za-z0-9_]{20,}/g, REDACTED],
  // AWS
  [/(?<![A-Za-z0-9])(?:AKIA|ASIA)[0-9A-Z]{16}(?![A-Za-z0-9])/g, REDACTED],
  [/aws_secret_access_key\s*[:=]\s*['"]?[A-Za-z0-9/+=]{40}['"]?/gi, REDACTED],
  // OpenAI / Anthropic / Google / Slack
  [/(?<![A-Za-z0-9])sk-(?:proj-|ant-)?[A-Za-z0-9_-]{20,}/g, REDACTED],
  [/(?<![A-Za-z0-9])AIza[0-9A-Za-z_-]{35}/g, REDACTED],
  [/(?<![A-Za-z0-9])xox[baprs]-[A-Za-z0-9-]{10,}/g, REDACTED],
  // Authorization headers / bearer & basic credentials
  [/(?:Proxy-)?Authorization\s*:\s*(?:Bearer|Basic|Token)\s+\S+/gi, REDACTED],
  [/\bBearer\s+[A-Za-z0-9._~+/=-]{16,}/g, REDACTED],
  [/\bBasic\s+[A-Za-z0-9+/=]{16,}/g, REDACTED],
  // user:password@ credentials embedded in URLs (keep scheme + host for context)
  [/(https?:\/\/)[^:\s/@]+:[^@\s/]+@/g, (_m, scheme) => `${scheme}${REDACTED}@`],
  // Generic KEY = value assignments (env files, JSON, YAML, code)
  [
    /((?:password|passwd|secret|token|api[_-]?key|private[_-]?key|access[_-]?key|client[_-]?secret|database[_-]?url)[\w-]*["']?\s*[:=]\s*)(["']?)([^\s"'(),;]{8,})\2/gi,
    (_m, head, quote) => `${head}${quote}${REDACTED}${quote}`
  ]
]

/** Replaces credential-looking substrings with `[REDACTED_SECRET]`. Idempotent. */
export function redactSecrets(input: string): string {
  return RULES.reduce<string>(
    (text, [pattern, replacement]) =>
      typeof replacement === 'string' ? text.replace(pattern, replacement) : text.replace(pattern, replacement),
    input
  )
}
