import { Button } from '@web/components/ui/button'
import { Input } from '@web/components/ui/input'

export const DAY_OPTIONS = [
  { value: '7', label: '7日' },
  { value: '14', label: '14日' },
  { value: '30', label: '30日' }
] as const

export const FILTER_OPTIONS = [
  { value: 'unwritten', label: '未執筆' },
  { value: 'all', label: 'すべて' },
  { value: 'written', label: '執筆済み' },
  { value: 'ignored', label: '無視' }
] as const

interface ActionBarProps {
  readonly count: number
  readonly note: string
  readonly busy: boolean
  readonly onNote: (value: string) => void
  readonly onGenerate: () => void
}

export function ActionBar({ count, note, busy, onNote, onGenerate }: ActionBarProps) {
  return (
    <div className='sticky bottom-0 z-20 shrink-0 border-t bg-background/95 backdrop-blur-sm'>
      <div className='flex flex-col gap-3 px-5 py-3 sm:flex-row sm:items-center'>
        <span className='shrink-0 text-sm font-medium tabular-nums'>{count} 件選択中</span>
        <Input
          aria-label='執筆の切り口メモ'
          placeholder='執筆の切り口メモ（任意）'
          value={note}
          onChange={(event) => onNote(event.target.value)}
          maxLength={500}
          autoComplete='off'
        />
        <Button type='button' className='shrink-0' disabled={busy} onClick={onGenerate}>
          {busy ? '投入中...' : `選択した ${count} 件から記事を生成`}
        </Button>
      </div>
    </div>
  )
}
