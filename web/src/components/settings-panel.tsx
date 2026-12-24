import { RepoOverrideEditor } from '@web/components/repo-override-editor'
import { RoleAgentEditor } from '@web/components/role-agent-editor'
import { AdvancedSettings } from '@web/components/settings-advanced'
import { EMPTY_FORM, type FormState, toFormState, toSettings, validateForm } from '@web/components/settings-form'
import { SaveBar, SettingsHeader } from '@web/components/settings-header'
import { Alert, AlertDescription, AlertTitle } from '@web/components/ui/alert'
import { Button } from '@web/components/ui/button'
import { useConnectivity } from '@web/components/use-connectivity'
import { type ApiClient, ApiError, describeApiError } from '@web/lib/api-client'
import type { ModelsResponse, SettingsResponse } from '@web/lib/types'
import { RefreshCw } from 'lucide-react'
import { useCallback, useEffect, useMemo, useState } from 'react'
import { toast } from 'sonner'

const errorLines = (error: unknown): readonly string[] => {
  const lines = describeApiError(error).split('\n')
  return error instanceof ApiError ? [`HTTP ${error.status}`, ...lines] : lines
}

const serialize = (form: FormState): string => JSON.stringify(toSettings(form))

interface AgentSettingsPanelProps {
  readonly client: ApiClient
  /** Unsaved edits or an invalid stored document, for the sub-tab's warning dot. */
  readonly onAttentionChange: (attention: boolean) => void
}

