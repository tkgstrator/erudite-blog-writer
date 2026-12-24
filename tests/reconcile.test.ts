import { describe, expect, test } from 'bun:test'
import { BLOG, BOT, FakeGitHub, SOURCE } from '@tests/fake-github'
import { createPipelineHarness, type PipelineHarness, sha } from '@tests/pipeline-harness'
import { orElse } from '@tests/support'
import { computeOpHash12 } from '@/article/assembler'
import {
  type BotCommentMeta,
  countManagedMarkers,
  findBotStatusComment,
  parseBotComment,
  renderBotComment,
  upsertBotStatusComment
} from '@/github/bot-comment'
import { findOpHashInBranch, type ReconcileContext, reconcileLifecycle, validateBlogRepo } from '@/github/reconcile'
import { collectTakenPaths } from '@/github/reconcile-reserve'
import { createNoopLogger } from '@/logger'

const BRANCH = 'blogwriter/my-repo-20261210-abc123'
const PATH = 'blog/2026/12/my-repo.md'
const ARTICLE = '---\ntitle: T\ndate: 2026-12-10\ndescription: D\n---\n\nbody\n'

const meta = (overrides: Partial<BotCommentMeta> = {}): BotCommentMeta => ({
  version: 1,
  sourceRepoId: SOURCE.id,
  sourceRepo: `${SOURCE.owner}/${SOURCE.repo}`,
  branchName: BRANCH,
  filePath: PATH,
  mergedPrs: [{ number: 1, sha: sha(1), title: 'First' }],
  ...overrides
})

/** Puts a bot-managed draft PR on GitHub that SQLite knows nothing about. */
const seedOrphanDraft = (gh: FakeGitHub, prFields: Parameters<FakeGitHub['addPr']>[0] = { head: BRANCH }) => {
  gh.branches.set(prFields.head, gh.head(BLOG.base))
  gh.humanCommit(prFields.head, PATH, () => ARTICLE)
  const pr = gh.addPr(prFields)
  const branchName = /^blogwriter\//.test(prFields.head) ? prFields.head : BRANCH
  gh.addComment(pr.number, renderBotComment(meta({ branchName })))
  return pr
}

const reconcileCtx = async (h: PipelineHarness, n = 2): Promise<ReconcileContext> => {
  h.enqueue(n)
  const { job, claimToken } = h.claim()
  return {
    client: h.gh.client(),
    store: h.store,
    clock: h.clock,
    logger: createNoopLogger(),
    blog: await validateBlogRepo(h.gh.client(), h.config.blog),
    botLogin: BOT,
    freezeWhenReadyForReview: h.config.blog.freezeWhenReadyForReview,
    maxDraftFileBytes: h.config.blog.maxDraftFileBytes,
    job,
    claimToken,
    opHash12: computeOpHash12(job.sourceRepoId, job.prNumber, job.mergeCommitSha)
  }
}

