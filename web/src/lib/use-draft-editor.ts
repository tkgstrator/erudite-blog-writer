import { GitHubIcon, inferHarness, ProviderIcon } from '@web/components/provider-icon'
import { type ApiClient, ApiError, describeApiError } from '@web/lib/api-client'
import {
  buildSaveRequest,
  docsEqual,
  type EditorDoc,
  EMPTY_DOC,
  type LoadedDoc,
  toClipboardText,
  toLoadedDoc
} from '@web/lib/draft-model'
import type { ArticleView, DraftContentResponse, DraftSnapshot } from '@web/lib/types'
import { createElement, useCallback, useEffect, useRef, useState } from 'react'
import { toast } from 'sonner'

export interface SavedNotice {
  readonly commitOid: string
  readonly unchanged: boolean
}

const EDITED_DURING_POLISH = '推敲中に本文が編集されたため、Editor の提案を破棄しました。編集内容は保持されています。'
const REFRESH_DISCARD_CONFIRM = '未保存の編集があります。最新の内容で置き換えて編集を破棄しますか？'
const EDITED_DURING_REFRESH = '再取得中に編集されたため、取得結果を破棄しました。編集内容は保持されています。'

/** Validation / policy failures (`400`, `409` other than head mismatch, `422`, network, ...). */
const announceSaveFailure = (error: unknown): void => {
  const secret = error instanceof ApiError && error.code === 'secret_detected'
  toast.error(secret ? '秘密情報が検出されました' : '保存できませんでした', { description: describeApiError(error) })
}

const announceSaved = (commitOid: string, unchanged: boolean): void => {
  if (unchanged) toast.info('変更はありませんでした')
  else {
    toast.success('Draft PR に保存しました', {
      description: `コミット ${commitOid.slice(0, 7)}`,
      icon: createElement(GitHubIcon, { className: 'size-4' })
    })
  }
}

const announcePolishFailure = (message: string): void => {
  toast.error('Editor による推敲に失敗しました', { description: message })
}

/** A failed refresh keeps the open draft on screen; only the very first load failure replaces it. */
const announceReloadFailure = (message: string): void => {
  toast.error('再取得に失敗しました', { description: message })
}

