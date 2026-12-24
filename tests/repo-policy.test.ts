import { describe, expect, test } from 'bun:test'
import { BLOG } from '@tests/fake-github'
import { makeConfig } from '@tests/pipeline-harness'
import { corruptPolicy, policyOf, rule, savePolicy } from '@tests/policy-harness'
import { openMemory } from '@tests/store-harness'
import { classifyError, PolicyUnavailableError } from '@/errors'
import {
  allowsAnyPrivateRepo,
  allowsPrivateForOwner,
  type EffectiveRepoPolicy,
  envPolicyToSeed,
  findRepoPolicyProblems,
  fromEnvPolicyConfig,
  fromStoredPolicy,
  loadRuntimeRepoPolicy,
  resolveEffectiveRepoPolicy
} from '@/settings/repo-policy'
import { MAX_POLICY_OWNERS, MAX_REPOS_PER_OWNER, RuntimeRepoPolicySchema } from '@/settings/repo-policy-schema'
import { evaluateRepositoryPolicy } from '@/webhook/payload'

const BLOG_NAME = `${BLOG.owner}/${BLOG.repo}`
type Case = readonly [repo: string, isPrivate: boolean, expected: string | null]

const check = (policy: EffectiveRepoPolicy, cases: readonly Case[]) => {
  for (const [repo, isPrivate, expected] of cases) {
    const actual = evaluateRepositoryPolicy(policy, repo, isPrivate, BLOG_NAME, BLOG.id, 1)
    expect([repo, isPrivate, actual]).toEqual([repo, isPrivate, expected])
  }
}

const envPolicy = (env: Record<string, string>) => fromEnvPolicyConfig(makeConfig(env).policy)
const DENY = { DENIED_REPOS: 'acme/denied,evil/*' }
const stored = (...args: Parameters<typeof policyOf>) => fromStoredPolicy(makeConfig(DENY), policyOf(...args))

describe('evaluateRepositoryPolicy: env (nothing stored)', () => {
  test('owner/* covers public only; private needs the opt-in and an exact entry', () => {
    const base = { ALLOWED_REPOS: 'acme/*,solo/app', ...DENY }
    check(envPolicy(base), [
      ['acme/x', false, null],
      ['ACME/X', false, null],
      ['solo/app', false, null],
      ['solo/other', false, 'repo_not_allowed'],
      ['solo/app', true, 'private_repo_disabled'],
      ['acme/x', true, 'private_repo_disabled'],
      ['acme/denied', false, 'repo_denied']
    ])
    check(envPolicy({ ...base, ALLOW_PRIVATE_REPOS: 'true' }), [
      ['acme/x', true, 'repo_not_allowed'],
      ['solo/app', true, null],
      ['other/x', true, 'repo_not_allowed'],
      ['acme/denied', true, 'repo_denied']
    ])
    check(envPolicy({ ALLOWED_REPOS: '', ALLOW_ALL_PUBLIC_REPOS: 'true' }), [
      ['any/thing', false, null],
      ['any/thing', true, 'private_repo_disabled']
    ])
  })
})

describe('evaluateRepositoryPolicy: stored', () => {
  test('private needs the global switch AND includePrivate AND a matching rule', () => {
    const owners = [
      rule('acme'),
      rule('corp', { includePrivate: true }),
      rule('solo', { repos: ['app'], includePrivate: true })
    ]
    check(stored(owners, true), [
      ['acme/x', false, null],
      ['acme/x', true, 'private_repo_not_allowed'],
      ['Corp/Secret', true, null],
      ['solo/app', true, null],
      ['solo/app', false, null],
      ['solo/other', true, 'repo_not_allowed'],
      ['solo/other', false, 'repo_not_allowed'],
      ['stranger/x', true, 'repo_not_allowed'],
      ['stranger/x', false, 'repo_not_allowed']
    ])
    check(stored(owners, false), [
      ['corp/secret', true, 'private_repo_disabled'],
      ['solo/app', true, 'private_repo_disabled'],
      ['stranger/x', true, 'private_repo_disabled'],
      ['corp/open', false, null]
    ])
  })

  test('an empty selection matches nothing', () => {
    check(stored([]), [
      ['acme/x', false, 'repo_not_allowed'],
      ['acme/x', true, 'private_repo_disabled']
    ])
  })

  test('self-loop and env DENIED_REPOS win over every stored allow rule', () => {
    const open = stored([rule('acme', { includePrivate: true }), rule('evil'), rule(BLOG.owner)], true)
    check(open, [
      [BLOG_NAME, false, 'self_loop'],
      ['acme/denied', false, 'repo_denied'],
      ['acme/denied', true, 'repo_denied'],
      ['evil/x', false, 'repo_denied']
    ])
    expect(evaluateRepositoryPolicy(open, 'acme/renamed-blog', false, BLOG_NAME, BLOG.id, BLOG.id)).toBe('self_loop')
  })
})

