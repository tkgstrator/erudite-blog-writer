import { isSensitivePath, redactSecrets } from '@/security/redact'
import type {
  GitHubCommit,
  GitHubFileStatus,
  GitHubPrDetails,
  GitHubPrFile,
  PromptPatch,
  PrPromptContext
} from '@/types'

export interface DiffBudgets {
  readonly maxPrBodyChars: number
  readonly maxCommitsChars: number
  readonly maxFileDiffChars: number
  readonly maxTotalDiffChars: number
  readonly maxManifestEntries: number
}

export const DEFAULT_DIFF_BUDGETS: DiffBudgets = {
  maxPrBodyChars: 6000,
  maxCommitsChars: 4000,
  maxFileDiffChars: 4000,
  maxTotalDiffChars: 24_000,
  maxManifestEntries: 100
}

/** Unredacted data fetched from GitHub for one merged source PR. */
export interface RawPrData {
  readonly sourceRepoFullName: string
  readonly pr: GitHubPrDetails
  readonly commits: readonly GitHubCommit[]
  readonly files: readonly GitHubPrFile[]
}

export const TRUNCATION_MARKER = '\n… [truncated]'

const LOCKFILES: ReadonlySet<string> = new Set([
  'bun.lock',
  'bun.lockb',
  'package-lock.json',
  'npm-shrinkwrap.json',
  'yarn.lock',
  'pnpm-lock.yaml',
  'cargo.lock',
  'go.sum',
  'uv.lock',
  'poetry.lock',
  'pipfile.lock',
  'gemfile.lock',
  'composer.lock',
  'podfile.lock',
  'package.resolved',
  'flake.lock',
  'mix.lock',
  'pubspec.lock',
  'gradle.lockfile'
])

const BINARY_EXTENSIONS: ReadonlySet<string> = new Set([
  'png',
  'jpg',
  'jpeg',
  'gif',
  'webp',
  'ico',
  'icns',
  'bmp',
  'tiff',
  'pdf',
  'zip',
  'gz',
  'tgz',
  'bz2',
  'xz',
  '7z',
  'rar',
  'jar',
  'war',
  'woff',
  'woff2',
  'ttf',
  'otf',
  'eot',
  'mp3',
  'mp4',
  'mov',
  'avi',
  'wav',
  'ogg',
  'webm',
  'wasm',
  'so',
  'dylib',
  'dll',
  'exe',
  'bin',
  'class',
  'o',
  'a',
  'sqlite',
  'db',
  'psd',
  'ai'
]) // prettier-ignore

const GENERATED_PATH_PATTERNS: readonly RegExp[] = [
  /(?:^|\/)(?:dist|build|out|node_modules|vendor|coverage|target|\.next|\.nuxt|\.svelte-kit|\.turbo|__generated__|generated)\//,
  /\.min\.(?:js|css|mjs)$/,
  /\.(?:map|snap)$/,
  /(?:^|\/)__snapshots__\//,
  /\.(?:generated|gen)\.[a-z]+$/,
  /\.pb\.go$|_pb2(?:_grpc)?\.py$|\.g\.dart$|\.freezed\.dart$/
]

const MANIFEST_BASENAMES: ReadonlySet<string> = new Set([
  'package.json',
  'cargo.toml',
  'pyproject.toml',
  'go.mod',
  'package.swift',
  'gemfile',
  'composer.json',
  'requirements.txt',
  'dockerfile',
  'compose.yaml',
  'docker-compose.yml'
])

const TEST_PATTERN = /(?:^|\/)(?:tests?|__tests__|spec|specs)\/|\.(?:test|spec)\.[a-z]+$|_test\.(?:go|py)$/i
const SOURCE_PATTERN = /^(?:docs|src|app|lib|sources|packages)\//i

const basenameOf = (path: string): string => path.slice(path.lastIndexOf('/') + 1).toLowerCase()

const extensionOf = (path: string): string => {
  const name = basenameOf(path)
  const dot = name.lastIndexOf('.')
  return dot >= 0 ? name.slice(dot + 1) : ''
}

/** Lockfiles, minified/generated/build output, snapshots and binary assets. */
export function isNoisyPath(path: string): boolean {
  const lower = path.replace(/\\/g, '/').toLowerCase()
  return (
    LOCKFILES.has(basenameOf(lower)) ||
    BINARY_EXTENSIONS.has(extensionOf(lower)) ||
    GENERATED_PATH_PATTERNS.some((pattern) => pattern.test(lower))
  )
}

/** 0 = docs/source/manifests, 1 = tests, 2 = everything else. */
export function pathTier(path: string): 0 | 1 | 2 {
  const lower = path.replace(/\\/g, '/').toLowerCase()
  if (TEST_PATTERN.test(lower)) return 1
  const name = basenameOf(lower)
  if (name.startsWith('readme') || SOURCE_PATTERN.test(lower) || MANIFEST_BASENAMES.has(name)) return 0
  return 2
}

