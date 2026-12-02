const ENCODER = new TextEncoder()

/** One part as written on the wire: its header lines, without their CRLF, and its body. */
export interface RawPart {
  headers: readonly string[]
  body: Uint8Array | string
}

/**
 * A multipart body written by hand. Each part is `--boundary CRLF`, each header then CRLF, one more CRLF, the body,
 * CRLF; then `--boundary-- CRLF`. A `preamble` goes first, followed by CRLF; an `epilogue` last, as given.
 */
export function encode(
  parts: readonly RawPart[],
  boundary: string,
  options: { preamble?: string; epilogue?: string } = {},
): Uint8Array {
  const pieces: Uint8Array[] = []
  const text = (value: string) => pieces.push(ENCODER.encode(value))

  if (options.preamble !== undefined) {
    text(`${options.preamble}\r\n`)
  }
  for (const part of parts) {
    text(`--${boundary}\r\n`)
    for (const header of part.headers) {
      text(`${header}\r\n`)
    }
    text('\r\n')
    pieces.push(typeof part.body === 'string' ? ENCODER.encode(part.body) : part.body)
    text('\r\n')
  }
  text(`--${boundary}--\r\n`)
  if (options.epilogue !== undefined) {
    text(options.epilogue)
  }

  const bytes = new Uint8Array(pieces.reduce((total, piece) => total + piece.byteLength, 0))
  let offset = 0
  for (const piece of pieces) {
    bytes.set(piece, offset)
    offset += piece.byteLength
  }
  return bytes
}

/** A field part, with the `Content-Disposition` a browser writes. */
export function field(name: string, value: string): RawPart {
  return { headers: [`Content-Disposition: form-data; name="${escape(name)}"`], body: value }
}

/** A file part, with the `Content-Disposition` a browser writes. */
export function file(
  name: string,
  filename: string,
  body: Uint8Array | string,
  type: string = 'application/octet-stream',
): RawPart {
  return {
    headers: [
      `Content-Disposition: form-data; name="${escape(name)}"; filename="${escape(filename)}"`,
      `Content-Type: ${type}`,
    ],
    body,
  }
}

/**
 * `bytes` as a stream of chunks of `size` bytes, built with `{ highWaterMark: 0 }` so nothing is pulled before a
 * read: the pulls made on it, and whether it was cancelled.
 */
export function chunked(
  bytes: Uint8Array,
  size: number,
): { stream: ReadableStream<Uint8Array>; pulls(): number; cancelled(): boolean } {
  let pulls = 0
  let cancelled = false
  let offset = 0

  const stream = new ReadableStream<Uint8Array>(
    {
      pull(controller) {
        pulls++
        if (offset >= bytes.byteLength) {
          controller.close()
          return
        }
        controller.enqueue(bytes.slice(offset, offset + size))
        offset += size
      },
      cancel() {
        cancelled = true
      },
    },
    { highWaterMark: 0 },
  )

  return { stream, pulls: () => pulls, cancelled: () => cancelled }
}

// A name as a browser writes it in a quoted string (WHATWG): `"`, CR and LF percent-encoded, nothing else.
function escape(name: string): string {
  return name.replaceAll('"', '%22').replaceAll('\r', '%0D').replaceAll('\n', '%0A')
}
