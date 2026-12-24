import { GitHubIcon, inferHarness, ProviderIcon } from '@web/components/provider-icon'
import { type ApiClient, describeApiError } from '@web/lib/api-client'
import type {
  AgentHarness,
  ConnectivityTarget,
  ConnectivityTestResponse,
  GitHubConnectivityResult,
  LlmConnectivityResult,
  RuntimeAgentSettings
} from '@web/lib/types'
import { createElement, useCallback, useRef, useState } from 'react'
import { toast } from 'sonner'

export interface Connectivity {
  readonly isTesting: (target: ConnectivityTarget) => boolean
  /** The probe could not even be sent (validation, network, ...). */
  readonly fail: (message: string) => void
  readonly run: (target: ConnectivityTarget, overrides?: RuntimeAgentSettings) => Promise<void>
  /** Ignores probes still in flight. */
  readonly clear: () => void
}

const describeError = (code?: string, message?: string): string =>
  [code, message].filter((part) => part !== undefined && part !== '').join(': ')

const failRequest = (message: string): void => {
  toast.error('接続テストを実行できません', { description: message })
}

const GITHUB_ICON = createElement(GitHubIcon, { className: 'size-4' })

const announceLlm = (result: LlmConnectivityResult, explicitHarness?: AgentHarness): void => {
  const harness = inferHarness(result.model, result.provider, explicitHarness)
  const icon = createElement(ProviderIcon, { harness, className: 'size-4' })
  if (!result.reachable) {
    const detail = describeError(result.errorCode, result.errorMessage)
    toast.error('接続に失敗しました', {
      description: detail === '' ? result.model : `${result.model}: ${detail}`,
      icon
    })
    return
  }
  const effort = result.effort === null ? '' : ` · ${result.effort}`
  toast.success('疎通 OK', { description: `${result.model}${effort} · ${result.latencyMs} ms`, icon })
}

const announceGitHub = (result: GitHubConnectivityResult): void => {
  if (!result.reachable) {
    const detail = describeError(result.errorCode, result.errorMessage)
    toast.error('GitHub 接続に失敗しました', { description: detail === '' ? result.repo : detail, icon: GITHUB_ICON })
    return
  }
  if (result.branchExists === true) {
    toast.success('GitHub 疎通 OK', {
      description: `${result.repo} (${result.baseBranch}) · ${result.latencyMs} ms`,
      icon: GITHUB_ICON
    })
    return
  }
  toast.warning('ベースブランチが見つかりません', {
    description: `${result.repo} に ${result.baseBranch} がありません (${result.latencyMs} ms)`,
    icon: GITHUB_ICON
  })
}

const announce = (result: ConnectivityTestResponse, explicitHarness?: AgentHarness): void => {
  if (result.target === 'github') announceGitHub(result)
  else announceLlm(result, explicitHarness)
}

const explicitHarnessOf = (target: ConnectivityTarget, overrides?: RuntimeAgentSettings): AgentHarness | undefined =>
  target === 'writer' || target === 'editor' ? overrides?.roles?.[target]?.harness : undefined

/** Per-target connectivity probes reported as toasts. Answers arriving after `clear` are discarded. */
export function useConnectivity(client: ApiClient): Connectivity {
  const [pending, setPending] = useState<ReadonlySet<ConnectivityTarget>>(new Set())
  const epoch = useRef(0)

  const run = useCallback(
    async (target: ConnectivityTarget, overrides?: RuntimeAgentSettings) => {
      const mine = epoch.current
      setPending((prev) => new Set(prev).add(target))
      try {
        const response = await client.testConnectivity(overrides === undefined ? { target } : { target, overrides })
        if (mine === epoch.current) announce(response, explicitHarnessOf(target, overrides))
      } catch (error) {
        if (mine === epoch.current) failRequest(describeApiError(error).split('\n').join(' / '))
      } finally {
        if (mine === epoch.current) {
          setPending((prev) => {
            const next = new Set(prev)
            next.delete(target)
            return next
          })
        }
      }
    },
    [client]
  )

  const clear = useCallback(() => {
    epoch.current += 1
    setPending(new Set())
  }, [])

  return {
    isTesting: (target) => pending.has(target),
    fail: failRequest,
    run,
    clear
  }
}
