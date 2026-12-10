import { formatBytes, MiB, type ByteSize } from '@caffeinejs/std/bytes'
import { errMessage } from '@caffeinejs/std/err'
import sjson from 'secure-json-parse'

import { ErrCaffeineWebApplication } from '../error/common.js'
import { ErrHTTP, ErrHTTPBadRequest, ErrHTTPContentTooLarge, ErrHTTPUnsupportedMediaType } from '../error/http.js'
import { parseQuery } from './query.js'

/** The methods whose request body is read: never a GET, HEAD or TRACE body. */
export const BODY_METHODS: ReadonlySet<string> = new Set(['DELETE', 'OPTIONS', 'PATCH', 'POST', 'PUT', 'QUERY'])

/** The largest body a route reads unless the server or the route says otherwise. */
export const DEFAULT_BODY_LIMIT: ByteSize = 1 * MiB

/** The media types a route parses a body of. */
export type ParsedMediaType = 'application/json' | 'text/plain' | 'application/x-www-form-urlencoded'

const PARSED: ReadonlySet<string> = new Set<ParsedMediaType>([
  'application/json',
  'text/plain',
  'application/x-www-form-urlencoded',
])

type ReadResult = Awaited<ReturnType<ReadableStreamDefaultReader<Uint8Array>['read']>>

const EMPTY = new Uint8Array(0)
const DECODER = new TextDecoder()
// A `__proto__` key, or a `constructor` holding `prototype`, refuses the body.
const PARSE_OPTIONS = { protoAction: 'error', constructorAction: 'error' } as const

/**
 * A body something already read or decoded: neither the route nor a read through `ctx.req.raw` can read it again.
 * Answers 500.
 */
export class ErrRequestBodyConsumed extends ErrCaffeineWebApplication {
  /**
   * @param route - The route that could not read it, e.g. `POST /pets`.
   */
  constructor(route: string) {
    super(
      errMessage(`Cannot read the request body of "${route}": something already read it or decoded it`)
        .solutions(
          'Take the body the route read with ctx.req.body() or $p.body()',
          "Take its bytes, as decompression() decoded them, with @Body('buffer') on a controller method or .body('buffer') on a router",
          'Leave the encoding of the request unset in hooks that run before the route reads its body',
        )
        .reference('@caffeinejs/http', ErrRequestBodyConsumed)
        .build(),
      'ERR_REQUEST_BODY_CONSUMED',
    )
    this.name = 'ErrRequestBodyConsumed'
  }
}

/**
 * The read of a route that answered before reading its body, failed once the answer has gone. Under `node()`
 * over HTTP/1.1, the server then reads what is left of the body and drops it, so the connection can serve the next
 * request. Nothing answers it: the route has answered already.
 */
export class ErrRequestBodyDiscarded extends ErrCaffeineWebApplication {
  /**
   * @param request - The request whose body was dropped: its method and path, e.g. `POST /pets/42`.
   */
  constructor(request: string) {
    super(
      errMessage(
        `Cannot read the request body of "${request}": the route answered before reading it, and it was dropped`,
      )
        .solutions(
          'Read the body stream to its end before answering',
          "On a controller method, replace @Body('stream') with @Body('buffer'): the body is read before the handler runs",
          "On a router, replace .body('stream') with .body('buffer'): the body is read before the handler runs",
        )
        .reference('@caffeinejs/http', ErrRequestBodyDiscarded)
        .build(),
      'ERR_REQUEST_BODY_DISCARDED',
    )
    this.name = 'ErrRequestBodyDiscarded'
  }
}

/** Whether `value` is a body limit: a whole number of bytes above 0. */
export function isBodyLimit(value: unknown): value is ByteSize {
  return Number.isSafeInteger(value) && (value as number) > 0
}

/**
 * The media type a body whose `Content-Type` has `essence`, as `mediaTypeEssence` reads it, is parsed as.
 *
 * @throws ErrHTTPUnsupportedMediaType for an essence that is not a media type, or one no parser reads.
 */
export function parsedMediaType(essence: string): ParsedMediaType {
  if (!PARSED.has(essence)) {
    throw new ErrHTTPUnsupportedMediaType(`Unsupported media type "${essence}"`)
  }

  return essence as ParsedMediaType
}

/**
 * The value a whole body of `type` holds: JSON parsed, refusing a `__proto__` or `constructor.prototype` key; text as
 * it is; a form as a query string reads.
 *
 * @throws ErrHTTPBadRequest for an empty or invalid JSON body, or one holding a forbidden prototype key.
 */
export function parseBody(type: ParsedMediaType, bytes: Uint8Array): unknown {
  if (type === 'application/json' && bytes.length === 0) {
    throw new ErrHTTPBadRequest('The request body is empty, but its Content-Type is application/json')
  }

  const text = DECODER.decode(bytes)

  if (type === 'text/plain') {
    return text
  }

  if (type === 'application/x-www-form-urlencoded') {
    return parseQuery(text)
  }

  try {
    // Both forbidden keys, `__proto__` and `prototype`, hold `proto`, and JSON spells a letter or `_` either as itself
    // or as a `\u` escape: a text with neither holds no forbidden key, and `JSON.parse` returns what the secure parser
    // would. A leading BOM, which the secure parser strips and `JSON.parse` refuses, goes to the secure parser too.
    if (text.charCodeAt(0) !== 0xfeff && !text.includes('proto') && !text.includes(String.raw`\u`)) {
      return JSON.parse(text) as unknown
    }
    return sjson.parse(text, undefined, PARSE_OPTIONS) as unknown
  } catch {
    // The parser's message quotes the body, which a response never echoes.
    throw new ErrHTTPBadRequest('The request body is not valid JSON')
  }
}

