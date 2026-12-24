import { describe, expect, test } from 'bun:test'
import {
  assembleInitialArticle,
  assertSafeBlogWriteTarget,
  buildBranchName,
  buildCandidatePostPath,
  buildCommitHeadline,
  buildInitialPrBody,
  buildInitialPrTitle,
  CANONICAL_POST_PATH_REGEX,
  computeOpHash12,
  type InitialDraftOutput,
  MANAGED_BRANCH_REGEX,
  parseStatusComment,
  renderStatusComment,
  slugifyRepoName,
  spliceAppendedSection,
  spliceSectionIntoArticle
} from '@/article/assembler'
import { parseFrontmatter } from '@/article/frontmatter'
import { InvariantViolationError, LlmSchemaValidationError, UnsafeMarkdownError } from '@/errors'

const fence = '```'
const sha = 'A1B2C3D4E5F60718293A4B5C6D7E8F9012345678'

const output: InitialDraftOutput = {
  title: 'Building a Webhook Service',
  description: 'How the webhook service was built and tested end to end.',
  tags: ['bun', 'hono'],
  introMarkdown: 'This post walks through building a small webhook service with Bun and Hono.',
  sectionHeading: '## Verifying signatures',
  sectionMarkdown: 'We verify the HMAC signature over the raw request bytes before parsing anything at all.',
  summaryMarkdown: 'Verify first, parse second, and keep the pipeline small and testable.'
}

describe('assembleInitialArticle', () => {
  const doc = assembleInitialArticle(output, { dateIso: '2026-12-20', defaultAuthors: ['tkgstrator'] })

  test('produces the exact documented layout without a draft key', () => {
    expect(doc.startsWith('---\ntitle: Building a Webhook Service\ndate: 2026-12-20\n')).toBe(true)
    expect(doc).not.toContain('draft')
    expect(doc).toContain('\n---\n\nThis post walks through')
    expect(doc).toContain('\n\n## Verifying signatures\n\nWe verify')
    expect(doc).toContain('\n\n## まとめ\n\nVerify first')
    expect(doc.endsWith('testable.\n')).toBe(true)
  })

  test('round-trips through the strict parser', () => {
    const parsed = parseFrontmatter(doc, { requireNoDraft: true })
    expect(parsed.data.tags).toEqual(['bun', 'hono'])
    expect(parsed.data.authors).toEqual(['tkgstrator'])
  })

  test('redacts secrets in every field', () => {
    const token = `ghp_${'A1b2C3d4E5'.repeat(4)}`
    const leaky = assembleInitialArticle(
      {
        ...output,
        title: `Title ${token} leaked`,
        introMarkdown: `${output.introMarkdown} ${token}`,
        sectionMarkdown: `${output.sectionMarkdown} password=hunter2hunter2`,
        summaryMarkdown: `${output.summaryMarkdown} AKIAIOSFODNN7EXAMPLE`
      },
      { dateIso: '2026-12-20', defaultAuthors: [] }
    )
    expect(leaky).not.toContain(token)
    expect(leaky).not.toContain('hunter2hunter2')
    expect(leaky).not.toContain('AKIAIOSFODNN7EXAMPLE')
    expect(leaky).toContain('[REDACTED_SECRET]')
  })

  test('strips accidental frontmatter, H1 and heading hashes from model output', () => {
    const messy = assembleInitialArticle(
      {
        ...output,
        introMarkdown: `---\ntitle: injected\n---\n# Duplicate H1\n\n${output.introMarkdown}`,
        sectionHeading: '  ### Messy   heading ##  '
      },
      { dateIso: '2026-12-20', defaultAuthors: [] }
    )
    expect(messy).toContain('\n## Messy heading\n')
    expect(messy).not.toContain('injected')
    expect(messy).not.toContain('Duplicate H1')
    expect(parseFrontmatter(messy).data.title).toBe('Building a Webhook Service')
  })

  test('rejects active HTML but allows it inside fenced code', () => {
    expect(() =>
      assembleInitialArticle(
        { ...output, sectionMarkdown: `${output.sectionMarkdown}\n\n<script>alert(1)</script>` },
        { dateIso: '2026-12-20', defaultAuthors: [] }
      )
    ).toThrow(UnsafeMarkdownError)
    const safe = assembleInitialArticle(
      { ...output, sectionMarkdown: `${output.sectionMarkdown}\n\n${fence}html\n<script>x</script>\n${fence}` },
      { dateIso: '2026-12-20', defaultAuthors: [] }
    )
    expect(safe).toContain('<script>x</script>')
  })

  test('rejects an unterminated code fence that would swallow the summary', () => {
    expect(() =>
      assembleInitialArticle(
        { ...output, sectionMarkdown: `${output.sectionMarkdown}\n\n${fence}ts\nconst a = 1` },
        { dateIso: '2026-12-20', defaultAuthors: [] }
      )
    ).toThrow(LlmSchemaValidationError)
  })

  test('rejects an invalid date through frontmatter validation', () => {
    expect(() => assembleInitialArticle(output, { dateIso: '2026-02-30', defaultAuthors: [] })).toThrow()
  })
})

