import { describe, expect, test } from 'bun:test'
import { createCommitScript, csha, item, ownerRepo, withCommitApi } from '@tests/commits-harness'
import { FakeGitHub, SOURCE } from '@tests/fake-github'
import { makeConfig } from '@tests/pipeline-harness'
import { openMemory } from '@tests/store-harness'
import { must } from '@tests/support'
import { type CliDeps, type CliRuntime, runCli } from '@/cli'
import { parseArgs } from '@/cli-args'
import { createManualClock } from '@/clock'
import type { GitHubClient } from '@/github/client-types'

const NOW = Date.parse('2026-12-20T00:00:00Z')
const HOUR = 3_600_000
const REPO = `${SOURCE.owner}/${SOURCE.repo}`

const setup = (options: { readonly withCommits?: boolean; readonly env?: Record<string, string> } = {}) => {
  const harness = openMemory()
  const script = createCommitScript()
  script.branch = [5, 4, 3, 2, 1].map((n) => item(n, { parent: n === 1 ? null : n - 1, at: NOW - (6 - n) * HOUR }))
  const base = new FakeGitHub().client()
  const client: GitHubClient = options.withCommits === false ? base : withCommitApi(base, script)
  const out: string[] = []
  const err: string[] = []
  const runtime: CliRuntime = {
    config: makeConfig(options.env),
    db: must(harness.dbs[0], 'database'),
    store: harness.a,
    client,
    close: () => undefined
  }
  const deps: CliDeps = {
    out: (line) => out.push(line),
    err: (line) => err.push(line),
    clock: createManualClock(NOW),
    open: () => runtime
  }
  const run = (argv: readonly string[]) => runCli(argv, deps)
  return { store: harness.a, out, err, run, script }
}

describe('cli commits: argument parsing', () => {
  test.each([
    [['commits'], "'commits' expects one of"],
    [['commits', 'bogus', REPO], "'commits' expects one of"],
    [['commits', 'scan'], 'takes 1 argument'],
    [['commits', 'scan', 'bad_owner'], 'Expected <owner/repo> or <owner>'],
    [['commits', 'list', 'not-a-repo'], 'Expected <owner/repo>'],
    [['commits', 'scan', 'acme', '--branch', 'main'], 'single-repository scan'],
    [['commits', 'generate', REPO], 'exactly one of --all-unwritten or --shas'],
    [['commits', 'generate', REPO, '--all-unwritten', '--shas', 'abcdef1'], 'exactly one of'],
    [['commits', 'list', REPO, '--branch', 'main'], "--branch only applies to 'commits scan'"],
    [['commits', 'scan', REPO, '--status', 'queued'], "--status only applies to 'commits list'"],
    [['commits', 'list', REPO, '--note', 'x'], "only apply to 'commits generate'"],
    [['commits', 'list', REPO, '--status', 'bogus'], '--status must be one of'],
    [['commits', 'list', REPO, '--days', '0'], '--days must be an integer'],
    [['commits', 'generate', REPO, '--shas', 'zz'], '--shas must be'],
    [['commits', 'generate', REPO, '--note'], '--note requires a value']
  ])('rejects %j', async (argv, message) => {
    const s = setup()
    expect(await s.run(argv)).toBe(1)
    expect(s.err.join('\n')).toContain(message)
  })

  test('value flags consume their value verbatim (a note may start with a dash)', () => {
    const parsed = parseArgs(['commits', 'generate', REPO, '--note', '--force is not a flag here', '--all-unwritten'])
    expect(parsed).toMatchObject({
      kind: 'command',
      name: 'commits',
      args: ['generate', REPO],
      options: { note: '--force is not a flag here', allUnwritten: true, force: false }
    })
  })
})

