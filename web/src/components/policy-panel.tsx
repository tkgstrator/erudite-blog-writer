import { PolicyEnvSection } from '@web/components/policy-env-section'
import { PolicyOwners } from '@web/components/policy-owners'
import { PolicyPrivateSection } from '@web/components/policy-private-section'
import { PolicyHeader, PolicyState } from '@web/components/policy-status'
import { SaveBar } from '@web/components/settings-header'
import { useRemote } from '@web/components/use-remote'
import { useRepoPolicy } from '@web/components/use-repo-policy'
import type { ApiClient } from '@web/lib/api-client'
import { useCallback, useEffect } from 'react'

interface RepoPolicyPanelProps {
  readonly client: ApiClient
  /** True once the sub-tab has been opened: GitHub discovery waits for it. */
  readonly discover: boolean
  /** Unsaved edits or an invalid stored policy, for the sub-tab's warning dot. */
  readonly onAttentionChange: (attention: boolean) => void
}

export function RepoPolicyPanel({ client, discover, onAttentionChange }: RepoPolicyPanelProps) {
  const policy = useRepoPolicy(client)
  const { data, form, setForm, busy, dirty, storedInvalid } = policy
  const fetchOwners = useCallback(() => client.discoverGitHubOwners(), [client])
  const discovery = useRemote(fetchOwners, discover)
  const attention = dirty || storedInvalid
  const disabled = busy || policy.locked

  useEffect(() => {
    onAttentionChange(attention)
  }, [attention, onAttentionChange])

  return (
    <>
      <div className='mx-auto w-full max-w-5xl px-4 py-8 sm:px-6'>
        <PolicyHeader
          dirty={dirty}
          canSave={policy.canSave}
          saving={busy}
          discovering={discovery.loading}
          canDiscover={data !== null}
          onRefreshOwners={discovery.reload}
          onSave={() => void policy.save()}
        />
        <PolicyState data={data} loadFailure={policy.loadFailure} reloading={policy.loading} onReload={policy.reload} />
        {data === null ? (
          policy.loadFailure === null ? (
            <p className='mt-8 text-sm text-muted-foreground'>読み込み中...</p>
          ) : null
        ) : (
          <div className='mt-8 space-y-10'>
            <PolicyPrivateSection
              form={form}
              blogRepo={data.blogRepo}
              blogRepoPublic={data.blogRepoPublic}
              disabled={disabled}
              onChange={setForm}
            />
            <PolicyOwners
              client={client}
              authMode={data.authMode}
              form={form}
              discovery={discovery}
              discover={discover}
              disabled={disabled}
              onChange={setForm}
            />
            <PolicyEnvSection env={data.envDefaults} disabled={disabled} onReset={() => void policy.reset()} />
          </div>
        )}
      </div>
      {dirty ? (
        <SaveBar canSave={!disabled} busy={busy} onDiscard={policy.discard} onSave={() => void policy.save()} />
      ) : null}
    </>
  )
}
