import { resolve } from 'node:path'
import { createSystemClock } from '@/clock'
import { type AppConfig, ConfigError, loadConfig } from '@/config'
import { openDatabase } from '@/db/schema'
import { BlogwriterStore } from '@/db/store'
import { createGitHubAuthProvider } from '@/github/auth'
import { createGitHubClient, type GitHubClient } from '@/github/client'
import type { GitHubRepoInfo } from '@/github/schemas'
import { createModelCatalog } from '@/llm/models'
import { createLogger, type Logger } from '@/logger'
import { processJob } from '@/pipeline/process-job'
import { startServer } from '@/server'
import { allowsAnyPrivateRepo, type EffectiveRepoPolicy, resolveEffectiveRepoPolicy } from '@/settings/repo-policy'
import { createWorkerLoop } from '@/worker/loop'

/** The warning below is advisory: an unreadable policy must not stop the process (enforcement still fails closed). */
const readPolicyForWarning = (
  config: AppConfig,
  store: BlogwriterStore,
  logger: Logger
): EffectiveRepoPolicy | null => {
  try {
    return resolveEffectiveRepoPolicy(config, store, logger)
  } catch (error) {
    logger.warn('could not read the repository policy at startup', { error })
    return null
  }
}

/**
 * Resolves the blog repo (id for the webhook self-loop guard, visibility for the policy UI; fresh, authenticated
 * read) and warns when private sources are allowed while the blog repository is (or may be) public.
 */
async function inspectBlogRepo(
  config: AppConfig,
  store: BlogwriterStore,
  client: GitHubClient,
  logger: Logger
): Promise<GitHubRepoInfo | null> {
  const blogRepo = `${config.blog.owner}/${config.blog.repo}`
  const info = await client.getRepository(config.blog.owner, config.blog.repo, 'blog', { bypassCache: true }).then(
    (repo) => repo,
    (error: unknown) => {
      logger.warn('could not resolve blog repository at startup; self-loop guard falls back to full name', { error })
      return null
    }
  )
  const policy = readPolicyForWarning(config, store, logger)
  if (policy !== null && allowsAnyPrivateRepo(policy) && (info === null || !info.private)) {
    logger.warn(
      'private source repositories are allowed while the blog repository is (or may be) public: articles generated from private repositories will be published openly once merged. Review drafts carefully.',
      { blogRepo, policySource: policy.source }
    )
  }
  return info
}

async function main(): Promise<void> {
  const config = loadConfig()
  const clock = createSystemClock()
  const logger = createLogger(config.logLevel, clock)
  const db = openDatabase(config.databasePath)
  const store = new BlogwriterStore(db)
  const auth = createGitHubAuthProvider(config, clock)
  const client = createGitHubClient(auth, config, clock, logger)
  // Agent/LLM settings are resolved per job, so overrides saved through the admin API apply to the next job.
  const deps = { config, store, client, clock, logger }
  // Non-blocking live model discovery (env credentials only); failures are logged, never fatal.
  const modelCatalog = createModelCatalog({ config, clock, logger: logger.child({ component: 'models' }) })
  modelCatalog.warm()
  const blogRepo = await inspectBlogRepo(config, store, client, logger)

  const worker = createWorkerLoop({
    store,
    clock,
    logger: logger.child({ component: 'worker' }),
    concurrency: config.worker.concurrency,
    leaseMs: config.worker.leaseMs,
    process: (job, claimToken, signal, markExternalWriteStarted) =>
      processJob(deps, job, claimToken, signal, markExternalWriteStarted)
  })
  const shutdown = { requested: false }
  const server = startServer({
    config,
    store,
    clock,
    logger: logger.child({ component: 'http' }),
    githubClient: client,
    getBlogRepoId: () => blogRepo?.id,
    getBlogRepoPrivate: () => blogRepo?.private,
    staticWebDir: resolve(process.cwd(), 'dist/web'),
    onJobEnqueued: () => worker.notify(),
    isShuttingDown: () => shutdown.requested,
    modelCatalog
  })
  worker.start()
  logger.info('blogwriter started', {
    blogRepo: `${config.blog.owner}/${config.blog.repo}`,
    concurrency: config.worker.concurrency
  })

  const onSignal = async (signal: string): Promise<void> => {
    if (shutdown.requested) return
    shutdown.requested = true
    logger.info('shutdown requested; draining worker', { signal, graceMs: config.worker.shutdownGraceMs })
    try {
      await worker.stop(config.worker.shutdownGraceMs)
      await server.stop()
      db.close()
      logger.info('shutdown complete')
      process.exit(0)
    } catch (error) {
      logger.error('shutdown failed', { error })
      process.exit(1)
    }
  }
  process.on('SIGINT', () => void onSignal('SIGINT'))
  process.on('SIGTERM', () => void onSignal('SIGTERM'))
}

main().catch((error: unknown) => {
  const message = error instanceof ConfigError ? error.message : error instanceof Error ? error.message : String(error)
  process.stderr.write(`${JSON.stringify({ level: 'error', msg: 'blogwriter failed to start', error: message })}\n`)
  process.exit(1)
})