const statusPenalty = (status: GitHubFileStatus): number => (status === 'removed' ? 1 : 0)

const compareFiles = (a: GitHubPrFile, b: GitHubPrFile): number =>
  pathTier(a.filename) - pathTier(b.filename) ||
  statusPenalty(a.status) - statusPenalty(b.status) ||
  b.changes - a.changes ||
  (a.filename < b.filename ? -1 : a.filename > b.filename ? 1 : 0)

const truncateText = (text: string, limit: number): { readonly text: string; readonly truncated: boolean } => {
  if (text.length <= limit) return { text, truncated: false }
  const keep = Math.max(0, limit - TRUNCATION_MARKER.length)
  return { text: `${text.slice(0, keep)}${TRUNCATION_MARKER}`, truncated: true }
}

const manifestLine = (file: GitHubPrFile, sensitive: boolean): string => {
  const path = redactSecrets(file.filename)
  return sensitive
    ? `[${file.status}] ${path} (sensitive file omitted)`
    : `[${file.status}] ${path} (+${file.additions}/-${file.deletions})`
}

interface PatchAccumulator {
  readonly patches: readonly PromptPatch[]
  readonly used: number
  readonly truncated: boolean
}

const selectPatches = (candidates: readonly GitHubPrFile[], budgets: DiffBudgets): PatchAccumulator =>
  candidates.reduce<PatchAccumulator>(
    (acc, file) => {
      const remaining = budgets.maxTotalDiffChars - acc.used
      const patch = file.patch
      if (patch === undefined || remaining <= TRUNCATION_MARKER.length) return acc
      const { text, truncated } = truncateText(redactSecrets(patch), Math.min(budgets.maxFileDiffChars, remaining))
      return {
        patches: [...acc.patches, { path: redactSecrets(file.filename), status: file.status, patch: text, truncated }],
        used: acc.used + text.length,
        truncated: acc.truncated || truncated
      }
    },
    { patches: [], used: 0, truncated: false }
  )

const selectCommitMessages = (commits: readonly GitHubCommit[], maxChars: number): readonly string[] =>
  commits.reduce<{ readonly messages: readonly string[]; readonly used: number }>(
    (acc, commit) => {
      const message = redactSecrets(commit.message).trim()
      const remaining = maxChars - acc.used
      if (message.length === 0 || remaining <= 0) return acc
      const { text } = truncateText(message, remaining)
      return { messages: [...acc.messages, text], used: acc.used + text.length }
    },
    { messages: [], used: 0 }
  ).messages

/**
 * Filters sensitive/noisy files, priority-sorts the rest, enforces character budgets and runs
 * `redactSecrets` over every string handed to the LLM.
 */
const isSensitiveFile = (file: GitHubPrFile): boolean =>
  isSensitivePath(file.filename) || (file.previousFilename !== undefined && isSensitivePath(file.previousFilename))

export function buildPrPromptContext(input: RawPrData, budgets: DiffBudgets = DEFAULT_DIFF_BUDGETS): PrPromptContext {
  const { pr, files } = input
  const sensitive = files.filter(isSensitiveFile)
  const reviewable = files.filter((file) => !isSensitiveFile(file))
  const candidates = reviewable
    .filter((file) => !isNoisyPath(file.filename) && file.patch !== undefined && file.patch.length > 0)
    .toSorted(compareFiles)
  const selected = selectPatches(candidates, budgets)
  const ordered = [...reviewable.toSorted(compareFiles), ...sensitive]
  const shown = ordered.slice(0, budgets.maxManifestEntries)
  const hiddenCount = ordered.length - shown.length
  const manifest = shown.map((file) => manifestLine(file, isSensitiveFile(file)))
  const fileManifest = hiddenCount > 0 ? [...manifest, `… and ${hiddenCount} more files`] : manifest
  const body = truncateText(redactSecrets(pr.body === null ? '' : pr.body), budgets.maxPrBodyChars)
  return {
    sourceRepoFullName: input.sourceRepoFullName,
    prNumber: pr.number,
    prTitle: redactSecrets(pr.title),
    prBody: body.text,
    prUrl: pr.htmlUrl,
    authorLogin: pr.user === null ? null : pr.user.login,
    baseBranch: pr.base.ref,
    mergedAtIso: pr.mergedAt === null ? '' : pr.mergedAt,
    labels: pr.labels.map((label) => redactSecrets(label)),
    commitMessages: selectCommitMessages(input.commits, budgets.maxCommitsChars),
    fileManifest,
    patches: selected.patches,
    stats: {
      totalFiles: files.length,
      includedPatches: selected.patches.length,
      omittedFiles: files.length - selected.patches.length,
      omittedSensitiveFiles: sensitive.length,
      truncated: selected.truncated || hiddenCount > 0 || body.truncated
    }
  }
}