/** The error a body larger than `limit` answers with. */
export function contentTooLarge(limit: ByteSize): ErrHTTPContentTooLarge {
  return new ErrHTTPContentTooLarge(`The request body is larger than ${formatBytes(limit)}`)
}

/** Whether a declared `Content-Length` is above `limit`. */
export function declaredOver(contentLength: string | undefined, limit: ByteSize): boolean {
  return contentLength !== undefined && Number(contentLength) > limit
}

/**
 * Reads `stream` whole, at most `limit` bytes: past them, it cancels the stream and rejects with a 413. Once `signal`
 * aborts, it cancels the stream with its reason, releases it and rejects with a 400, as for a body cut short. Neither
 * waits for the stream to settle its cancel.
 */
export function readLimited(
  stream: ReadableStream<Uint8Array> | null,
  limit: ByteSize,
  signal?: AbortSignal,
): Promise<Uint8Array> {
  if (stream === null) {
    return Promise.resolve(EMPTY)
  }

  const reader = stream.getReader()
  const chunks: Uint8Array[] = []
  let received = 0
  let left = false
  const cutShort = (): ErrHTTPBadRequest => new ErrHTTPBadRequest('The request body was cut short')
  const leave = (): void => {
    left = true
    reader.cancel(signal?.reason).catch(() => undefined)
  }
  if (signal?.aborted === true) {
    leave()
  } else {
    signal?.addEventListener('abort', leave, { once: true })
  }

  const step = ({ done, value }: ReadResult): Uint8Array | Promise<Uint8Array> => {
    // A cancel ends a pending read as if the body had ended: the client left before it did.
    if (left) {
      throw cutShort()
    }

    if (done) {
      return concat(chunks, received)
    }

    received += value.byteLength
    if (received > limit) {
      reader.cancel().catch(() => undefined)
      throw contentTooLarge(limit)
    }

    chunks.push(value)
    return read()
  }
  // A stream that fails part-way is a client that left: its request, not the server, is at fault. An answer the
  // stream already carries, such as a limit's 413, stands.
  const read = (): Promise<Uint8Array> =>
    reader.read().then(step, (err: unknown) => {
      throw err instanceof ErrHTTP ? err : cutShort()
    })

  return read().finally(() => {
    signal?.removeEventListener('abort', leave)
    // The client's body is let go whole: cancelled, and no longer held by this read.
    if (left) {
      reader.releaseLock()
    }
  })
}

/** `stream`, failing with a 413 once more than `limit` bytes have passed. `null` is an empty stream. */
export function limitStream(stream: ReadableStream<Uint8Array> | null, limit: ByteSize): ReadableStream<Uint8Array> {
  if (stream === null) {
    return new ReadableStream<Uint8Array>({ start: controller => controller.close() })
  }

  let received = 0
  return stream.pipeThrough(
    new TransformStream<Uint8Array, Uint8Array>({
      transform(chunk, controller) {
        received += chunk.byteLength
        if (received > limit) {
          controller.error(contentTooLarge(limit))
          return
        }
        controller.enqueue(chunk)
      },
    }),
  )
}

/**
 * `source`, a runtime's own request body, as a route reads it: a reader that cancels it, or a read that fails with a
 * Caffeine error, as past a limit or on a malformed coding, refuses the body first; a read that fails once the request is answered fails with
 * {@link ErrRequestBodyDiscarded}, unless it already failed with a Caffeine error, which it keeps.
 */
export function refusableBody(
  source: ReadableStream<Uint8Array>,
  request: string,
  answered: () => boolean,
  refuse: () => void,
): ReadableStream<Uint8Array> {
  const reader = source.getReader()

  return new ReadableStream<Uint8Array>(
    {
      pull: controller =>
        reader.read().then(
          ({ done, value }) => {
            if (done) {
              controller.close()
              reader.releaseLock()
            } else {
              controller.enqueue(value)
            }
          },
          (err: unknown) => {
            // Refused by what reads it, as a limit or a decoder does; a client that left refuses nothing.
            if (err instanceof ErrCaffeineWebApplication) {
              refuse()
            }
            reader.releaseLock()
            controller.error(
              answered() && !(err instanceof ErrCaffeineWebApplication) ? new ErrRequestBodyDiscarded(request) : err,
            )
          },
        ),
      cancel(reason) {
        refuse()
        return reader.cancel(reason).finally(() => reader.releaseLock())
      },
    },
    { highWaterMark: 0 },
  )
}

function concat(chunks: readonly Uint8Array[], length: number): Uint8Array {
  if (chunks.length === 1) {
    return chunks[0]
  }

  const bytes = new Uint8Array(length)
  let offset = 0
  for (const chunk of chunks) {
    bytes.set(chunk, offset)
    offset += chunk.byteLength
  }
  return bytes
}
