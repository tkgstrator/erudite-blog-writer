import { createHmac, timingSafeEqual } from 'node:crypto'

/** Default webhook body cap (1 MiB). */
export const DEFAULT_WEBHOOK_MAX_BODY_BYTES = 1_048_576

const SIGNATURE_PATTERN = /^sha256=([0-9a-f]{64})$/i
const DIGITS_ONLY = /^\d+$/

/** Thrown (HTTP 413) when a request body exceeds the configured byte cap. */
export class PayloadTooLargeError extends Error {
  readonly code = 'PAYLOAD_TOO_LARGE'
  readonly status = 413
  readonly maxBytes: number

  constructor(maxBytes: number) {
    super(`Request body exceeds ${maxBytes} bytes`)
    this.name = 'PayloadTooLargeError'
    this.maxBytes = maxBytes
  }
}

const concatChunks = (chunks: readonly Uint8Array[], total: number): Uint8Array => {
  const out = new Uint8Array(total)
  chunks.reduce((offset, chunk) => {
    out.set(chunk, offset)
    return offset + chunk.byteLength
  }, 0)
  return out
}

/**
 * Reads the request body as raw bytes, enforcing `maxBytes` BEFORE the full
 * stream is buffered:
 *  1. a declared `Content-Length` larger than the cap is rejected immediately;
 *  2. the stream is consumed chunk by chunk and aborted (stream cancelled) the
 *     moment the cumulative size exceeds the cap, which also defends against
 *     chunked bodies and spoofed / absent `Content-Length` headers.
 */
export async function readBodyWithLimit(request: Request, maxBytes: number): Promise<Uint8Array> {
  const declared = request.headers.get('content-length')
  if (declared !== null && DIGITS_ONLY.test(declared.trim()) && Number(declared.trim()) > maxBytes) {
    throw new PayloadTooLargeError(maxBytes)
  }
  if (request.body === null) {
    return new Uint8Array(0)
  }
  const chunks: Uint8Array[] = []
  const state = { total: 0 }
  // Leaving the loop by throwing cancels the underlying stream.
  for await (const chunk of request.body) {
    state.total += chunk.byteLength
    if (state.total > maxBytes) {
      throw new PayloadTooLargeError(maxBytes)
    }
    chunks.push(chunk)
  }
  return concatChunks(chunks, state.total)
}

/** Alias kept for the module-map contract in the design spec. */
export const readBoundedRawBody = readBodyWithLimit

/**
 * Verifies `X-Hub-Signature-256` against the RAW request bytes using a
 * constant-time comparison of two fixed-length (32 byte) digests.
 * Fails closed on a missing/malformed header or an empty secret.
 */
export function verifyGitHubSignature(rawBody: Uint8Array, signatureHeader: string | null, secret: string): boolean {
  if (signatureHeader === null || secret.length === 0) {
    return false
  }
  const match = SIGNATURE_PATTERN.exec(signatureHeader.trim())
  if (match === null) {
    return false
  }
  const provided = Buffer.from(match[1], 'hex')
  const expected = createHmac('sha256', secret).update(rawBody).digest()
  return provided.length === expected.length && timingSafeEqual(provided, expected)
}

/** Computes the `sha256=<hex>` header value GitHub would send (useful for tests / replay tooling). */
export function computeGitHubSignature(rawBody: Uint8Array, secret: string): string {
  return `sha256=${createHmac('sha256', secret).update(rawBody).digest('hex')}`
}
