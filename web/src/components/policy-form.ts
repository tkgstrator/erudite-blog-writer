/** Pure form state of the target-repository policy: conversion, edits and client-side validation. */
import type { OwnerPolicyRuleDto, RepoPolicyResponse, RuntimeRepoPolicyDto } from '@web/lib/types'

const MAX_POLICY_OWNERS = 50
const MAX_REPOS_PER_OWNER = 200
const MAX_TOTAL_POLICY_REPOS = 500

const OWNER_PATTERN = /^[a-z0-9](?:[a-z0-9-]{0,37}[a-z0-9])?$/
const REPO_NAME_PATTERN = /^[a-z0-9_.-]{1,100}$/

/**
 * One owner row. `repos` is kept while `mode` is `all` so that switching back restores the selection;
 * `toPolicy` strips it from the payload.
 */
export type OwnerDraft = OwnerPolicyRuleDto

export interface PolicyForm {
  readonly allowPrivateRepos: boolean
  readonly owners: readonly OwnerDraft[]
}

export const EMPTY_POLICY_FORM: PolicyForm = { allowPrivateRepos: false, owners: [] }

/** The stored policy when there is one, otherwise the seed derived from the environment. */
export const toPolicyForm = (response: RepoPolicyResponse): PolicyForm => {
  const source = response.policy === null ? response.envDefaults.seedPolicy : response.policy
  return { allowPrivateRepos: source.allowPrivateRepos, owners: source.owners }
}

/** `PUT /api/policy` payload. Per-owner `includePrivate` is sent as is, even while the global switch is off. */
export const toPolicy = (form: PolicyForm): RuntimeRepoPolicyDto => ({
  version: 1,
  allowPrivateRepos: form.allowPrivateRepos,
  owners: form.owners.map((rule) => ({
    owner: rule.owner,
    mode: rule.mode,
    repos: rule.mode === 'all' ? [] : [...rule.repos].sort(),
    includePrivate: rule.includePrivate
  }))
})

export const serializePolicy = (form: PolicyForm): string => JSON.stringify(toPolicy(form))

type Parsed = { readonly ok: true; readonly value: string } | { readonly ok: false; readonly error: string }

/** Validates a manually typed owner; newly added owners always go through `addOwner`. */
export const parseOwnerInput = (form: PolicyForm, raw: string): Parsed => {
  const value = raw.trim().toLowerCase()
  if (value === '') return { ok: false, error: 'オーナー名を入力してください。' }
  if (value.includes('/')) {
    return { ok: false, error: 'オーナー名のみを入力してください（リポジトリは追加後に指定できます）。' }
  }
  if (!OWNER_PATTERN.test(value)) return { ok: false, error: 'オーナー名の形式が正しくありません。' }
  if (form.owners.some((rule) => rule.owner === value)) return { ok: false, error: `${value} は追加済みです。` }
  if (form.owners.length >= MAX_POLICY_OWNERS) {
    return { ok: false, error: `オーナーは ${MAX_POLICY_OWNERS} 件までです。` }
  }
  return { ok: true, value }
}

const isRepoName = (name: string): boolean => REPO_NAME_PATTERN.test(name) && name !== '.' && name !== '..'

/** Validates a manually typed repository; `owner/repo` is accepted when the owner matches the row. */
export const parseRepoInput = (rule: OwnerDraft, raw: string): Parsed => {
  const typed = raw.trim().toLowerCase()
  const prefix = `${rule.owner}/`
  const value = typed.startsWith(prefix) ? typed.slice(prefix.length) : typed
  if (value === '') return { ok: false, error: 'リポジトリ名を入力してください。' }
  if (!isRepoName(value)) return { ok: false, error: 'リポジトリ名の形式が正しくありません。' }
  if (rule.repos.includes(value)) return { ok: false, error: `${value} は選択済みです。` }
  return { ok: true, value }
}

/** Every repository, public only: private access is never turned on implicitly. */
export const addOwner = (form: PolicyForm, owner: string): PolicyForm => {
  const value = owner.toLowerCase()
  if (form.owners.some((rule) => rule.owner === value)) return form
  return { ...form, owners: [...form.owners, { owner: value, mode: 'all', repos: [], includePrivate: false }] }
}

export const replaceOwner = (form: PolicyForm, next: OwnerDraft): PolicyForm => ({
  ...form,
  owners: form.owners.map((rule) => (rule.owner === next.owner ? next : rule))
})

export const removeOwner = (form: PolicyForm, owner: string): PolicyForm => ({
  ...form,
  owners: form.owners.filter((rule) => rule.owner !== owner)
})

export const toggleRepo = (rule: OwnerDraft, name: string, selected: boolean): OwnerDraft => {
  const others = rule.repos.filter((repo) => repo !== name)
  return { ...rule, repos: selected ? [...others, name] : others }
}

const ownerProblems = (rule: OwnerDraft): readonly string[] => {
  if (!OWNER_PATTERN.test(rule.owner)) return [`${rule.owner}: オーナー名の形式が正しくありません。`]
  if (rule.mode === 'all') return []
  if (rule.repos.length === 0) return [`${rule.owner}: リポジトリを 1 件以上選択してください。`]
  if (rule.repos.length > MAX_REPOS_PER_OWNER) {
    return [`${rule.owner}: 選択できるリポジトリは ${MAX_REPOS_PER_OWNER} 件までです。`]
  }
  if (new Set(rule.repos).size !== rule.repos.length) return [`${rule.owner}: リポジトリが重複しています。`]
  return rule.repos.filter((name) => !isRepoName(name)).map((name) => `${rule.owner}/${name}: 形式が正しくありません。`)
}

export const validatePolicyForm = (form: PolicyForm): readonly string[] => {
  const policy = toPolicy(form)
  const total = policy.owners.reduce((sum, rule) => sum + rule.repos.length, 0)
  const unique = new Set(policy.owners.map((rule) => rule.owner)).size
  return [
    ...(policy.owners.length > MAX_POLICY_OWNERS ? [`オーナーは ${MAX_POLICY_OWNERS} 件までです。`] : []),
    ...(unique === policy.owners.length ? [] : ['オーナーが重複しています。']),
    ...(total > MAX_TOTAL_POLICY_REPOS ? [`選択できるリポジトリは合計 ${MAX_TOTAL_POLICY_REPOS} 件までです。`] : []),
    ...policy.owners.flatMap(ownerProblems)
  ]
}
