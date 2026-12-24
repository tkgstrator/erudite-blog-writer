import { orElse, orNull } from '@tests/support'
import { MANAGED_BRANCH_REGEX } from '@/article/assembler'
import { HeadMismatchError, InvariantViolationError } from '@/errors'
import type { CreateCommitInput, GitHubClient } from '@/github/client-types'
import { BranchAlreadyExistsError, GitHubNotFoundError, PullRequestAlreadyExistsError } from '@/github/github-errors'
import type { GitHubCommit, GitHubIssueComment, GitHubPrDetails, GitHubPrFile, GitHubUserRef } from '@/types'

/** Stateful in-memory GitHub (blog repo + read-only source PRs) for pipeline/reconcile tests. */

export const BLOG = { owner: 'tkgstrator', repo: 'erudite-blog-contents', id: 999, base: 'master' } as const
export const BOT = 'blogwriter[bot]'
export const SOURCE = { owner: 'owner', repo: 'my-repo', id: 101 } as const
const SOURCE_ID: number = SOURCE.id

interface FakeCommit {
  readonly sha: string
  readonly parents: readonly string[]
  readonly message: string
  readonly files: ReadonlyMap<string, string>
}

export interface FakePr {
  number: number
  title: string
  head: string
  headSha: string
  baseSha: string
  headRepoId: number | null
  baseRepoId: number
  baseRef: string
  state: 'open' | 'closed'
  draft: boolean
  merged: boolean
  user: string
}

const user = (login: string, id = 1): GitHubUserRef => ({ id, login, type: login.endsWith('[bot]') ? 'Bot' : 'User' })

export class FakeGitHub {
  readonly commits = new Map<string, FakeCommit>()
  readonly branches = new Map<string, string>()
  readonly prs: FakePr[] = []
  readonly comments = new Map<number, GitHubIssueComment[]>()
  readonly writes: string[] = []
  readonly hooks: { beforeCommit?: (input: CreateCommitInput) => void; afterCommit?: () => void } = {}
  /** Live source-repository facts (mutable to simulate renames/transfers, visibility flips, force-merges). */
  readonly source = {
    id: SOURCE_ID,
    private: false,
    mergeCommitSha: (n: number): string | null => n.toString(16).padStart(40, '0')
  }
  readonly repoReads: Array<{ readonly fullName: string; readonly bypassCache: boolean }> = []
  /** Blog PR numbers whose file listing is reported as truncated (GitHub's 3000-file cap). */
  readonly truncatedPrFiles = new Set<number>()
  private seq = 0

  constructor(initialFiles: Readonly<Record<string, string>> = { 'blog/2026/11/old.md': 'old' }) {
    const root = this.addCommit([], 'init', new Map(Object.entries(initialFiles)))
    this.branches.set(BLOG.base, root)
  }

  private nextId = (): number => ++this.seq

  addCommit(parents: readonly string[], message: string, files: ReadonlyMap<string, string>): string {
    const sha = (0xc0ffee000 + this.nextId()).toString(16).padStart(40, '0')
    this.commits.set(sha, { sha, parents, message, files })
    return sha
  }

  head = (branch: string): string => {
    const oid = this.branches.get(branch)
    if (oid === undefined) throw new Error(`no branch ${branch}`)
    return oid
  }

  fileAt = (oid: string, path: string): string | undefined => this.commits.get(oid)?.files.get(path)

  /** Simulates a human commit on a branch (`edit` maps old -> new content). */
  humanCommit(branch: string, path: string, edit: (old: string) => string): string {
    const parent = this.commits.get(this.head(branch))
    if (parent === undefined) throw new Error('missing commit')
    const files = new Map(parent.files)
    files.set(path, edit(orElse(files.get(path), '')))
    const sha = this.addCommit([parent.sha], 'docs: human edit', files)
    this.branches.set(branch, sha)
    return sha
  }

  /** Merges a PR into the base branch (keeping or deleting the head branch). */
  mergePr(prNumber: number, deleteBranch = false): void {
    const pr = this.pr(prNumber)
    pr.headSha = this.head(pr.head)
    const master = this.commits.get(this.head(BLOG.base))
    const headCommit = this.commits.get(pr.headSha)
    if (master === undefined || headCommit === undefined) throw new Error('missing commit')
    const files = new Map([...master.files, ...headCommit.files])
    this.branches.set(BLOG.base, this.addCommit([master.sha, pr.headSha], `Merge #${prNumber}`, files))
    Object.assign(pr, { state: 'closed', merged: true })
    if (deleteBranch) this.branches.delete(pr.head)
  }

  pr = (n: number): FakePr => {
    const pr = this.prs.find((candidate) => candidate.number === n)
    if (pr === undefined) throw new GitHubNotFoundError(`PR #${n}`)
    return pr
  }

  ancestors(oid: string): Set<string> {
    const seen = new Set<string>()
    const walk = (sha: string): void => {
      if (seen.has(sha)) return
      seen.add(sha)
      for (const parent of orElse<readonly string[]>(this.commits.get(sha)?.parents, [])) walk(parent)
    }
    walk(oid)
    return seen
  }

