import {
  classifyTarget,
  pickScannedRepo,
  type RepoSelection,
  sameSelection,
  topRepo
} from '@web/components/commit-target'
import { isSelectable } from '@web/components/commits-table'
import { GitHubIcon } from '@web/components/provider-icon'
import { type ApiClient, type CommitListParams, describeApiError } from '@web/lib/api-client'
import type {
  CommitReposResponse,
  CommitScanResponse,
  OwnerScanResponse,
  RepoCommitDto,
  RepoCommitStatus
} from '@web/lib/types'
import { createElement, useCallback, useEffect, useRef, useState } from 'react'
import { toast } from 'sonner'

export type Days = '7' | '14' | '30'
export type CommitFilter = RepoCommitStatus | 'all'

export const MAX_SELECT = 100

const selectionKey = (repo: string | null, branch: string | null): string | null =>
  repo === null ? null : branch === null ? repo : `${repo}#${branch}`

const failAction = (caught: unknown, id?: string): void => {
  toast.error('操作に失敗しました', { description: describeApiError(caught), id })
}

const githubIcon = () => createElement(GitHubIcon, { className: 'size-4' })

const announceScan = (res: CommitScanResponse): void => {
  toast.success('同期が完了しました', {
    description: `新規 ${res.newCount} 件 / 取得 ${res.syncedCount} 件${res.truncated ? ' (上限で打ち切り)' : ''}`,
    icon: githubIcon()
  })
}

const announceOwnerScan = (res: OwnerScanResponse): void => {
  const totalNew = res.repos.reduce((sum, item) => sum + item.newCount, 0)
  toast.success(`${res.owner} を一括同期しました`, {
    description: `${res.repos.length} リポジトリ / 新規コミット計 ${totalNew} 件`,
    icon: githubIcon()
  })
}

