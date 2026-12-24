import { describe, expect, test } from 'bun:test'
import { callsTo, createClientFixture, errorOf, jsonResponse, OID } from '@tests/github-harness'

describe('repository / pull request metadata', () => {
  const repo = (isPrivate: unknown) => ({ id: 7, full_name: 'o/r', default_branch: 'main', private: isPrivate })
  const branch = (repoId: number | null) => ({
    ref: 'feat',
    sha: OID,
    repo: repoId === null ? null : { id: repoId, full_name: 'x/r' }
  })
  const pull = (headRepo: number | null) => ({
    number: 1,
    title: 't',
    html_url: 'u',
    state: 'closed',
    head: branch(headRepo),
    base: branch(7)
  })

  test('visibility is required, bypassCache forces a live read, headRepoId and sort/direction are exposed', async () => {
    const replies: { isPrivate: unknown } = { isPrivate: false }
    const { client, calls } = createClientFixture((call) =>
      call.url.pathname === '/repos/o/r' ? jsonResponse(200, repo(replies.isPrivate)) : jsonResponse(200, [pull(99)])
    )
    expect((await client.getRepository('o', 'r', 'source')).private).toBe(false)
    replies.isPrivate = true
    expect((await client.getRepository('o', 'r', 'source')).private).toBe(false)
    expect((await client.getRepository('o', 'r', 'source', { bypassCache: true })).private).toBe(true)
    expect(callsTo(calls, 'GET', '/repos/o/r')).toHaveLength(2)
    replies.isPrivate = undefined
    expect(await errorOf(client.getRepository('o', 'r', 'source', { bypassCache: true }))).toBeDefined()
    const prs = await client.listPullRequests('o', 'r', { state: 'closed', sort: 'updated', direction: 'desc' })
    expect(prs[0]?.headRepoId).toBe(99)
    const query = callsTo(calls, 'GET', '/repos/o/r/pulls')[0]?.url.searchParams
    expect([query?.get('sort'), query?.get('direction')]).toEqual(['updated', 'desc'])
    const deleted = createClientFixture(() => jsonResponse(200, pull(null)))
    expect((await deleted.client.getPullRequest('o', 'r', 1, 'source')).headRepoId).toBeNull()
  })
})
