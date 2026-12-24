import { DiscoveryWarnings } from '@web/components/policy-discovery-warnings'
import type { OwnerDraft } from '@web/components/policy-form'
import { PolicyRepoList } from '@web/components/policy-repo-list'
import { Button } from '@web/components/ui/button'
import { useRemote } from '@web/components/use-remote'
import type { ApiClient } from '@web/lib/api-client'
import { cn } from '@web/lib/utils'
import { RefreshCw } from 'lucide-react'
import { useCallback } from 'react'

interface RepoPickerProps {
  readonly client: ApiClient
  readonly rule: OwnerDraft
  readonly globalPrivate: boolean
  /** Discovery only runs once the panel has been opened. */
  readonly discover: boolean
  readonly disabled: boolean
  readonly onChange: (next: OwnerDraft) => void
}

/** Lazy repository picker. A discovery failure never blocks manual entry. */
export function PolicyRepoPicker({ client, rule, globalPrivate, discover, disabled, onChange }: RepoPickerProps) {
  const fetcher = useCallback(() => client.discoverGitHubOwnerRepos(rule.owner), [client, rule.owner])
  const { data, error, loading, reload } = useRemote(fetcher, discover)
  const discovered = data === null ? [] : data.repos
  const privateIgnored =
    !(globalPrivate && rule.includePrivate) &&
    discovered.some((repo) => repo.private && rule.repos.includes(repo.name.toLowerCase()))
  return (
    <div className='space-y-3'>
      <div className='flex items-center justify-between gap-2'>
        <p className='text-[13px] text-muted-foreground'>{`${rule.repos.length} 件を選択中`}</p>
        <Button
          type='button'
          variant='ghost'
          size='sm'
          aria-label={`${rule.owner} のリポジトリを再取得`}
          disabled={loading}
          onClick={reload}
        >
          <RefreshCw className={cn(loading && 'animate-spin')} />
          再取得
        </Button>
      </div>
      {loading ? <p className='text-[13px] text-muted-foreground'>リポジトリを取得中...</p> : null}
      {error === null ? null : (
        <p role='alert' className='whitespace-pre-line text-[13px] text-destructive'>
          {`リポジトリ一覧を取得できませんでした。名前を入力して追加できます。\n${error}`}
        </p>
      )}
      {data === null ? null : (
        <>
          <DiscoveryWarnings codes={data.warnings} />
          {data.truncated && !data.warnings.includes('repos_truncated') ? (
            <DiscoveryWarnings codes={['repos_truncated']} />
          ) : null}
          {data.includesPrivate ? null : (
            <p className='text-xs text-muted-foreground'>この一覧にプライベートリポジトリは含まれていません。</p>
          )}
        </>
      )}
      <PolicyRepoList rule={rule} discovered={discovered} disabled={disabled} onChange={onChange} />
      {privateIgnored ? (
        <p className='text-xs text-muted-foreground'>
          選択中のプライベートリポジトリは、全体スイッチと「プライベートを含める」の両方がオンでないと対象になりません。
        </p>
      ) : null}
      {rule.repos.length === 0 ? (
        <p role='alert' className='text-xs text-destructive'>
          リポジトリを 1 件以上選択してください（0 件のままでは保存できません）。
        </p>
      ) : null}
    </div>
  )
}
