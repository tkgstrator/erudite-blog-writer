import { NonRetryableError } from '@/errors'
import type { ArticleGenerator } from '@/llm/generator'
import type { Logger } from '@/logger'
import type { ProcessJobDeps } from '@/pipeline/context'
import { checkLiveSource } from '@/pipeline/source-check'
import type { JobRecord } from '@/types'

/** Source repository identity + policy gate of one job attempt. */

/** Memoizes an async load; a rejection is forgotten so the next call retries. */
export const memoize = <T>(load: () => Promise<T>): (() => Promise<T>) => {
  const memo: { value?: Promise<T> } = {}
  return () => {
    if (memo.value === undefined) {
      memo.value = load()
      memo.value.catch(() => {
        memo.value = undefined
      })
    }
    return memo.value
  }
}

/**
 * Builds `assertSource`, run before any branch creation, before source content is fetched and before EVERY outbound
 * LLM request. Each call reads GitHub (identity, visibility) and the stored policy afresh, so a repository that was
 * removed, renamed over or made private while the job is running stops it before the next request. A rejection is
 * permanent; an unavailable GitHub or policy store throws its own retryable error.
 */
export function createSourceGate(
  deps: ProcessJobDeps,
  job: JobRecord,
  getBlogRepoId: () => number | undefined,
  logger: Logger
): () => Promise<void> {
  const { config, store, client } = deps
  const source = { repoId: job.sourceRepoId, fullName: job.sourceRepoFullName }
  return async () => {
    const verdict = await checkLiveSource({ config, store, client, getBlogRepoId, logger }, source)
    if (!verdict.ok) throw new NonRetryableError(verdict.code, verdict.message)
  }
}

/**
 * Gates each generator call as a whole, whatever its implementation. Generators built by a `GeneratorFactory` also
 * get the gate as `beforeRequest`, which covers the further provider requests a single call may make.
 */
export const gateGenerator = (generator: ArticleGenerator, assertSource: () => Promise<void>): ArticleGenerator => ({
  generateInitialDraft: async (pr, signal, focusNote) => {
    await assertSource()
    return generator.generateInitialDraft(pr, signal, focusNote)
  },
  generateAppendedSection: async (pr, existing, signal, focusNote) => {
    await assertSource()
    return generator.generateAppendedSection(pr, existing, signal, focusNote)
  }
})