/** Loads one draft and owns its edit session: dirty tracking, optimistic-concurrency saves, conflicts. */
export function useDraftEditor(client: ApiClient, draftId: number) {
  const [content, setContent] = useState<DraftContentResponse | null>(null)
  const [loadError, setLoadError] = useState<string | null>(null)
  const [loaded, setLoaded] = useState<LoadedDoc | null>(null)
  const [doc, setDoc] = useState<EditorDoc>(EMPTY_DOC)
  const [headOid, setHeadOid] = useState<string | null>(null)
  const [saving, setSaving] = useState(false)
  const [refreshing, setRefreshing] = useState(false)
  const [conflict, setConflict] = useState<DraftSnapshot | null>(null)
  const [saved, setSaved] = useState<SavedNotice | null>(null)
  const [polishing, setPolishing] = useState(false)

  const applyView = useCallback((view: ArticleView, head: string | null) => {
    const next = toLoadedDoc(view)
    setLoaded(next)
    setDoc(next === null ? EMPTY_DOC : next.doc)
    setHeadOid(head)
  }, [])

  // Monotonic load/save generation: any response whose sequence no longer matches is stale and ignored.
  const loadSeqRef = useRef(0)
  // Bumped on every edit so a refresh that resolves after the user typed can never clobber their text.
  const editSeqRef = useRef(0)
  // Serializes refresh and save: at most one mutation of the editor state is in flight.
  const busyRef = useRef(false)
  // Whether a draft is on screen: decides between the fatal load state and a toast for later failures.
  const hasContentRef = useRef(false)

  const load = useCallback(async () => {
    if (busyRef.current) return
    busyRef.current = true
    loadSeqRef.current += 1
    const seq = loadSeqRef.current
    const editsAtStart = editSeqRef.current
    setRefreshing(true)
    try {
      const response = await client.getDraftContent(draftId)
      if (seq !== loadSeqRef.current) return
      if (editSeqRef.current !== editsAtStart) {
        announceReloadFailure(EDITED_DURING_REFRESH)
        return
      }
      hasContentRef.current = true
      setContent(response)
      applyView(response, response.headOid)
      setLoadError(null)
      setConflict(null)
      setSaved(null)
    } catch (error) {
      if (seq !== loadSeqRef.current) return
      if (hasContentRef.current) announceReloadFailure(describeApiError(error))
      else setLoadError(describeApiError(error))
    } finally {
      if (seq === loadSeqRef.current) {
        busyRef.current = false
        setRefreshing(false)
      }
    }
  }, [client, draftId, applyView])

  useEffect(() => {
    void load()
    return () => {
      loadSeqRef.current += 1
      busyRef.current = false
    }
  }, [load])

  const dirty = loaded !== null && !docsEqual(loaded.mode, loaded.doc, doc)
  const writable = content?.writable === true && loaded !== null && headOid !== null

  const patchDoc = useCallback((patch: Partial<EditorDoc>) => {
    editSeqRef.current += 1
    setDoc((current) => ({ ...current, ...patch }))
  }, [])

  /** User-initiated refresh: asks before discarding unsaved edits. */
  const refresh = useCallback(async () => {
    if (busyRef.current) return
    if (dirty && !window.confirm(REFRESH_DISCARD_CONFIRM)) return
    await load()
  }, [dirty, load])

  const save = useCallback(async () => {
    if (loaded === null || headOid === null || busyRef.current) return
    busyRef.current = true
    loadSeqRef.current += 1
    const after = { reload: false }
    setSaving(true)
    setConflict(null)
    setSaved(null)
    try {
      const response = await client.saveDraftContent(draftId, buildSaveRequest(loaded, doc, headOid))
      const unchanged = response.unchanged === true
      setLoaded({ ...loaded, doc })
      setHeadOid(response.headOid)
      setSaved({ commitOid: response.commitOid, unchanged })
      announceSaved(response.commitOid, unchanged)
    } catch (error) {
      const latest = error instanceof ApiError && error.code === 'head_mismatch' ? error.body.latest : undefined
      if (latest === undefined) announceSaveFailure(error)
      else setConflict(latest)
      after.reload = error instanceof ApiError && error.code === 'pr_closed_after_commit'
    } finally {
      busyRef.current = false
      setSaving(false)
    }
    if (after.reload) await load()
  }, [client, draftId, doc, headOid, loaded, load])

  /** Asks the Editor role to polish the body. The proposal only fills the buffer (dirty); the user saves or discards. */
  const polish = useCallback(
    async (instruction?: string): Promise<boolean> => {
      if (loaded === null || loaded.mode !== 'structured' || busyRef.current) return false
      busyRef.current = true
      const editsAtStart = editSeqRef.current
      setPolishing(true)
      const trimmed = instruction === undefined ? '' : instruction.trim()
      try {
        const response = await client.polishDraft(draftId, {
          title: doc.title,
          body: doc.body,
          ...(trimmed === '' ? {} : { instruction: trimmed })
        })
        if (editSeqRef.current !== editsAtStart) {
          announcePolishFailure(EDITED_DURING_POLISH)
          return false
        }
        editSeqRef.current += 1
        setDoc((current) => ({ ...current, body: response.body }))
        setSaved(null)
        toast.success('Editor の推敲案を本文に反映しました（未保存）', {
          description: response.summary,
          icon: createElement(ProviderIcon, {
            harness: inferHarness(response.model, response.provider),
            className: 'size-4'
          })
        })
        return true
      } catch (error) {
        announcePolishFailure(describeApiError(error))
        return false
      } finally {
        busyRef.current = false
        setPolishing(false)
      }
    },
    [client, draftId, doc.title, doc.body, loaded]
  )

  /** Copies the user's unsaved edits so a conflicting reload never loses them. */
  const copyEdits = useCallback(async (): Promise<boolean> => {
    if (loaded === null) return false
    try {
      await navigator.clipboard.writeText(toClipboardText(loaded.mode, doc))
      return true
    } catch {
      return false
    }
  }, [loaded, doc])

  return {
    content,
    loadError,
    mode: loaded === null ? null : loaded.mode,
    doc,
    headOid,
    dirty,
    writable,
    saving,
    refreshing,
    conflict,
    saved,
    polishing,
    polish,
    patchDoc,
    save,
    reload: load,
    refresh,
    copyEdits
  }
}
