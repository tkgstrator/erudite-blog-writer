import { type PolicyForm, removeOwner, replaceOwner } from '@web/components/policy-form'
import { OWNER_TYPE_LABEL, PolicyOwnerAdd } from '@web/components/policy-owner-add'
import { PolicyOwnerRow } from '@web/components/policy-owner-row'
import { Alert, AlertDescription, AlertTitle } from '@web/components/ui/alert'
import type { useRemote } from '@web/components/use-remote'
import type { ApiClient } from '@web/lib/api-client'
import type { PolicyAuthMode, PolicyGitHubOwnersResponse } from '@web/lib/types'

const WEBHOOK_COPY: Readonly<Record<PolicyAuthMode, string>> = {
  pat: 'ここでオーナーを追加しても GitHub の Webhook は自動作成されません。PR の自動記事化には対象リポジトリまたは組織の Settings → Webhooks に /webhooks/github を登録してください（コミット同期は Webhook なしで利用できます）。',
  app: '対象オーナーに GitHub App をインストールし、Pull requests イベントが有効になっていることを確認してください。'
}

interface OwnersProps {
  readonly client: ApiClient
  readonly authMode: PolicyAuthMode
  readonly form: PolicyForm
  readonly discovery: ReturnType<typeof useRemote<PolicyGitHubOwnersResponse>>
  readonly discover: boolean
  readonly disabled: boolean
  readonly onChange: (next: PolicyForm) => void
}

export function PolicyOwners({ client, authMode, form, discovery, discover, disabled, onChange }: OwnersProps) {
  const { data } = discovery
  const types = new Map(
    data === null ? [] : data.owners.map((item) => [item.login.toLowerCase(), OWNER_TYPE_LABEL[item.type]])
  )
  const kindOf = (owner: string): string | null => {
    if (data === null) return null
    const type = types.get(owner)
    return type === undefined ? '手動' : type
  }
  return (
    <section aria-label='対象オーナーとリポジトリ' className='space-y-4'>
      <h3 className='text-base font-semibold tracking-tight'>対象オーナー・リポジトリ</h3>
      <Alert variant='info'>
        <AlertTitle>新しく追加したオーナーでは GitHub 側の Webhook 設定も必要です</AlertTitle>
        <AlertDescription>
          <p className='break-words'>{WEBHOOK_COPY[authMode]}</p>
        </AlertDescription>
      </Alert>
      <PolicyOwnerAdd
        form={form}
        discovery={data}
        loading={discovery.loading}
        error={discovery.error}
        disabled={disabled}
        onChange={onChange}
      />
      {form.owners.length === 0 ? (
        <Alert variant='warning'>
          <AlertTitle>対象オーナーが 0 件です</AlertTitle>
          <AlertDescription>
            <p>このまま保存すると、すべてのリポジトリの PR 取り込み・コミット同期が拒否されます（一時停止状態）。</p>
          </AlertDescription>
        </Alert>
      ) : (
        <ul className='divide-y divide-border border-y border-border'>
          {form.owners.map((rule) => (
            <PolicyOwnerRow
              key={rule.owner}
              client={client}
              rule={rule}
              kind={kindOf(rule.owner)}
              globalPrivate={form.allowPrivateRepos}
              discover={discover}
              disabled={disabled}
              onChange={(next) => onChange(replaceOwner(form, next))}
              onRemove={() => onChange(removeOwner(form, rule.owner))}
            />
          ))}
        </ul>
      )}
    </section>
  )
}
