import { encodeMultipart } from '@caffeinejs/fetchy/internals'
import { errors } from 'undici'

const encoder = new TextEncoder()

export interface FormDataBody {
  readonly contentType: string
  readonly length: number
  readonly body: Blob
}

// A Blob is the one body undici's redirect handling sends again on a 307 or a 308: it asks for a new stream on every
// send, where an iterable it reads once. This one encodes the parts again on each.
class MultipartBlob extends Blob {
  constructor(
    private readonly chunks: readonly (Uint8Array | Blob)[],
    private readonly length: number,
    private readonly signal: AbortSignal | undefined,
  ) {
    super()
  }

  override get size(): number {
    return this.length
  }

  override stream(): ReadableStream<Uint8Array<ArrayBuffer>> {
    return ReadableStream.from(streamParts(this.chunks, this.signal)) as ReadableStream<Uint8Array<ArrayBuffer>>
  }
}

// Reads a part only as fast as undici asks for it. Over HTTP/1.1, undici ends an aborted upload by returning from the
// body, which cancels the reader in `finally`. Over HTTP/2 it only stops asking, so the call's own signal cancels it,
// and the file a part reads from is let go of either way.
//
// The part is held to the size the length was counted from, since undici holds a body to its length only over HTTP/1.1
// with `strictContentLength` on. Past it, a server would read the rest as the next request, or end an HTTP/2
// connection and every request on it; short of it, a server would wait for bytes that never come.
async function* readPart(part: Blob, signal: AbortSignal | undefined): AsyncGenerator<Uint8Array> {
  const reader = part.stream().getReader()
  const cancel = (): void => {
    reader.cancel(signal?.reason).catch(() => undefined)
  }
  let unread = part.size

  signal?.addEventListener('abort', cancel, { once: true })

  if (signal?.aborted) {
    cancel()
  }

  try {
    for (;;) {
      const { done, value } = await reader.read()

      if (done) {
        if (unread !== 0) {
          throw new errors.RequestContentLengthMismatchError()
        }

        return
      }

      unread -= value.byteLength

      if (unread < 0) {
        throw new errors.RequestContentLengthMismatchError()
      }

      yield value
    }
  } finally {
    signal?.removeEventListener('abort', cancel)
    await reader.cancel().catch(() => undefined)
  }
}

async function* streamParts(
  chunks: readonly (Uint8Array | Blob)[],
  signal: AbortSignal | undefined,
): AsyncGenerator<Uint8Array> {
  for (const chunk of chunks) {
    if (chunk instanceof Uint8Array) {
      yield chunk
    } else {
      yield* readPart(chunk, signal)
    }
  }
}

// Encodes a FormData of any implementation the way undici's own encoder does, apart from the boundary, but streams it:
// undici's encoder reads every part into memory before the first byte goes out. A part that is a Blob of another
// implementation is refused, as FetchTransport refuses it.
export function encodeFormData(form: FormData, signal?: AbortSignal): FormDataBody {
  // The entries are read now rather than as undici asks for them, so a part appended once the request is on its way
  // cannot make the body longer than the length it was sent with.
  const { contentType, parts } = encodeMultipart(form)
  const chunks = parts.map(part => (typeof part === 'string' ? encoder.encode(part) : part))
  const length = chunks.reduce((sum, chunk) => sum + (chunk instanceof Uint8Array ? chunk.byteLength : chunk.size), 0)

  return { contentType, length, body: new MultipartBlob(chunks, length, signal) }
}
