import { describe, expect, test } from 'bun:test'
import { createDraftFixture, type DraftFixture } from '@tests/api-harness'
import { orElse } from '@tests/support'

const RAW_FRONTMATTER = `---
# editor comment that must survive
title:   "Hello world"
date: 2026-12-10
description: An article about things   # trailing comment
tags: [dev, blog]
authors:
  - tkgstrator
order: 3
DRAFT_LINE---
`
const article = (draft: string, body = 'Original body.\n') => `${RAW_FRONTMATTER.replace('DRAFT_LINE', draft)}${body}`
const FRONTMATTER = {
  title: 'Hello world',
  date: '2026-12-10',
  description: 'An article about things',
  tags: ['dev', 'blog'],
  authors: ['tkgstrator']
}

const content = (f: DraftFixture) => `/api/drafts/${f.lifecycle.id}/content`
const put = (f: DraftFixture, body: Record<string, unknown>) => f.json('PUT', content(f), body)

describe('GET /api/drafts/:id/content', () => {
  test('loads the live draft, frontmatter and PR state', async () => {
    const f = await createDraftFixture()
    const { status, body } = await f.json('GET', content(f))
    expect(status).toBe(200)
    expect(body).toMatchObject({
      ok: true,
      draft: { id: f.lifecycle.id, lifecycleState: 'active', prNumber: f.prNumber },
      headOid: f.head(),
      branchExists: true,
      rawMarkdown: f.file(),
      draftState: 'absent',
      writable: true,
      prState: 'open',
      merged: false,
      parseError: null
    })
    expect(body.frontmatter.title).toContain('my-repo')
    expect(body.body).toContain('PR #1')
    expect(body.draft.claimToken).toBeUndefined()
  })

  test('a deleted branch falls back to the PR head (human edits), not the stale automated lastCommitOid', async () => {
    const f = await createDraftFixture()
    const edited = article('', 'Human edit via Web UI.\n')
    const humanHead = f.humanWrite(edited)
    expect(humanHead).not.toBe(f.lifecycle.lastCommitOid)
    f.h.gh.mergePr(f.prNumber, true)
    const { status, body } = await f.json('GET', content(f))
    expect(status).toBe(200)
    expect(body).toMatchObject({ headOid: humanHead, branchExists: false, rawMarkdown: edited, writable: false })
  })

  test('400 for malformed ids, 404 for unknown drafts', async () => {
    const f = await createDraftFixture()
    expect((await f.json('GET', '/api/drafts/abc/content')).status).toBe(400)
    expect((await f.json('GET', '/api/drafts/999/content')).body).toEqual({ ok: false, error: 'draft_not_found' })
  })

  test('lists drafts filtered by state', async () => {
    const f = await createDraftFixture()
    expect((await f.json('GET', '/api/drafts?state=active')).body.drafts).toHaveLength(1)
    expect((await f.json('GET', '/api/drafts?state=completed')).body.drafts).toHaveLength(0)
    expect((await f.json('GET', '/api/drafts?state=bogus')).status).toBe(400)
  })
})

describe('PUT /api/drafts/:id/content structured saves', () => {
  test('unchanged frontmatter keeps the raw YAML block (comments, formatting) verbatim', async () => {
    const f = await createDraftFixture()
    const base = f.humanWrite(article(''))
    const res = await put(f, { expectedHeadOid: base, frontmatter: FRONTMATTER, body: 'Rewritten body.\n' })
    expect(res.status).toBe(200)
    expect(res.body).toMatchObject({ ok: true, commitOid: f.head(), headOid: f.head(), draftState: 'absent' })
    expect(f.file()).toBe(article('', 'Rewritten body.\n'))
  })

  test.each([
    ['absent', '', undefined, /^draft:/m, false],
    ['true (kept from file)', 'draft: true\n', undefined, /^draft: true$/m, true],
    ['false (kept from file)', 'draft: false\n', undefined, /^draft: false$/m, true],
    ['false -> absent', 'draft: false\n', 'absent', /^draft:/m, false],
    ['absent -> true', '', 'true', /^draft: true$/m, true]
  ])('changed frontmatter preserves draft tri-state %s and unknown fields', async (_l, line, state, re, present) => {
    const f = await createDraftFixture()
    const base = f.humanWrite(article(line))
    const request = { expectedHeadOid: base, frontmatter: { ...FRONTMATTER, title: 'New title' }, body: 'B\n' }
    const res = await put(f, state === undefined ? request : { ...request, draftState: state })
    expect(res.status).toBe(200)
    const saved = orElse(f.file(), '')
    expect(saved).toContain('title: New title')
    expect(saved).toMatch(/^order: 3$/m)
    expect(re.test(saved)).toBe(present)
    expect(saved).not.toContain('editor comment')
  })

  test('rawMarkdown mode commits exactly the submitted text', async () => {
    const f = await createDraftFixture()
    const base = f.head()
    const raw = article('draft: false\n', 'Raw body.\n')
    const res = await put(f, { expectedHeadOid: base, rawMarkdown: raw })
    expect(res.body).toMatchObject({ ok: true, draftState: 'false', extraFields: { order: 3 } })
    expect(f.file()).toBe(raw)
    expect(f.h.gh.writes.at(-1)).toContain('docs(blog): edit draft via web ui (my-repo)')
  })
})

