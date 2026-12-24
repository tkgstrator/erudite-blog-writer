/** Argument parsing and usage text for the operational CLI (pure; no I/O). */

import { MAX_DIGEST_NOTE_CHARS } from '@/db/queue-store'
import { GITHUB_OWNER_PATTERN } from '@/github/client-types'
import { REPO_COMMIT_STATUSES, type RepoCommitStatus } from '@/types'

export type CommandName = 'status' | 'replay' | 'retry' | 'backfill' | 'commits'
export type CommitsSubcommand = 'scan' | 'list' | 'generate'

export interface Options {
  readonly json: boolean
  readonly force: boolean
  readonly limit: number
  /** `commits`: look-back window in days (per-subcommand default when absent). */
  readonly days?: number
  /** `commits scan`: branch to scan (defaults to the repository's default branch). */
  readonly branch?: string
  /** `commits list`: status filter. */
  readonly status?: RepoCommitStatus
  /** `commits generate`: select every unwritten commit of the window. */
  readonly allUnwritten: boolean
  /** `commits generate`: explicit SHAs / unique prefixes. */
  readonly shas?: readonly string[]
  /** `replay` / `commits generate`: operator note on the article's content and direction. */
  readonly note?: string
}

export type Parsed =
  | { readonly kind: 'help' }
  | { readonly kind: 'error'; readonly message: string }
  | {
      readonly kind: 'command'
      readonly name: CommandName
      readonly args: readonly string[]
      readonly options: Options
    }

const DEFAULT_BACKFILL_LIMIT = 20
const MAX_BACKFILL_LIMIT = 100
const MAX_DAYS = 365
const REPO_ARG = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/
const SHA_PREFIX = /^[0-9a-fA-F]{7,40}$/
const COMMANDS: readonly CommandName[] = ['status', 'replay', 'retry', 'backfill', 'commits']
const COMMITS_SUBCOMMANDS: readonly CommitsSubcommand[] = ['scan', 'list', 'generate']
/** Flags that consume the next argv entry verbatim (so values such as `--note "-x"` are never parsed as flags). */
const VALUE_FLAGS: readonly string[] = ['--limit', '--days', '--branch', '--status', '--shas', '--note']

export const USAGE = `blogwriter operational CLI

Usage:
  bun run cli <command> [options]

Commands:
  status                              Queue statistics, open drafts and recent failed jobs
  replay <owner/repo> <prNumber> [--note "..."]
                                      Enqueue one merged PR (recovers a missed webhook)
  backfill <owner/repo> [--limit n]   Enqueue recently merged PRs (default ${DEFAULT_BACKFILL_LIMIT}, max ${MAX_BACKFILL_LIMIT})
  retry <jobId>                       Requeue a failed job as pending
  commits scan <owner/repo> [--days 30] [--branch <name>]
                                      Incrementally cache the repository's recent commits from GitHub
  commits scan <owner> [--days 30]    Scan every recently pushed, policy-allowed repository of a user / org
  commits list <owner/repo> [--status unwritten] [--days 30]
                                      List cached commits (newest first)
  commits generate <owner/repo> [--days 7] (--all-unwritten | --shas sha1,sha2) [--note "..."]
                                      Enqueue one blog digest job for the selected cached commits

Options:
  --json         Machine-readable JSON output
  --force        replay/backfill: bypass repository policy (still requires a merged PR; never the blog repo)
  --limit <n>    backfill: maximum number of merged PRs to enqueue
  --note <text>  replay/commits generate: request on the article's content and direction (max ${MAX_DIGEST_NOTE_CHARS} chars)
  -h, --help     Show this help
`

const parseLimit = (raw: string | undefined): number | null => {
  const value = raw === undefined ? Number.NaN : Number(raw)
  return Number.isInteger(value) && value >= 1 && value <= MAX_BACKFILL_LIMIT ? value : null
}

const parseDays = (raw: string | undefined): number | null => {
  const value = raw === undefined || !/^\d{1,3}$/.test(raw) ? Number.NaN : Number(raw)
  return Number.isInteger(value) && value >= 1 && value <= MAX_DAYS ? value : null
}

const isCommand = (value: string | undefined): value is CommandName => COMMANDS.some((name) => name === value)

export const isCommitsSubcommand = (value: string | undefined): value is CommitsSubcommand =>
  COMMITS_SUBCOMMANDS.some((name) => name === value)

interface State {
  json: boolean
  force: boolean
  limit: number
  help: boolean
  bad: string | null
  allUnwritten: boolean
  days?: number
  branch?: string
  status?: RepoCommitStatus
  shas?: readonly string[]
  note?: string
}

