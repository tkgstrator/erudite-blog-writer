import { describe, expect, test } from 'bun:test'
import { createApiHarness } from '@tests/api-harness'
import { accept, claim, newJob, openMemory, sha } from '@tests/store-harness'
import type { BlogwriterStore } from '@/db/store'
import type { RepoCommitInput } from '@/types'

/** M2: a merge commit is published at most once, whether a PR job or a commit digest gets to it first. */

const REPO = { sourceRepoId: 1, sourceRepoFullName: 'owner/one', branchName: 'main' } as const
const csha = (n: number): string => sha(20_000 + n)

const commit = (n: number): RepoCommitInput => ({
  sha: csha(n),
  parentSha: null,
  parentCount: 1,
  messageHeadline: `commit ${n}`,
  messageBody: null,
  authorLogin: 'dev',
  authorName: 'Dev',
  committedAtMs: 1_000 * n,
  htmlUrl: `https://github.com/owner/one/commit/${csha(n)}`
})

const seed = (store: BlogwriterStore, ns: readonly number[]) =>
  store.upsertSyncedCommits({ ...REPO, commits: ns.map(commit), nowMs: 5 })

const digest = (store: BlogwriterStore, ns: readonly number[]): number => {
  const result = store.enqueueCommitDigestJob({ ...REPO, shas: ns.map(csha), note: null, requestedAtMs: 50_000 })
  if (result.kind !== 'accepted') throw new Error(`expected accepted, got ${JSON.stringify(result)}`)
  return result.jobId
}

/** A merged PR whose merge commit is cached commit `n`. */
const prJob = (n: number) => newJob(n, { mergeCommitSha: csha(n), mergedAtMs: 100 + n })

const delivery = (store: BlogwriterStore, id: string) =>
  store.driver.get<{ status: string; reason: string | null }>(
    'SELECT status, reason FROM webhook_deliveries WHERE delivery_id = :id',
    { id }
  )

const completeNext = (store: BlogwriterStore, now: number): number => {
  const { job, claimToken } = claim(store, now)
  store.completeJob(job.id, claimToken, now + 1, { prNumber: 7, commitOid: sha(77) })
  return job.id
}

describe('PR enqueue after a commit digest', () => {
  test('a queued or written digest commit is never enqueued again as a PR job', () => {
    const { a } = openMemory()
    seed(a, [1, 2, 3])
    const digestId = digest(a, [1, 2])
    const already = { kind: 'duplicate', reason: 'already_digested', jobId: digestId } as const
    expect(a.enqueueWebhookDelivery(accept('d1', prJob(2)))).toEqual(already)
    expect(delivery(a, 'd1')).toEqual({ status: 'duplicate', reason: 'already_digested' })
    expect(a.enqueueManualReplay({ job: prJob(1), requestedAtMs: 60_000 })).toEqual(already)
    expect(completeNext(a, 70_000)).toBe(digestId)
    expect(a.enqueueWebhookDelivery(accept('d2', prJob(2)))).toEqual(already)
    expect(a.listJobs().filter((job) => job.jobKind === 'pr')).toEqual([])
    // An undigested merge commit still enqueues normally.
    expect(a.enqueueWebhookDelivery(accept('d3', prJob(3)))).toMatchObject({ kind: 'accepted' })
  })

  test('a PR job that published its own merge commit still dedupes as duplicate_pr_merge', () => {
    const { a } = openMemory()
    seed(a, [4])
    expect(a.enqueueWebhookDelivery(accept('d1', prJob(4)))).toMatchObject({ kind: 'accepted' })
    completeNext(a, 10_000)
    expect(a.getRepoCommitsByShas(1, [csha(4)]).map((row) => row.status)).toEqual(['written'])
    expect(a.enqueueWebhookDelivery(accept('d2', prJob(4)))).toEqual({
      kind: 'duplicate',
      reason: 'duplicate_pr_merge'
    })
  })
})

describe('PR retry after a commit digest', () => {
  const failedPrThenDigest = () => {
    const { a } = openMemory()
    seed(a, [1, 2])
    expect(a.enqueueWebhookDelivery(accept('d1', prJob(2)))).toMatchObject({ kind: 'accepted' })
    const pr = claim(a, 10_000)
    a.failJob(pr.job.id, pr.claimToken, 10_001, { code: 'X', message: 'boom' })
    // A dead-lettered PR job does not cover its merge commit: the digest may claim it.
    const digestId = digest(a, [1, 2])
    return { a, prId: pr.job.id, digestId }
  }

  test('refuses to re-queue a PR whose merge commit a digest queued, then wrote', () => {
    const { a, prId, digestId } = failedPrThenDigest()
    const queued = { ok: false, reason: 'commits_already_queued', shas: [csha(2)] } as const
    expect(a.retryFailedJobDetailed(prId, 20_000)).toEqual(queued)
    expect(a.getJob(prId)?.status).toBe('failed')
    expect(completeNext(a, 60_000)).toBe(digestId)
    const written = { ok: false, reason: 'commits_already_written', shas: [csha(2)] } as const
    expect(a.retryFailedJobDetailed(prId, 70_000)).toEqual(written)
    expect(a.retryFailedJob(prId, 70_000)).toBe(false)
    expect(a.getJob(prId)?.status).toBe('failed')
  })

  test('POST /api/jobs/:id/retry returns 409 with the conflicting SHA', async () => {
    const api = createApiHarness()
    const store = api.h.store
    store.upsertSyncedCommits({ ...REPO, commits: [commit(1), commit(2)], nowMs: 5 })
    expect(store.enqueueWebhookDelivery(accept('d1', prJob(2)))).toMatchObject({ kind: 'accepted' })
    const pr = claim(store, api.h.clock.nowMs())
    store.failJob(pr.job.id, pr.claimToken, api.h.clock.nowMs(), { code: 'X', message: 'boom' })
    digest(store, [1, 2])
    const res = await api.json('POST', `/api/jobs/${pr.job.id}/retry`)
    expect(res).toEqual({ status: 409, body: { ok: false, error: 'commits_already_queued', shas: [csha(2)] } })
  })
})