describe('bot status comment', () => {
  test('round-trips metadata and escapes untrusted titles', () => {
    const body = renderBotComment(meta({ mergedPrs: [{ number: 7, sha: sha(7), title: '[x](javascript:1) <b> -->' }] }))
    expect(body).not.toContain('<b>')
    expect(body).not.toMatch(/-->[\s\S]*<!--/)
    expect(body).toContain('\\[x\\]')
    expect(parseBotComment(body)?.mergedPrs[0]).toMatchObject({ number: 7, title: '[x](javascript:1) <b> -->' })
  })

  test('rejects duplicate markers and comments not authored by the bot', () => {
    const body = renderBotComment(meta())
    expect(countManagedMarkers(body)).toBe(1)
    expect(parseBotComment(`${body}\n${body}`)).toBeNull()
    const human = {
      id: 1,
      body,
      user: { id: 2, login: 'mallory', type: 'User' },
      htmlUrl: '',
      createdAt: '',
      updatedAt: ''
    }
    expect(findBotStatusComment([human], BOT)).toBeNull()
    expect(
      findBotStatusComment([{ ...human, user: { id: 3, login: BOT, type: 'Bot' } }], BOT, SOURCE.id)
    ).not.toBeNull()
    expect(findBotStatusComment([{ ...human, user: { id: 3, login: BOT, type: 'Bot' } }], BOT, 42)).toBeNull()
  })

  test('bounds the checklist while keeping the marker parseable', () => {
    const many = Array.from({ length: 80 }, (_, i) => ({ number: i + 1, sha: sha(i + 1), title: `PR ${i + 1}` }))
    const body = renderBotComment(meta({ mergedPrs: many }))
    expect(body).toContain('and 30 earlier pull requests')
    const checked = body.match(/^- \[x\]/gm)
    expect(checked === null ? 0 : checked.length).toBe(50)
    expect(parseBotComment(body)?.mergedPrs).toHaveLength(80)
  })

  test('upsert creates once, then PATCHes; a deleted comment id falls back to create', async () => {
    const gh = new FakeGitHub()
    const pr = gh.addPr({ head: BRANCH })
    const client = gh.client()
    const created = await upsertBotStatusComment(client, BLOG.owner, BLOG.repo, pr.number, BOT, null, meta())
    const patched = await upsertBotStatusComment(client, BLOG.owner, BLOG.repo, pr.number, BOT, created.id, meta())
    expect(patched.id).toBe(created.id)
    gh.comments.set(pr.number, [])
    const recreated = await upsertBotStatusComment(client, BLOG.owner, BLOG.repo, pr.number, BOT, created.id, meta())
    expect(recreated.id).not.toBe(created.id)
    expect(gh.writes.filter((w) => w.startsWith('comment:create'))).toHaveLength(2)
  })
})

describe('Tier-2 discovery (empty SQLite)', () => {
  test('adopts a genuine bot-managed draft PR', async () => {
    const h = createPipelineHarness()
    const pr = seedOrphanDraft(h.gh)
    const result = await reconcileLifecycle(await reconcileCtx(h))
    expect(result).toMatchObject({ kind: 'update_existing', prNumber: pr.number, filePath: PATH })
    expect(h.store.getActiveLifecycle(SOURCE.id)).toMatchObject({
      branchName: BRANCH,
      baseOid: pr.baseSha,
      mergedPrs: [{ number: 1 }]
    })
  })

  test.each([
    ['forged fork PR', { headRepoId: 31337 }],
    ['deleted fork (head.repo null)', { headRepoId: null }],
    ['wrong base branch', { baseRef: 'develop' }],
    ['PR authored by a human', { user: 'mallory' }]
  ] as const)('rejects %s', async (_name, fields) => {
    const h = createPipelineHarness()
    seedOrphanDraft(h.gh, { head: BRANCH, ...fields })
    expect(await reconcileLifecycle(await reconcileCtx(h))).toEqual({ kind: 'create_new' })
    expect(h.store.getActiveLifecycle(SOURCE.id)).toBeNull()
  })

  test('rejects non-managed branch names, spoofed human comments, foreign repo ids and multi-file PRs', async () => {
    const cases: Array<(gh: FakeGitHub) => void> = [
      (gh) => seedOrphanDraft(gh, { head: 'feature/blogwriter-like' }),
      (gh) => {
        const pr = seedOrphanDraft(gh)
        gh.comments.set(pr.number, [])
        gh.addComment(pr.number, renderBotComment(meta()), 'mallory')
      },
      (gh) => {
        const pr = seedOrphanDraft(gh)
        gh.comments.set(pr.number, [])
        gh.addComment(pr.number, renderBotComment(meta({ sourceRepoId: 4242 })))
      },
      (gh) => {
        seedOrphanDraft(gh)
        gh.humanCommit(BRANCH, 'blog/2026/12/other.md', () => ARTICLE)
      }
    ]
    for (const seed of cases) {
      const h = createPipelineHarness()
      seed(h.gh)
      expect(await reconcileLifecycle(await reconcileCtx(h))).toEqual({ kind: 'create_new' })
      expect(h.store.getActiveLifecycle(SOURCE.id)).toBeNull()
    }
  })

  test('adopts a ready-for-review PR as frozen when freezing is enabled', async () => {
    const h = createPipelineHarness({ FREEZE_WHEN_READY_FOR_REVIEW: 'true' })
    seedOrphanDraft(h.gh, { head: BRANCH, draft: false })
    expect(await reconcileLifecycle(await reconcileCtx(h))).toEqual({ kind: 'create_new' })
    expect(h.store.listLifecycles(['frozen'])).toHaveLength(1)
  })
})

