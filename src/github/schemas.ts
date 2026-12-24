import { z } from 'zod'
import type { GitHubCommitDetail, GitHubOwnerRepoItem, GitHubRepoCommitItem } from '@/github/client-types'
import type {
  GitHubCommit,
  GitHubIssueComment,
  GitHubPrDetails,
  GitHubPrFile,
  GitHubPullRequestSummary,
  GitHubUserRef
} from '@/types'

/** Untrusted GitHub REST payload schemas mapped onto the domain types in `@/types`. */

const UserRaw = z.object({ id: z.number().int(), login: z.string().nonempty(), type: z.string().nonempty() })
const toUser = (raw: z.infer<typeof UserRaw> | null): GitHubUserRef | null =>
  raw === null ? null : { id: raw.id, login: raw.login, type: raw.type }

const RepoRaw = z
  .object({ id: z.number().int(), full_name: z.string().nonempty() })
  .transform((raw) => ({ id: raw.id, fullName: raw.full_name }))

const BranchRaw = z.object({ ref: z.string().nonempty(), sha: z.string().nonempty(), repo: RepoRaw.nullable() })

const PrBaseRaw = z.object({
  number: z.number().int().positive(),
  title: z.string().nonempty(),
  body: z.string().describe('PR description; may be empty').nullable().optional(),
  html_url: z.string().nonempty(),
  state: z.enum(['open', 'closed']),
  draft: z.boolean().default(false),
  merged_at: z.string().nonempty().nullable().optional(),
  user: UserRaw.nullable().optional(),
  head: BranchRaw,
  base: BranchRaw.extend({ repo: RepoRaw })
})

const toSummary = (raw: z.infer<typeof PrBaseRaw>): GitHubPullRequestSummary => ({
  number: raw.number,
  title: raw.title,
  body: raw.body === undefined ? null : raw.body,
  htmlUrl: raw.html_url,
  state: raw.state,
  draft: raw.draft,
  mergedAt: raw.merged_at === undefined ? null : raw.merged_at,
  user: toUser(raw.user === undefined ? null : raw.user),
  head: raw.head,
  headRepoId: raw.head.repo === null ? null : raw.head.repo.id,
  base: raw.base
})

export const PullRequestSummarySchema: z.ZodType<GitHubPullRequestSummary> = PrBaseRaw.transform(toSummary)

export const PullRequestDetailsSchema: z.ZodType<GitHubPrDetails> = PrBaseRaw.extend({
  merged: z.boolean().default(false),
  merge_commit_sha: z.string().nonempty().nullable().optional(),
  labels: z.array(z.object({ name: z.string().nonempty() })).default([]),
  commits: z.number().int().optional(),
  additions: z.number().int().optional(),
  deletions: z.number().int().optional(),
  changed_files: z.number().int().optional()
}).transform((raw) => ({
  ...toSummary(raw),
  merged: raw.merged || (raw.merged_at !== undefined && raw.merged_at !== null),
  mergeCommitSha: raw.merge_commit_sha === undefined ? null : raw.merge_commit_sha,
  labels: raw.labels.map((label) => label.name),
  commits: raw.commits === undefined ? 0 : raw.commits,
  additions: raw.additions === undefined ? 0 : raw.additions,
  deletions: raw.deletions === undefined ? 0 : raw.deletions,
  changedFiles: raw.changed_files === undefined ? 0 : raw.changed_files
}))

export const PrFileSchema: z.ZodType<GitHubPrFile> = z
  .object({
    filename: z.string().nonempty(),
    status: z.enum(['added', 'removed', 'modified', 'renamed', 'copied', 'changed', 'unchanged']),
    additions: z.number().int(),
    deletions: z.number().int(),
    changes: z.number().int(),
    patch: z.string().describe('Unified diff hunk; may be empty').optional(),
    previous_filename: z.string().nonempty().optional()
  })
  .transform((raw) => ({
    filename: raw.filename,
    status: raw.status,
    additions: raw.additions,
    deletions: raw.deletions,
    changes: raw.changes,
    ...(raw.patch === undefined ? {} : { patch: raw.patch }),
    ...(raw.previous_filename === undefined ? {} : { previousFilename: raw.previous_filename })
  }))

