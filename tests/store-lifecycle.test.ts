import { describe, expect, test } from 'bun:test'
import { accept, claim, LEASE, newJob, openDisk, openMemory, reservation, sha } from '@tests/store-harness'
import type { BlogwriterStore } from '@/db/store'
import { LeaseLostError } from '@/types'

describe.each([
  ['in-memory', openMemory],
  ['on-disk (two connections)', openDisk]
] as const)('BlogwriterStore [%s]', (_name, open) => {
  describe('claim token fencing', () => {
    test('stale or expired tokens cannot heartbeat, complete, retry, fail or release', () => {
      const { a, b } = open()
      a.enqueueWebhookDelivery(accept('d1', newJob(1)))
      const { job, claimToken } = claim(a, 5000)
      const bad = 'not-the-token'
      expect(b.heartbeatJob(job.id, bad, 5100, LEASE)).toBe(false)
      expect(b.releaseJobOnShutdown(job.id, bad, 5100)).toBe(false)
      expect(() => b.completeJob(job.id, bad, 5100, { prNumber: 1, commitOid: sha(1) })).toThrow(LeaseLostError)
      expect(() => b.scheduleRetryJob(job.id, bad, 5100, 9000, { code: 'E', message: 'm' })).toThrow(LeaseLostError)
      expect(() => b.failJob(job.id, bad, 5100, { code: 'E', message: 'm' })).toThrow(LeaseLostError)
      const expiredAt = 5000 + LEASE
      expect(a.heartbeatJob(job.id, claimToken, expiredAt, LEASE)).toBe(false)
      expect(() => a.completeJob(job.id, claimToken, expiredAt, { prNumber: 1, commitOid: sha(1) })).toThrow(
        LeaseLostError
      )
      expect(a.getJob(job.id)).toMatchObject({ status: 'running', claimToken })
      expect(a.heartbeatJob(job.id, claimToken, 6000, LEASE)).toBe(true)
      expect(a.getJob(job.id)?.leaseUntilMs).toBe(6000 + LEASE)
    })

    test('after a reclaim, the previous holder is fenced out and the new holder succeeds', () => {
      const { a, b } = open()
      a.enqueueWebhookDelivery(accept('d1', newJob(1)))
      const stale = claim(a, 5000)
      const fresh = claim(b, 5000 + LEASE, 'w2')
      expect(fresh.claimToken).not.toBe(stale.claimToken)
      expect(a.heartbeatJob(stale.job.id, stale.claimToken, 5000 + LEASE + 1, LEASE)).toBe(false)
      expect(() =>
        a.completeJob(stale.job.id, stale.claimToken, 5000 + LEASE + 1, { prNumber: 1, commitOid: sha(1) })
      ).toThrow(LeaseLostError)
      b.completeJob(fresh.job.id, fresh.claimToken, 5000 + LEASE + 1, { prNumber: 3, commitOid: sha(3) })
      expect(a.getJob(1)).toMatchObject({ status: 'completed', resultPrNumber: 3, claimToken: null })
    })

    test('lifecycle writes are fenced as well', () => {
      const { a } = open()
      a.enqueueWebhookDelivery(accept('d1', newJob(1)))
      const { job, claimToken } = claim(a, 5000)
      expect(() => a.reserveLifecycle(job.id, 'stale', 5100, reservation(1))).toThrow(LeaseLostError)
      const reserved = a.reserveLifecycle(job.id, claimToken, 5100, reservation(1))
      if (!reserved.ok) throw new Error('reservation failed')
      expect(() =>
        a.updateLifecycleBranch(job.id, 'stale', 5200, reserved.lifecycle.id, 'blogwriter/x-20260101-aaaaaa')
      ).toThrow(LeaseLostError)
      expect(() =>
        a.activateLifecycle(job.id, claimToken, 5000 + LEASE, reserved.lifecycle.id, 1, null, sha(1), [])
      ).toThrow(LeaseLostError)
      expect(a.getLifecycleById(reserved.lifecycle.id)?.lifecycleState).toBe('reserving')
    })

    test('graceful shutdown release refunds the attempt and requeues the job', () => {
      const { a } = open()
      a.enqueueWebhookDelivery(accept('d1', newJob(1)))
      const { job, claimToken } = claim(a, 5000)
      expect(a.releaseJobOnShutdown(job.id, claimToken, 5100)).toBe(true)
      expect(a.getJob(job.id)).toMatchObject({ status: 'pending', attempts: 0, claimToken: null, leaseUntilMs: null })
    })
  })

  describe('lease expiration', () => {
    test('reclaims expired leases while attempts remain', () => {
      const { a } = open()
      a.enqueueWebhookDelivery(accept('d1', newJob(1)))
      claim(a, 5000)
      expect(a.reclaimExpiredLeases(5000 + LEASE - 1)).toEqual({ reclaimed: 0, reconcileOnly: 0, failed: 0 })
      expect(a.reclaimExpiredLeases(5000 + LEASE)).toEqual({ reclaimed: 1, reconcileOnly: 0, failed: 0 })
      expect(a.getJob(1)).toMatchObject({ status: 'pending', attempts: 1, claimToken: null })
    })

    test('exhausted attempts without a lifecycle are dead-lettered', () => {
      const { a } = open()
      a.enqueueWebhookDelivery(accept('d1', newJob(1, { maxAttempts: 2 })))
      claim(a, 1000)
      claim(a, 1000 + LEASE)
      expect(a.reclaimExpiredLeases(1000 + 2 * LEASE)).toEqual({ reclaimed: 0, reconcileOnly: 0, failed: 1 })
      expect(a.getJob(1)).toMatchObject({ status: 'failed', lastErrorCode: 'LEASE_EXPIRED_EXHAUSTED', attempts: 2 })
    })

    test('exhausted attempts with a lifecycle get exactly one reconcile_only pass', () => {
      const { a } = open()
      a.enqueueWebhookDelivery(accept('d1', newJob(1, { maxAttempts: 1 })))
      const first = claim(a, 1000)
      const reserved = a.reserveLifecycle(first.job.id, first.claimToken, 1100, reservation(1))
      expect(reserved.ok).toBe(true)
      const now = 1000 + LEASE
      expect(a.reclaimExpiredLeases(now)).toEqual({ reclaimed: 0, reconcileOnly: 1, failed: 0 })
      expect(a.getJob(1)).toMatchObject({ status: 'pending', reconcileOnly: true, attempts: 1 })
      const pass = claim(a, now, 'w2')
      expect(pass.job).toMatchObject({ reconcileOnly: true, attempts: 1 })
      expect(a.reclaimExpiredLeases(now + LEASE)).toEqual({ reclaimed: 0, reconcileOnly: 0, failed: 1 })
      expect(a.getJob(1)).toMatchObject({ status: 'failed', lastErrorCode: 'LEASE_EXPIRED_EXHAUSTED' })
    })

    test('a failing reconcile_only pass dead-letters instead of retrying', () => {
      const { a } = open()
      a.enqueueWebhookDelivery(accept('d1', newJob(1, { maxAttempts: 1 })))
      const first = claim(a, 1000)
      a.reserveLifecycle(first.job.id, first.claimToken, 1100, reservation(1))
      const pass = claim(a, 1000 + LEASE, 'w2')
      expect(a.scheduleRetryJob(pass.job.id, pass.claimToken, 1000 + LEASE, 99_999, { code: 'E', message: 'm' })).toBe(
        'dead_lettered'
      )
    })

    test('a final-attempt transient failure after an external write gets ONE reconcile_only pass', () => {
      const { a } = open()
      a.enqueueWebhookDelivery(accept('d1', newJob(1, { maxAttempts: 1 })))
      const first = claim(a, 1000)
      a.reserveLifecycle(first.job.id, first.claimToken, 1100, reservation(1))
      const err = { code: 'GITHUB_TRANSIENT', message: 'm' }
      const opts = { reconcileOnExhaustion: true }
      expect(a.scheduleRetryJob(first.job.id, first.claimToken, 1200, 31_200, err, opts)).toBe('scheduled')
      expect(a.getJob(1)).toMatchObject({ status: 'pending', reconcileOnly: true, attempts: 1, nextRunAtMs: 31_200 })
      const pass = claim(a, 31_200, 'w2')
      expect(pass.job).toMatchObject({ reconcileOnly: true, attempts: 1 })
      // The reconcile pass itself never earns another one.
      expect(a.scheduleRetryJob(pass.job.id, pass.claimToken, 31_300, 61_300, err, opts)).toBe('dead_lettered')
    })

    test('the final-attempt reconcile pass needs an external write AND an attached lifecycle', () => {
      const { a } = open()
      a.enqueueWebhookDelivery(accept('d1', newJob(1, { maxAttempts: 1 })))
      a.enqueueWebhookDelivery(accept('d2', newJob(2, { maxAttempts: 1, sourceRepoId: 2 })))
      const noWrite = claim(a, 1000)
      a.reserveLifecycle(noWrite.job.id, noWrite.claimToken, 1100, reservation(1))
      const err = { code: 'E', message: 'm' }
      expect(a.scheduleRetryJob(noWrite.job.id, noWrite.claimToken, 1200, 2000, err)).toBe('dead_lettered')
      const noLifecycle = claim(a, 1300)
      expect(noLifecycle.job.lifecycleId).toBeNull()
      expect(
        a.scheduleRetryJob(noLifecycle.job.id, noLifecycle.claimToken, 1400, 2000, err, {
          reconcileOnExhaustion: true
        })
      ).toBe('dead_lettered')
    })
  })

  describe('draft lifecycles', () => {
    const start = (store: BlogwriterStore, repoId: number, now: number) => {
      store.enqueueWebhookDelivery(
        accept(
          `d${repoId}-${now}`,
          newJob(repoId * 10, { sourceRepoId: repoId, sourceRepoFullName: `owner/repo${repoId}` })
        )
      )
      return claim(store, now, `w${repoId}`)
    }

    test('atomically reserves one open lifecycle per repo and attaches it to the job', () => {
      const { a, b } = open()
      const first = start(a, 1, 5000)
      const reserved = a.reserveLifecycle(first.job.id, first.claimToken, 5100, reservation(1))
      if (!reserved.ok) throw new Error('reservation failed')
      expect(reserved.lifecycle).toMatchObject({ lifecycleState: 'reserving', sourceRepoId: 1 })
      expect(b.getJob(first.job.id)?.lifecycleId).toBe(reserved.lifecycle.id)
      expect(b.getActiveLifecycle(1)?.id).toBe(reserved.lifecycle.id)
      expect(
        a.reserveLifecycle(
          first.job.id,
          first.claimToken,
          5200,
          reservation(1, { filePath: 'blog/2026/01/other.md', branchName: 'blogwriter/o-20260101-aaaaaa' })
        )
      ).toEqual({
        ok: false,
        conflict: 'source_repo'
      })
    })

    test('non-terminal file_path uniqueness across repos; terminal states release the path', () => {
      const { a, b } = open()
      const one = start(a, 1, 5000)
      const two = start(b, 2, 5000)
      const shared = 'blog/2026/01/shared.md'
      const first = a.reserveLifecycle(one.job.id, one.claimToken, 5100, reservation(1, { filePath: shared }))
      if (!first.ok) throw new Error('reservation failed')
      expect(b.reserveLifecycle(two.job.id, two.claimToken, 5100, reservation(2, { filePath: shared }))).toEqual({
        ok: false,
        conflict: 'file_path'
      })
      expect(a.transitionLifecycleState(first.lifecycle.id, ['reserving'], 'abandoned', 5200)).toBe(true)
      expect(b.reserveLifecycle(two.job.id, two.claimToken, 5300, reservation(2, { filePath: shared })).ok).toBe(true)
    })

    test('rejects a duplicate branch name with a branch_name conflict', () => {
      const { a } = open()
      const one = start(a, 1, 5000)
      const first = a.reserveLifecycle(one.job.id, one.claimToken, 5100, reservation(1))
      if (!first.ok) throw new Error('reservation failed')
      a.transitionLifecycleState(first.lifecycle.id, ['reserving'], 'completed', 5200)
      expect(
        a.reserveLifecycle(one.job.id, one.claimToken, 5300, reservation(1, { filePath: 'blog/2026/01/new.md' }))
      ).toEqual({
        ok: false,
        conflict: 'branch_name'
      })
    })

    test('active -> frozen frees the repo slot but keeps the frozen file_path reserved', () => {
      const { a } = open()
      const one = start(a, 1, 5000)
      const first = a.reserveLifecycle(one.job.id, one.claimToken, 5100, reservation(1))
      if (!first.ok) throw new Error('reservation failed')
      const id = first.lifecycle.id
      a.activateLifecycle(one.job.id, one.claimToken, 5200, id, 42, 777, sha(5), [
        { number: 10, sha: sha(10).slice(0, 12) }
      ])
      expect(a.getLifecycleById(id)).toMatchObject({
        lifecycleState: 'active',
        prNumber: 42,
        statusCommentId: 777,
        lastCommitOid: sha(5),
        mergedPrs: [{ number: 10, sha: sha(10).slice(0, 12) }]
      })
      expect(a.transitionLifecycleState(id, ['active'], 'frozen', 5300)).toBe(true)
      expect(a.transitionLifecycleState(id, ['active'], 'frozen', 5300)).toBe(false)
      expect(a.getActiveLifecycle(1)).toBeNull()
      const sameSlug = reservation(1, { branchName: 'blogwriter/repo1-20260102-bbbbbb' })
      expect(a.reserveLifecycle(one.job.id, one.claimToken, 5400, sameSlug)).toEqual({
        ok: false,
        conflict: 'file_path'
      })
      const next = a.reserveLifecycle(one.job.id, one.claimToken, 5400, {
        ...sameSlug,
        filePath: 'blog/2026/01/repo1-2.md'
      })
      expect(next.ok).toBe(true)
      expect(a.listLifecycles(['frozen']).map((l) => l.id)).toEqual([id])
      expect(a.getQueueStats().lifecycles).toMatchObject({ frozen: 1, reserving: 1 })
    })

    test('progress updates are partial, owned by the job repo and only while open', () => {
      const { a } = open()
      const one = start(a, 1, 5000)
      const first = a.reserveLifecycle(one.job.id, one.claimToken, 5100, reservation(1))
      if (!first.ok) throw new Error('reservation failed')
      const id = first.lifecycle.id
      a.activateLifecycle(one.job.id, one.claimToken, 5200, id, 42, 777, sha(5), [])
      a.updateLifecycleProgress(one.job.id, one.claimToken, 5300, id, { lastCommitOid: sha(6), statusCommentId: null })
      expect(a.getLifecycleById(id)).toMatchObject({ prNumber: 42, statusCommentId: null, lastCommitOid: sha(6) })
      a.transitionLifecycleState(id, ['active'], 'completed', 5400)
      expect(() => a.updateLifecycleProgress(one.job.id, one.claimToken, 5500, id, { prNumber: 1 })).toThrow(
        /not updatable/
      )
    })

    test('fenced transitions verify the claim and repo ownership in the same transaction', () => {
      const { a, b } = open()
      const one = start(a, 1, 5000)
      const two = start(b, 2, 5000)
      const first = a.reserveLifecycle(one.job.id, one.claimToken, 5100, reservation(1))
      if (!first.ok) throw new Error('reservation failed')
      const id = first.lifecycle.id
      const own = { jobId: one.job.id, claimToken: one.claimToken }
      expect(() =>
        b.transitionLifecycleState(id, ['reserving'], 'abandoned', 5200, { ...own, claimToken: 'stale' })
      ).toThrow(LeaseLostError)
      expect(() => b.transitionLifecycleState(id, ['reserving'], 'abandoned', 5000 + LEASE, own)).toThrow(
        LeaseLostError
      )
      // A different repository's (validly claimed) job may never move this lifecycle.
      expect(() =>
        b.transitionLifecycleState(id, ['reserving'], 'abandoned', 5200, {
          jobId: two.job.id,
          claimToken: two.claimToken
        })
      ).toThrow(/does not belong/)
      expect(a.getLifecycleById(id)?.lifecycleState).toBe('reserving')
      expect(b.transitionLifecycleState(id, ['reserving'], 'abandoned', 5200, own)).toBe(true)
      expect(b.transitionLifecycleState(id, ['reserving'], 'abandoned', 5300, own)).toBe(false)
    })

    test('adopts a discovered PR as active (attached) or frozen (not attached)', () => {
      const { a } = open()
      const one = start(a, 1, 5000)
      const adopted = a.adoptDiscoveredLifecycle(one.job.id, one.claimToken, 5100, {
        ...reservation(1),
        prNumber: 9,
        statusCommentId: 5,
        lastCommitOid: sha(9),
        mergedPrs: []
      })
      expect(adopted.lifecycleState).toBe('active')
      expect(a.getJob(one.job.id)?.lifecycleId).toBe(adopted.id)
      expect(() =>
        a.adoptDiscoveredLifecycle(one.job.id, one.claimToken, 5200, {
          ...reservation(1),
          prNumber: 10,
          statusCommentId: null,
          lastCommitOid: null,
          mergedPrs: []
        })
      ).toThrow(/conflict/)
    })
  })
})
