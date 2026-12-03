import type { IdempotencyCodec } from '../codec.js'

// A response as the plugin stores it, for a retry to receive.
export interface StoredResponse {
  status: number
  headers: Record<string, string | string[]>
  body: Uint8Array | null
  // The body was first sent as text: a replay hands it to the onSend hooks as text too.
  text?: boolean
}

const encoder = new TextEncoder()
const decoder = new TextDecoder()

// `u32 big-endian meta length | UTF-8 JSON { status, headers, hasBody } | body bytes`. The body stays bytes: JSON
// would base64 it, a third more to store and a copy per request.
export const responseCodec: IdempotencyCodec<StoredResponse> = {
  encode(response) {
    const meta = encoder.encode(
      JSON.stringify({
        status: response.status,
        headers: response.headers,
        hasBody: response.body !== null,
        ...(response.text === true ? { text: true } : {}),
      }),
    )
    const body = response.body ?? new Uint8Array(0)
    const out = new Uint8Array(4 + meta.byteLength + body.byteLength)
    new DataView(out.buffer).setUint32(0, meta.byteLength)
    out.set(meta, 4)
    out.set(body, 4 + meta.byteLength)
    return out
  },
  decode(bytes) {
    const length = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength).getUint32(0)
    const meta = JSON.parse(decoder.decode(bytes.subarray(4, 4 + length))) as {
      status: number
      headers: Record<string, string | string[]>
      hasBody: boolean
      text?: boolean
    }
    return {
      status: meta.status,
      headers: meta.headers,
      body: meta.hasBody ? bytes.slice(4 + length) : null,
      ...(meta.text === true ? { text: true } : {}),
    }
  },
}

// The response headers a replay carries. An allowlist: a header not named here, `Set-Cookie` above all, belongs to
// the first response alone.
export const REPLAYED_HEADERS: readonly string[] = [
  'content-type',
  'content-language',
  'content-location',
  'location',
  'etag',
  'last-modified',
]

// The headers of `headers` that REPLAYED_HEADERS or `extra` name, by lower-cased name.
export function storedHeaders(
  headers: Record<string, string | string[]>,
  extra: readonly string[],
): Record<string, string | string[]> {
  const kept = new Set([...REPLAYED_HEADERS, ...extra.map(name => name.toLowerCase())])
  const out: Record<string, string | string[]> = {}
  for (const [name, value] of Object.entries(headers)) {
    const lower = name.toLowerCase()
    if (kept.has(lower)) {
      out[lower] = value
    }
  }

  return out
}