/** All state of the Commits tab: synced repository rail, the selected repository's commits and the digest action. */
export function useCommitsWorkspace(client: ApiClient, onOpenQueue: () => void) {
  const [repos, setRepos] = useState<CommitReposResponse | null>(null)
  const [reposError, setReposError] = useState<string | null>(null)
  const [refreshing, setRefreshing] = useState(false)
  const [selection, setSelection] = useState<RepoSelection | null>(null)
  const [days, setDays] = useState<Days>('14')
  const [filter, setFilter] = useState<CommitFilter>('unwritten')
  const [commits, setCommits] = useState<readonly RepoCommitDto[]>([])
  const [loadedKey, setLoadedKey] = useState<string | null>(null)
  const [selected, setSelected] = useState<readonly string[]>([])
  const [note, setNote] = useState('')
  const [syncing, setSyncing] = useState(false)
  const [busy, setBusy] = useState(false)
  // Not rendered: only lets the empty state stop saying "読み込み中..." after a failed fetch.
  const [listFailed, setListFailed] = useState(false)
  const [reloadTick, setReloadTick] = useState(0)

  const selRepo = selection === null ? null : selection.repo
  const selBranch = selection === null ? null : selection.branch
  const currentKey = selectionKey(selRepo, selBranch)
  // Counts and commits are repo-wide; only a repository synced on several branches is narrowed to the open row.
  const multiBranch =
    repos !== null && selRepo !== null && repos.repos.filter((item) => item.sourceRepoFullName === selRepo).length > 1
  const listBranch = multiBranch ? selBranch : null
  const selectionRef = useRef<RepoSelection | null>(null)

  useEffect(() => {
    selectionRef.current = selection
  }, [selection])
  const showing = currentKey !== null && loadedKey === currentKey

  const reload = useCallback(() => setReloadTick((tick) => tick + 1), [])

  useEffect(() => {
    if (reloadTick < 0) return undefined
    const guard = { active: true }
    setRefreshing(true)
    client
      .listCommitRepos()
      .then((result) => {
        if (!guard.active) return
        setRepos(result)
        setReposError(null)
        // Like the Drafts rail, land straight on the busiest repository instead of an empty pane.
        setSelection((current) => (current === null ? topRepo(result.repos) : current))
      })
      .catch((caught: unknown) => {
        if (guard.active) setReposError(describeApiError(caught))
      })
      .finally(() => {
        if (guard.active) setRefreshing(false)
      })
    return () => {
      guard.active = false
    }
  }, [client, reloadTick])

  useEffect(() => {
    if (selRepo === null || reloadTick < 0) return undefined
    const guard = { active: true }
    const params: CommitListParams = {
      repo: selRepo,
      days: Number(days),
      ...(filter === 'all' ? {} : { status: filter }),
      ...(listBranch === null ? {} : { branch: listBranch })
    }
    client
      .listCommits(params)
      .then((result) => {
        if (!guard.active) return
        setCommits(result.commits)
        setLoadedKey(selectionKey(selRepo, selBranch))
        setSelected((current) => current.filter((sha) => result.commits.some((c) => c.sha === sha && isSelectable(c))))
        setListFailed(false)
      })
      .catch((caught: unknown) => {
        if (!guard.active) return
        setCommits([])
        setLoadedKey(null)
        setSelected([])
        setListFailed(true)
        failAction(caught, 'commits-list')
      })
    return () => {
      guard.active = false
    }
  }, [client, selRepo, selBranch, listBranch, days, filter, reloadTick])

  /** Opens a repository; re-picking the open one keeps its view (a sync calls `reload()` to refetch). */
  const select = (next: RepoSelection) => {
    if (sameSelection(selectionRef.current, next)) return
    selectionRef.current = next
    setCommits([])
    setLoadedKey(null)
    setSelected([])
    setNote('')
    setListFailed(false)
    setSelection(next)
  }

  const runSync = async (task: () => Promise<void>) => {
    if (syncing) return
    setSyncing(true)
    try {
      await task()
      reload()
    } catch (caught) {
      toast.error('同期に失敗しました', { description: describeApiError(caught) })
    } finally {
      setSyncing(false)
    }
  }

  /** Sidebar form: `owner` scans every recently active repository, `owner/repo` scans one and opens it. */
  const syncTarget = (target: string) => {
    const kind = classifyTarget(target)
    if (kind === 'owner') {
      const started = selectionRef.current
      return runSync(async () => {
        const result = await client.scanOwnerCommits({ owner: target, days: Number(days) })
        const next = pickScannedRepo(result)
        // Never yank the user away from a repository they opened while the scan was running.
        if (next !== undefined && selectionRef.current === started) select({ repo: next.repo, branch: next.branch })
        announceOwnerScan(result)
      })
    }
    if (kind !== 'repo') return Promise.resolve()
    const started = selectionRef.current
    return runSync(async () => {
      const result = await client.scanCommits({ repo: target, days: Number(days) })
      if (selectionRef.current === started) select({ repo: result.repo, branch: result.branch })
      announceScan(result)
    })
  }

  /** Toolbar: re-scan the repository currently open in the workspace. */
  const resyncSelected = () => {
    if (selRepo === null) return Promise.resolve()
    const started = selectionRef.current
    return runSync(async () => {
      const result = await client.scanCommits(
        selBranch === null
          ? { repo: selRepo, days: Number(days) }
          : { repo: selRepo, days: Number(days), branch: selBranch }
      )
      announceScan(result)
      if (selectionRef.current !== started) return
      if (selBranch === null) select({ repo: result.repo, branch: result.branch })
    })
  }

  const toggle = (sha: string) =>
    setSelected((current) =>
      current.includes(sha)
        ? current.filter((item) => item !== sha)
        : current.length < MAX_SELECT
          ? [...current, sha]
          : current
    )

  const selectUnwritten = () =>
    setSelected(
      commits
        .filter((commit) => commit.status === 'unwritten')
        .slice(0, MAX_SELECT)
        .map((commit) => commit.sha)
    )

  const toggleAll = () =>
    setSelected((current) => {
      const capped = commits
        .filter(isSelectable)
        .slice(0, MAX_SELECT)
        .map((commit) => commit.sha)
      return capped.length > 0 && capped.every((sha) => current.includes(sha)) ? [] : capped
    })

  const clearSelected = () => setSelected([])

  const setStatus = async (sha: string, status: 'unwritten' | 'ignored') => {
    const row = commits.find((commit) => commit.sha === sha)
    if (row === undefined) return
    setBusy(true)
    try {
      await client.updateCommitStatus({ repoId: row.sourceRepoId, shas: [sha], status })
      toast.info(status === 'ignored' ? 'コミットを無視しました' : '未執筆に戻しました')
      reload()
    } catch (caught) {
      failAction(caught)
    } finally {
      setBusy(false)
    }
  }

  const generate = async () => {
    const first = commits.find((commit) => selected.includes(commit.sha))
    if (!showing || first === undefined || busy) return
    setBusy(true)
    try {
      const trimmed = note.trim()
      const result = await client.generateFromCommits(
        trimmed === ''
          ? { repoId: first.sourceRepoId, shas: selected }
          : { repoId: first.sourceRepoId, shas: selected, note: trimmed }
      )
      setSelected([])
      setNote('')
      const action = { label: 'キューを開く', onClick: onOpenQueue }
      if (result.status === 'accepted') toast.success('記事生成をキューに投入しました', { action, icon: githubIcon() })
      else toast.info('すでに投入済みです', { action, icon: githubIcon() })
      reload()
    } catch (caught) {
      failAction(caught)
    } finally {
      setBusy(false)
    }
  }

  return {
    repos,
    reposError,
    refreshing,
    selection,
    days,
    filter,
    commits,
    showing,
    selected,
    note,
    syncing,
    busy,
    listFailed,
    reload,
    select,
    setDays,
    setFilter,
    setNote,
    syncTarget,
    resyncSelected,
    toggle,
    selectUnwritten,
    toggleAll,
    clearSelected,
    setStatus,
    generate
  }
}

export type CommitsWorkspace = ReturnType<typeof useCommitsWorkspace>
