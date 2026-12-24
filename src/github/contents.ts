import { DraftFileTooLargeError, NonRetryableError } from '@/errors'
import { encodePathSegments, parseWith } from '@/github/http'
import { type ContentEntry, ContentResponseSchema } from '@/github/schemas'
import type { GitHubTransport } from '@/github/transport'
import { assertOid } from '@/github/write-guard'
import type { GitHubScope } from '@/types'

/** Hard upper bound for any draft read from GitHub (the Contents API only inlines files up to 1 MB). */
export const MAX_CONTENT_BYTES = 1_000_000
/** Default draft read limit (512 KiB) when the caller passes none. */
export const DEFAULT_MAX_CONTENT_BYTES = 512 * 1024

export interface FileContent {
  readonly content: string
  readonly sha: string
  readonly size: number
}

export interface DirectoryEntry {
  readonly name: string
  readonly path: string
  readonly type: string
}

/** The path exists but is a directory, symlink or submodule (never treated as a draft). */
export class DraftNotAFileError extends NonRetryableError {
  constructor(message: string) {
    super('DRAFT_NOT_A_FILE', message)
  }
}

interface RepoLocation {
  readonly owner: string
  readonly repo: string
  readonly scope: GitHubScope
}

const contentsPath = (owner: string, repo: string, path: string): string =>
  `repos/${encodePathSegments(owner, repo)}/contents/${encodePathSegments(path)}`

/** Strict UTF-8 decode of GitHub's line-wrapped base64 (`\n` stripped first; invalid UTF-8 rejected). */
export function decodeBase64Utf8(content: string): string {
  const bytes = Buffer.from(content.replace(/\s+/g, ''), 'base64')
  try {
    return new TextDecoder('utf-8', { fatal: true }).decode(bytes)
  } catch (error) {
    throw new NonRetryableError('DRAFT_NOT_UTF8', 'Draft file is not valid UTF-8', { cause: error })
  }
}

/** UTF-8 -> base64 (never `btoa`, which corrupts non-Latin-1 text such as Japanese or emoji). */
export const encodeUtf8Base64 = (content: string): string => Buffer.from(content, 'utf8').toString('base64')

const decodeEntry = (entry: ContentEntry, path: string, maxBytes: number): FileContent => {
  if (entry.type !== 'file') throw new DraftNotAFileError(`${path} is a ${entry.type}, not a regular file`)
  const limit = Math.min(maxBytes, MAX_CONTENT_BYTES)
  if (entry.size > limit) {
    throw new DraftFileTooLargeError(`${path} is ${entry.size} bytes (limit ${limit})`)
  }
  if (entry.encoding !== 'base64' || entry.content === undefined || entry.content === null) {
    throw new DraftFileTooLargeError(`${path} content is not inlined by GitHub (encoding=${String(entry.encoding)})`)
  }
  const content = decodeBase64Utf8(entry.content)
  const byteLength = Buffer.byteLength(content, 'utf8')
  if (byteLength > limit) throw new DraftFileTooLargeError(`${path} decodes to ${byteLength} bytes (limit ${limit})`)
  return { content, sha: entry.sha, size: entry.size }
}

/**
 * Reads one regular file at an immutable commit OID. Returns `null` on 404 (the OID was pinned from a live ref,
 * so 404 means "file absent"). Rejects directories, symlinks/submodules and oversized/non-inlined content.
 */
export async function getFileContentAtOid(
  transport: GitHubTransport,
  location: RepoLocation,
  path: string,
  oid: string,
  maxBytes: number = DEFAULT_MAX_CONTENT_BYTES
): Promise<FileContent | null> {
  assertOid(oid, 'ref')
  const response = await transport.request({
    method: 'GET',
    path: contentsPath(location.owner, location.repo, path),
    query: { ref: oid },
    owner: location.owner,
    repo: location.repo,
    scope: location.scope,
    expectedStatuses: [404]
  })
  if (response.status === 404) return null
  const parsed = parseWith(ContentResponseSchema, response.data, 'GET /contents (file)')
  if (Array.isArray(parsed)) throw new DraftNotAFileError(`${path} is a directory, not a regular file`)
  return decodeEntry(parsed, path, maxBytes)
}

/**
 * Lists a directory at an immutable commit OID in ONE request (slug collision probing). A 404 at a confirmed
 * OID means the directory does not exist yet and yields `[]`.
 */
export async function listDirectoryFiles(
  transport: GitHubTransport,
  location: RepoLocation,
  dirPath: string,
  oid: string
): Promise<readonly DirectoryEntry[]> {
  assertOid(oid, 'ref')
  const response = await transport.request({
    method: 'GET',
    path: contentsPath(location.owner, location.repo, dirPath),
    query: { ref: oid },
    owner: location.owner,
    repo: location.repo,
    scope: location.scope,
    expectedStatuses: [404]
  })
  if (response.status === 404) return []
  const parsed = parseWith(ContentResponseSchema, response.data, 'GET /contents (directory)')
  if (!Array.isArray(parsed)) throw new DraftNotAFileError(`${dirPath} is a ${parsed.type}, not a directory`)
  return parsed.map((entry) => ({ name: entry.name, path: entry.path, type: entry.type }))
}
