import { describe, expect, test } from 'bun:test'
import { BLOG, SOURCE } from '@tests/fake-github'
import {
  countOccurrences,
  createPipelineHarness,
  expireAndReclaim,
  LEASE_MS,
  type PipelineHarness,
  sha
} from '@tests/pipeline-harness'
import { must, orElse } from '@tests/support'
import { computeOpHash12 } from '@/article/assembler'
import { parseBotComment } from '@/github/bot-comment'

const PATH_1 = 'blog/2026/12/my-repo.md'
const PATH_2 = 'blog/2026/12/my-repo-2.md'

const lifecycleOf = (h: PipelineHarness) => {
  const lifecycle = h.store.getActiveLifecycle(SOURCE.id)
  if (lifecycle === null) throw new Error('no active lifecycle')
  return lifecycle
}

/** PR #1 -> fresh Draft PR. Returns the lifecycle. */
const createFirstDraft = async (h: PipelineHarness) => {
  h.enqueue(1)
  const done = await h.run()
  expect(done.status).toBe('completed')
  return lifecycleOf(h)
}

describe('processJob end-to-end', () => {
  test('create -> append preserving human edits -> human merge -> fresh draft with -2.md', async () => {
    const h = createPipelineHarness()
    const first = await createFirstDraft(h)
    expect(first).toMatchObject({ lifecycleState: 'active', filePath: PATH_1 })
    const pr = h.gh.pr(must(first.prNumber, 'PR number'))
    expect(pr).toMatchObject({ draft: true, state: 'open', head: first.branchName })
    const initial = orElse(h.gh.fileAt(h.gh.head(first.branchName), PATH_1), '')
    expect(initial.startsWith('---\ntitle:')).toBe(true)
    expect(initial).not.toContain('draft:')
    expect(h.gh.writes.filter((w) => w.startsWith('commit:'))[0]).toContain(
      `[${computeOpHash12(SOURCE.id, 1, sha(1))}]`
    )
    const comments = orElse(h.gh.comments.get(pr.number), [])
    expect(comments).toHaveLength(1)
    expect(parseBotComment(comments[0].body)?.mergedPrs.map((p) => p.number)).toEqual([1])

    // A human rewrites the intro and adds a frontmatter field before PR #2 lands.
    h.gh.humanCommit(first.branchName, PATH_1, (old) =>
      old.replace('---\ntitle:', '---\nimage: cover.png\ntitle:').replace('この記事では', '【人間の編集】この記事では')
    )
    const edited = orElse(h.gh.fileAt(h.gh.head(first.branchName), PATH_1), '')
    h.enqueue(2)
    expect((await h.run()).status).toBe('completed')
    const updated = orElse(h.gh.fileAt(h.gh.head(first.branchName), PATH_1), '')
    const summaryAt = edited.indexOf('## まとめ')
    expect(updated.slice(0, summaryAt)).toBe(edited.slice(0, summaryAt))
    expect(updated.endsWith(edited.slice(summaryAt))).toBe(true)
    expect(updated).toContain('## PR #2: Add feature 2')
    expect(h.generator.calls).toEqual({ initial: 1, section: 1 })
    expect(h.gh.comments.get(pr.number)).toHaveLength(1)
    expect(
      parseBotComment(orElse(h.gh.comments.get(pr.number)?.[0]?.body, ''))?.mergedPrs.map((p) => p.number)
    ).toEqual([1, 2])
    expect(h.gh.pr(pr.number).title).toBe(pr.title)

    h.gh.mergePr(pr.number)
    h.enqueue(3)
    expect((await h.run()).status).toBe('completed')
    expect(h.store.getLifecycleById(first.id)?.lifecycleState).toBe('completed')
    const second = lifecycleOf(h)
    expect(second.id).not.toBe(first.id)
    expect(second.filePath).toBe(PATH_2)
    expect(second.prNumber).not.toBe(pr.number)
    expect(h.gh.fileAt(h.gh.head(second.branchName), PATH_2)).toContain('## PR #3: Add feature 3')
    expect(h.generator.calls).toEqual({ initial: 2, section: 1 })
  })

  test('crash after the update commit: retry finds the marker, no second LLM call or duplicate section', async () => {
    const h = createPipelineHarness()
    const lifecycle = await createFirstDraft(h)
    h.gh.hooks.afterCommit = () => {
      throw new Error('simulated crash after commit')
    }
    h.enqueue(2)
    await expect(h.run()).rejects.toThrow('simulated crash')
    h.gh.hooks.afterCommit = undefined
    expireAndReclaim(h)
    const retried = await h.run()
    expect(retried).toMatchObject({ status: 'completed', attempts: 2 })
    const content = orElse(h.gh.fileAt(h.gh.head(lifecycle.branchName), PATH_1), '')
    expect(countOccurrences(content, '## PR #2: Add feature 2')).toBe(1)
    expect(h.generator.calls.section).toBe(1)
    expect(lifecycleOf(h).mergedPrs.map((p) => p.number)).toEqual([1, 2])
  })

  test('crash after the initial commit: retry reuses branch + commit and opens the Draft PR once', async () => {
    const h = createPipelineHarness()
    h.gh.hooks.afterCommit = () => {
      throw new Error('crash')
    }
    h.enqueue(1)
    await expect(h.run()).rejects.toThrow('crash')
    h.gh.hooks.afterCommit = undefined
    expect(lifecycleOf(h).lifecycleState).toBe('reserving')
    expireAndReclaim(h)
    expect((await h.run()).status).toBe('completed')
    expect(h.generator.calls.initial).toBe(1)
    expect(h.gh.writes.filter((w) => w.startsWith('commit:'))).toHaveLength(1)
    expect(h.gh.writes.filter((w) => w.startsWith('pr:'))).toHaveLength(1)
    expect(lifecycleOf(h).lifecycleState).toBe('active')
  })

  test('human merged the Draft PR right after our commit: retry completes idempotently', async () => {
    const h = createPipelineHarness()
    const lifecycle = await createFirstDraft(h)
    h.gh.hooks.afterCommit = () => {
      h.gh.hooks.afterCommit = undefined
      h.gh.mergePr(must(lifecycle.prNumber, 'PR number'), true)
      throw new Error('crash')
    }
    h.enqueue(2)
    await expect(h.run()).rejects.toThrow('crash')
    expireAndReclaim(h)
    const retried = await h.run()
    expect(retried).toMatchObject({ status: 'completed', resultPrNumber: lifecycle.prNumber })
    expect(h.store.getLifecycleById(lifecycle.id)?.lifecycleState).toBe('completed')
    expect(h.store.getActiveLifecycle(SOURCE.id)).toBeNull()
    expect(h.generator.calls).toEqual({ initial: 1, section: 1 })
  })

  test('PR merged mid-LLM: the stranded commit is detected and the PR is routed to a new draft', async () => {
    const h = createPipelineHarness()
    const lifecycle = await createFirstDraft(h)
    h.generator.onSection = () => {
      h.generator.onSection = undefined
      h.gh.mergePr(must(lifecycle.prNumber, 'PR number'))
    }
    h.enqueue(2)
    const done = await h.run()
    expect(done.status).toBe('completed')
    // The section commit landed on the stale branch after the merge...
    expect(h.gh.fileAt(h.gh.head(lifecycle.branchName), PATH_1)).toContain('## PR #2')
    expect(h.gh.fileAt(h.gh.head(BLOG.base), PATH_1)).not.toContain('## PR #2')
    // ...so the job was routed to a brand-new draft instead of being lost.
    expect(h.store.getLifecycleById(lifecycle.id)?.lifecycleState).toBe('completed')
    const fresh = lifecycleOf(h)
    expect(fresh.filePath).toBe(PATH_2)
    expect(done.resultPrNumber).toBe(fresh.prNumber)
    expect(h.gh.fileAt(h.gh.head(fresh.branchName), PATH_2)).toContain('## PR #2: Add feature 2')
  })

  test('HeadMismatchError re-pins, re-reads human edits and re-splices without a new LLM call', async () => {
    const h = createPipelineHarness()
    const lifecycle = await createFirstDraft(h)
    const raced = { done: false }
    h.gh.hooks.beforeCommit = (input) => {
      if (raced.done) return
      raced.done = true
      h.gh.humanCommit(input.branch, PATH_1, (old) => old.replace('## まとめ', '## 人間の追記\n\n本文。\n\n## まとめ'))
    }
    h.enqueue(2)
    expect((await h.run()).status).toBe('completed')
    const content = orElse(h.gh.fileAt(h.gh.head(lifecycle.branchName), PATH_1), '')
    expect(content).toContain('## 人間の追記')
    expect(countOccurrences(content, '## PR #2: Add feature 2')).toBe(1)
    expect(content.indexOf('## PR #2')).toBeLessThan(content.indexOf('## まとめ'))
    expect(h.generator.calls.section).toBe(1)
    expect(h.gh.writes.filter((w) => w.startsWith('commit:') && w.includes('update'))).toHaveLength(1)
  })

  test('FREEZE_WHEN_READY_FOR_REVIEW: ready PR becomes frozen and a new Draft PR is opened', async () => {
    const h = createPipelineHarness({ FREEZE_WHEN_READY_FOR_REVIEW: 'true' })
    const first = await createFirstDraft(h)
    h.gh.pr(must(first.prNumber, 'PR number')).draft = false
    h.enqueue(2)
    expect((await h.run()).status).toBe('completed')
    expect(h.store.getLifecycleById(first.id)?.lifecycleState).toBe('frozen')
    const second = lifecycleOf(h)
    expect(second.filePath).toBe(PATH_2)
    expect(h.gh.pr(must(second.prNumber, 'PR number')).draft).toBe(true)
    expect(h.gh.fileAt(h.gh.head(first.branchName), PATH_1)).not.toContain('## PR #2')
  })

  test('reconcile-only pass completes when the marker landed and fails without writing otherwise', async () => {
    const h = createPipelineHarness()
    const lifecycle = await createFirstDraft(h)
    h.enqueue(2)
    const claimed = h.claim()
    const commitsBefore = h.gh.writes.length
    await expect(h.run({ ...claimed, job: { ...claimed.job, reconcileOnly: true } })).rejects.toMatchObject({
      code: 'RECONCILE_NOTHING_LANDED'
    })
    expect(h.gh.writes.length).toBe(commitsBefore)
    expect(h.generator.calls.section).toBe(0)
    expect(lifecycleOf(h).id).toBe(lifecycle.id)
  })

  test('a draft frontmatter broken by a human fails before any LLM call', async () => {
    const h = createPipelineHarness()
    const lifecycle = await createFirstDraft(h)
    h.gh.humanCommit(lifecycle.branchName, PATH_1, (old) => old.replace('---\ntitle:', '---js\ntitle:'))
    h.enqueue(2)
    await expect(h.run()).rejects.toMatchObject({ code: 'MALFORMED_DRAFT' })
    expect(h.generator.calls.section).toBe(0)
  })

  test('ready-for-review after a post-commit crash: retry completes from the marker, no duplicate draft', async () => {
    const h = createPipelineHarness({ FREEZE_WHEN_READY_FOR_REVIEW: 'true' })
    const first = await createFirstDraft(h)
    h.gh.hooks.afterCommit = () => {
      h.gh.hooks.afterCommit = undefined
      throw new Error('crash after the section commit')
    }
    h.enqueue(2)
    await expect(h.run()).rejects.toThrow('crash after the section commit')
    h.gh.pr(must(first.prNumber, 'PR number')).draft = false
    expireAndReclaim(h)
    const retried = await h.run()
    expect(retried).toMatchObject({ status: 'completed', resultPrNumber: first.prNumber })
    expect(h.store.getLifecycleById(first.id)?.lifecycleState).toBe('frozen')
    expect(h.store.getActiveLifecycle(SOURCE.id)).toBeNull()
    expect(h.gh.writes.filter((w) => w.startsWith('pr:'))).toHaveLength(1)
    expect(h.generator.calls).toEqual({ initial: 1, section: 1 })
    const content = orElse(h.gh.fileAt(h.gh.head(first.branchName), PATH_1), '')
    expect(countOccurrences(content, '## PR #2: Add feature 2')).toBe(1)
  })

  test('marked ready mid-LLM: no commit on the ready PR; frozen and rerouted to a new draft', async () => {
    const h = createPipelineHarness({ FREEZE_WHEN_READY_FOR_REVIEW: 'true' })
    const first = await createFirstDraft(h)
    h.generator.onSection = () => {
      h.generator.onSection = undefined
      h.gh.pr(must(first.prNumber, 'PR number')).draft = false
    }
    h.enqueue(2)
    expect((await h.run()).status).toBe('completed')
    expect(h.store.getLifecycleById(first.id)?.lifecycleState).toBe('frozen')
    expect(h.gh.fileAt(h.gh.head(first.branchName), PATH_1)).not.toContain('## PR #2')
    expect(h.gh.fileAt(h.gh.head(lifecycleOf(h).branchName), PATH_2)).toContain('## PR #2: Add feature 2')
  })

  test('marked ready during the commit: the section is kept and the lifecycle is frozen', async () => {
    const h = createPipelineHarness({ FREEZE_WHEN_READY_FOR_REVIEW: 'true' })
    const first = await createFirstDraft(h)
    h.gh.hooks.afterCommit = () => {
      h.gh.hooks.afterCommit = undefined
      h.gh.pr(must(first.prNumber, 'PR number')).draft = false
    }
    h.enqueue(2)
    expect(await h.run()).toMatchObject({ status: 'completed', resultPrNumber: first.prNumber })
    expect(h.store.getLifecycleById(first.id)).toMatchObject({ lifecycleState: 'frozen', mergedPrs: [{}, {}] })
    expect(h.gh.fileAt(h.gh.head(first.branchName), PATH_1)).toContain('## PR #2: Add feature 2')
  })

  test('source repo id / visibility / merge SHA are re-validated live before any LLM call', async () => {
    const cases: Array<[string, (h: PipelineHarness) => void, Record<string, string>]> = [
      ['REPO_IDENTITY_MISMATCH', (h) => Object.assign(h.gh.source, { id: 555 }), {}],
      ['PRIVATE_REPO_POLICY_VIOLATION', (h) => Object.assign(h.gh.source, { private: true }), {}],
      [
        'PRIVATE_REPO_POLICY_VIOLATION',
        (h) => Object.assign(h.gh.source, { private: true }),
        { ALLOW_PRIVATE_REPOS: 'true', ALLOWED_REPOS: `${SOURCE.owner}/*` }
      ],
      ['MERGE_SHA_MISMATCH', (h) => Object.assign(h.gh.source, { mergeCommitSha: () => sha(0xdead) }), {}],
      ['MERGE_SHA_MISMATCH', (h) => Object.assign(h.gh.source, { mergeCommitSha: () => null }), {}]
    ]
    for (const [code, mutate, env] of cases) {
      const h = createPipelineHarness(env)
      mutate(h)
      h.enqueue(1)
      await expect(h.run()).rejects.toMatchObject({ code, retryable: false })
      expect(h.generator.calls).toEqual({ initial: 0, section: 0 })
      expect(h.gh.repoReads.every((read) => read.bypassCache)).toBe(true)
    }
    const allowed = createPipelineHarness({ ALLOW_PRIVATE_REPOS: 'true' })
    allowed.gh.source.private = true
    expect((await createFirstDraft(allowed)).lifecycleState).toBe('active')
  })

  test('lease lost while generating: no GitHub mutation is attempted', async () => {
    const h = createPipelineHarness()
    const first = await createFirstDraft(h)
    const writesBefore = h.gh.writes.length
    h.generator.onSection = () => {
      h.generator.onSection = undefined
      h.clock.advance(LEASE_MS + 1)
    }
    h.enqueue(2)
    await expect(h.run()).rejects.toMatchObject({ code: 'LEASE_LOST' })
    expect(h.gh.writes.length).toBe(writesBefore)
    expect(h.gh.fileAt(h.gh.head(first.branchName), PATH_1)).not.toContain('## PR #2')
  })

  test('an assembled article above MAX_DRAFT_FILE_BYTES is refused before committing', async () => {
    const h = createPipelineHarness({ MAX_DRAFT_FILE_BYTES: '4096' })
    const first = await createFirstDraft(h)
    h.gh.humanCommit(first.branchName, PATH_1, (old) => old.replace('## まとめ', `${'あ'.repeat(1300)}\n\n## まとめ`))
    const writesBefore = h.gh.writes.length
    h.enqueue(2)
    await expect(h.run()).rejects.toMatchObject({ code: 'DRAFT_FILE_TOO_LARGE' })
    expect(h.gh.writes.length).toBe(writesBefore)
  })
})
