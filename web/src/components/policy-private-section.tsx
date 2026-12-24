import type { PolicyForm } from '@web/components/policy-form'
import { Alert, AlertDescription, AlertTitle } from '@web/components/ui/alert'
import { Label } from '@web/components/ui/label'
import { Switch } from '@web/components/ui/switch'
import { useId } from 'react'

const publicationCopy = (blogRepo: string, isPublic: boolean | null): string => {
  if (isPublic === null) {
    return `記事出力先（${blogRepo}）の公開設定を確認できていません。公開リポジトリの場合、下書き PR をマージすると一般公開されます。`
  }
  return isPublic
    ? `記事出力先（${blogRepo}）は公開リポジトリです。生成された下書き PR をマージすると記事内容が一般公開されるため、公開前に必ず確認してください。`
    : `記事出力先（${blogRepo}）はプライベートリポジトリですが、公開設定や配信フローに応じて内容を確認してからマージしてください。`
}

interface PrivateSectionProps {
  readonly form: PolicyForm
  readonly blogRepo: string
  readonly blogRepoPublic: boolean | null
  readonly disabled: boolean
  readonly onChange: (next: PolicyForm) => void
}

/** Global private switch and the data / publication disclosure. Per-owner opt-ins are never touched here. */
export function PolicyPrivateSection({ form, blogRepo, blogRepoPublic, disabled, onChange }: PrivateSectionProps) {
  const id = useId()
  const hintId = useId()
  const exposed = form.allowPrivateRepos || form.owners.some((rule) => rule.includePrivate)
  return (
    <section aria-label='プライベートリポジトリ' className='space-y-3'>
      <div className='flex items-center gap-3'>
        <Switch
          id={id}
          aria-describedby={hintId}
          checked={form.allowPrivateRepos}
          disabled={disabled}
          onCheckedChange={(allowPrivateRepos) => onChange({ ...form, allowPrivateRepos })}
        />
        <Label htmlFor={id} className='text-sm leading-snug'>
          プライベートリポジトリを許可する（全体スイッチ）
        </Label>
      </div>
      <p id={hintId} className='text-[13px] text-muted-foreground'>
        オンにしたうえで、下の各オーナーでも「プライベートを含める」を個別にオンにした場合のみ対象になります。
      </p>
      {exposed ? (
        <Alert variant='warning'>
          <AlertTitle>プライベートリポジトリのコードが LLM に送信され、記事が公開される可能性があります</AlertTitle>
          <AlertDescription>
            <p>対象になったプライベートリポジトリの PR 差分・コミット内容は設定済みの LLM プロバイダへ送信されます。</p>
            <p className='break-words'>{publicationCopy(blogRepo, blogRepoPublic)}</p>
          </AlertDescription>
        </Alert>
      ) : null}
    </section>
  )
}
