import type { BlogwriterStore } from '@/db/store'
import { REPO_POLICY_KEY, type RuntimeRepoPolicy } from '@/settings/repo-policy-schema'

/** Source repository policy fixtures shared by the policy tests. */

export const rule = (
  owner: string,
  options: { readonly repos?: readonly string[]; readonly includePrivate?: boolean } = {}
): RuntimeRepoPolicy['owners'][number] => ({
  owner,
  mode: options.repos === undefined ? 'all' : 'selected',
  repos: options.repos === undefined ? [] : options.repos,
  includePrivate: options.includePrivate === true
})

export const policyOf = (owners: RuntimeRepoPolicy['owners'], allowPrivateRepos = false): RuntimeRepoPolicy => ({
  version: 1,
  allowPrivateRepos,
  owners
})

export const savePolicy = (store: BlogwriterStore, policy: unknown): void => {
  store.setSettingJson(REPO_POLICY_KEY, JSON.stringify(policy), 1)
}

/** Bypasses the store's JSON check: a damaged row that is not even JSON. */
export const corruptPolicy = (store: BlogwriterStore): void => {
  savePolicy(store, {})
  store.driver.run('UPDATE app_settings SET value_json = :json WHERE key = :key', {
    json: '{not json',
    key: REPO_POLICY_KEY
  })
}

/** Policy reads fail like a broken disk until `restore` runs; every other setting stays readable. */
export const breakPolicyReads = (store: BlogwriterStore): { readonly restore: () => void } => {
  const original = store.getSettingJson.bind(store)
  store.getSettingJson = (key) => {
    if (key === REPO_POLICY_KEY) throw new Error('disk I/O error')
    return original(key)
  }
  return {
    restore: () => {
      store.getSettingJson = original
    }
  }
}
