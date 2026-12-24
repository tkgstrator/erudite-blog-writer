import { Alert, AlertDescription, AlertTitle } from '@web/components/ui/alert'
import { Button } from '@web/components/ui/button'
import {
  Dialog,
  DialogClose,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle
} from '@web/components/ui/dialog'
import type { EditorMode } from '@web/lib/draft-model'
import type { DraftContentResponse } from '@web/lib/types'
import { CircleAlert, Copy, Lock, RefreshCw, TriangleAlert } from 'lucide-react'
import { useState } from 'react'
import { toast } from 'sonner'

/** Full-bleed hairline strip: keeps the 2px semantic rule, drops the floating box. */
export const STRIP = 'border-b border-border px-5'

interface ConflictBannerProps {
  readonly dirty: boolean
  readonly busy: boolean
  readonly onCopy: () => Promise<boolean>
  readonly onLoadLatest: () => void
}

/** Non-destructive `409 head_mismatch`: the user's text stays in the editor until they explicitly reload. */
export function ConflictBanner({ dirty, busy, onCopy, onLoadLatest }: ConflictBannerProps) {
  const [confirming, setConfirming] = useState(false)

  const copy = async () => {
    if (await onCopy()) toast.success('クリップボードにコピーしました')
    else toast.error('コピーできませんでした', { description: 'ブラウザの権限を確認してください' })
  }

  return (
    <Alert variant='warning' className={STRIP}>
      <TriangleAlert />
      <AlertTitle>他の場所で Draft PR が更新されました（409 Conflict）</AlertTitle>
      <AlertDescription>
        <p>
          ブランチの HEAD
          が編集開始時から進んでいるため保存できませんでした。あなたの編集内容はこの画面にそのまま残っています。
          内容をコピーして退避してから、最新の内容を読み込んでください。
        </p>
        <div className='mt-2 flex flex-wrap items-center gap-2'>
          <Button type='button' size='sm' variant='outline' onClick={copy}>
            <Copy />
            自分の編集をコピー
          </Button>
          <Button
            type='button'
            size='sm'
            variant='outline'
            disabled={busy}
            onClick={() => (dirty ? setConfirming(true) : onLoadLatest())}
          >
            <RefreshCw />
            最新を読み込む
          </Button>
        </div>
      </AlertDescription>
      <Dialog open={confirming} onOpenChange={setConfirming}>
        <DialogContent>
          <DialogHeader>
            <DialogTitle>編集内容を破棄して最新を読み込みますか？</DialogTitle>
            <DialogDescription>
              未保存の編集は最新の内容で置き換えられ、元に戻せません。必要なら先に「自分の編集をコピー」を実行してください。
            </DialogDescription>
          </DialogHeader>
          <DialogFooter>
            <DialogClose asChild>
              <Button type='button' variant='outline'>
                キャンセル
              </Button>
            </DialogClose>
            <Button
              type='button'
              variant='destructive'
              onClick={() => {
                setConfirming(false)
                onLoadLatest()
              }}
            >
              破棄して読み込む
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </Alert>
  )
}

/** Why the draft cannot be saved, shown as a strip (`writable === false`). */
function readOnlyReason(content: DraftContentResponse): string {
  if (!content.branchExists)
    return 'ブランチが見つかりません（削除された可能性があります）。最後のコミットを読み取り専用で表示しています。'
  if (content.merged === true) return 'Draft PR はすでにマージされています。'
  if (content.prState !== null && content.prState !== 'open')
    return `Draft PR は ${content.prState} のため編集できません。`
  if (content.draft.prNumber === null) return 'Draft PR がまだ作成されていません。'
  return `ライフサイクル状態が ${content.draft.lifecycleState} のため編集できません（active / frozen のみ編集可）。`
}

interface DraftNoticesProps {
  readonly content: DraftContentResponse
  readonly mode: EditorMode | null
  readonly writable: boolean
}

/** Persistent document-state strips (read-only, unparseable) under the toolbar; action results are toasts. */
export function DraftNotices({ content, mode, writable }: DraftNoticesProps) {
  return (
    <>
      {!writable && mode !== null && (
        <Alert variant='info' className={STRIP}>
          <Lock />
          <AlertTitle>読み取り専用</AlertTitle>
          <AlertDescription>{readOnlyReason(content)}</AlertDescription>
        </Alert>
      )}
      {mode === null && (
        <Alert variant='destructive' className={STRIP}>
          <CircleAlert />
          <AlertTitle>記事を表示できません</AlertTitle>
          <AlertDescription>
            {content.parseError === null ? '記事ファイルを読み込めませんでした。' : content.parseError}
          </AlertDescription>
        </Alert>
      )}
      {mode === 'raw' && (
        <Alert variant='warning' className={STRIP}>
          <TriangleAlert />
          <AlertTitle>Frontmatter を解析できませんでした</AlertTitle>
          <AlertDescription>
            <p>{content.parseError}</p>
            <p>ファイル全体を Markdown テキストとして直接編集できます（フォームは無効です）。</p>
          </AlertDescription>
        </Alert>
      )}
    </>
  )
}
