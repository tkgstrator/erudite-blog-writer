import { type OwnerDraft, parseRepoInput, toggleRepo } from '@web/components/policy-form'
import { Button } from '@web/components/ui/button'
import { Checkbox } from '@web/components/ui/checkbox'
import { Input } from '@web/components/ui/input'
import { Label } from '@web/components/ui/label'
import type { PolicyGitHubRepoItemDto } from '@web/lib/types'
import { cn } from '@web/lib/utils'
import { useId, useState } from 'react'

interface RepoChoice {
  readonly name: string
  readonly tags: readonly string[]
  /** Server-side exclusion: cannot be selected, but an existing selection can still be removed. */
  readonly excluded: string | null
}

const exclusionOf = (repo: PolicyGitHubRepoItemDto): string | null => {
  if (repo.isBlogRepo) return '出力先 (除外)'
  return repo.isDenied ? 'DENIED_REPOS (除外)' : null
}

const fromDiscovered = (repo: PolicyGitHubRepoItemDto): RepoChoice => ({
  name: repo.name.toLowerCase(),
  tags: [
    ...(repo.private ? ['Private'] : []),
    ...(repo.archived ? ['Archived'] : []),
    ...(repo.disabled ? ['Disabled'] : []),
    ...(repo.fork ? ['Fork'] : [])
  ],
  excluded: exclusionOf(repo)
})

/** Discovered repositories, preceded by selected ones GitHub did not return (manual, truncated or failed). */
const toChoices = (rule: OwnerDraft, discovered: readonly PolicyGitHubRepoItemDto[]): readonly RepoChoice[] => {
  const listed = discovered.map(fromDiscovered)
  const known = new Set(listed.map((choice) => choice.name))
  const unlisted = rule.repos
    .filter((name) => !known.has(name))
    .map((name) => ({ name, tags: ['一覧外'], excluded: null }))
  return [...unlisted, ...listed]
}

function ManualRepoForm({
  rule,
  disabled,
  onChange
}: {
  readonly rule: OwnerDraft
  readonly disabled: boolean
  readonly onChange: (next: OwnerDraft) => void
}) {
  const [text, setText] = useState('')
  const [error, setError] = useState<string | null>(null)
  const errorId = useId()
  return (
    <form
      className='space-y-1.5'
      onSubmit={(event) => {
        event.preventDefault()
        if (disabled) return
        const parsed = parseRepoInput(rule, text)
        if (!parsed.ok) return setError(parsed.error)
        onChange(toggleRepo(rule, parsed.value, true))
        setText('')
        setError(null)
      }}
    >
      <div className='flex gap-2'>
        <Input
          aria-label={`${rule.owner} に追加するリポジトリ名`}
          aria-invalid={error !== null}
          aria-describedby={error === null ? undefined : errorId}
          placeholder='リポジトリ名を入力して追加'
          autoComplete='off'
          spellCheck={false}
          disabled={disabled}
          value={text}
          onChange={(event) => {
            setText(event.target.value)
            setError(null)
          }}
        />
        <Button type='submit' variant='outline' disabled={disabled || text.trim() === ''}>
          追加
        </Button>
      </div>
      {error === null ? null : (
        <p id={errorId} role='alert' className='text-xs text-destructive'>
          {error}
        </p>
      )}
    </form>
  )
}

interface RepoListProps {
  readonly rule: OwnerDraft
  readonly discovered: readonly PolicyGitHubRepoItemDto[]
  readonly disabled: boolean
  readonly onChange: (next: OwnerDraft) => void
}

/** Searchable checkbox list plus manual entry for one owner in `selected` mode. */
export function PolicyRepoList({ rule, discovered, disabled, onChange }: RepoListProps) {
  const [query, setQuery] = useState('')
  const idPrefix = useId()
  const choices = toChoices(rule, discovered)
  const needle = query.trim().toLowerCase()
  const visible = choices.filter((choice) => choice.name.includes(needle))
  return (
    <div className='space-y-2'>
      {choices.length === 0 ? null : (
        <>
          <Input
            type='search'
            aria-label={`${rule.owner} のリポジトリを検索`}
            placeholder='リポジトリを検索'
            autoComplete='off'
            spellCheck={false}
            value={query}
            onChange={(event) => setQuery(event.target.value)}
          />
          <ul className='max-h-64 divide-y divide-border overflow-y-auto border-y border-border'>
            {visible.map((choice) => {
              const id = `${idPrefix}-${choice.name}`
              const checked = rule.repos.includes(choice.name)
              const locked = disabled || (choice.excluded !== null && !checked)
              return (
                <li key={choice.name} className='flex items-center gap-2.5 px-1'>
                  <Checkbox
                    id={id}
                    checked={checked}
                    disabled={locked}
                    onCheckedChange={(next) => onChange(toggleRepo(rule, choice.name, next === true))}
                  />
                  <Label
                    htmlFor={id}
                    className={cn(
                      'flex min-w-0 flex-1 flex-wrap items-center gap-x-2 gap-y-1 py-2.5 font-normal',
                      locked && 'text-muted-foreground'
                    )}
                  >
                    <span className='min-w-0 break-all font-mono'>{choice.name}</span>
                    {choice.tags.map((tag) => (
                      <span key={tag} className='text-xs text-muted-foreground'>
                        {tag}
                      </span>
                    ))}
                    {choice.excluded === null ? null : (
                      <span className='text-xs text-destructive'>{choice.excluded}</span>
                    )}
                  </Label>
                </li>
              )
            })}
          </ul>
          {visible.length === 0 ? (
            <p className='text-xs text-muted-foreground'>一致するリポジトリがありません。</p>
          ) : null}
        </>
      )}
      <ManualRepoForm rule={rule} disabled={disabled} onChange={onChange} />
    </div>
  )
}
