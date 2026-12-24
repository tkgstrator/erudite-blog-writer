import { StatusDot, type StatusTone } from '@web/components/ui/status-dot'
import type { LifecycleState } from '@web/lib/types'

export const LIFECYCLE_META: Readonly<
  Record<LifecycleState, { readonly label: string; readonly tone: StatusTone; readonly hint: string }>
> = {
  reserving: { label: '準備中', tone: 'neutral', hint: 'reserving: Draft PR を準備しています' },
  active: { label: '進行中', tone: 'accent', hint: 'active: マージされた PR を追記中' },
  frozen: { label: '凍結', tone: 'warning', hint: 'frozen: 追記を止めて推敲中' },
  completed: { label: '完了', tone: 'success', hint: 'completed: 公開済み' },
  abandoned: { label: '破棄', tone: 'hollow', hint: 'abandoned: 破棄されました' }
}

/** Lifecycle state as a 6px dot + plain label (kept under its historical name for callers). */
export function LifecycleBadge({ state, className }: { readonly state: LifecycleState; readonly className?: string }) {
  const meta = LIFECYCLE_META[state]
  return <StatusDot tone={meta.tone} label={meta.label} title={meta.hint} className={className} />
}
