import { describe, expect, test } from 'bun:test'
import {
  buildPrPromptContext,
  DEFAULT_DIFF_BUDGETS,
  isNoisyPath,
  pathTier,
  type RawPrData,
  TRUNCATION_MARKER
} from '@/github/diff-budget'
import type { GitHubCommit, GitHubFileStatus, GitHubPrDetails, GitHubPrFile } from '@/types'

const repo = { id: 1, fullName: 'owner/repo' }

const makePr = (overrides: Partial<GitHubPrDetails> = {}): GitHubPrDetails => ({
  number: 7,
  title: 'Add feature',
  body: 'Body text',
  htmlUrl: 'https://github.com/owner/repo/pull/7',
  state: 'closed',
  draft: false,
  mergedAt: '2026-12-20T00:00:00Z',
  user: { id: 9, login: 'dev', type: 'User' },
  headRepoId: 1,
  head: { ref: 'feat', sha: 'a'.repeat(40), repo },
  base: { ref: 'main', sha: 'b'.repeat(40), repo },
  merged: true,
  mergeCommitSha: 'c'.repeat(40),
  labels: ['feature'],
  commits: 1,
  additions: 1,
  deletions: 0,
  changedFiles: 1,
  ...overrides
})

const file = (
  filename: string,
  patch: string | null = '@@ -1 +1 @@\n-a\n+b',
  status: GitHubFileStatus = 'modified'
): GitHubPrFile => ({
  filename,
  status,
  additions: 3,
  deletions: 1,
  changes: 4,
  ...(patch === null ? {} : { patch })
})

const commit = (message: string): GitHubCommit => ({ sha: 'd'.repeat(40), message, authorName: 'a', authorLogin: 'a' })

const build = (files: readonly GitHubPrFile[], extra: Partial<RawPrData> = {}, pr = makePr()) =>
  buildPrPromptContext({ sourceRepoFullName: 'owner/repo', pr, commits: [], files, ...extra })

