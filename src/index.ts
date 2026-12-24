import { resolve } from 'node:path'
import { createSystemClock } from '@/clock'
import { type AppConfig, ConfigError, loadConfig } from '@/config'
import { openDatabase } from '@/db/schema'
import { BlogwriterStore } from '@/db/store'
import { createGitHubAuthProvider } from '@/github/auth'
import { createGitHubClient, type GitHubClient } from '@/github/client'
import { createArticleGenerator } from '@/llm/generator'
import { createModelCatalog } from '@/llm/models'
import { createLlmModel } from '@/llm/provider'
import { createLogger, type Logger } from '@/logger'
import { processJob } from '@/pipeline/process-job'
import { startServer } from '@/server'
import { createWorkerLoop } from '@/worker/loop'

/**
 * Resolves the blog repo id for the webhook self-loop guard (fresh, authenticated read) and warns when
 * `ALLOW_PRIVATE_REPOS=true` while the blog repository is (or cannot be confirmed not to be) public.
 */
async function inspectBlogRepo(config: AppConfig, client: GitHubClient, logger: Logger): Promise<number | undefined> {
  const blogRepo = `${config.blog.owner}/${config.blog.repo}`
  const info = await client.getRepository(config.blog.owner, config.blog.repo, 'blog', { bypassCache: true }).then(
    (repo) => repo,
    (error: unknown) => {
      logger.warn('could not resolve blog repository at startup; self-loop guard falls back to full name', { error })
      return null
    }
  )
  if (config.policy.allowPrivateRepos && (info === null || !info.private)) {
    logger.warn(
      'ALLOW_PRIVATE_REPOS=true while the blog repository is (or may be) public: articles generated from private repositories will be published openly once merged. Review drafts carefully.',
      { blogRepo }
    )
  }
  return info === null ? undefined : info.id
}

async function main(): Promise<void> {
  const config = loadConfig()
  const clock = createSystemClock()
  const logger = createLogger(config.logLevel, clock)
  const db = openDatabase(config.databasePath)
  const store = new BlogwriterStore(db)
  const auth = createGitHubAuthProvider(config, clock)
  const client = createGitHubClient(auth, config, clock, logger)
  const state: { blogRepoId: number | undefined } = { blogRepoId: undefined }
  // Agent/LLM settings are resolved per job, so overrides saved through the admin API apply to the next job.
  const deps = {
    config,
    store,
    client,
    clock,
    logger,
    createGenerator: (llm: AppConfig['llm'], stylePrompt: string | undefined) =>
      createArticleGenerator(createLlmModel(llm), llm, stylePrompt)
  }
  // Non-blocking live model discovery (env credentials only); failures are logged, never fatal.
  const modelCatalog = createModelCatalog({ config, clock, logger: logger.child({ component: 'models' }) })
  modelCatalog.warm()
  state.blogRepoId = await inspectBlogRepo(config, client, logger)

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
    getBlogRepoId: () => state.blogRepoId,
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
