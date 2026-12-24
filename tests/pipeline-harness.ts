import { afterEach } from 'bun:test'
import { BLOG, FakeGitHub, SOURCE } from '@tests/fake-github'
import type { AppendSectionOutput, InitialDraftOutput } from '@/article/assembler'
import { createManualClock, type ManualClock } from '@/clock'
import { type AppConfig, loadConfig } from '@/config'
import { openDatabase } from '@/db/schema'
import { BlogwriterStore } from '@/db/store'
import type { ArticleGenerator } from '@/llm/generator'
import { createNoopLogger } from '@/logger'
import { processJob } from '@/pipeline/process-job'
import type { ClaimedJob, JobRecord } from '@/types'

export const LEASE_MS = 120_000
/** 2026-12-10T00:00:00Z (Asia/Tokyo: 2026-12-10). */
export const MERGED_AT = 1_796_860_800_000
export const sha = (n: number): string => n.toString(16).padStart(40, '0')

export const makeConfig = (env: Record<string, string> = {}): AppConfig =>
  loadConfig({
    GITHUB_WEBHOOK_SECRET: 'secret',
    GITHUB_TOKEN: 'ghp_test',
    LLM_PROVIDER: 'openai',
    LLM_MODEL: 'gpt-test',
    LLM_API_KEY: 'sk-test',
    ALLOWED_REPOS: `${SOURCE.owner}/${SOURCE.repo}`,
    BLOG_REPO_OWNER: BLOG.owner,
    BLOG_REPO_NAME: BLOG.repo,
    BLOG_BASE_BRANCH: BLOG.base,
    FREEZE_WHEN_READY_FOR_REVIEW: 'false',
    JOB_LEASE_MS: String(LEASE_MS),
    ...env
  })

export interface MockGenerator extends ArticleGenerator {
  readonly calls: { initial: number; section: number }
  /** Runs inside `generateAppendedSection` before it resolves (simulates humans acting mid-LLM). */
  onSection?: () => void
}

export function createMockGenerator(): MockGenerator {
  const calls = { initial: 0, section: 0 }
  const gen: MockGenerator = {
    calls,
    async generateInitialDraft(pr): Promise<InitialDraftOutput> {
      calls.initial += 1
      return {
        title: `${pr.sourceRepoFullName} の開発記録`,
        description: 'リポジトリに取り込まれた変更をまとめた記事です。',
        tags: ['dev', 'blog'],
        introMarkdown: 'この記事ではリポジトリに最近マージされた変更について、背景と実装のポイントを紹介します。',
        sectionHeading: `PR #${pr.prNumber}: ${pr.prTitle}`,
        sectionMarkdown:
          'この変更では新しい機能を追加しました。設計意図と実装の詳細を順に説明していきます。コードの変更点は小さいですが重要です。',
        summaryMarkdown: '今回の変更で機能が一段と使いやすくなりました。今後も改善を続けます。'
      }
    },
    async generateAppendedSection(pr): Promise<AppendSectionOutput> {
      calls.section += 1
      gen.onSection?.()
      return {
        sectionHeading: `PR #${pr.prNumber}: ${pr.prTitle}`,
        sectionMarkdown: `PR #${pr.prNumber} では追加の改善を行いました。既存の挙動を保ちつつ、内部構造を整理しています。`
      }
    }
  }
  return gen
}

export interface PipelineHarness {
  readonly gh: FakeGitHub
  readonly store: BlogwriterStore
  readonly clock: ManualClock
  readonly config: AppConfig
  readonly generator: MockGenerator
  readonly enqueue: (n: number) => number
  readonly claim: () => ClaimedJob
  readonly run: (claimed?: ClaimedJob) => Promise<JobRecord>
  readonly job: (id: number) => JobRecord
}

const closers: Array<() => void> = []
afterEach(() => {
  for (const close of closers.splice(0)) close()
})

export function createPipelineHarness(env: Record<string, string> = {}): PipelineHarness {
  const db = openDatabase(':memory:')
  closers.push(() => db.close())
  const tokens = { n: 0 }
  const store = new BlogwriterStore(db, () => `claim-${++tokens.n}`)
  const clock = createManualClock(MERGED_AT + 3_600_000)
  const gh = new FakeGitHub()
  const config = makeConfig(env)
  const generator = createMockGenerator()
  const deps = { config, store, client: gh.client(), generator, clock, logger: createNoopLogger() }
  const job = (id: number): JobRecord => {
    const record = store.getJob(id)
    if (record === null) throw new Error(`job ${id} missing`)
    return record
  }
  const claim = (): ClaimedJob => {
    const claimed = store.claimNextJob('w1', clock.nowMs(), LEASE_MS)
    if (claimed === null) throw new Error('nothing claimable')
    return claimed
  }
  return {
    gh,
    store,
    clock,
    config,
    generator,
    job,
    claim,
    enqueue: (n) => {
      const result = store.enqueueWebhookDelivery({
        kind: 'accepted',
        deliveryId: `d-${n}`,
        event: 'pull_request',
        receivedAtMs: clock.nowMs(),
        job: {
          sourceRepoId: SOURCE.id,
          sourceRepoFullName: `${SOURCE.owner}/${SOURCE.repo}`,
          prNumber: n,
          mergeCommitSha: sha(n),
          prTitle: `Add feature ${n}`,
          prUrl: `https://github.com/${SOURCE.owner}/${SOURCE.repo}/pull/${n}`,
          baseBranch: 'main',
          mergedAtMs: MERGED_AT + n
        }
      })
      if (result.kind !== 'accepted') throw new Error('enqueue failed')
      return result.jobId
    },
    run: async (claimed) => {
      const { job: claimedJob, claimToken } = claimed === undefined ? claim() : claimed
      clock.advance(1)
      await processJob(deps, claimedJob, claimToken, new AbortController().signal, () => undefined)
      return job(claimedJob.id)
    }
  }
}

/** Simulates a worker crash: the lease expires and the job is reclaimed for another attempt. */
export function expireAndReclaim(h: PipelineHarness): void {
  h.clock.advance(LEASE_MS + 1)
  h.store.reclaimExpiredLeases(h.clock.nowMs())
}

export const countOccurrences = (text: string, needle: string): number => text.split(needle).length - 1
