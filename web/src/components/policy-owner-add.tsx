import { DiscoveryWarnings } from '@web/components/policy-discovery-warnings'
import { addOwner, type PolicyForm, parseOwnerInput } from '@web/components/policy-form'
import { Button } from '@web/components/ui/button'
import { Input } from '@web/components/ui/input'
import type { DiscoveredOwnerDto, PolicyGitHubOwnersResponse } from '@web/lib/types'
import { Plus } from 'lucide-react'
import { useId, useState } from 'react'

export const OWNER_TYPE_LABEL: Readonly<Record<DiscoveredOwnerDto['type'], string>> = {
  User: '個人',
  Organization: '組織'
}

interface OwnerAddProps {
  readonly form: PolicyForm
  readonly discovery: PolicyGitHubOwnersResponse | null
  readonly loading: boolean
  readonly error: string | null
  readonly disabled: boolean
  readonly onChange: (next: PolicyForm) => void
}

/** Discovered owners as quick-add buttons, plus manual entry that works without GitHub discovery. */
export function PolicyOwnerAdd({ form, discovery, loading, error, disabled, onChange }: OwnerAddProps) {
  const [text, setText] = useState('')
  const [problem, setProblem] = useState<string | null>(null)
  const problemId = useId()
  const added = new Set(form.owners.map((rule) => rule.owner))
  const candidates = discovery === null ? [] : discovery.owners.filter((item) => !added.has(item.login.toLowerCase()))
  const truncated = discovery?.truncated === true && !discovery.warnings.includes('owners_truncated')
  return (
    <div className='space-y-3'>
      {loading ? <p className='text-[13px] text-muted-foreground'>GitHub からオーナー一覧を取得中...</p> : null}
      {error === null ? null : (
        <p role='alert' className='whitespace-pre-line text-[13px] text-destructive'>
          {`オーナー一覧を取得できませんでした。下の入力欄から追加できます。\n${error}`}
        </p>
      )}
      {discovery === null ? null : <DiscoveryWarnings codes={discovery.warnings} />}
      {truncated ? <DiscoveryWarnings codes={['owners_truncated']} /> : null}
      {candidates.length === 0 ? null : (
        <ul aria-label='追加できるオーナー' className='flex flex-wrap gap-2'>
          {candidates.map((item) => (
            <li key={item.login} className='min-w-0 max-w-full'>
              <Button
                type='button'
                variant='outline'
                size='sm'
                className='max-w-full'
                disabled={disabled}
                onClick={() => onChange(addOwner(form, item.login))}
              >
                <Plus />
                <span className='truncate font-mono'>{item.login}</span>
                <span className='text-muted-foreground'>{OWNER_TYPE_LABEL[item.type]}</span>
              </Button>
            </li>
          ))}
        </ul>
      )}
      <form
        className='max-w-md space-y-1.5'
        onSubmit={(event) => {
          event.preventDefault()
          if (disabled) return
          const parsed = parseOwnerInput(form, text)
          if (!parsed.ok) return setProblem(parsed.error)
          onChange(addOwner(form, parsed.value))
          setText('')
          setProblem(null)
        }}
      >
        <div className='flex gap-2'>
          <Input
            aria-label='追加するオーナー名または組織名'
            aria-invalid={problem !== null}
            aria-describedby={problem === null ? undefined : problemId}
            placeholder='オーナー名 / 組織名 (例: qtmleap)'
            autoComplete='off'
            spellCheck={false}
            disabled={disabled}
            value={text}
            onChange={(event) => {
              setText(event.target.value)
              setProblem(null)
            }}
          />
          <Button type='submit' variant='outline' disabled={disabled || text.trim() === ''}>
            追加
          </Button>
        </div>
        {problem === null ? null : (
          <p id={problemId} role='alert' className='text-xs text-destructive'>
            {problem}
          </p>
        )}
      </form>
    </div>
  )
}
