import { describe, expect, test } from 'bun:test'
import {
  computeFenceMask,
  escapeMarkdownInline,
  extractH2Headings,
  findClosingSummaryHeadingLine,
  hasUnterminatedFence,
  validateMarkdownSafety
} from '@/article/markdown'
import { UnsafeMarkdownError } from '@/errors'

const fence = '```'

describe('validateMarkdownSafety', () => {
  test('accepts ordinary Markdown', () => {
    expect(() =>
      validateMarkdownSafety('# T\n\nSome **bold** text and [a link](https://example.com).\n\n- item\n')
    ).not.toThrow()
  })

  test.each([
    '<script>alert(1)</script>',
    '<SCRIPT src="x"></SCRIPT>',
    '<  script>x',
    '</script>',
    '<iframe src="https://evil"></iframe>',
    '<object data="x"></object>',
    '<embed src="x">',
    '<applet code="x"></applet>',
    '<form action="/x"><input></form>',
    '<meta http-equiv="refresh" content="0;url=x">',
    '<base href="https://evil/">',
    '[click](javascript:alert(1))',
    '[click](JavaScript:alert(1))',
    '[click](vbscript:msgbox)',
    '[x](data:text/html;base64,PHNjcmlwdD4=)',
    '<img src=x onerror=alert(1)>',
    '<a href="#" onclick="x()">a</a>',
    '<div\nonmouseover="x">hi</div>',
    '<svg/onload=alert(1)>',
    '[x](java\u200bscript:alert(1))',
    '<scr\u200bipt>alert(1)</scr\u200bipt>',
    '\\\\<script>alert(1)</script>'
  ])('rejects %j outside code', (markdown) => {
    expect(() => validateMarkdownSafety(`Intro\n\n${markdown}\n\nOutro`)).toThrow(UnsafeMarkdownError)
  })

  test('allows the same payloads inside fenced code blocks', () => {
    const md = [
      'Example:',
      '',
      `${fence}html`,
      '<script>alert(1)</script>',
      '<img src=x onerror=alert(1)>',
      '[x](javascript:alert(1))',
      fence,
      '',
      '~~~',
      '<iframe src="x"></iframe>',
      '~~~',
      ''
    ].join('\n')
    expect(() => validateMarkdownSafety(md)).not.toThrow()
  })

  test('allows payloads inside inline code spans', () => {
    expect(() => validateMarkdownSafety('Never use `<script>` or `javascript:` links, or ``<iframe>``.')).not.toThrow()
  })

  test('rejects a payload that follows a closed fence', () => {
    const md = `${fence}\nsafe\n${fence}\n\n<script>x</script>\n`
    expect(() => validateMarkdownSafety(md)).toThrow(UnsafeMarkdownError)
  })

  test('a longer opening fence is not closed by a shorter fence line', () => {
    const md = `\`\`\`\`\n${fence}\n<script>x</script>\n${fence}\n\`\`\`\`\n`
    expect(() => validateMarkdownSafety(md)).not.toThrow()
  })

  test('an unterminated fence swallows the rest of the document (CommonMark)', () => {
    expect(() => validateMarkdownSafety(`${fence}\n<script>x</script>\n`)).not.toThrow()
    expect(hasUnterminatedFence(`${fence}\ncode`)).toBe(true)
    expect(hasUnterminatedFence(`${fence}\ncode\n${fence}\n`)).toBe(false)
  })

  test('does not flag benign angle brackets, autolinks, or words containing "on"', () => {
    expect(() =>
      validateMarkdownSafety('a < b > c, <https://example.com>, "condition=1", button=on, 1 <on> 2')
    ).not.toThrow()
    expect(() => validateMarkdownSafety('Use the baseline format and scripting languages.')).not.toThrow()
  })
})

describe('fence-aware heading helpers', () => {
  test('computeFenceMask marks fence lines and contents', () => {
    expect(computeFenceMask(['a', fence, 'b', fence, 'c'])).toEqual([false, true, true, true, false])
    expect(computeFenceMask(['~~~', '```', '~~~', 'x'])).toEqual([true, true, true, false])
  })

  test('extractH2Headings ignores fenced code and non-H2 headings', () => {
    const body = ['# H1', '## One', fence, '## Not real', fence, '### H3', '## Two ##', '##NoSpace', ''].join('\n')
    expect(extractH2Headings(body)).toEqual(['One', 'Two'])
  })

  test('findClosingSummaryHeadingLine finds まとめ / Summary / おわりに', () => {
    expect(findClosingSummaryHeadingLine(['intro', '## まとめ', 'x'])).toBe(1)
    expect(findClosingSummaryHeadingLine(['## summary'])).toBe(0)
    expect(findClosingSummaryHeadingLine(['a', '## おわりに  '])).toBe(1)
    expect(findClosingSummaryHeadingLine(['## まとめ\r'])).toBe(0)
  })

  test('findClosingSummaryHeadingLine ignores headings inside code fences and returns the last match', () => {
    const lines = ['## まとめ', 'x', fence, '## まとめ', fence, 'y', '## Summary', 'z']
    expect(findClosingSummaryHeadingLine(lines)).toBe(6)
    expect(findClosingSummaryHeadingLine(['a', fence, '## まとめ', fence])).toBe(-1)
  })

  test('findClosingSummaryHeadingLine returns -1 when absent or not exactly H2', () => {
    expect(findClosingSummaryHeadingLine(['## Other', '### まとめ', '# まとめ', '## まとめについて'])).toBe(-1)
    expect(findClosingSummaryHeadingLine([])).toBe(-1)
  })
})

describe('CRLF fences and linear scanning', () => {
  test('detects the closing fence and the trailing summary in CRLF documents', () => {
    const lines = `## One\r\n${fence}ts\r\n## まとめ\r\n${fence}\r\n\r\n## まとめ\r\nEnd\r\n`.split('\n')
    expect(computeFenceMask(lines)).toEqual([false, true, true, true, false, false, false, false])
    expect(hasUnterminatedFence(lines.join('\n'))).toBe(false)
    expect(findClosingSummaryHeadingLine(lines)).toBe(5)
    expect(extractH2Headings(lines.join('\n'))).toEqual(['One', 'まとめ'])
  })

  test('still reports an unterminated CRLF fence', () => {
    expect(hasUnterminatedFence(`${fence}ts\r\nconst a = 1\r\n`)).toBe(true)
  })

  test('scans a very large document in linear time', () => {
    const lines = Array.from({ length: 200_000 }, (_v, i) => (i % 4 === 0 ? fence : 'text'))
    expect(computeFenceMask(lines)).toHaveLength(200_000)
  })
})

describe('escapeMarkdownInline', () => {
  test('neutralizes links, html, emphasis, mentions and newlines', () => {
    const escaped = escapeMarkdownInline('Fix [x](http://e) <b>*bold*</b> @octocat `code`\n# heading | cell')
    expect(escaped).not.toContain('\n')
    expect(escaped).toContain('\\[x\\]\\(http://e\\)')
    expect(escaped).toContain('\\<b\\>')
    expect(escaped).toContain('\\@octocat')
    expect(escaped).toContain('\\`code\\`')
    expect(escaped).toContain('\\|')
  })

  test('collapses whitespace and leaves plain text readable', () => {
    expect(escapeMarkdownInline('  hello   world  ')).toBe('hello world')
    expect(escapeMarkdownInline('')).toBe('')
  })

  test('escaped output passes the safety validator', () => {
    expect(() =>
      validateMarkdownSafety(escapeMarkdownInline('<script>alert(1)</script> <img onerror=x>'))
    ).not.toThrow()
  })
})
