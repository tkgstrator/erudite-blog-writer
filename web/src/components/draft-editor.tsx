import { DraftEditorHeader, type ViewMode } from '@web/components/draft-editor-header'
import { ConflictBanner, DraftNotices, STRIP } from '@web/components/draft-save-alerts'
import { FrontmatterForm } from '@web/components/frontmatter-form'
import { MarkdownPreview } from '@web/components/markdown-preview'
import { OneOffInstructionDialog } from '@web/components/one-off-instruction-dialog'
import { Alert, AlertDescription, AlertTitle } from '@web/components/ui/alert'
import { Button } from '@web/components/ui/button'
import type { ApiClient } from '@web/lib/api-client'
import { useDraftEditor } from '@web/lib/use-draft-editor'
import { cn } from '@web/lib/utils'
import { CircleAlert } from 'lucide-react'
import { useEffect, useState } from 'react'

interface DraftEditorProps {
  readonly client: ApiClient
  readonly draftId: number
  readonly onDirtyChange: (dirty: boolean) => void
  /** Only the visible (Drafts) tab may react to the global save shortcut. */
  readonly isActive: boolean
}

/** Each pane scrolls on its own inside the desk on wide screens; stacked panes keep a readable height. */
const PANE = 'flex min-h-[60dvh] min-w-0 flex-col lg:min-h-0'

function textStats(text: string): { readonly lines: number; readonly chars: number } {
  return { lines: text === '' ? 0 : text.split('\n').length, chars: Array.from(text).length }
}

