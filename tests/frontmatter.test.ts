import { describe, expect, test } from 'bun:test'
import {
  frontmatterHasChanges,
  MAX_FRONTMATTER_BYTES,
  parseFrontmatter,
  serializeFrontmatter,
  validateEditedArticle
} from '@/article/frontmatter'
import { MalformedDraftError } from '@/errors'

const valid = [
  '---',
  'title: Hello',
  'date: 2026-12-20',
  'description: A description',
  'tags:',
  '  - a',
  'authors:',
  '  - me',
  '---',
  '',
  'Body text',
  ''
].join('\n')

const expectMalformed = (raw: string, opts?: { requireNoDraft?: boolean }): void => {
  expect(() => parseFrontmatter(raw, opts)).toThrow(MalformedDraftError)
}

const withYaml = (yaml: string, body = '\nBody\n'): string => `---\n${yaml}\n---\n${body}`
const base = 'title: T\ndate: 2026-12-20\ndescription: D'

describe('parseFrontmatter', () => {
  test('parses valid frontmatter and preserves the raw block and body byte-for-byte', () => {
    const parsed = parseFrontmatter(valid)
    expect(parsed.data.title).toBe('Hello')
    expect(parsed.data.date).toBe('2026-12-20')
    expect(parsed.data.tags).toEqual(['a'])
    expect(parsed.rawFrontmatterBlock).toBe(valid.slice(0, valid.indexOf('Body text') - 1))
    expect(parsed.rawFrontmatterBlock + parsed.body).toBe(valid)
    expect(parsed.rawFrontmatterBlock.endsWith('---\n')).toBe(true)
  })

  test('supports CRLF documents and round-trips them exactly', () => {
    const crlf = valid.replace(/\n/g, '\r\n')
    const parsed = parseFrontmatter(crlf)
    expect(parsed.data.title).toBe('Hello')
    expect(parsed.rawFrontmatterBlock + parsed.body).toBe(crlf)
  })

  test('keeps user-added fields (order, image) via passthrough', () => {
    const parsed = parseFrontmatter(withYaml(`${base}\norder: 3\nimage: /img/a.png`))
    expect(parsed.data.order).toBe(3)
    expect(parsed.data.image).toBe('/img/a.png')
  })

  test('tolerates draft on existing drafts but rejects it with requireNoDraft', () => {
    const raw = withYaml(`${base}\ndraft: true`)
    expect(parseFrontmatter(raw).data.draft).toBe(true)
    expectMalformed(raw, { requireNoDraft: true })
    expectMalformed(withYaml(`${base}\ndraft: false`), { requireNoDraft: true })
  })

  test('handles a closing delimiter at EOF without a trailing newline', () => {
    const parsed = parseFrontmatter(`---\n${base}\n---`)
    expect(parsed.rawFrontmatterBlock).toBe(`---\n${base}\n---`)
    expect(parsed.body).toBe('')
  })

  test.each([
    ['---js', '---js\nmodule.exports = {}\n---\nbody'],
    ['---javascript', '---javascript\n{}\n---\nbody'],
    ['---coffee', '---coffee\na: 1\n---\nbody'],
    ['---toml', '---toml\na = 1\n---\nbody'],
    ['---json', '---json\n{"a":1}\n---\nbody'],
    ['no frontmatter', 'Just text\n'],
    ['leading blank line', '\n---\ntitle: T\n---\n'],
    ['leading space', ' ---\ntitle: T\n---\n'],
    ['BOM prefix', `\ufeff---\n${base}\n---\n`],
    ['four dashes', '----\ntitle: T\n----\n'],
    ['empty string', '']
  ])('rejects bad opening delimiter: %s', (_label, raw) => {
    expectMalformed(raw)
  })

  test('rejects a missing closing delimiter', () => {
    expectMalformed(`---\n${base}\nBody never closed`)
  })

  test('rejects duplicate keys', () => {
    expectMalformed(withYaml(`${base}\ntitle: Again`))
  })

  test('rejects YAML alias bombs (maxAliasCount)', () => {
    const anchors = ['a: &a [x, x, x, x]']
    const refs = Array.from({ length: 30 }, (_v, i) => `k${i}: *a`)
    expectMalformed(withYaml([base, ...anchors, ...refs].join('\n')))
  })

  test('rejects custom tags and unresolved tags', () => {
    expectMalformed(withYaml(`${base}\nx: !!js/function "function(){}"`))
    expectMalformed(withYaml(`${base}\nx: !custom foo`))
  })

  test('rejects non-mapping documents', () => {
    expectMalformed(withYaml('- a\n- b'))
    expectMalformed(withYaml('just a scalar'))
    expectMalformed('---\n---\nbody')
  })

  test('rejects malformed YAML', () => {
    expectMalformed(withYaml('title: [unclosed\ndate: 2026-12-20'))
  })

  test.each([
    ['missing title', 'date: 2026-12-20\ndescription: D'],
    ['empty title', 'title: "  "\ndate: 2026-12-20\ndescription: D'],
    ['missing description', 'title: T\ndate: 2026-12-20'],
    ['missing date', 'title: T\ndescription: D'],
    ['non-ISO date', 'title: T\ndate: 12/20/2026\ndescription: D'],
    ['impossible date Feb 30', 'title: T\ndate: "2026-02-30"\ndescription: D'],
    ['impossible month 13', 'title: T\ndate: "2026-13-01"\ndescription: D'],
    ['non-leap Feb 29', 'title: T\ndate: "2026-02-29"\ndescription: D'],
    ['tags not array', `${base}\ntags: single`],
    ['empty tag', `${base}\ntags: [""]`],
    ['order not number', `${base}\norder: first`],
    ['draft not boolean', `${base}\ndraft: maybe`]
  ])('rejects schema violation: %s', (_label, yaml) => {
    expectMalformed(withYaml(yaml))
  })

  test('accepts a real leap day and unquoted dates are kept as strings (core schema)', () => {
    expect(parseFrontmatter(withYaml('title: T\ndate: 2028-02-29\ndescription: D')).data.date).toBe('2028-02-29')
  })

  test('rejects frontmatter larger than 16 KiB', () => {
    const big = `${base}\nnote: ${'x'.repeat(MAX_FRONTMATTER_BYTES)}`
    expectMalformed(withYaml(big))
  })

  test('counts bytes, not characters, for the limit', () => {
    const multibyte = `${base}\nnote: ${'あ'.repeat(6000)}`
    expectMalformed(withYaml(multibyte))
  })

  test('treats a later --- in the body as plain content', () => {
    const parsed = parseFrontmatter(`---\n${base}\n---\nintro\n\n---\n\nhr above\n`)
    expect(parsed.body).toBe('intro\n\n---\n\nhr above\n')
  })
})