describe('Tier-1 reconciliation', () => {
  const activeDraft = async (h: PipelineHarness) => {
    h.enqueue(1)
    await h.run()
    const lifecycle = h.store.getActiveLifecycle(SOURCE.id)
    if (lifecycle === null || lifecycle.prNumber === null) throw new Error('expected active lifecycle')
    return { lifecycle, prNumber: lifecycle.prNumber }
  }

  test('closed (unmerged) PR -> abandoned, new draft', async () => {
    const h = createPipelineHarness()
    const { lifecycle, prNumber } = await activeDraft(h)
    h.gh.pr(prNumber).state = 'closed'
    expect(await reconcileLifecycle(await reconcileCtx(h))).toEqual({ kind: 'create_new' })
    expect(h.store.getLifecycleById(lifecycle.id)?.lifecycleState).toBe('abandoned')
  })

  test('deleted branch on an open PR fails with BRANCH_DELETED_MID_FLIGHT', async () => {
    const h = createPipelineHarness()
    const { lifecycle } = await activeDraft(h)
    h.gh.branches.delete(lifecycle.branchName)
    await expect(reconcileLifecycle(await reconcileCtx(h))).rejects.toMatchObject({ code: 'BRANCH_DELETED_MID_FLIGHT' })
  })

  test('follows a human rename of the draft file', async () => {
    const h = createPipelineHarness()
    const { lifecycle } = await activeDraft(h)
    const content = orElse(h.gh.fileAt(h.gh.head(lifecycle.branchName), PATH), '')
    const parent = h.gh.head(lifecycle.branchName)
    const renamed = new Map([['blog/2026/12/better-title.md', content]])
    h.gh.branches.set(lifecycle.branchName, h.gh.addCommit([parent], 'rename', renamed))
    const result = await reconcileLifecycle(await reconcileCtx(h))
    expect(result).toMatchObject({ kind: 'update_existing', filePath: 'blog/2026/12/better-title.md' })
    expect(h.store.getActiveLifecycle(SOURCE.id)?.filePath).toBe('blog/2026/12/better-title.md')
  })
})

describe('findOpHashInBranch', () => {
  test('finds markers in base...head and rejects diverged history', async () => {
    const gh = new FakeGitHub()
    const base = gh.head(BLOG.base)
    gh.branches.set(BRANCH, base)
    const op = computeOpHash12(SOURCE.id, 9, sha(9))
    const tip = gh.addCommit([base], `docs(blog): update my-repo (#9) [${op}]`, new Map())
    const client = gh.client()
    expect(await findOpHashInBranch(client, BLOG.owner, BLOG.repo, base, base, op)).toBeNull()
    expect(await findOpHashInBranch(client, BLOG.owner, BLOG.repo, base, tip, op)).toBe(tip)
    expect(await findOpHashInBranch(client, BLOG.owner, BLOG.repo, base, tip, 'ffffffffffff')).toBeNull()
    const unrelated = gh.addCommit([], 'orphan', new Map())
    await expect(findOpHashInBranch(client, BLOG.owner, BLOG.repo, base, unrelated, op)).rejects.toMatchObject({
      code: 'AMBIGUOUS_BRANCH_HISTORY'
    })
  })
})

describe('path reservation', () => {
  test('a truncated file listing of an open managed PR fails closed (INCOMPLETE_PR_FILE_LIST)', async () => {
    const gh = new FakeGitHub()
    const pr = seedOrphanDraft(gh)
    const repo = await validateBlogRepo(gh.client(), { owner: BLOG.owner, repo: BLOG.repo, baseBranch: BLOG.base })
    const blog = { ...repo, timeZone: 'Asia/Tokyo' }
    const taken = await collectTakenPaths({ client: gh.client(), blog }, 'blog/2026/12', blog.baseOid)
    expect([...taken]).toEqual([PATH])
    gh.truncatedPrFiles.add(pr.number)
    await expect(collectTakenPaths({ client: gh.client(), blog }, 'blog/2026/12', blog.baseOid)).rejects.toMatchObject({
      code: 'INCOMPLETE_PR_FILE_LIST',
      retryable: false
    })
  })
})