export function DraftEditor({ client, draftId, onDirtyChange, isActive }: DraftEditorProps) {
  const editor = useDraftEditor(client, draftId)
  const [viewMode, setViewMode] = useState<ViewMode>('split')
  const [polishOpen, setPolishOpen] = useState(false)
  // Kept after a failed run so the operator can reopen the dialog and retry without retyping.
  const [polishInstruction, setPolishInstruction] = useState('')
  const { content, mode, doc, dirty, writable, saving, refreshing, polishing, save } = editor

  useEffect(() => {
    onDirtyChange(dirty)
    return () => onDirtyChange(false)
  }, [dirty, onDirtyChange])

  useEffect(() => {
    if (!dirty) return undefined
    const warn = (event: BeforeUnloadEvent) => event.preventDefault()
    window.addEventListener('beforeunload', warn)
    return () => window.removeEventListener('beforeunload', warn)
  }, [dirty])

  useEffect(() => {
    if (!isActive || polishOpen) return undefined
    const onKeyDown = (event: KeyboardEvent) => {
      if ((event.metaKey || event.ctrlKey) && event.key.toLowerCase() === 's') {
        event.preventDefault()
        if (writable && dirty && !saving && !refreshing && !polishing) void save()
      }
    }
    window.addEventListener('keydown', onKeyDown)
    return () => window.removeEventListener('keydown', onKeyDown)
  }, [isActive, polishOpen, writable, dirty, saving, refreshing, polishing, save])

  if (content === null) {
    return editor.loadError === null ? (
      <p className='px-6 py-16 text-sm text-muted-foreground sm:px-12' aria-busy='true'>
        下書きを読み込んでいます…
      </p>
    ) : (
      <Alert variant='destructive' className={STRIP}>
        <CircleAlert />
        <AlertTitle>下書きを読み込めませんでした</AlertTitle>
        <AlertDescription>
          <p>{editor.loadError}</p>
          <Button type='button' size='sm' variant='outline' className='mt-2' onClick={() => void editor.reload()}>
            再試行
          </Button>
        </AlertDescription>
      </Alert>
    )
  }

  const readOnly = !writable || polishing
  const bodyText = mode === 'raw' ? doc.raw : doc.body
  const savedLabel =
    editor.saved === null
      ? null
      : editor.saved.unchanged
        ? '変更なし'
        : `保存済み ${editor.saved.commitOid.slice(0, 7)}`
  const showEdit = viewMode !== 'preview'
  const showPreview = viewMode !== 'edit'
  const stats = textStats(bodyText)
  const structured = mode === 'structured'

  // Close first: the header spinner and the draft stay visible while the Editor works.
  const runPolish = async (instruction: string) => {
    setPolishOpen(false)
    const ok = await editor.polish(instruction)
    if (ok) setPolishInstruction('')
  }

  return (
    <div className='flex min-h-0 min-w-0 flex-1 flex-col'>
      <DraftEditorHeader
        content={content}
        headOid={editor.headOid}
        dirty={dirty}
        writable={writable}
        saving={saving}
        refreshing={refreshing}
        polishing={polishing}
        canPolish={mode === 'structured'}
        viewMode={viewMode}
        savedLabel={savedLabel}
        onViewModeChange={setViewMode}
        onSave={() => void save()}
        onReload={() => void editor.refresh()}
        onPolish={() => setPolishOpen(true)}
      />

      <OneOffInstructionDialog
        open={polishOpen}
        onOpenChange={setPolishOpen}
        title='Editor で推敲'
        description='「こういう内容にして」という追加の指示を入力できます。空欄のまま実行すると、設定済みの Editor の方針だけで推敲します。提案は本文に反映されるだけで、保存するまでコミットされません。'
        placeholder='例: 初心者向けに背景を噛み砕いて説明して / 導入でメリットを先に提示する構成にして / コードの説明を簡潔にして（空欄可）'
        value={polishInstruction}
        onChange={setPolishInstruction}
        onSubmit={(value) => void runPolish(value)}
        emptySubmitLabel='このまま推敲'
        filledSubmitLabel='指示つきで推敲'
        submitHint='⌘/Ctrl + Enter で実行'
        busy={saving || refreshing || polishing}
      />

      <div className='shrink-0'>
        <DraftNotices content={content} mode={mode} writable={writable} />
        {editor.conflict !== null && (
          <ConflictBanner
            dirty={dirty}
            busy={refreshing || saving || polishing}
            onCopy={editor.copyEdits}
            onLoadLatest={() => void editor.reload()}
          />
        )}
      </div>

      {mode !== null && (
        <>
          {structured && showEdit && <FrontmatterForm doc={doc} disabled={readOnly} onChange={editor.patchDoc} />}
          <div
            className={cn(
              'grid min-h-0 flex-1 lg:grid-rows-[minmax(0,1fr)]',
              showEdit && showPreview && 'lg:grid-cols-2'
            )}
          >
            {showEdit && (
              <div className={cn(PANE, showPreview && 'border-b lg:border-r lg:border-b-0')}>
                <textarea
                  aria-label={mode === 'raw' ? 'Markdown 全文' : '本文 (Markdown)'}
                  spellCheck={false}
                  readOnly={readOnly}
                  value={bodyText}
                  onChange={(event) =>
                    editor.patchDoc(mode === 'raw' ? { raw: event.target.value } : { body: event.target.value })
                  }
                  className='min-h-0 w-full flex-1 resize-none bg-background px-6 py-5 font-mono text-sm leading-[1.75] text-foreground outline-none placeholder:text-muted-foreground read-only:text-muted-foreground focus-visible:bg-background sm:px-8'
                />
                <div className='flex h-8 shrink-0 items-center gap-4 border-t bg-surface px-5 text-xs text-muted-foreground tabular-nums sm:px-8'>
                  <span>{stats.lines.toLocaleString('ja-JP')} 行</span>
                  <span>{stats.chars.toLocaleString('ja-JP')} 文字</span>
                  <span className='ml-auto hidden sm:inline'>
                    {readOnly ? '読み取り専用' : mode === 'raw' ? 'ファイル全体を編集中' : '⌘/Ctrl + S で保存'}
                  </span>
                </div>
              </div>
            )}
            {showPreview && (
              <div className={cn(PANE, 'overflow-y-auto bg-card')}>
                <div className='mx-auto w-full max-w-[65ch] px-8 py-8 sm:py-12'>
                  <MarkdownPreview
                    title={structured ? doc.title : ''}
                    date={structured ? doc.date : ''}
                    description={structured ? doc.description : ''}
                    tags={structured ? doc.tags : []}
                    authors={structured ? doc.authors : []}
                    draftState={structured ? doc.draftState : 'absent'}
                    body={bodyText}
                  />
                </div>
              </div>
            )}
          </div>
        </>
      )}
    </div>
  )
}
