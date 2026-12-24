import type { OwnerScannedRepoDto, OwnerScanResponse, RepoCommitStatus, SyncedRepoSummaryDto } from '@web/lib/types'

export const REPO_PATTERN = /^[A-Za-z0-9_.-]{1,100}\/[A-Za-z0-9_.-]{1,100}$/
export const OWNER_PATTERN = /^[A-Za-z0-9](?:[A-Za-z0-9-]{0,37}[A-Za-z0-9])?$/

export type TargetKind = 'repo' | 'owner' | 'none' | 'invalid'

export const classifyTarget = (text: string): TargetKind => {
  if (text === '') return 'none'
  if (REPO_PATTERN.test(text)) return 'repo'
  if (OWNER_PATTERN.test(text)) return 'owner'
  return 'invalid'
}

/** The repository row opened in the workspace (`branch` is `null` for a configured repo not yet synced). */
export interface RepoSelection {
  readonly repo: string
  readonly branch: string | null
}

export const sameSelection = (current: RepoSelection | null, row: RepoSelection): boolean =>
  current !== null && current.repo === row.repo && current.branch === row.branch

/** Rail order: most unwritten commits first, then most recently synced, then name. */
export const compareRepos = (a: SyncedRepoSummaryDto, b: SyncedRepoSummaryDto): number =>
  b.counts.unwritten - a.counts.unwritten ||
  b.lastSyncedAtMs - a.lastSyncedAtMs ||
  a.sourceRepoFullName.localeCompare(b.sourceRepoFullName)

export const sortRepos = (repos: readonly SyncedRepoSummaryDto[]): readonly SyncedRepoSummaryDto[] =>
  [...repos].sort(compareRepos)

/** The repository opened automatically when nothing is selected yet. */
export const topRepo = (repos: readonly SyncedRepoSummaryDto[]): RepoSelection | null => {
  const top = sortRepos(repos)[0]
  return top === undefined ? null : { repo: top.sourceRepoFullName, branch: top.branchName }
}

export const totalCount = (counts: Readonly<Record<RepoCommitStatus, number>>): number =>
  counts.unwritten + counts.queued + counts.written + counts.ignored

/** `owner/repo` split for the two-line rail rows. */
export const splitRepo = (fullName: string): { readonly owner: string; readonly name: string } => {
  const slash = fullName.indexOf('/')
  return slash < 0
    ? { owner: '', name: fullName }
    : { owner: fullName.slice(0, slash), name: fullName.slice(slash + 1) }
}

/** The repo to show after an owner scan: the first with new commits, else the first that synced. */
export const pickScannedRepo = (result: OwnerScanResponse): OwnerScannedRepoDto | undefined => {
  const withNew = result.repos.find((item) => item.ok && item.newCount > 0)
  return withNew === undefined ? result.repos.find((item) => item.ok) : withNew
}

export const emptyMessage = (hasSelection: boolean, loaded: boolean, failed: boolean): string => {
  if (!hasSelection) return '左の一覧からリポジトリを選ぶと、ここに直近のコミットが表示されます。'
  if (loaded || failed)
    return '該当するコミットはありません。「このリポジトリを再同期」で最新のコミットを取得できます。'
  return '読み込み中...'
}