describe('spliceAppendedSection', () => {
  const frontmatter = '---\ntitle: T\ndate: 2026-12-20\ndescription: D\norder: 4\nimage: /x.png\n---\n'
  const addition = { sectionHeading: 'New section', sectionMarkdown: 'Brand new content '.repeat(6).trim() }
  const newBlock = `## New section\n\n${addition.sectionMarkdown}\n`

  const splice = (raw: string): string => spliceAppendedSection(parseFrontmatter(raw), addition)

  test('inserts before a trailing まとめ and preserves everything else byte-for-byte', () => {
    const body = '\nIntro\n\n## One\n\nHuman edited  text  \n\n## まとめ\n\nEnd.\n'
    const out = splice(`${frontmatter}${body}`)
    const [before, after] = body.split('## まとめ')
    expect(out).toBe(`${frontmatter}${before}${newBlock}\n## まとめ${after}`)
    expect(out.startsWith(frontmatter)).toBe(true)
  })

  test.each(['## Summary', '## おわりに', '## summary'])('recognizes %s as the closing heading', (heading) => {
    const out = splice(`${frontmatter}\nIntro\n\n${heading}\n\nEnd\n`)
    expect(out.indexOf('## New section')).toBeLessThan(out.indexOf(heading))
  })

  test('ignores まとめ inside fenced code and appends at EOF instead', () => {
    const body = `\nIntro\n\n${fence}md\n## まとめ\n${fence}\n\nTail\n`
    const out = splice(`${frontmatter}${body}`)
    expect(out).toBe(`${frontmatter}${body}\n${newBlock}`)
  })

  test('inserts before the trailing まとめ in a CRLF article with fenced code', () => {
    const body = `\r\nIntro\r\n\r\n${fence}md\r\n## まとめ\r\n${fence}\r\n\r\n## まとめ\r\n\r\nEnd\r\n`
    const out = splice(`${frontmatter}${body}`)
    expect(out.indexOf('## New section')).toBeGreaterThan(out.indexOf(`${fence}\r\n\r\n`))
    expect(out.indexOf('## New section')).toBeLessThan(out.lastIndexOf('## まとめ'))
    expect(out.endsWith('## まとめ\r\n\r\nEnd\r\n')).toBe(true)
  })

  test('uses the real heading after an earlier fenced decoy', () => {
    const body = `\n${fence}\n## まとめ\n${fence}\n\n## まとめ\n\nEnd\n`
    const out = splice(`${frontmatter}${body}`)
    expect(out.indexOf('## New section')).toBeGreaterThan(out.indexOf(`${fence}\n\n`))
    expect(out.indexOf('## New section')).toBeLessThan(out.lastIndexOf('## まとめ'))
    expect(out.endsWith('## まとめ\n\nEnd\n')).toBe(true)
  })

  test('appends at EOF when there is no closing heading, normalizing separators', () => {
    expect(splice(`${frontmatter}\nBody\n`)).toBe(`${frontmatter}\nBody\n\n${newBlock}`)
    expect(splice(`${frontmatter}\nBody`)).toBe(`${frontmatter}\nBody\n\n${newBlock}`)
    expect(splice(`${frontmatter}\nBody\n\n`)).toBe(`${frontmatter}\nBody\n\n${newBlock}`)
  })

  test('handles an empty body', () => {
    expect(splice(frontmatter)).toBe(`${frontmatter}\n${newBlock}`)
  })

  test('keeps CRLF frontmatter bytes untouched', () => {
    const crlf = frontmatter.replace(/\n/g, '\r\n')
    const out = splice(`${crlf}\r\nBody\r\n`)
    expect(out.startsWith(crlf)).toBe(true)
    expect(out).toContain('Body\r\n')
  })

  test('is deterministic and keeps user fields and draft state untouched', () => {
    const raw = `${frontmatter.replace('---\n', '---\ndraft: true\n').replace('order: 4\n', 'order: 4\n')}\nBody\n`
    expect(splice(raw)).toBe(splice(raw))
    expect(splice(raw).startsWith(parseFrontmatter(raw).rawFrontmatterBlock)).toBe(true)
  })

  test('redacts secrets and rejects unsafe HTML in the new section', () => {
    const token = `ghp_${'A1b2C3d4E5'.repeat(4)}`
    const out = spliceAppendedSection(parseFrontmatter(`${frontmatter}\nBody\n`), {
      sectionHeading: `Leak ${token}`,
      sectionMarkdown: `${addition.sectionMarkdown} ${token}`
    })
    expect(out).not.toContain(token)
    expect(() =>
      spliceAppendedSection(parseFrontmatter(`${frontmatter}\nBody\n`), {
        ...addition,
        sectionMarkdown: `${addition.sectionMarkdown}\n<iframe src="x"></iframe>`
      })
    ).toThrow(UnsafeMarkdownError)
  })

  test('drops a duplicated heading line at the top of the section and rejects empty headings', () => {
    const out = spliceAppendedSection(parseFrontmatter(`${frontmatter}\nBody\n`), {
      sectionHeading: 'Dup',
      sectionMarkdown: `## Dup\n\n${addition.sectionMarkdown}`
    })
    expect(out.match(/## Dup/g)?.length).toBe(1)
    expect(() =>
      spliceAppendedSection(parseFrontmatter(`${frontmatter}\nBody\n`), { ...addition, sectionHeading: '###  ' })
    ).toThrow(LlmSchemaValidationError)
  })

  test('alias spliceSectionIntoArticle behaves identically', () => {
    const parsed = parseFrontmatter(`${frontmatter}\nBody\n`)
    expect(spliceSectionIntoArticle(parsed, addition)).toBe(spliceAppendedSection(parsed, addition))
  })
})

describe('naming and commit headlines', () => {
  test('computeOpHash12 is deterministic, 12 hex, repo-qualified and case-insensitive on sha', () => {
    const hash = computeOpHash12(123, 42, sha)
    expect(hash).toMatch(/^[0-9a-f]{12}$/)
    expect(computeOpHash12(123, 42, sha.toLowerCase())).toBe(hash)
    expect(computeOpHash12(124, 42, sha)).not.toBe(hash)
    expect(computeOpHash12(123, 43, sha)).not.toBe(hash)
  })

  test('slugifyRepoName normalizes, caps and falls back', () => {
    expect(slugifyRepoName('My_Repo.Name!!', 36)).toBe('my-repo-name')
    expect(slugifyRepoName('---', 36)).toBe('repo')
    expect(slugifyRepoName('日本語', 36)).toBe('repo')
    expect(slugifyRepoName('a'.repeat(60), 36)).toHaveLength(36)
    expect(slugifyRepoName(`${'a'.repeat(35)}-b`, 36)).toBe('a'.repeat(35))
  })

  test('buildBranchName matches the managed regex and changes with salt', () => {
    const branch = buildBranchName('My Repo', '20261220', 1, 2, sha)
    expect(branch).toMatch(MANAGED_BRANCH_REGEX)
    expect(branch.startsWith('blogwriter/my-repo-20261220-')).toBe(true)
    expect(buildBranchName('My Repo', '20261220', 1, 2, sha, 1)).not.toBe(branch)
    expect(() => buildBranchName('x', '2026-12-20', 1, 2, sha)).toThrow(InvariantViolationError)
  })

  test('buildCandidatePostPath probes slug, -2..-99, then hex fallback', () => {
    expect(buildCandidatePostPath('My Repo', '2026', '12', 0, 'abcdef')).toBe('blog/2026/12/my-repo.md')
    expect(buildCandidatePostPath('My Repo', '2026', '12', 1, 'abcdef')).toBe('blog/2026/12/my-repo-2.md')
    expect(buildCandidatePostPath('My Repo', '2026', '12', 98, 'abcdef')).toBe('blog/2026/12/my-repo-99.md')
    expect(buildCandidatePostPath('My Repo', '2026', '12', 99, 'abcdef')).toBe('blog/2026/12/my-repo-abcdef.md')
    for (const index of [0, 1, 50, 99]) {
      expect(buildCandidatePostPath('日本', '2026', '12', index, 'abcdef')).toMatch(CANONICAL_POST_PATH_REGEX)
    }
    expect(() => buildCandidatePostPath('x', '26', '12', 0, 'abcdef')).toThrow(InvariantViolationError)
    expect(() => buildCandidatePostPath('x', '2026', '12', -1, 'abcdef')).toThrow(InvariantViolationError)
    expect(() => buildCandidatePostPath('x', '2026', '12', 0, 'zzz')).toThrow(InvariantViolationError)
  })

  test('buildCommitHeadline is printable ASCII, <= 128 chars, and carries the op hash', () => {
    const op = computeOpHash12(1, 42, sha)
    const create = buildCommitHeadline('create', 'blogwriter', 42, op)
    expect(create).toBe(`docs(blog): create blogwriter (#42) [${op}]`)
    expect(buildCommitHeadline('update', 'blogwriter', 42, op)).toContain('update')
    const long = buildCommitHeadline('create', 'x'.repeat(200), 999_999, op)
    expect(long.length).toBeLessThanOrEqual(128)
    const unicode = buildCommitHeadline('update', '日本語リポジトリ', 7, op)
    expect(unicode).toMatch(/^[\x20-\x7e]+$/)
    expect(unicode).toContain('repo')
  })

  test('buildCommitHeadline rejects invalid inputs', () => {
    expect(() => buildCommitHeadline('create', 'r', -1, 'abcdefabcdef')).toThrow(InvariantViolationError)
    expect(() => buildCommitHeadline('create', 'r', 1.5, 'abcdefabcdef')).toThrow(InvariantViolationError)
    expect(() => buildCommitHeadline('create', 'r', 1, 'ABCDEF')).toThrow(InvariantViolationError)
    expect(() => buildCommitHeadline('create', 'r', 1, 'abcdefabcde\n')).toThrow(InvariantViolationError)
  })
})

describe('assertSafeBlogWriteTarget', () => {
  const branch = 'blogwriter/repo-20261220-abc123'
  const path = 'blog/2026/12/repo.md'

  test('allows a managed branch with a canonical path', () => {
    expect(() => assertSafeBlogWriteTarget(branch, 'master', path)).not.toThrow()
  })

  test.each([
    ['master', path],
    ['MASTER', path],
    ['main', path],
    ['blogwriter/Repo-20261220-abc123', path],
    ['feature/x', path],
    [branch, '/blog/2026/12/repo.md'],
    [branch, 'blog/2026/12/../../etc.md'],
    [branch, 'blog/2026/12/Repo.md'],
    [branch, 'blog/2026/12/repo.txt'],
    [branch, 'README.md'],
    [branch, 'blog/2026/12/sub/repo.md']
  ])('rejects branch=%s path=%s', (b, p) => {
    expect(() => assertSafeBlogWriteTarget(b, b === 'main' ? 'main' : 'master', p)).toThrow(InvariantViolationError)
  })
})

describe('PR title, body and status comment', () => {
  test('buildInitialPrTitle is capped at 120 characters and redacts secrets', () => {
    expect(buildInitialPrTitle('o/r', 'My Article')).toBe('docs(blog): draft for o/r — My Article')
    const long = buildInitialPrTitle('owner/repo', 'あ'.repeat(300))
    expect(Array.from(long)).toHaveLength(120)
    expect(long.endsWith('…')).toBe(true)
    expect(buildInitialPrTitle('o/r', `T ghp_${'A1b2C3d4E5'.repeat(4)}`)).toContain('[REDACTED_SECRET]')
  })

  test('buildInitialPrBody mentions the file, PR, and publish warning', () => {
    const body = buildInitialPrBody({
      sourceRepoFullName: 'owner/repo',
      filePath: 'blog/2026/12/repo.md',
      prUrl: 'https://github.com/owner/repo/pull/7',
      prNumber: 7
    })
    expect(body).toContain('blog/2026/12/repo.md')
    expect(body).toContain('#7')
    expect(body).toContain('publishes the article immediately')
  })

  const meta = {
    v: 1 as const,
    sourceRepoId: 123456,
    sourceRepoFullName: 'owner/repo',
    branchName: 'blogwriter/repo-20261220-abc123',
    filePath: 'blog/2026/12/repo.md',
    mergedPrs: [{ number: 42, sha: 'a1b2c3d4e5f6', title: 'Fix <b>bug</b> [x](y)' }]
  }

  test('renderStatusComment / parseStatusComment round-trip with a checklist', () => {
    const rendered = renderStatusComment(meta)
    expect(rendered).toContain('- [x] owner/repo#42')
    expect(rendered).toContain('(a1b2c3d)')
    expect(rendered).not.toContain('<b>')
    const parsed = parseStatusComment(rendered)
    expect(parsed).not.toBeNull()
    expect(parsed?.sourceRepoId).toBe(123456)
    expect(parsed?.mergedPrs).toEqual([{ number: 42, sha: 'a1b2c3d4e5f6' }])
  })

  test('parseStatusComment returns null for absent, malformed, or invalid markers', () => {
    expect(parseStatusComment('no marker')).toBeNull()
    expect(parseStatusComment('<!-- blogwriter:status {not json} -->')).toBeNull()
    expect(parseStatusComment('<!-- blogwriter:status {"v":1} -->')).toBeNull()
    const bad = renderStatusComment(meta).replace('blogwriter/repo-20261220-abc123', 'master')
    expect(parseStatusComment(bad)).toBeNull()
  })
})