  /** Commits reachable from `head` but not from `base`, oldest first. */
  range(base: string, head: string): GitHubCommit[] {
    const exclude = this.ancestors(base)
    return [...this.ancestors(head)]
      .filter((sha) => !exclude.has(sha))
      .map((sha) => this.commits.get(sha))
      .flatMap((c) =>
        c === undefined ? [] : [{ sha: c.sha, message: c.message, authorName: null, authorLogin: null }]
      )
      .sort((a, b) => a.sha.localeCompare(b.sha))
  }

  liveHead = (pr: FakePr): string => (pr.state === 'open' ? orElse(this.branches.get(pr.head), pr.headSha) : pr.headSha)

  details(pr: FakePr): GitHubPrDetails {
    const repo = { id: pr.baseRepoId, fullName: `${BLOG.owner}/${BLOG.repo}` }
    return {
      number: pr.number,
      title: pr.title,
      body: 'body',
      htmlUrl: `https://github.com/${BLOG.owner}/${BLOG.repo}/pull/${pr.number}`,
      state: pr.state,
      draft: pr.draft,
      mergedAt: pr.merged ? '2026-12-20T00:00:00Z' : null,
      user: user(pr.user),
      head: {
        ref: pr.head,
        sha: this.liveHead(pr),
        repo: pr.headRepoId === null ? null : { id: pr.headRepoId, fullName: 'x/y' }
      },
      headRepoId: pr.headRepoId,
      base: { ref: pr.baseRef, sha: this.head(BLOG.base), repo },
      merged: pr.merged,
      mergeCommitSha: null,
      labels: [],
      commits: 0,
      additions: 0,
      deletions: 0,
      changedFiles: 0
    }
  }

  private prFiles(pr: FakePr): GitHubPrFile[] {
    const head = this.commits.get(this.liveHead(pr))
    const base = this.commits.get(pr.baseSha)
    if (head === undefined || base === undefined) return []
    const paths = new Set([...head.files.keys(), ...base.files.keys()])
    return [...paths].flatMap((filename): GitHubPrFile[] => {
      const [before, after] = [base.files.get(filename), head.files.get(filename)]
      if (before === after) return []
      const status = after === undefined ? 'removed' : before === undefined ? 'added' : 'modified'
      return [{ filename, status, additions: 1, deletions: 0, changes: 1 }]
    })
  }

  addPr(fields: Partial<FakePr> & { head: string }): FakePr {
    const pr: FakePr = {
      number: 100 + this.nextId(),
      title: 'draft',
      headSha: orElse(this.branches.get(fields.head), this.head(BLOG.base)),
      baseSha: this.head(BLOG.base),
      headRepoId: BLOG.id,
      baseRepoId: BLOG.id,
      baseRef: BLOG.base,
      state: 'open',
      draft: true,
      merged: false,
      user: BOT,
      ...fields
    }
    this.prs.push(pr)
    return pr
  }

  addComment(prNumber: number, body: string, login = BOT): GitHubIssueComment {
    const comment = { id: 5000 + this.nextId(), body, user: user(login), htmlUrl: '', createdAt: '', updatedAt: '' }
    this.comments.set(prNumber, [...orElse<readonly GitHubIssueComment[]>(this.comments.get(prNumber), []), comment])
    return comment
  }

  private isBlog = (owner: string, repo: string): boolean => owner === BLOG.owner && repo === BLOG.repo

