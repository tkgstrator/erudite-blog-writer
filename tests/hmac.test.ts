import { describe, expect, test } from 'bun:test'
import { computeGitHubSignature, PayloadTooLargeError, readBodyWithLimit, verifyGitHubSignature } from '@/security/hmac'

const secret = "It's a Secret to Everybody"
const payload = new TextEncoder().encode('Hello, World!')
// Known vector from GitHub's webhook documentation.
const documentedSignature = 'sha256=757107ea0eb2509fc211221cce984b8a37570b6d7586c22c46f4379c8b043e17'

const streamOf = (chunks: readonly Uint8Array[]): ReadableStream<Uint8Array> =>
  new ReadableStream<Uint8Array>({
    start(controller) {
      for (const chunk of chunks) controller.enqueue(chunk)
      controller.close()
    }
  })

describe('verifyGitHubSignature', () => {
  test('accepts the documented GitHub test vector', () => {
    expect(verifyGitHubSignature(payload, documentedSignature, secret)).toBe(true)
  })

  test('accepts uppercase hex and surrounding whitespace', () => {
    const upper = `sha256=${documentedSignature.slice(7).toUpperCase()}`
    expect(verifyGitHubSignature(payload, ` ${upper} `, secret)).toBe(true)
  })

  test('rejects a tampered body, wrong secret, and missing header', () => {
    expect(verifyGitHubSignature(new TextEncoder().encode('Hello, World?'), documentedSignature, secret)).toBe(false)
    expect(verifyGitHubSignature(payload, documentedSignature, 'other')).toBe(false)
    expect(verifyGitHubSignature(payload, null, secret)).toBe(false)
  })

  test('rejects malformed headers without throwing', () => {
    const hex = documentedSignature.slice(7)
    const bad = [
      '',
      'sha256=',
      `sha1=${hex}`,
      `sha256=${hex.slice(1)}`,
      `sha256=${hex}0`,
      `sha256=${hex.slice(0, 63)}z`,
      hex
    ]
    for (const header of bad) {
      expect(verifyGitHubSignature(payload, header, secret)).toBe(false)
    }
  })

  test('fails closed on an empty secret even when the signature matches', () => {
    const header = computeGitHubSignature(payload, '')
    expect(verifyGitHubSignature(payload, header, '')).toBe(false)
  })

  test('verifies raw bytes, not re-serialized JSON', () => {
    const raw = new TextEncoder().encode('{ "a":1,   "b":2 }')
    const header = computeGitHubSignature(raw, secret)
    expect(verifyGitHubSignature(raw, header, secret)).toBe(true)
    const reserialized = new TextEncoder().encode(JSON.stringify(JSON.parse('{ "a":1,   "b":2 }')))
    expect(verifyGitHubSignature(reserialized, header, secret)).toBe(false)
  })

  test('handles non-UTF8 raw bytes', () => {
    const raw = Uint8Array.from([0xff, 0xfe, 0x00, 0x80])
    expect(verifyGitHubSignature(raw, computeGitHubSignature(raw, secret), secret)).toBe(true)
  })
})

describe('readBodyWithLimit', () => {
  test('returns the full body when within the limit', async () => {
    const request = new Request('http://localhost/webhook', { method: 'POST', body: 'hello world' })
    const bytes = await readBodyWithLimit(request, 1024)
    expect(new TextDecoder().decode(bytes)).toBe('hello world')
  })

  test('accepts a body of exactly maxBytes', async () => {
    const request = new Request('http://localhost/webhook', { method: 'POST', body: 'a'.repeat(10) })
    expect((await readBodyWithLimit(request, 10)).byteLength).toBe(10)
  })

  test('returns an empty array when there is no body', async () => {
    const request = new Request('http://localhost/webhook', { method: 'POST' })
    expect((await readBodyWithLimit(request, 10)).byteLength).toBe(0)
  })

  test('rejects an oversized declared Content-Length before reading', async () => {
    const pulled = { count: 0 }
    const body = new ReadableStream<Uint8Array>({
      pull(controller) {
        pulled.count += 1
        controller.enqueue(new Uint8Array(4))
      }
    })
    const request = new Request('http://localhost/webhook', {
      method: 'POST',
      headers: { 'content-length': '999999' },
      body,
      duplex: 'half'
    })
    await expect(readBodyWithLimit(request, 100)).rejects.toBeInstanceOf(PayloadTooLargeError)
    expect(pulled.count).toBeLessThanOrEqual(1)
  })

  test('rejects mid-stream when chunks exceed the limit (spoofed/absent Content-Length)', async () => {
    const body = streamOf([new Uint8Array(60), new Uint8Array(60), new Uint8Array(60)])
    const request = new Request('http://localhost/webhook', {
      method: 'POST',
      body,
      duplex: 'half'
    })
    await expect(readBodyWithLimit(request, 100)).rejects.toMatchObject({
      code: 'PAYLOAD_TOO_LARGE',
      status: 413,
      maxBytes: 100
    })
  })

  test('stops pulling an endless stream shortly after the cap', async () => {
    const pulled = { count: 0 }
    const body = new ReadableStream<Uint8Array>({
      pull(controller) {
        pulled.count += 1
        controller.enqueue(new Uint8Array(1024))
      }
    })
    const request = new Request('http://localhost/webhook', {
      method: 'POST',
      body,
      duplex: 'half'
    })
    await expect(readBodyWithLimit(request, 4096)).rejects.toBeInstanceOf(PayloadTooLargeError)
    expect(pulled.count).toBeLessThan(20)
  })
})