describe('PUT /api/drafts/:id/content validation', () => {
  test.each([
    ['secret_detected', `Token: ghp_${'a'.repeat(36)}\n`],
    ['unterminated_fence', 'Intro\n\n```ts\nconst x = 1\n'],
    ['unsafe_markdown', 'Hi <script>alert(1)</script>\n']
  ])('422 %s without committing or rewriting', async (error, body) => {
    const f = await createDraftFixture()
    const base = f.head()
    const before = f.file()
    const res = await put(f, { expectedHeadOid: base, rawMarkdown: article('', body) })
    expect(res.status).toBe(422)
    expect(res.body).toMatchObject({ ok: false, error })
    expect(JSON.stringify(res.body)).not.toContain('ghp_aaaa')
    expect(f.head()).toBe(base)
    expect(f.file()).toBe(before)
  })

  test('422 draft_too_large past MAX_DRAFT_FILE_BYTES, 413 past the request cap', async () => {
    const f = await createDraftFixture({ env: { MAX_DRAFT_FILE_BYTES: '2048' } })
    const big = await put(f, { expectedHeadOid: f.head(), rawMarkdown: article('', `${'x'.repeat(3000)}\n`) })
    expect(big).toMatchObject({ status: 422, body: { error: 'draft_too_large' } })
    const huge = await put(f, { expectedHeadOid: f.head(), rawMarkdown: 'x'.repeat(80_000) })
    expect(huge).toMatchObject({ status: 413, body: { error: 'payload_too_large' } })
  })

  test('400 for invalid request shapes', async () => {
    const f = await createDraftFixture()
    expect((await put(f, { expectedHeadOid: 'nope', rawMarkdown: 'x' })).status).toBe(400)
    expect((await put(f, { expectedHeadOid: f.head() })).status).toBe(400)
    const both = { expectedHeadOid: f.head(), rawMarkdown: 'x', frontmatter: FRONTMATTER, body: 'b' }
    expect((await put(f, both)).body.error).toBe('invalid_request')
  })
})

describe('PUT /api/drafts/:id/content conflicts', () => {
  test('409 head_mismatch with the latest snapshot when the branch moved', async () => {
    const f = await createDraftFixture()
    const stale = f.head()
    const original = orElse(f.file(), '')
    const moved = f.humanWrite(article('', 'Human edit.\n'))
    const changed = await put(f, { expectedHeadOid: stale, rawMarkdown: article('', 'Mine.\n') })
    expect(changed.status).toBe(409)
    expect(changed.body).toMatchObject({
      error: 'head_mismatch',
      latest: { headOid: moved, rawMarkdown: article('', 'Human edit.\n') }
    })
    // Saving the (unchanged) stale content against the stale head must also conflict, not report success.
    const unchanged = await put(f, { expectedHeadOid: stale, rawMarkdown: original })
    expect(unchanged).toMatchObject({ status: 409, body: { error: 'head_mismatch', latest: { headOid: moved } } })
    const unknown = await put(f, { expectedHeadOid: 'f'.repeat(40), rawMarkdown: original })
    expect(unknown).toMatchObject({ status: 409, body: { error: 'head_mismatch' } })
    expect(f.head()).toBe(moved)
  })

  test('an unchanged save against the live head is a no-op success', async () => {
    const f = await createDraftFixture()
    const head = f.head()
    const res = await put(f, { expectedHeadOid: head, rawMarkdown: f.file() })
    expect(res).toMatchObject({ status: 200, body: { ok: true, unchanged: true, commitOid: head } })
    expect(f.head()).toBe(head)
  })

  test.each(['reserving', 'completed', 'abandoned'])('409 lifecycle_not_editable for %s', async (state) => {
    const f = await createDraftFixture()
    f.setState(state)
    const res = await put(f, { expectedHeadOid: f.head(), rawMarkdown: article('') })
    expect(res).toMatchObject({ status: 409, body: { error: 'lifecycle_not_editable', lifecycleState: state } })
  })

  test('frozen drafts stay editable', async () => {
    const f = await createDraftFixture()
    f.setState('frozen')
    expect((await put(f, { expectedHeadOid: f.head(), rawMarkdown: article('') })).status).toBe(200)
  })

  test('409 pr_not_open when the PR was closed or merged before the commit', async () => {
    const closed = await createDraftFixture()
    closed.h.gh.pr(closed.prNumber).state = 'closed'
    const res = await put(closed, { expectedHeadOid: closed.head(), rawMarkdown: article('') })
    expect(res).toMatchObject({ status: 409, body: { error: 'pr_not_open', prState: 'closed', merged: false } })
    const merged = await createDraftFixture()
    merged.h.gh.mergePr(merged.prNumber)
    const mergedRes = await put(merged, { expectedHeadOid: merged.head(), rawMarkdown: article('') })
    expect(mergedRes).toMatchObject({ status: 409, body: { error: 'pr_not_open', merged: true } })
    expect((await merged.json('GET', content(merged))).body.writable).toBe(false)
  })

  test('409 pr_closed_after_commit reports the landed commitOid', async () => {
    const f = await createDraftFixture()
    f.h.gh.hooks.afterCommit = () => {
      f.h.gh.pr(f.prNumber).state = 'closed'
    }
    const res = await put(f, { expectedHeadOid: f.head(), rawMarkdown: article('') })
    expect(res.status).toBe(409)
    expect(res.body).toMatchObject({ ok: false, error: 'pr_closed_after_commit', commitOid: f.head() })
    expect(f.file()).toBe(article(''))
  })
})