/** Applies one value flag; returns an error message or `null`. */
const applyValue = (state: State, flag: string, raw: string | undefined): string | null => {
  if (flag === '--limit') {
    const parsed = parseLimit(raw)
    if (parsed === null) return `--limit must be an integer in 1..${MAX_BACKFILL_LIMIT}`
    state.limit = parsed
  } else if (raw === undefined) return `${flag} requires a value`
  else if (flag === '--days') {
    const parsed = parseDays(raw)
    if (parsed === null) return `--days must be an integer in 1..${MAX_DAYS}`
    state.days = parsed
  } else if (flag === '--branch') {
    if (raw.trim() === '') return '--branch requires a branch name'
    state.branch = raw
  } else if (flag === '--status') {
    const status = REPO_COMMIT_STATUSES.find((candidate) => candidate === raw)
    if (status === undefined) return `--status must be one of ${REPO_COMMIT_STATUSES.join(', ')}`
    state.status = status
  } else if (flag === '--shas') {
    const shas = raw.split(',').map((sha) => sha.trim())
    if (shas.length === 0 || !shas.every((sha) => SHA_PREFIX.test(sha))) {
      return '--shas must be a comma-separated list of 7..40 hex SHAs'
    }
    state.shas = shas
  } else state.note = raw
  return null
}

export function parseArgs(argv: readonly string[]): Parsed {
  const state: State = {
    json: false,
    force: false,
    limit: DEFAULT_BACKFILL_LIMIT,
    help: false,
    bad: null,
    allUnwritten: false
  }
  const positionals: string[] = []
  const consumed = new Set<number>()
  argv.forEach((arg, index) => {
    if (consumed.has(index)) return
    if (VALUE_FLAGS.includes(arg)) {
      consumed.add(index + 1)
      const problem = applyValue(state, arg, argv[index + 1])
      if (problem !== null && state.bad === null) state.bad = problem
    } else if (arg === '--json') state.json = true
    else if (arg === '--force') state.force = true
    else if (arg === '--all-unwritten') state.allUnwritten = true
    else if (arg === '-h' || arg === '--help') state.help = true
    else if (arg.startsWith('-')) state.bad = `Unknown option: ${arg}`
    else positionals.push(arg)
  })
  const [name, ...args] = positionals
  if (state.help || (positionals.length === 0 && state.bad === null)) return { kind: 'help' }
  if (state.bad !== null) return { kind: 'error', message: state.bad }
  if (!isCommand(name)) return { kind: 'error', message: `Unknown command: ${name}` }
  const options: Options = {
    json: state.json,
    force: state.force,
    limit: state.limit,
    allUnwritten: state.allUnwritten,
    ...(state.days === undefined ? {} : { days: state.days }),
    ...(state.branch === undefined ? {} : { branch: state.branch }),
    ...(state.status === undefined ? {} : { status: state.status }),
    ...(state.shas === undefined ? {} : { shas: state.shas }),
    ...(state.note === undefined ? {} : { note: state.note })
  }
  const shape = name === 'commits' ? validateCommits(args, options) : validateShape(name, args, options)
  return shape === null ? { kind: 'command', name, args, options } : { kind: 'error', message: shape }
}

const validateShape = (
  name: Exclude<CommandName, 'commits'>,
  args: readonly string[],
  options: Options
): string | null => {
  const [first, second] = args
  const arity = { status: 0, replay: 2, retry: 1, backfill: 1 }[name]
  if (args.length !== arity) return `'${name}' takes ${arity} argument(s), got ${args.length}`
  if ((name === 'replay' || name === 'backfill') && !REPO_ARG.test(String(first))) {
    return `Expected <owner/repo>, got '${first}'`
  }
  if (name === 'replay' && !/^[1-9][0-9]*$/.test(String(second))) return `Invalid PR number: '${second}'`
  if (name === 'retry' && !/^[1-9][0-9]*$/.test(String(first))) return `Invalid job id: '${first}'`
  if (name !== 'replay' && options.note !== undefined) return `--note only applies to 'replay' and 'commits generate'`
  return null
}

const validateCommits = (args: readonly string[], options: Options): string | null => {
  const [sub, repo] = args
  if (!isCommitsSubcommand(sub)) return `'commits' expects one of ${COMMITS_SUBCOMMANDS.join(', ')}, got '${sub}'`
  if (args.length !== 2) return `'commits ${sub}' takes 1 argument (<owner/repo>), got ${args.length - 1}`
  const ownerScan = sub === 'scan' && GITHUB_OWNER_PATTERN.test(String(repo))
  if (!ownerScan && !REPO_ARG.test(String(repo))) {
    return sub === 'scan' ? `Expected <owner/repo> or <owner>, got '${repo}'` : `Expected <owner/repo>, got '${repo}'`
  }
  if (ownerScan && options.branch !== undefined) return '--branch only applies to a single-repository scan'
  if (sub === 'generate') {
    const selected = (options.allUnwritten ? 1 : 0) + (options.shas === undefined ? 0 : 1)
    if (selected !== 1) return "'commits generate' needs exactly one of --all-unwritten or --shas"
  } else if (options.allUnwritten || options.shas !== undefined || options.note !== undefined) {
    return `--all-unwritten / --shas / --note only apply to 'commits generate'`
  }
  if (sub !== 'scan' && options.branch !== undefined) return `--branch only applies to 'commits scan'`
  if (sub !== 'list' && options.status !== undefined) return `--status only applies to 'commits list'`
  return null
}