describe('resolveEffectiveRepoPolicy', () => {
  const config = makeConfig({ ALLOWED_REPOS: 'acme/*', ...DENY })

  test('nothing stored resolves to env; a stored policy replaces the env allow rules on the next read', () => {
    const { a: store } = openMemory()
    expect(resolveEffectiveRepoPolicy(config, store)).toEqual(fromEnvPolicyConfig(config.policy))
    savePolicy(store, policyOf([rule('corp')]))
    const effective = resolveEffectiveRepoPolicy(config, store)
    expect(effective).toMatchObject({ source: 'stored', deniedRepos: ['acme/denied', 'evil/*'] })
    check(effective, [
      ['corp/x', false, null],
      ['acme/x', false, 'repo_not_allowed']
    ])
  })

  test('non-JSON and schema-invalid documents reject everything and never fall back to env', () => {
    const damaged = openMemory().a
    corruptPolicy(damaged)
    const invalid = openMemory().a
    savePolicy(invalid, { ...policyOf([rule('acme')]), extra: 1 })
    for (const store of [damaged, invalid]) {
      const loaded = loadRuntimeRepoPolicy(config, store)
      expect(loaded).toMatchObject({ stored: null, storedInvalid: true, effective: { source: 'invalid_fail_closed' } })
      check(loaded.effective, [
        ['acme/x', false, 'policy_invalid'],
        ['acme/x', true, 'policy_invalid'],
        [BLOG_NAME, false, 'self_loop'],
        ['acme/denied', false, 'repo_denied']
      ])
      expect(allowsPrivateForOwner(loaded.effective, 'acme')).toBe(false)
    }
  })

  test('a storage failure is not a malformed policy: it throws a retryable error', () => {
    const failing = {
      getSettingJson: () => {
        throw new Error('disk I/O error')
      }
    }
    const read = () => loadRuntimeRepoPolicy(makeConfig(), failing)
    expect(read).toThrow(PolicyUnavailableError)
    expect(classifyError(new PolicyUnavailableError())).toMatchObject({ code: 'POLICY_UNAVAILABLE', retryable: true })
  })

  test('allowsPrivateForOwner / allowsAnyPrivateRepo combine the global switch with the owner opt-in', () => {
    const owners = [rule('corp', { includePrivate: true }), rule('acme')]
    expect(allowsPrivateForOwner(stored(owners, true), 'Corp')).toBe(true)
    expect(allowsPrivateForOwner(stored(owners, true), 'acme')).toBe(false)
    expect(allowsPrivateForOwner(stored(owners, false), 'corp')).toBe(false)
    expect(allowsPrivateForOwner(envPolicy({ ALLOW_PRIVATE_REPOS: 'true' }), 'anyone')).toBe(true)
    expect(allowsAnyPrivateRepo(stored(owners, true))).toBe(true)
    expect(allowsAnyPrivateRepo(stored([rule('acme')], true))).toBe(false)
  })
})

describe('RuntimeRepoPolicySchema', () => {
  const valid = policyOf([rule('acme'), rule('solo', { repos: ['app', '.github'] })])
  const accepts = (value: unknown) => RuntimeRepoPolicySchema.safeParse(value).success

  test('accepts a normalized policy and an explicit empty selection', () => {
    expect(accepts(valid)).toBe(true)
    expect(accepts(policyOf([]))).toBe(true)
  })

  test('rejects unknown or missing keys, bad names, duplicates, mode mismatches and excess entries', () => {
    const many = (count: number) => Array.from({ length: count }, (_, i) => `r${i}`)
    const bad: readonly unknown[] = [
      { ...valid, extra: true },
      { ...valid, version: 2 },
      { version: 1, owners: [] },
      policyOf([rule('Acme')]),
      policyOf([rule('acme/x')]),
      policyOf([rule('acme'), rule('acme')]),
      { ...valid, owners: [{ ...rule('acme'), token: 'x' }] },
      { ...valid, owners: [{ owner: 'acme', mode: 'all', repos: [] }] },
      { ...valid, owners: [{ ...rule('acme'), repos: ['x'] }] },
      ...[[], ['App'], ['..'], ['.'], ['acme/app'], ['*'], ['app', 'app'], many(MAX_REPOS_PER_OWNER + 1)].map((repos) =>
        policyOf([rule('acme', { repos })])
      ),
      policyOf(many(MAX_POLICY_OWNERS + 1).map((owner) => rule(owner))),
      policyOf(['a', 'b', 'c'].map((owner) => rule(owner, { repos: many(MAX_REPOS_PER_OWNER) })))
    ]
    for (const value of bad)
      expect([JSON.stringify(value).slice(0, 120), accepts(value)]).toEqual([expect.anything(), false])
  })
})

describe('envPolicyToSeed / findRepoPolicyProblems', () => {
  const seed = (env: Record<string, string>) => envPolicyToSeed(makeConfig(env))

  test('owner/* never seeds includePrivate, also when mixed with exact entries', () => {
    const production = seed({ ALLOWED_REPOS: 'tkgstrator/*,qtmleap/*', ALLOW_PRIVATE_REPOS: 'true' })
    expect(production).toEqual({
      seedPolicy: policyOf([rule('tkgstrator'), rule('qtmleap')], true),
      hasMixedWildcardPrivateEnv: false
    })
    expect(seed({ ALLOWED_REPOS: 'acme/*,acme/secret', ALLOW_PRIVATE_REPOS: 'true' })).toEqual({
      seedPolicy: policyOf([rule('acme')], true),
      hasMixedWildcardPrivateEnv: true
    })
  })

  test('exact entries seed a selected rule without repositories that can never be a source', () => {
    const env = { ALLOWED_REPOS: `solo/app,solo/lib,acme/denied,${BLOG_NAME},bad_owner/x`, ALLOW_PRIVATE_REPOS: 'true' }
    const { seedPolicy } = seed({ ...env, ...DENY })
    expect(seedPolicy).toEqual(policyOf([rule('solo', { repos: ['app', 'lib'], includePrivate: true })], true))
    expect(RuntimeRepoPolicySchema.safeParse(seedPolicy).success).toBe(true)
  })

  test('selecting the blog repository or a denied one is a problem; mode "all" on their owner is not', () => {
    const config = makeConfig(DENY)
    const selected = policyOf([rule(BLOG.owner, { repos: [BLOG.repo] }), rule('acme', { repos: ['denied', 'ok'] })])
    expect(findRepoPolicyProblems(config, selected)).toHaveLength(2)
    expect(findRepoPolicyProblems(config, policyOf([rule(BLOG.owner), rule('acme')]))).toEqual([])
  })
})
