import { RepoPolicyPanel } from '@web/components/policy-panel'
import { AgentSettingsPanel } from '@web/components/settings-panel'
import { Tabs, TabsContent, TabsList, TabsTrigger } from '@web/components/ui/tabs'
import type { ApiClient } from '@web/lib/api-client'
import { useState } from 'react'

function AttentionDot({ show }: { readonly show: boolean }) {
  if (!show) return null
  return (
    <>
      <span aria-hidden='true' className='size-1.5 rounded-full bg-warning' />
      <span className='sr-only'>（要確認）</span>
    </>
  )
}

/** Settings sub-tabs. Both panels stay mounted so unsaved edits survive switching; each saves on its own. */
export function SettingsPanel({ client }: { readonly client: ApiClient }) {
  const [section, setSection] = useState('agent')
  const [policyOpened, setPolicyOpened] = useState(false)
  const [agentAttention, setAgentAttention] = useState(false)
  const [policyAttention, setPolicyAttention] = useState(false)
  return (
    <Tabs
      value={section}
      onValueChange={(next) => {
        setSection(next)
        if (next === 'policy') setPolicyOpened(true)
      }}
    >
      <div className='border-b border-border'>
        <TabsList aria-label='設定の種類' className='mx-auto h-11 w-full max-w-5xl px-1 sm:px-3'>
          <TabsTrigger value='agent'>
            エージェント
            <AttentionDot show={agentAttention} />
          </TabsTrigger>
          <TabsTrigger value='policy'>
            対象リポジトリ
            <AttentionDot show={policyAttention} />
          </TabsTrigger>
        </TabsList>
      </div>
      <TabsContent value='agent' forceMount className='data-[state=inactive]:hidden'>
        <AgentSettingsPanel client={client} onAttentionChange={setAgentAttention} />
      </TabsContent>
      <TabsContent value='policy' forceMount className='data-[state=inactive]:hidden'>
        <RepoPolicyPanel client={client} discover={policyOpened} onAttentionChange={setPolicyAttention} />
      </TabsContent>
    </Tabs>
  )
}
