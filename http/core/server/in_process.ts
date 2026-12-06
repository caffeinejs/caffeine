import type { ByteSize } from '@caffeinejs/std/bytes'
import { errMessage } from '@caffeinejs/std/err'

import { ErrHTTPBadRequest } from '../error/http.js'
import { contentTooLarge } from './body.js'
import { inProcessPlatform } from './fetch.js'
import type { HTTPServer } from './server.js'

// The methods Node's `fetch` sends under `Content-Length: 0` when they carry no body: undici's `expectsPayload`.
const EXPECTS_PAYLOAD = new Set(['POST', 'PUT', 'PATCH', 'QUERY', 'PROPFIND', 'PROPPATCH'])

const FIX_LENGTH = 'Set Content-Length to the length of the body in bytes, or leave it out for the call to measure it'

/**
 * `IServer.request` for the engine: the request as `fetch(input, init)` describes it, answered with no socket. What
 * `fetch` would refuse to send rejects with its `TypeError`; an abort, or a body whose stream fails once sent, rejects
 * the call while it is pending and fails the body being read once it has been handed over. A body its `Content-Length`
 * does not describe, or larger than the route's limit, fails the server's read as one a socket brought does.
 */
export function requestInProcess(
  server: HTTPServer,
  input: Request | string | URL,
  init?: RequestInit,
): Promise<Response> {
  try {
    // A path names a route of this server, where `Request` takes only an absolute URL.
    const given = new Request(
      typeof input === 'string' && input.startsWith('/') ? `http://localhost${input}` : input,
      init,
    )
    given.signal.throwIfAborted()

    const chunked = given.headers.has('transfer-encoding')
    const length = lengthOf(given, chunked)

    // The call's own end: the caller's abort, or a body that cannot be sent as its headers describe it. The server sees
    // either as its client hanging up.
    const call = new AbortController()
    const signal = AbortSignal.any([given.signal, call.signal])

    const fail = (error: TypeError): void => call.abort(error)
    // The body the engine reads: the caller's, or the bytes of one measured first.
    let upload = given.body === null ? undefined : framed(given.body, length, signal, fail)
    // The upload is let go once the answer has been sent, as a socket stops carrying it, whether the server read it or
    // not. Until then a route answering from it, such as an echo, still reads it.
    const platform: typeof inProcessPlatform =
      upload === undefined
        ? inProcessPlatform
        : {
            ...inProcessPlatform,
            // `ctx.req.raw` is the request itself, its body held to the route's limit, as a socket's is.
            request: (request, limit) => {
              upload?.holdTo(limit)
              return request
            },
            respond: (request, head, payload, hooks) =>
              inProcessPlatform.respond(request, head, payload, {
                sent: whole => {
                  upload?.release()
                  hooks.sent(whole)
                },
                cancelWith: cancel => hooks.cancelWith(cancel),
              }),
          }

    return new Promise<Response>((resolve, reject) => {
      // Once the answer is handed over this settles nothing: the platform fails the body being read instead.
      signal.addEventListener('abort', () => reject(signal.reason), { once: true })

      const failed = (err: unknown): void => {
        upload?.release(err)
        reject(err)
      }
      const serve = (request: Request): void => {
        try {
          Promise.resolve(server.serve(platform, request, [], true)).then(resolve, failed)
        } catch (err) {
          failed(err)
        }
      }

      const prepared = outgoing(given, chunked, measures(init?.body), length, upload?.stream, signal, whole => {
        upload?.release()
        upload = framed(new Response(whole).body!, whole.byteLength, signal, fail)
        return upload.stream
      })

      if (prepared instanceof Request) {
        serve(prepared)
      } else {
        prepared.then(request => {
          // An abort that came as the body ended: a request served under it would answer a call nobody hears.
          if (signal.aborted) {
            failed(signal.reason)
          } else {
            serve(request)
          }
        }, failed)
      }
    })
  } catch (err) {
    return Promise.reject(err)
  }
}

// Whether `fetch` measures `body` itself: text, bytes, a blob or a form, rather than a stream, an async iterable or the
// body of a `Request`, whose length it cannot know.
function measures(body: RequestInit['body'] | undefined): boolean {
  return (
    typeof body === 'string' ||
    body instanceof ArrayBuffer ||
    ArrayBuffer.isView(body) ||
    body instanceof Blob ||
    body instanceof FormData ||
    body instanceof URLSearchParams
  )
}

// The request the engine is handed: `given`, with the caller's fetch options, under the call's signal. A chunked body,
// or one under a length of its own, as a request a server received carries, streams, and so does any body `fetch`
// cannot measure. One it measures is read whole first and sent under its length, from the stream `resend` makes of its
// bytes. A request with a body leaves out `keepalive` and the `no-cors` mode, which take no stream and which no request
// a server received carries.
function outgoing(
  given: Request,
  chunked: boolean,
  measured: boolean,
  length: number | undefined,
  body: ReadableStream<Uint8Array> | undefined,
  signal: AbortSignal,
  resend: (whole: ArrayBuffer) => ReadableStream<Uint8Array>,
): Request | Promise<Request> {
  const headers = new Headers(given.headers)
  // A `Request` built from another drops these two unless they are given again.
  const options = { headers, signal, referrer: given.referrer, referrerPolicy: given.referrerPolicy }

  // `fetch` measures a request with no body itself, whatever length it declares: `0` for a method that expects a body,
  // none for any other.
  if (body === undefined) {
    headers.delete('content-length')
    if (!chunked && EXPECTS_PAYLOAD.has(given.method)) {
      headers.set('content-length', '0')
    }
    return new Request(given, options)
  }

  const streamed = {
    ...options,
    duplex: 'half',
    ...(given.keepalive ? { keepalive: false } : {}),
    ...(given.mode === 'no-cors' ? { mode: 'cors' } : {}),
  }
  if (chunked || length !== undefined || !measured) {
    return new Request(given, { ...streamed, body } as RequestInit)
  }

  return new Response(body).arrayBuffer().then(whole => {
    headers.set('content-length', String(whole.byteLength))
    return new Request(given, { ...streamed, body: resend(whole) } as RequestInit)
  })
}

