import { CommitsPanel } from '@web/components/commits-panel'
import { DraftEditor } from '@web/components/draft-editor'
import { DraftSidebar } from '@web/components/draft-sidebar'
import { HeaderBar, type WorkspaceTab } from '@web/components/header-bar'
import { JobsPanel } from '@web/components/jobs-panel'
import { LoginScreen } from '@web/components/login-screen'
import { SettingsPanel } from '@web/components/settings-sections'
import { Button } from '@web/components/ui/button'
import { Toaster } from '@web/components/ui/sonner'
import { Tabs, TabsContent } from '@web/components/ui/tabs'
import { createApiClient } from '@web/lib/api-client'
import { clearStoredToken, loadStoredToken, storeToken } from '@web/lib/session-storage'
import type { AuthCheckResponse, DraftLifecycleDto } from '@web/lib/types'
import { ListRestart } from 'lucide-react'
import { useCallback, useEffect, useMemo, useState } from 'react'

interface Session {
  readonly token: string
  readonly info: AuthCheckResponse
}

const DISCARD_CONFIRM = '未保存の変更があります。破棄して別のドラフトを開きますか？'

const isWorkspaceTab = (value: string): value is WorkspaceTab =>
  value === 'drafts' || value === 'commits' || value === 'jobs' || value === 'settings'

/** The quiet desk shown before a draft is opened. */
function EmptyDesk({ onOpenQueue }: { readonly onOpenQueue: () => void }) {
  return (
    <div className='flex flex-1 items-center px-6 py-16 sm:px-12'>
      <div className='flex max-w-[34rem] flex-col items-start gap-4 border-l pl-6'>
        <h2 className='text-prose font-semibold'>下書きを開いて、推敲を始めましょう</h2>
        <p className='text-prose text-muted-foreground'>
          マージされた PR は自動的に <code className='text-sm'>blogwriter/*</code> ブランチの Draft PR
          へ記事として積み上がります。左の一覧から下書きを選ぶと、本文と Frontmatter
          を整えながら、公開時の見た目をそのまま確認できます。
        </p>
        <p className='text-sm text-muted-foreground'>
          まだ下書きがなければ、キューからマージ済みの PR をリプレイして生成できます。
        </p>
        <Button type='button' variant='outline' size='sm' onClick={onOpenQueue}>
          <ListRestart />
          キューを開く
        </Button>
      </div>
    </div>
  )
}

function Shell({ session, onLogout }: { readonly session: Session; readonly onLogout: () => void }) {
  const { token, info } = session
  const client = useMemo(() => createApiClient(token, { onUnauthorized: onLogout }), [token, onLogout])
  const [selectedId, setSelectedId] = useState<number | null>(null)
  const [dirty, setDirty] = useState(false)
  const [activeTab, setActiveTab] = useState<WorkspaceTab>('drafts')

  const select = useCallback(
    (id: number) => {
      if (id === selectedId) return
      if (dirty && !window.confirm(DISCARD_CONFIRM)) return
      setSelectedId(id)
    },
    [dirty, selectedId]
  )

  // Open the first draft (preferring an active one) once a list arrives and nothing is selected yet,
  // so the workspace lands straight in the editor instead of the empty desk.
  const openFirstDraft = useCallback((drafts: readonly DraftLifecycleDto[]) => {
    const active = drafts.find((draft) => draft.lifecycleState === 'active')
    const first = active === undefined ? drafts[0] : active
    if (first === undefined) return
    setSelectedId((current) => (current === null ? first.id : current))
  }, [])

  const changeTab = useCallback((value: string) => {
    if (isWorkspaceTab(value)) setActiveTab(value)
  }, [])

  return (
    <Tabs value={activeTab} onValueChange={changeTab} className='min-h-dvh lg:h-dvh'>
      <HeaderBar info={info} onLogout={onLogout} />
      {/* forceMount keeps an unsaved draft alive while the user visits another tab. */}
      <TabsContent value='drafts' forceMount className='flex min-h-0 flex-col data-[state=inactive]:hidden lg:flex-row'>
        <DraftSidebar client={client} selectedId={selectedId} onSelect={select} onLoaded={openFirstDraft} />
        <section aria-label='下書きエディタ' className='flex min-h-0 min-w-0 flex-1 flex-col'>
          {selectedId === null ? (
            <EmptyDesk onOpenQueue={() => setActiveTab('jobs')} />
          ) : (
            <DraftEditor
              key={selectedId}
              client={client}
              draftId={selectedId}
              onDirtyChange={setDirty}
              isActive={activeTab === 'drafts'}
            />
          )}
        </section>
      </TabsContent>
      <TabsContent value='commits' className='flex min-h-0 flex-col data-[state=inactive]:hidden lg:flex-row'>
        <CommitsPanel client={client} onOpenQueue={() => setActiveTab('jobs')} />
      </TabsContent>
      <TabsContent value='jobs' className='min-h-0 overflow-y-auto'>
        <JobsPanel client={client} />
      </TabsContent>
      <TabsContent value='settings' className='min-h-0 overflow-y-auto'>
        <SettingsPanel client={client} />
      </TabsContent>
    </Tabs>
  )
}

export function App() {
  const [bootToken] = useState(loadStoredToken)
  const [booting, setBooting] = useState(bootToken !== null)
  const [session, setSession] = useState<Session | null>(null)
  const [notice, setNotice] = useState<string | null>(null)

  useEffect(() => {
    if (bootToken === null) return undefined
    const guard = { active: true }
    createApiClient(bootToken)
      .checkAuth()
      .then((info) => {
        if (guard.active) setSession({ token: bootToken, info })
      })
      .catch(() => {
        clearStoredToken()
        if (guard.active) setNotice('セッションを確認できませんでした。もう一度サインインしてください。')
      })
      .finally(() => {
        if (guard.active) setBooting(false)
      })
    return () => {
      guard.active = false
    }
  }, [bootToken])

  const login = useCallback((token: string, info: AuthCheckResponse) => {
    storeToken(token)
    setNotice(null)
    setSession({ token, info })
  }, [])

  const logout = useCallback(() => {
    clearStoredToken()
    setSession(null)
  }, [])

  if (booting) {
    return (
      <main className='grid min-h-dvh place-items-center text-sm text-muted-foreground' aria-busy='true'>
        セッションを確認しています…
      </main>
    )
  }
  return (
    <>
      {session === null ? (
        <LoginScreen onLogin={login} notice={notice} />
      ) : (
        <Shell session={session} onLogout={logout} />
      )}
      <Toaster />
    </>
  )
}