export const CommitSchema: z.ZodType<GitHubCommit> = z
  .object({
    sha: z.string().nonempty(),
    commit: z.object({
      message: z.string().describe('Commit message; git allows empty messages'),
      author: z
        .object({ name: z.string().describe('Git author name; may be empty').nullable().optional() })
        .nullable()
        .optional()
    }),
    author: z.object({ login: z.string().nonempty() }).nullable().optional()
  })
  .transform((raw) => ({
    sha: raw.sha,
    message: raw.commit.message,
    authorName:
      raw.commit.author === undefined || raw.commit.author === null || raw.commit.author.name === undefined
        ? null
        : raw.commit.author.name,
    authorLogin: raw.author === undefined || raw.author === null ? null : raw.author.login
  }))

export const IssueCommentSchema: z.ZodType<GitHubIssueComment> = z
  .object({
    id: z.number().int().positive(),
    body: z.string().describe('Comment body; may be empty').nullable().optional(),
    user: UserRaw.nullable().optional(),
    html_url: z.string().nonempty(),
    created_at: z.string().nonempty(),
    updated_at: z.string().nonempty()
  })
  .transform((raw) => ({
    id: raw.id,
    body: raw.body === undefined || raw.body === null ? '' : raw.body,
    user: toUser(raw.user === undefined ? null : raw.user),
    htmlUrl: raw.html_url,
    createdAt: raw.created_at,
    updatedAt: raw.updated_at
  }))

export const RepoInfoSchema = z
  .object({
    id: z.number().int().positive(),
    full_name: z.string().nonempty(),
    default_branch: z.string().nonempty(),
    /** Required (never defaulted): visibility drives the private-repository policy. */
    private: z.boolean()
  })
  .transform((raw) => ({
    id: raw.id,
    fullName: raw.full_name,
    defaultBranch: raw.default_branch,
    private: raw.private
  }))
export type GitHubRepoInfo = z.infer<typeof RepoInfoSchema>

const parsePushedAt = (raw: string | null | undefined): number | null => {
  if (raw === undefined || raw === null) return null
  const ms = Date.parse(raw)
  return Number.isFinite(ms) ? ms : null
}

/** One item of `GET /orgs/{o}/repos`, `GET /users/{u}/repos` or `GET /user/repos`. */
export const OwnerRepoItemSchema: z.ZodType<GitHubOwnerRepoItem> = z
  .object({
    id: z.number().int().positive(),
    full_name: z.string().nonempty(),
    default_branch: z.string().nonempty(),
    /** Required (never defaulted): visibility drives the private-repository policy. */
    private: z.boolean(),
    archived: z.boolean().default(false),
    disabled: z.boolean().default(false),
    fork: z.boolean(),
    pushed_at: z.string().describe('Last push timestamp; null for never-pushed repositories').nullable().optional()
  })
  .transform((raw) => ({
    id: raw.id,
    fullName: raw.full_name,
    defaultBranch: raw.default_branch,
    private: raw.private,
    archived: raw.archived,
    disabled: raw.disabled,
    fork: raw.fork,
    pushedAtMs: parsePushedAt(raw.pushed_at)
  }))

export const GitRefSchema = z.object({
  ref: z.string().nonempty(),
  object: z.object({ sha: z.string().nonempty(), type: z.string().nonempty() })
})

const FullShaRaw = z.string().regex(/^[0-9a-f]{40}$/i)
const MAX_HEADLINE_CHARS = 500
const MAX_BODY_CHARS = 8000
const GitPersonRaw = z
  .object({
    name: z.string().describe('Git person name; may be empty').nullable().optional(),
    date: z.string().nonempty().nullable().optional()
  })
  .nullable()
  .optional()
type GitPerson = z.infer<typeof GitPersonRaw>
const pickName = (person: GitPerson): string | null =>
  person === undefined || person === null || person.name === undefined || person.name === null
    ? null
    : person.name.trim() === ''
      ? null
      : person.name
const pickDate = (person: GitPerson): number | null => {
  if (person === undefined || person === null || person.date === undefined || person.date === null) return null
  const ms = Date.parse(person.date)
  return Number.isFinite(ms) ? ms : null
}

/** First line -> headline (`(no commit message)` when blank); remaining lines -> body (`null` when blank). */
export function splitCommitMessage(message: string): { readonly headline: string; readonly body: string | null } {
  const newline = message.indexOf('\n')
  const first = (newline < 0 ? message : message.slice(0, newline)).trim()
  const rest = newline < 0 ? '' : message.slice(newline + 1).trim()
  return {
    headline: first === '' ? '(no commit message)' : first.slice(0, MAX_HEADLINE_CHARS),
    body: rest === '' ? null : rest.slice(0, MAX_BODY_CHARS)
  }
}