describe('serializeFrontmatter', () => {
  const meta = {
    title: 'タイトル: test',
    date: '2026-12-20',
    description: 'Desc',
    tags: ['a', 'b'],
    authors: ['me']
  }

  test('emits deterministic key order wrapped in --- delimiters', () => {
    const out = serializeFrontmatter(meta)
    expect(out.startsWith('---\n')).toBe(true)
    expect(out.endsWith('\n---\n')).toBe(true)
    const keys = out
      .split('\n')
      .filter((line) => /^[a-z]+:/.test(line))
      .map((line) => line.split(':')[0])
    expect(keys).toEqual(['title', 'date', 'description', 'tags', 'authors'])
    expect(serializeFrontmatter(meta)).toBe(out)
  })

  test('always omits draft, even when supplied', () => {
    const out = serializeFrontmatter({ ...meta, draft: true })
    expect(out).not.toContain('draft')
  })

  test('preserves extra user fields after the standard keys', () => {
    const out = serializeFrontmatter({ ...meta, order: 2, image: '/a.png' })
    expect(out).toContain('order: 2')
    expect(out).toContain('image: /a.png')
    expect(out.indexOf('authors')).toBeLessThan(out.indexOf('order'))
  })

  test('round-trips through parseFrontmatter, keeping dates as strings and special chars intact', () => {
    const tricky = { ...meta, title: 'Yes: "quoted" # not comment', description: 'true', tags: ['null', '123'] }
    const parsed = parseFrontmatter(`${serializeFrontmatter(tricky)}\nbody\n`, { requireNoDraft: true })
    expect(parsed.data.title).toBe(tricky.title)
    expect(parsed.data.description).toBe('true')
    expect(parsed.data.tags).toEqual(['null', '123'])
    expect(parsed.data.date).toBe('2026-12-20')
  })

  test('does not alias duplicated arrays', () => {
    const shared = ['x']
    const out = serializeFrontmatter({ ...meta, tags: shared, authors: shared })
    expect(out).not.toContain('&')
    expect(out).not.toContain('*')
  })
})