// The Content-Length the request declares, or `undefined` when it declares none or is chunked. One that is not a count
// of bytes is refused before anything is sent, as `fetch` refuses it, and so is one beside Transfer-Encoding, which no
// sender may write (RFC 9112 §6.1).
function lengthOf(request: Request, chunked: boolean): number | undefined {
  const declared = request.headers.get('content-length')
  if (declared === null) {
    return undefined
  }

  if (chunked) {
    throw new TypeError(
      errMessage('Cannot send the request: it carries both Transfer-Encoding and Content-Length')
        .solutions('Leave out Content-Length on a chunked body')
        .build(),
    )
  }

  if (!/^\d+$/.test(declared)) {
    throw new TypeError(
      errMessage(`Cannot send the request: its Content-Length "${declared}" is not a count of bytes`)
        .solutions(FIX_LENGTH)
        .build(),
    )
  }

  return Number(declared)
}

/** A request body as the engine reads it. */
interface Upload {
  readonly stream: ReadableStream<Uint8Array>
  /** Cancels what is left of the caller's body and unlocks it: once, and a no-op on a body read to the end. */
  release(reason?: unknown): void
  /** Holds what is read from now on to `limit`, as `ctx.req.raw` is: the engine's own reads hold it themselves. */
  holdTo(limit: ByteSize): void
}

// The caller's body as the engine reads it: a byte stream that reads `body` only as the engine reads, and copies each
// chunk, so that no buffer of the caller's is handed on. Framed at `length` when there is one: a byte past it, or an end
// short of it, fails the server's read with a 400 and never reaches it, as a body a socket brought does. Once held to a
// limit, a length declaring more, or a byte past it, fails the read with a 413. Either lets the caller's body go, as a
// socket closes after such an answer. A body whose stream fails rejects the call instead, as `fetch` fails it, and
// hanging up releases the caller's body, as `fetch` cancels it.
function framed(
  body: ReadableStream<Uint8Array>,
  length: number | undefined,
  signal: AbortSignal,
  fail: (error: TypeError) => void,
): Upload {
  const reader = body.getReader()
  let sent = 0
  let limit: ByteSize | undefined
  let released = false

  // Cancels the caller's body, which runs its own cancel, and unlocks it: once, and a no-op on a body read to the end.
  const release = (reason?: unknown): void => {
    if (released) {
      return
    }
    released = true
    reader.cancel(reason).then(undefined, () => undefined)
    reader.releaseLock()
  }
  signal.addEventListener('abort', () => release(signal.reason), { once: true })

  // Fails what the server reads with `error`, and lets the caller's body go.
  const refuse = (controller: ReadableByteStreamController, error: Error): void => {
    controller.error(error)
    release(error)
  }

  // Counts `bytes` against the length and the limit: past either fails what the server reads, else it is handed on.
  const accept = (controller: ReadableByteStreamController, bytes: Uint8Array): void => {
    sent += bytes.byteLength
    if (length !== undefined && sent > length) {
      refuse(controller, mismatch())
    } else if (limit !== undefined && sent > limit) {
      refuse(controller, contentTooLarge(limit))
    } else {
      // A copy: a byte stream takes over the buffer it is handed, and a `Buffer` may share Node's pool.
      controller.enqueue(new Uint8Array(bytes))
    }
  }

  const stream = new ReadableStream(
    {
      type: 'bytes',
      async pull(controller) {
        if (limit !== undefined && length !== undefined && length > limit) {
          refuse(controller, contentTooLarge(limit))
          return
        }

        let chunk: Awaited<ReturnType<typeof reader.read>>
        try {
          // An empty chunk carries nothing, and a byte stream takes none: the read goes on to the next.
          do {
            chunk = await reader.read()
          } while (!chunk.done && chunk.value instanceof Uint8Array && chunk.value.byteLength === 0)
        } catch (error) {
          // A read the release settled: what the server still reads ends there, its client gone, not failed.
          if (released) {
            end(controller)
            return
          }
          const failure = new TypeError('Cannot send the request body: its stream failed', { cause: error })
          fail(failure)
          controller.error(failure)
          return
        }

        if (chunk.done) {
          if (!released && length !== undefined && sent < length) {
            refuse(controller, mismatch())
          } else {
            end(controller)
          }
          return
        }

        // Unknown to the caller's types, but a stream can yield anything: `fetch` refuses what is not bytes.
        if (!(chunk.value instanceof Uint8Array)) {
          const failure = new TypeError(
            'Cannot send the request body: its stream yielded a chunk that is not a Uint8Array',
          )
          fail(failure)
          refuse(controller, failure)
          return
        }

        accept(controller, chunk.value)
      },
      cancel: release,
    },
    // Nothing is read before the engine asks: building the request, or taking `ctx.req.raw`, reads no byte.
    { highWaterMark: 0 },
  )

  return {
    stream,
    release,
    holdTo: held => {
      limit = held
    },
  }
}

// Closes `controller`, and settles a BYOB read waiting on it.
function end(controller: ReadableByteStreamController): void {
  controller.close()
  controller.byobRequest?.respond(0)
}

function mismatch(): ErrHTTPBadRequest {
  return new ErrHTTPBadRequest('The request body does not match its Content-Length')
}