const RepoCommitRaw = z.object({
  sha: FullShaRaw,
  html_url: z.string().nonempty(),
  parents: z.array(z.object({ sha: FullShaRaw })),
  commit: z.object({
    message: z.string().describe('Git commit message; may be empty'),
    author: GitPersonRaw,
    committer: GitPersonRaw
  }),
  author: z.object({ login: z.string().nonempty() }).nullable().optional()
})

interface IssueSink {
  readonly addIssue: (issue: { readonly code: 'custom'; readonly message: string }) => void
}

const toRepoCommitItem = (raw: z.infer<typeof RepoCommitRaw>, ctx: IssueSink): GitHubRepoCommitItem => {
  const committed = pickDate(raw.commit.committer)
  const dateMs = committed !== null ? committed : pickDate(raw.commit.author)
  if (dateMs === null) ctx.addIssue({ code: 'custom', message: 'commit has no parseable committer/author date' })
  const authorName = pickName(raw.commit.author)
  const committerName = pickName(raw.commit.committer)
  const { headline, body } = splitCommitMessage(raw.commit.message)
  const [first] = raw.parents
  return {
    sha: raw.sha.toLowerCase(),
    parentSha: first === undefined ? null : first.sha.toLowerCase(),
    parentShas: raw.parents.map((parent) => parent.sha.toLowerCase()),
    parentCount: raw.parents.length,
    message: raw.commit.message,
    messageHeadline: headline,
    messageBody: body,
    authorName: authorName !== null ? authorName : committerName !== null ? committerName : 'unknown',
    authorLogin: raw.author === undefined || raw.author === null ? null : raw.author.login,
    committedAtMs: dateMs === null ? 0 : dateMs,
    htmlUrl: raw.html_url
  }
}

/** Strict item of `GET /repos/{o}/{r}/commits` (and Compare `commits[]` when GitHub sends the full shape). */
export const RepoCommitItemSchema: z.ZodType<GitHubRepoCommitItem> = RepoCommitRaw.transform(toRepoCommitItem)

/** GitHub caps per-commit and Compare `files[]` at 300 entries; reaching it means the list may be incomplete. */
export const MAX_COMMIT_FILES = 300

export const CommitDetailSchema: z.ZodType<GitHubCommitDetail> = RepoCommitRaw.extend({
  files: z.array(PrFileSchema).default([])
}).transform((raw, ctx) => {
  const files = raw.files
  return { ...toRepoCommitItem(raw, ctx), files, filesTruncated: files.length >= MAX_COMMIT_FILES }
})

export const COMPARE_STATUSES = ['ahead', 'behind', 'diverged', 'identical'] as const

export const CompareSchema = z.object({
  status: z.enum(COMPARE_STATUSES),
  total_commits: z.number().int().nonnegative(),
  /** Rich items when complete; otherwise the legacy minimal shape (backwards compatible). */
  commits: z.array(z.union([RepoCommitItemSchema, CommitSchema])),
  merge_base_commit: z.object({ sha: z.string().nonempty() }).nullable().optional()
})

export const ContentEntrySchema = z.object({
  type: z.string().nonempty(),
  name: z.string().nonempty(),
  path: z.string().nonempty(),
  sha: z.string().nonempty(),
  size: z.number().int().nonnegative(),
  encoding: z.string().describe('Content encoding, e.g. base64 or none').nullable().optional(),
  content: z.string().describe('Encoded file content; empty for empty or oversized files').nullable().optional()
})
export type ContentEntry = z.infer<typeof ContentEntrySchema>

export const ContentResponseSchema = z.union([z.array(ContentEntrySchema), ContentEntrySchema])

const GraphqlErrorSchema = z.object({
  type: z.string().describe('GraphQL error type, e.g. NOT_FOUND').optional(),
  message: z.string().describe('GraphQL error message')
})
export type GraphqlError = z.infer<typeof GraphqlErrorSchema>

export const CreateCommitResponseSchema = z.object({
  data: z
    .object({
      createCommitOnBranch: z
        .object({ commit: z.object({ oid: z.string().nonempty(), url: z.string().nonempty() }).nullable().optional() })
        .nullable()
        .optional()
    })
    .nullable()
    .optional(),
  errors: z.array(GraphqlErrorSchema).default([])
})
