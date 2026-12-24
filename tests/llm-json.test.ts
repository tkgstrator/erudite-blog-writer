import { describe, expect, test } from 'bun:test'
import { LlmSchemaValidationError } from '@/errors'
import { extractJson } from '@/llm/generator'

const fence = '```'
const code = `${fence}ts\nconst x = 1\n${fence}`
const value = { sectionHeading: '### 追加', sectionMarkdown: `本文です。\n\n${code}\n\n続きです。` }

describe('extractJson', () => {
  test('parses raw JSON whose string values contain fenced code blocks', () => {
    expect(extractJson(JSON.stringify(value))).toEqual(value)
    expect(extractJson(`\n  ${JSON.stringify(value, null, 2)}\n`)).toEqual(value)
  })

  test('strips only the outer ```json fence and keeps inner fences', () => {
    expect(extractJson(`${fence}json\n${JSON.stringify(value)}\n${fence}`)).toEqual(value)
    expect(extractJson(`${fence}json\r\n${JSON.stringify(value, null, 2)}\r\n${fence}`)).toEqual(value)
    expect(extractJson(`${fence}\n${JSON.stringify(value)}\n${fence}`)).toEqual(value)
  })

  test('falls back to the outermost braces for prose-wrapped output', () => {
    expect(extractJson(`Here you go:\n${fence}json\n${JSON.stringify(value)}\n${fence}\nDone.`)).toEqual(value)
    expect(extractJson(`Sure! ${JSON.stringify(value)} Hope that helps.`)).toEqual(value)
  })

  test('rejects text without a JSON object', () => {
    expect(() => extractJson('sorry, no json')).toThrow(LlmSchemaValidationError)
    expect(() => extractJson('{"broken":')).toThrow(LlmSchemaValidationError)
  })
})
