import type { ApiHarness } from '@tests/api-harness'
import { SOURCE } from '@tests/fake-github'
import { sha } from '@tests/store-harness'
import { computeGitHubSignature } from '@/security/hmac'

/** Delivers a signed `pull_request` merge event of the source repository (delivery id `d-<n>`). */
export const postMergedPr = async (api: Pick<ApiHarness, 'app'>, n: number, isPrivate = false) => {
  const raw = JSON.stringify({
    action: 'closed',
    repository: {
      id: SOURCE.id,
      full_name: `${SOURCE.owner}/${SOURCE.repo}`,
      private: isPrivate,
      default_branch: 'main'
    },
    pull_request: {
      number: n,
      title: 'Add feature',
      merged: true,
      merge_commit_sha: sha(n),
      merged_at: '2026-12-10T00:00:00Z',
      base: { ref: 'main' },
      head: { repo: { id: SOURCE.id } },
      user: { login: 'alice', type: 'User' },
      labels: []
    }
  })
  const headers = {
    'content-type': 'application/json',
    'x-github-event': 'pull_request',
    'x-github-delivery': `d-${n}`,
    'x-hub-signature-256': computeGitHubSignature(new TextEncoder().encode(raw), 'secret')
  }
  const response = await api.app.request('/webhooks/github', { method: 'POST', headers, body: raw })
  const body: unknown = await response.json()
  return { status: response.status, body }
}