export function AgentSettingsPanel({ client, onAttentionChange }: AgentSettingsPanelProps) {
  const [data, setData] = useState<SettingsResponse | null>(null)
  // True only after GET /api/settings succeeded: until then the form is empty and must never be saved.
  const [loaded, setLoaded] = useState(false)
  const [loadFailure, setLoadFailure] = useState<readonly string[] | null>(null)
  const [form, setForm] = useState<FormState>(EMPTY_FORM)
  // Snapshot of the last loaded / saved form: the baseline for `dirty` and for `変更を破棄`.
  const [initialForm, setInitialForm] = useState<FormState>(EMPTY_FORM)
  const [busy, setBusy] = useState(false)
  // Live model catalog is optional: a failure leaves it null (or stale) and never blocks the form.
  const [catalog, setCatalog] = useState<ModelsResponse | null>(null)
  const [modelsLoading, setModelsLoading] = useState(false)
  const conn = useConnectivity(client)

  const apply = useCallback((response: SettingsResponse) => {
    const next = toFormState(response.overrides)
    setData(response)
    setForm(next)
    setInitialForm(next)
    setLoaded(true)
    setLoadFailure(null)
  }, [])

  const load = useCallback(() => {
    setLoadFailure(null)
    return client.getSettings().then(apply, (error: unknown) => setLoadFailure(errorLines(error)))
  }, [client, apply])

  // The mount-time load stays silent; only a manual refresh reports its outcome.
  const loadModels = useCallback(
    (refresh: boolean) => {
      setModelsLoading(true)
      return client.listModels(refresh).then(
        (response) => {
          setCatalog(response)
          setModelsLoading(false)
          if (refresh) toast.success(`${response.models.length} モデルを取得しました`)
        },
        (error: unknown) => {
          setModelsLoading(false)
          if (refresh) toast.error('モデル一覧の取得に失敗しました', { description: describeApiError(error) })
        }
      )
    },
    [client]
  )

  useEffect(() => {
    void load()
    void loadModels(false)
  }, [load, loadModels])

  const dirty = useMemo(() => loaded && serialize(form) !== serialize(initialForm), [loaded, form, initialForm])
  const canSave = loaded && !busy && dirty
  // An ignored (invalid) stored document can be replaced by saving the form as-is.
  const canSaveHeader = loaded && !busy && (dirty || data?.storedInvalid === true)
  const models = catalog === null ? [] : catalog.models
  const off = !loaded || busy
  const attention = dirty || data?.storedInvalid === true

  useEffect(() => {
    onAttentionChange(attention)
  }, [attention, onAttentionChange])

  const save = async () => {
    if (!loaded) return
    const problems = validateForm(form)
    if (problems.length > 0) {
      toast.error('入力内容を確認してください', { description: problems.join(' / ') })
      return
    }
    setBusy(true)
    try {
      apply(await client.saveSettings(toSettings(form)))
      toast.success('設定を保存しました')
    } catch (error) {
      toast.error('保存できませんでした', { description: errorLines(error).join(' / ') })
    } finally {
      setBusy(false)
    }
  }

  const discard = () => setForm(initialForm)

  /** Probes the unsaved form, so a model or effort can be verified before it is saved. */
  const test = (target: 'writer' | 'editor' | 'global') => {
    if (!loaded) return
    const problems = validateForm(form)
    if (problems.length > 0) return conn.fail(problems.join(' / '))
    void conn.run(target, toSettings(form))
  }

  const reset = async () => {
    if (!loaded) return
    setBusy(true)
    try {
      apply(await client.resetSettings())
      conn.clear()
      toast.success('初期設定に戻しました')
    } catch (error) {
      toast.error('リセットできませんでした', { description: errorLines(error).join(' / ') })
    } finally {
      setBusy(false)
    }
  }

  const inheritedProvider =
    data === null ? null : form.global.provider === '' ? data.envDefaults.provider : form.global.provider
  const defaultModel =
    data === null ? null : form.global.model.trim() === '' ? data.envDefaults.model : form.global.model

  return (
    <>
      <div className='mx-auto w-full max-w-5xl px-4 py-8 sm:px-6'>
        <SettingsHeader
          modelCount={models.length}
          modelsLoading={modelsLoading}
          onRefreshModels={() => void loadModels(true)}
          githubTesting={conn.isTesting('github')}
          onTestGitHub={() => void conn.run('github')}
          dirty={dirty}
          canSave={canSaveHeader}
          saving={busy}
          onSave={() => void save()}
        />
        <div className='space-y-3 empty:hidden [&:not(:empty)]:mt-6'>
          {loadFailure === null ? null : (
            <Alert variant='destructive'>
              <AlertTitle>設定を読み込めませんでした</AlertTitle>
              <AlertDescription>
                <ul className='list-disc pl-4'>
                  {loadFailure.map((line) => (
                    <li key={line}>{line}</li>
                  ))}
                </ul>
                <p>保存済みの設定を守るため、読み込めるまで編集と保存はできません。</p>
                <Button type='button' variant='outline' size='sm' className='mt-2' onClick={() => void load()}>
                  <RefreshCw className='size-3.5' />
                  再読み込み
                </Button>
              </AlertDescription>
            </Alert>
          )}
          {data?.storedInvalid ? (
            <Alert variant='warning'>
              <AlertTitle>保存済みの設定を適用できません</AlertTitle>
              <AlertDescription>
                <p>現在はサーバーの既定値で動作しています。設定を見直して保存すると置き換わります。</p>
              </AlertDescription>
            </Alert>
          ) : null}
        </div>
        {data === null && loadFailure === null ? (
          <p className='mt-8 text-sm text-muted-foreground'>読み込み中...</p>
        ) : null}
        <div className='mt-8'>
          {(['writer', 'editor'] as const).map((role) => (
            <RoleAgentEditor
              key={role}
              role={role}
              draft={form.roles[role]}
              disabled={off}
              providerKeys={data === null ? null : data.providerKeys}
              inheritedProvider={inheritedProvider}
              defaultModel={defaultModel}
              discoveredModels={models}
              onChange={(next) => setForm({ ...form, roles: { ...form.roles, [role]: next } })}
              testing={conn.isTesting(role)}
              onTest={() => test(role)}
            />
          ))}
          <RepoOverrideEditor
            disabled={off}
            rows={form.repos}
            discoveredModels={models}
            onChange={(repos) => setForm({ ...form, repos })}
          />
          <AdvancedSettings
            data={data}
            draft={form.global}
            disabled={off}
            discoveredModels={models}
            onChange={(global) => setForm({ ...form, global })}
            testing={conn.isTesting('global')}
            onTest={() => test('global')}
            onReset={() => void reset()}
          />
        </div>
      </div>
      {dirty ? <SaveBar canSave={canSave} busy={busy} onDiscard={discard} onSave={() => void save()} /> : null}
    </>
  )
}
