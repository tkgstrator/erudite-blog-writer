import {
  EMPTY_POLICY_FORM,
  type PolicyForm,
  serializePolicy,
  toPolicy,
  toPolicyForm,
  validatePolicyForm
} from '@web/components/policy-form'
import { type ApiClient, ApiError, describeApiError } from '@web/lib/api-client'
import type { RepoPolicyResponse } from '@web/lib/types'
import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { toast } from 'sonner'

const errorLines = (error: unknown): readonly string[] => {
  const lines = describeApiError(error).split('\n')
  return error instanceof ApiError ? [`HTTP ${error.status}`, ...lines] : lines
}

const SAVE_EMPTY_CONFIRM =
  '対象オーナーが 0 件です。保存すると、すべてのリポジトリの取り込みが停止します。よろしいですか?'
const SAVE_INVALID_CONFIRM = '保存済みの不正な設定を、画面に表示している内容で置き換えます。対象範囲を確認しましたか?'
const RELOAD_CONFIRM = '再読み込みすると未保存の変更は破棄されます。よろしいですか?'

/** The server could not read the policy, so whatever is on screen can no longer be trusted. */
const isPolicyUnavailable = (error: unknown): boolean =>
  error instanceof ApiError && error.code === 'policy_unavailable'

/** Load / edit / save lifecycle of the policy, independent of the agent settings. */
export function useRepoPolicy(client: ApiClient) {
  // `null` until GET succeeds: there is no form to edit or save before that.
  const [data, setData] = useState<RepoPolicyResponse | null>(null)
  const [loadFailure, setLoadFailure] = useState<readonly string[] | null>(null)
  const [form, setForm] = useState<PolicyForm>(EMPTY_POLICY_FORM)
  const [initialForm, setInitialForm] = useState<PolicyForm>(EMPTY_POLICY_FORM)
  const [busy, setBusy] = useState(false)
  const [loading, setLoading] = useState(false)
  // Shared by load, save and reset: only the newest request may apply its response.
  const sequence = useRef(0)
  const mutating = useRef(false)

  const apply = useCallback((response: RepoPolicyResponse) => {
    const next = toPolicyForm(response)
    setData(response)
    setForm(next)
    setInitialForm(next)
    setLoadFailure(null)
  }, [])

  const load = useCallback(() => {
    sequence.current += 1
    const ticket = sequence.current
    setLoading(true)
    // `loadFailure` stays until a load succeeds, so the form remains locked while retrying.
    return client.getRepoPolicy().then(
      (response) => {
        if (ticket !== sequence.current) return
        apply(response)
        setLoading(false)
      },
      (error: unknown) => {
        if (ticket !== sequence.current) return
        setLoadFailure(errorLines(error))
        setLoading(false)
      }
    )
  }, [client, apply])

  useEffect(() => {
    void load()
    return () => {
      sequence.current += 1
    }
  }, [load])

  const dirty = useMemo(
    () => data !== null && serializePolicy(form) !== serializePolicy(initialForm),
    [data, form, initialForm]
  )
  const storedInvalid = data?.storedInvalid === true
  /** No editing or saving while the latest authoritative load is pending or failed. */
  const locked = loading || loadFailure !== null

  const mutate = async (request: () => Promise<RepoPolicyResponse>, done: string, failed: string) => {
    if (mutating.current || locked) return
    mutating.current = true
    // Outstanding loads predate this write: invalidate them.
    sequence.current += 1
    const ticket = sequence.current
    setLoading(false)
    setBusy(true)
    try {
      const response = await request()
      if (ticket === sequence.current) apply(response)
      toast.success(done)
    } catch (error) {
      if (ticket === sequence.current && isPolicyUnavailable(error)) setLoadFailure(errorLines(error))
      toast.error(failed, { description: errorLines(error).join(' / ') })
    } finally {
      // Unconditional: a superseded request must not leave the form stuck as busy.
      mutating.current = false
      setBusy(false)
    }
  }

  const save = async () => {
    if (data === null || locked) return
    const problems = validatePolicyForm(form)
    if (problems.length > 0) {
      toast.error('入力内容を確認してください', { description: problems.join(' / ') })
      return
    }
    if (form.owners.length === 0 && !window.confirm(SAVE_EMPTY_CONFIRM)) return
    if (data.storedInvalid && !window.confirm(SAVE_INVALID_CONFIRM)) return
    await mutate(
      () => client.saveRepoPolicy(toPolicy(form)),
      '対象リポジトリ設定を保存しました',
      '保存できませんでした'
    )
  }

  const reset = () => mutate(() => client.resetRepoPolicy(), '環境変数の既定値に戻しました', 'リセットできませんでした')

  /** Manual retry. Never overlaps a write, whose response is newer than anything a load could return. */
  const reload = () => {
    if (mutating.current) return
    if (dirty && !window.confirm(RELOAD_CONFIRM)) return
    void load()
  }

  return {
    data,
    loadFailure,
    form,
    setForm,
    busy,
    loading,
    locked,
    dirty,
    storedInvalid,
    canSave: data !== null && !busy && !locked && (dirty || storedInvalid),
    reload,
    save,
    reset,
    discard: () => setForm(initialForm)
  }
}
