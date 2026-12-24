import { EMPTY_DRAFT, isValidRepoKey, normalizeRepoKey, type RepoDraft } from '@web/components/override-draft'
import { OverrideFields } from '@web/components/override-fields'
import { Field } from '@web/components/settings-fields'
import { Button } from '@web/components/ui/button'
import { Input } from '@web/components/ui/input'
import type { DiscoveredModel } from '@web/lib/types'
import { cn } from '@web/lib/utils'
import { ChevronRight, Plus, Trash2 } from 'lucide-react'
import { useState } from 'react'

const EFFORT_LABEL: Readonly<Record<string, string>> = { low: 'Low', medium: 'Medium', high: 'High', max: 'Max' }

interface RepoOverrideEditorProps {
  readonly disabled?: boolean
  readonly rows: readonly RepoDraft[]
  readonly discoveredModels: readonly DiscoveredModel[]
  readonly onChange: (rows: readonly RepoDraft[]) => void
}

export const newRepoDraft = (repo = ''): RepoDraft => ({ ...EMPTY_DRAFT, rowId: crypto.randomUUID(), repo })

/** One quiet line describing what the row changes, in end-user words. */
const summarize = (row: RepoDraft): string => {
  const effort = EFFORT_LABEL[row.effort]
  const parts = [
    row.model.trim(),
    effort === undefined ? '' : `推論 ${effort}`,
    row.stylePromptMode === 'override' ? 'スタイル指示あり' : '',
    row.stylePromptMode === 'clear' ? 'スタイル指示なし' : ''
  ].filter((part) => part !== '')
  return parts.length === 0 ? '共通の設定を使用' : parts.join(' · ')
}

interface RepoRowProps {
  readonly row: RepoDraft
  readonly open: boolean
  readonly off: boolean
  readonly discoveredModels: readonly DiscoveredModel[]
  readonly onToggle: () => void
  readonly onChange: (next: RepoDraft) => void
  readonly onRemove: () => void
}

function RepoRow({ row, open, off, discoveredModels, onToggle, onChange, onRemove }: RepoRowProps) {
  const repoValid = row.repo === '' || isValidRepoKey(normalizeRepoKey(row.repo))
  const panelId = `repo-${row.rowId}-panel`
  return (
    <li>
      <div className='flex items-center gap-2'>
        <Button
          type='button'
          variant='ghost'
          aria-expanded={open}
          aria-controls={panelId}
          className='h-auto min-w-0 flex-1 justify-start gap-3 rounded-none px-0 py-3 text-left text-foreground hover:bg-transparent'
          onClick={onToggle}
        >
          <ChevronRight
            aria-hidden='true'
            className={cn('size-4 shrink-0 text-muted-foreground transition-transform', open && 'rotate-90')}
          />
          <span className='truncate text-sm font-medium'>{row.repo === '' ? '(未入力)' : row.repo}</span>
          <span className='min-w-0 truncate text-[13px] font-normal text-muted-foreground'>{summarize(row)}</span>
        </Button>
        <Button
          type='button'
          variant='ghost'
          size='icon-sm'
          aria-label={`${row.repo === '' ? 'この行' : row.repo} を削除`}
          title='削除'
          disabled={off}
          onClick={onRemove}
        >
          <Trash2 className='size-3.5' />
        </Button>
      </div>
      {open ? (
        <div id={panelId} className='space-y-5 pb-6 pl-7'>
          <Field
            id={`repo-${row.rowId}-name`}
            label='リポジトリ'
            hint={repoValid ? undefined : 'owner/repo の形式で入力してください。'}
            className='sm:max-w-sm'
          >
            <Input
              id={`repo-${row.rowId}-name`}
              placeholder='owner/repo'
              value={row.repo}
              aria-invalid={!repoValid}
              disabled={off}
              onChange={(event) => onChange({ ...row, repo: event.target.value })}
            />
          </Field>
          <OverrideFields
            idPrefix={`repo-${row.rowId}`}
            name={row.repo === '' ? 'このリポジトリ' : row.repo}
            draft={row}
            scope='repo'
            modelInheritLabel='共通設定に従う'
            disabled={off}
            discoveredModels={discoveredModels}
            onChange={(next) => onChange({ ...row, ...next })}
          />
        </div>
      ) : null}
    </li>
  )
}

/** Add / edit / remove per-repository overrides (`owner/repo`, layered over the shared settings). */
export function RepoOverrideEditor({ rows, discoveredModels, onChange, disabled }: RepoOverrideEditorProps) {
  const off = disabled === true
  const [openIds, setOpenIds] = useState<readonly string[]>([])
  const [draftRepo, setDraftRepo] = useState('')
  const update = (rowId: string, next: RepoDraft) => onChange(rows.map((row) => (row.rowId === rowId ? next : row)))
  const toggle = (rowId: string) =>
    setOpenIds(openIds.includes(rowId) ? openIds.filter((id) => id !== rowId) : [...openIds, rowId])
  const normalized = normalizeRepoKey(draftRepo)
  const duplicate = rows.some((row) => normalizeRepoKey(row.repo) === normalized)
  const canAdd = isValidRepoKey(normalized) && !duplicate
  const add = () => {
    if (off || !canAdd) return
    const row = newRepoDraft(normalized)
    onChange([...rows, row])
    setOpenIds([...openIds, row.rowId])
    setDraftRepo('')
  }
  return (
    <section aria-labelledby='repo-overrides-title' className='space-y-4 border-t border-border py-8'>
      <div className='space-y-1'>
        <h3 id='repo-overrides-title' className='text-base font-semibold tracking-tight'>
          リポジトリ別の設定
        </h3>
        <p className='text-[13px] text-muted-foreground'>
          特定のリポジトリだけ別のモデルやスタイルを使いたいときに追加します。
        </p>
      </div>
      {rows.length === 0 ? null : (
        <ul className='divide-y divide-border border-y border-border'>
          {rows.map((row) => (
            <RepoRow
              key={row.rowId}
              row={row}
              open={openIds.includes(row.rowId)}
              off={off}
              discoveredModels={discoveredModels}
              onToggle={() => toggle(row.rowId)}
              onChange={(next) => update(row.rowId, next)}
              onRemove={() => onChange(rows.filter((other) => other.rowId !== row.rowId))}
            />
          ))}
        </ul>
      )}
      <form
        className='flex max-w-md items-center gap-2'
        onSubmit={(event) => {
          event.preventDefault()
          add()
        }}
      >
        <Input
          aria-label='追加するリポジトリ (owner/repo)'
          placeholder='owner/repo'
          value={draftRepo}
          disabled={off}
          autoComplete='off'
          aria-invalid={draftRepo.trim() !== '' && duplicate}
          onChange={(event) => setDraftRepo(event.target.value)}
        />
        <Button type='submit' variant='outline' className='shrink-0' disabled={off || !canAdd}>
          <Plus className='size-3.5' />
          追加
        </Button>
      </form>
      {draftRepo.trim() !== '' && duplicate ? (
        <p className='text-[13px] text-destructive'>このリポジトリはすでに追加されています。</p>
      ) : null}
    </section>
  )
}