  client(): GitHubClient {
    const guard = (branch: string): void => {
      if (branch === BLOG.base || !MANAGED_BRANCH_REGEX.test(branch)) {
        throw new InvariantViolationError(`fake guard: refusing write to ${branch}`)
      }
    }
    const sourcePr = (n: number): GitHubPrDetails => {
      const repo = { id: SOURCE.id, fullName: `${SOURCE.owner}/${SOURCE.repo}` }
      return {
        number: n,
        title: `Add feature ${n}`,
        body: `Implements feature ${n}.`,
        htmlUrl: `https://github.com/${SOURCE.owner}/${SOURCE.repo}/pull/${n}`,
        state: 'closed',
        draft: false,
        mergedAt: '2026-12-10T00:00:00Z',
        user: user('dev'),
        head: { ref: `feature-${n}`, sha: 'e'.repeat(40), repo },
        headRepoId: repo.id,
        base: { ref: 'main', sha: 'a'.repeat(40), repo },
        merged: true,
        mergeCommitSha: this.source.mergeCommitSha(n),
        labels: [],
        commits: 1,
        additions: 1,
        deletions: 0,
        changedFiles: 1
      }
    }
    return {
      getRepository: async (owner, repo, _scope, options) => {
        if (this.isBlog(owner, repo)) {
          return { id: BLOG.id, fullName: `${BLOG.owner}/${BLOG.repo}`, defaultBranch: BLOG.base, private: false }
        }
        this.repoReads.push({ fullName: `${owner}/${repo}`, bypassCache: options?.bypassCache === true })
        return { id: this.source.id, fullName: `${owner}/${repo}`, defaultBranch: 'main', private: this.source.private }
      },
      getRepoId: async () => BLOG.id,
      getActorIdentity: async () => ({ kind: 'app', appId: 1, botLogin: BOT }),
      getPullRequest: async (owner, repo, n) => (this.isBlog(owner, repo) ? this.details(this.pr(n)) : sourcePr(n)),
      listPullRequestCommits: async (owner, repo, n) => {
        if (!this.isBlog(owner, repo))
          return [{ sha: 'f'.repeat(40), message: `feat: ${n}`, authorName: null, authorLogin: null }]
        const pr = this.pr(n)
        return this.range(pr.baseSha, this.liveHead(pr))
      },
      listPullRequestFiles: async (owner, repo, n) => {
        if (!this.isBlog(owner, repo)) {
          return {
            files: [{ filename: 'src/a.ts', status: 'modified', additions: 1, deletions: 0, changes: 1, patch: '+x' }],
            truncated: false
          }
        }
        return { files: this.prFiles(this.pr(n)), truncated: this.truncatedPrFiles.has(n) }
      },
      getBranchHeadOid: async (_o, _r, branch) => orNull(this.branches.get(branch)),
      requireBranchHeadOid: async (_o, _r, branch) => this.head(branch),
      createBranch: async (_o, _r, branch, baseOid) => {
        guard(branch)
        if (this.branches.has(branch)) throw new BranchAlreadyExistsError('Reference already exists')
        this.writes.push(`branch:${branch}`)
        this.branches.set(branch, baseOid)
      },
      compareCommits: async (_o, _r, base, head) => {
        const headAncestors = this.ancestors(head)
        const baseAncestors = this.ancestors(base)
        const status =
          base === head
            ? 'identical'
            : headAncestors.has(base)
              ? 'ahead'
              : baseAncestors.has(head)
                ? 'behind'
                : 'diverged'
        const commits = this.range(base, head)
        const mergeBase = orNull(
          [...headAncestors]
            .filter((sha) => baseAncestors.has(sha))
            .sort()
            .at(-1)
        )
        return { status, totalCommits: commits.length, commits, mergeBaseOid: mergeBase }
      },
      listCommitsFromOid: async (_o, _r, head, stop) => {
        const commits = this.range(stop, head).reverse()
        return { commits, reachedStopOid: this.ancestors(head).has(stop) }
      },
      getFileContentAtOid: async (_o, _r, path, oid) => {
        const content = this.fileAt(oid, path)
        return content === undefined ? null : { content, sha: `blob-${path}`, size: content.length }
      },
      listDirectoryFiles: async (_o, _r, dir, oid) =>
        [...orElse<Iterable<string>>(this.commits.get(oid)?.files.keys(), [])]
          .filter((path) => path.startsWith(`${dir}/`) && !path.slice(dir.length + 1).includes('/'))
          .map((path) => ({ name: path.slice(dir.length + 1), path, type: 'file' })),
      createCommitOnBranch: async (input) => {
        guard(input.branch)
        this.hooks.beforeCommit?.(input)
        const head = this.head(input.branch)
        if (head !== input.expectedHeadOid) throw new HeadMismatchError(`expected ${input.expectedHeadOid}`)
        const files = new Map(this.commits.get(head)?.files)
        files.set(input.filePath, input.contentUtf8)
        const oid = this.addCommit([head], input.headline, files)
        this.branches.set(input.branch, oid)
        this.writes.push(`commit:${input.branch}:${input.headline}`)
        this.hooks.afterCommit?.()
        return { oid, url: `https://github.com/commit/${oid}` }
      },
      listPullRequests: async (_o, _r, params) =>
        this.prs
          .filter((pr) => params.state === 'all' || pr.state === params.state)
          .filter((pr) => params.base === undefined || pr.baseRef === params.base)
          .filter((pr) => params.head === undefined || `${BLOG.owner}:${pr.head}` === params.head)
          .map((pr) => this.details(pr)),
      createDraftPullRequest: async (_o, _r, input) => {
        guard(input.head)
        if (this.prs.some((pr) => pr.head === input.head && pr.state === 'open')) {
          throw new PullRequestAlreadyExistsError('A pull request already exists')
        }
        const pr = this.addPr({ head: input.head, title: input.title, baseSha: this.head(BLOG.base) })
        this.writes.push(`pr:#${pr.number}`)
        return this.details(pr)
      },
      listIssueComments: async (_o, _r, n) => orElse<GitHubIssueComment[]>(this.comments.get(n), []),
      createIssueComment: async (_o, _r, n, body) => {
        this.writes.push(`comment:create:#${n}`)
        return this.addComment(n, body)
      },
      updateIssueComment: async (_o, _r, id, body) => {
        const all = [...this.comments.values()].flat()
        const comment = all.find((c) => c.id === id)
        if (comment === undefined) throw new GitHubNotFoundError(`comment ${id}`)
        Object.assign(comment, { body })
        this.writes.push(`comment:update:${id}`)
        return comment
      }
    }
  }
}