describe('cli commits: scan / list / generate', () => {
  test('scan caches commits and list prints them newest first', async () => {
    const s = setup()
    expect(await s.run(['commits', 'scan', REPO, '--days', '10'])).toBe(0)
    expect(s.out.join('\n')).toContain(`Scanned ${REPO}@main (initial)`)
    expect(s.out.join('\n')).toContain('5 fetched: 5 new, 0 updated')
    expect(s.script.listCalls[0]?.since).toBe('2026-12-10T00:00:00.000Z')
    s.out.length = 0
    expect(await s.run(['commits', 'list', REPO, '--status', 'unwritten'])).toBe(0)
    expect(s.out[0]).toBe(`${REPO}: 5 commit(s)`)
    expect(s.out[1]).toContain(`${csha(5).slice(0, 7)} 2026-12-19T23:00:00.000Z [unwritten] feat: change 5`)
  })

  test('scan --json, a denied repository, and a client without the commit API', async () => {
    const s = setup()
    expect(await s.run(['commits', 'scan', REPO, '--json'])).toBe(0)
    expect(JSON.parse(s.out.join('\n'))).toMatchObject({ ok: true, mode: 'initial', repoId: SOURCE.id })
    const denied = setup({ env: { ALLOWED_REPOS: 'someone/else' } })
    expect(await denied.run(['commits', 'scan', REPO])).toBe(1)
    expect(denied.err.join('\n')).toContain('repo_not_allowed')
    const plain = setup({ withCommits: false })
    expect(await plain.run(['commits', 'scan', REPO])).toBe(1)
    expect(plain.err.join('\n')).toContain('commit API')
  })

  test('list redacts secret-like tokens in commit messages (human and --json output)', async () => {
    const s = setup()
    const token = 'ghp_abcdefghijklmnopqrstuvwxyz0123456789'
    const leaky = item(1, { parent: null, headline: `fix: leaked ${token}`, at: NOW - HOUR })
    s.script.branch = [{ ...leaky, messageBody: `body ${token}` }]
    expect(await s.run(['commits', 'scan', REPO])).toBe(0)
    s.out.length = 0
    expect(await s.run(['commits', 'list', REPO])).toBe(0)
    expect(s.out.join('\n')).toContain('fix: leaked')
    s.out.length = 0
    expect(await s.run(['commits', 'list', REPO, '--json'])).toBe(0)
    const json = JSON.parse(s.out.join('\n'))
    expect(json.commits[0].messageHeadline).toContain('fix: leaked')
    expect(json.commits[0].messageBody).toContain('body ')
    expect(JSON.stringify(json)).not.toContain(token)
  })

  test('list / generate before any scan explain how to fix it', async () => {
    const s = setup()
    expect(await s.run(['commits', 'list', REPO])).toBe(1)
    expect(s.err.join('\n')).toContain("run 'commits scan' first")
  })

  test('generate --all-unwritten enqueues one digest; a repeat is a duplicate', async () => {
    const s = setup()
    await s.run(['commits', 'scan', REPO])
    expect(await s.run(['commits', 'generate', REPO, '--all-unwritten', '--note', 'focus: API'])).toBe(0)
    expect(s.out.at(-1)).toMatch(/^Commit digest enqueued as job #\d+ \(5 commits\)$/)
    const [job] = s.store.listJobs()
    expect(job).toMatchObject({
      jobKind: 'commit_digest',
      digestNote: 'focus: API',
      commitShas: [1, 2, 3, 4, 5].map(csha)
    })
    expect(await s.run(['commits', 'generate', REPO, '--all-unwritten'])).toBe(1)
    expect(s.err.join('\n')).toContain('No unwritten commits')
    expect(await s.run(['commits', 'generate', REPO, '--shas', [1, 2, 3, 4, 5].map(csha).join(',')])).toBe(0)
    expect(s.out.at(-1)).toContain('Duplicate: already queued')
  })

  test('generate --shas resolves unique prefixes and reports conflicts', async () => {
    const s = setup()
    await s.run(['commits', 'scan', REPO])
    s.out.length = 0
    expect(await s.run(['commits', 'generate', REPO, '--shas', csha(2), '--json'])).toBe(0)
    expect(JSON.parse(s.out.join('\n'))).toMatchObject({ kind: 'accepted', commitCount: 1 })
    // Every fixture SHA shares a long common prefix: a short prefix is ambiguous.
    expect(await s.run(['commits', 'generate', REPO, '--shas', csha(3).slice(0, 7)])).toBe(1)
    expect(s.err.join('\n')).toContain('matches 5 cached commit(s)')
    expect(await s.run(['commits', 'generate', REPO, '--shas', `${csha(2)},${csha(3)}`])).toBe(1)
    expect(s.err.join('\n')).toContain(`commits_already_queued: ${csha(2)}`)
    const note = 'ghp_abcdefghijklmnopqrstuvwxyz0123456789'
    expect(await s.run(['commits', 'generate', REPO, '--shas', csha(4), '--note', note])).toBe(1)
    expect(s.err.join('\n')).toContain('secret-like token')
  })

  test('status shows digest jobs as "(commits)" instead of "#0"', async () => {
    const s = setup()
    await s.run(['commits', 'scan', REPO])
    await s.run(['commits', 'generate', REPO, '--shas', csha(1)])
    const claimed = must(s.store.claimNextJob('w', NOW, 60_000), 'claimed digest')
    s.store.failJob(claimed.job.id, claimed.claimToken, NOW, { code: 'BOOM', message: 'failed' })
    s.out.length = 0
    expect(await s.run(['status'])).toBe(0)
    const line = must(
      s.out.find((l) => l.includes('BOOM')),
      'failed job line'
    )
    expect(line).toContain(`${REPO} (commits) BOOM`)
    expect(line).not.toContain('#0')
  })

  test('scan <owner> batches every eligible repository (human and --json); unknown owners fail cleanly', async () => {
    const s = setup({ env: { ALLOWED_REPOS: 'acme/*' } })
    s.script.owners.set('acme', [
      ownerRepo('acme/app', { id: 401, pushedAtMs: NOW - HOUR }),
      ownerRepo('acme/broken', { id: 402, pushedAtMs: NOW - 2 * HOUR }),
      ownerRepo('acme/old', { id: 403, pushedAtMs: NOW - 90 * 86_400_000 })
    ])
    s.script.failingRepos.add('acme/broken')
    expect(await s.run(['commits', 'scan', 'acme'])).toBe(0)
    expect(s.out.join('\n')).toContain('Scanned 2 of 2 eligible repositories of acme')
    expect(s.out.join('\n')).toContain('3 discovered; skipped 1 idle, 0 by policy, 0 forks')
    expect(s.out.join('\n')).toContain('acme/app@main: 5 fetched, 5 new')
    expect(s.err.join('\n')).toContain('acme/broken: failed (scan_failed)')
    s.out.length = 0
    expect(await s.run(['commits', 'scan', 'acme', '--json'])).toBe(0)
    expect(JSON.parse(s.out.join('\n'))).toMatchObject({ ok: true, owner: 'acme', eligibleRepos: 2 })
    expect(await s.run(['commits', 'scan', 'nobody'])).toBe(1)
    expect(s.err.join('\n')).toContain("GitHub owner 'nobody' was not found")
  })
})