describe('serializeFrontmatter preserveDraft', () => {
  const meta = { title: 'T', date: '2026-12-20', description: 'D', tags: ['a'], authors: ['me'] }

  test('keeps draft true / false and leaves absent draft absent', () => {
    expect(serializeFrontmatter({ ...meta, draft: true }, {}, { preserveDraft: true })).toContain('draft: true')
    expect(serializeFrontmatter({ ...meta, draft: false }, {}, { preserveDraft: true })).toContain('draft: false')
    expect(serializeFrontmatter(meta, {}, { preserveDraft: true })).not.toContain('draft')
    expect(serializeFrontmatter({ ...meta, draft: undefined }, {}, { preserveDraft: true })).not.toContain('draft')
  })

  test('default mode still drops draft, including from extraFields', () => {
    expect(serializeFrontmatter(meta, { draft: true })).not.toContain('draft')
  })

  test('extraFields carry unknown metadata and win on conflict', () => {
    const out = serializeFrontmatter(meta, { order: 3, image: '/x.png', title: 'Override' }, { preserveDraft: true })
    expect(out).toContain('order: 3')
    expect(out).toContain('image: /x.png')
    expect(out).toContain('title: Override')
  })
})

describe('frontmatterHasChanges / rawFrontmatterBlock', () => {
  const raw = '---\n# keep me\ntitle:   T\ndate: "2026-12-20"\ndescription: D\norder: 2\n---\nbody\n'

  test('exposes the verbatim block including comments', () => {
    const parsed = parseFrontmatter(raw)
    expect(parsed.rawFrontmatterBlock).toBe(
      '---\n# keep me\ntitle:   T\ndate: "2026-12-20"\ndescription: D\norder: 2\n---\n'
    )
  })

  test('detects unchanged vs changed frontmatter (key order insensitive)', () => {
    const parsed = parseFrontmatter(raw)
    expect(frontmatterHasChanges(parsed, { ...parsed.data })).toBe(false)
    expect(frontmatterHasChanges(parsed, { ...parsed.data, order: 3 })).toBe(true)
    expect(frontmatterHasChanges(parsed, { ...parsed.data, draft: false })).toBe(true)
  })
})

describe('validateEditedArticle', () => {
  const doc = (body: string, extra = ''): string =>
    `---\ntitle: T\ndate: 2026-12-20\ndescription: D\n${extra}---\n${body}`

  test('accepts a valid article', () => {
    const result = validateEditedArticle(doc('# Hi\n'), 10_000)
    expect(result.ok).toBe(true)
  })

  test('rejects oversize, bad frontmatter, unterminated fence, and unsafe markdown', () => {
    expect(validateEditedArticle(doc('x'.repeat(100)), 50)).toMatchObject({ ok: false, error: 'draft_too_large' })
    expect(validateEditedArticle('no frontmatter', 1000)).toMatchObject({ ok: false, error: 'invalid_frontmatter' })
    expect(validateEditedArticle(doc('a\n'), 1000).ok).toBe(true)
    expect(validateEditedArticle(doc('```ts\ncode\n'), 1000)).toMatchObject({ ok: false, error: 'unterminated_fence' })
    expect(validateEditedArticle(doc('<script>x</script>\n'), 1000)).toMatchObject({
      ok: false,
      error: 'unsafe_markdown'
    })
  })

  test('rejects unsafe strings inside frontmatter and oversized frontmatter', () => {
    const unsafe = '---\ntitle: "<script>x</script>"\ndate: 2026-12-20\ndescription: D\n---\nb\n'
    expect(validateEditedArticle(unsafe, 1000)).toMatchObject({ ok: false, error: 'unsafe_markdown' })
    const big = doc('b\n', `pad: ${'x'.repeat(MAX_FRONTMATTER_BYTES)}\n`)
    expect(validateEditedArticle(big, 100_000)).toMatchObject({ ok: false, error: 'invalid_frontmatter' })
  })
})