describe('buildPrPromptContext', () => {
  test('maps PR metadata and keeps ordinary patches', () => {
    const ctx = build([file('src/index.ts')])
    expect(ctx).toMatchObject({
      sourceRepoFullName: 'owner/repo',
      prNumber: 7,
      prTitle: 'Add feature',
      prBody: 'Body text',
      authorLogin: 'dev',
      baseBranch: 'main',
      mergedAtIso: '2026-12-20T00:00:00Z',
      labels: ['feature']
    })
    expect(ctx.patches.map((p) => p.path)).toEqual(['src/index.ts'])
    expect(ctx.fileManifest).toEqual(['[modified] src/index.ts (+3/-1)'])
    expect(ctx.stats).toMatchObject({ totalFiles: 1, includedPatches: 1, omittedFiles: 0, omittedSensitiveFiles: 0 })
  })

  test('omits the patch of a file renamed away from a sensitive path', () => {
    const renamed: GitHubPrFile = {
      ...file('docs/notes.txt', '+MY_CUSTOM_DB_PASS_VALUE_999', 'renamed'),
      previousFilename: '.env.production'
    }
    const ctx = build([renamed, file('src/a.ts')])
    expect(ctx.patches.map((p) => p.path)).toEqual(['src/a.ts'])
    expect(JSON.stringify(ctx)).not.toContain('MY_CUSTOM_DB_PASS_VALUE_999')
    expect(ctx.fileManifest).toContain('[renamed] docs/notes.txt (sensitive file omitted)')
    expect(ctx.stats.omittedSensitiveFiles).toBe(1)
  })

  test('never leaks sensitive files: no patch, manifest marks them omitted', () => {
    const secretPatch = '+API_KEY=abcdefghijklmnop'
    const ctx = build([file('.env', secretPatch), file('certs/server.pem', secretPatch), file('src/a.ts')])
    expect(ctx.patches.map((p) => p.path)).toEqual(['src/a.ts'])
    expect(JSON.stringify(ctx)).not.toContain('abcdefghijklmnop')
    expect(ctx.fileManifest).toContain('[modified] .env (sensitive file omitted)')
    expect(
      ctx.fileManifest.some((line) => line.includes('server.pem') && line.includes('sensitive file omitted'))
    ).toBe(true)
    expect(ctx.stats.omittedSensitiveFiles).toBe(2)
  })

  test.each([
    'bun.lock',
    'package-lock.json',
    'yarn.lock',
    'pnpm-lock.yaml',
    'Cargo.lock',
    'go.sum',
    'uv.lock',
    'apps/web/pnpm-lock.yaml',
    'dist/app.js',
    'build/out.txt',
    'public/app.min.js',
    'styles/site.min.css',
    'bundle.js.map',
    'tests/__snapshots__/a.snap',
    'logo.png',
    'font.woff2',
    'archive.zip',
    'api.pb.go'
  ])('excludes noisy file %s from patches', (name) => {
    const ctx = build([file(name), file('src/keep.ts')])
    expect(ctx.patches.map((p) => p.path)).toEqual(['src/keep.ts'])
    expect(isNoisyPath(name)).toBe(true)
  })

  test('skips files without a patch (binary / oversized) but lists them in the manifest', () => {
    const ctx = build([file('src/big.ts', null), file('src/ok.ts')])
    expect(ctx.patches.map((p) => p.path)).toEqual(['src/ok.ts'])
    expect(ctx.fileManifest).toHaveLength(2)
    expect(ctx.stats.omittedFiles).toBe(1)
  })

  test('prioritizes docs/source over tests over other, and added/modified over removed', () => {
    const ctx = build([
      file('misc/other.txt'),
      file('tests/a.test.ts'),
      file('src/removed.ts', '@@\n-x', 'removed'),
      file('src/added.ts', '@@\n+x', 'added'),
      file('README.md')
    ])
    expect(ctx.patches.map((p) => p.path)).toEqual([
      'README.md',
      'src/added.ts',
      'src/removed.ts',
      'tests/a.test.ts',
      'misc/other.txt'
    ])
    expect(pathTier('package.json')).toBe(0)
    expect(pathTier('docs/guide.md')).toBe(0)
    expect(pathTier('lib/x.rb')).toBe(0)
    expect(pathTier('Sources/App/main.swift')).toBe(0)
    expect(pathTier('foo/bar_test.go')).toBe(1)
    expect(pathTier('scripts/run.sh')).toBe(2)
  })

  test('truncates each patch to 4,000 chars with a marker', () => {
    const ctx = build([file('src/long.ts', 'x'.repeat(10_000))])
    const [patch] = ctx.patches
    expect(patch?.patch.length).toBe(DEFAULT_DIFF_BUDGETS.maxFileDiffChars)
    expect(patch?.patch.endsWith(TRUNCATION_MARKER)).toBe(true)
    expect(patch?.truncated).toBe(true)
    expect(ctx.stats.truncated).toBe(true)
  })

  test('does not truncate patches within the per-file budget', () => {
    const ctx = build([file('src/exact.ts', 'y'.repeat(4000))])
    expect(ctx.patches[0]?.truncated).toBe(false)
    expect(ctx.patches[0]?.patch).toHaveLength(4000)
  })

  test('caps total patch chars at 24,000 and drops the remaining files', () => {
    const files = Array.from({ length: 12 }, (_v, i) => file(`src/f${i}.ts`, 'z'.repeat(4000)))
    const ctx = build(files)
    const total = ctx.patches.reduce((sum, p) => sum + p.patch.length, 0)
    expect(total).toBeLessThanOrEqual(DEFAULT_DIFF_BUDGETS.maxTotalDiffChars)
    expect(ctx.patches.length).toBeLessThan(12)
    expect(ctx.stats.omittedFiles).toBe(12 - ctx.patches.length)
    expect(ctx.fileManifest).toHaveLength(12)
  })

  test('shrinks the last patch to fit the remaining total budget', () => {
    const files = [
      ...Array.from({ length: 5 }, (_v, i) => file(`src/f${i}.ts`, 'z'.repeat(4000))),
      file('src/last.ts', 'q'.repeat(4000))
    ]
    const ctx = build(files, {}, makePr())
    const total = ctx.patches.reduce((sum, p) => sum + p.patch.length, 0)
    expect(total).toBeLessThanOrEqual(24_000)
    expect(ctx.patches).toHaveLength(6)
  })

  test('manifest is capped at 100 entries with an overflow line', () => {
    const files = Array.from({ length: 130 }, (_v, i) => file(`src/f${i}.ts`))
    const ctx = build(files)
    expect(ctx.fileManifest).toHaveLength(101)
    expect(ctx.fileManifest.at(-1)).toBe('… and 30 more files')
    expect(ctx.stats.truncated).toBe(true)
  })

  test('redacts secrets in title, body, commits, labels, manifest and patches', () => {
    const token = `ghp_${'A1b2C3d4E5'.repeat(4)}`
    const pr = makePr({ title: `Rotate ${token}`, body: `Body AKIAIOSFODNN7EXAMPLE`, labels: [`label-${token}`] })
    const ctx = build(
      [file('src/a.ts', `+const k = "${token}"`), file(`src/${token}.ts`, '+x')],
      { commits: [commit(`fix ${token}`)] },
      pr
    )
    const serialized = JSON.stringify(ctx)
    expect(serialized).not.toContain(token)
    expect(serialized).not.toContain('AKIAIOSFODNN7EXAMPLE')
    expect(serialized).toContain('[REDACTED_SECRET]')
  })

  test('enforces PR body and commit budgets', () => {
    const ctx = build(
      [file('src/a.ts')],
      { commits: Array.from({ length: 50 }, () => commit('m'.repeat(200))) },
      makePr({ body: 'b'.repeat(20_000) })
    )
    expect(ctx.prBody.length).toBeLessThanOrEqual(DEFAULT_DIFF_BUDGETS.maxPrBodyChars)
    expect(ctx.stats.truncated).toBe(true)
    expect(ctx.commitMessages.join('').length).toBeLessThanOrEqual(DEFAULT_DIFF_BUDGETS.maxCommitsChars)
    expect(ctx.commitMessages.length).toBeGreaterThan(0)
  })

  test('handles null body, null user, null mergedAt and blank commit messages', () => {
    const ctx = build([], { commits: [commit('   ')] }, makePr({ body: null, user: null, mergedAt: null }))
    expect(ctx.prBody).toBe('')
    expect(ctx.authorLogin).toBeNull()
    expect(ctx.mergedAtIso).toBe('')
    expect(ctx.commitMessages).toEqual([])
    expect(ctx.patches).toEqual([])
    expect(ctx.stats).toMatchObject({ totalFiles: 0, truncated: false })
  })

  test('honours custom budgets', () => {
    const ctx = buildPrPromptContext(
      {
        sourceRepoFullName: 'o/r',
        pr: makePr(),
        commits: [],
        files: [file('src/a.ts', 'x'.repeat(500)), file('src/b.ts', 'y'.repeat(500))]
      },
      { ...DEFAULT_DIFF_BUDGETS, maxFileDiffChars: 100, maxTotalDiffChars: 150, maxManifestEntries: 1 }
    )
    expect(ctx.patches.reduce((sum, p) => sum + p.patch.length, 0)).toBeLessThanOrEqual(150)
    expect(ctx.fileManifest).toHaveLength(2)
  })
})
