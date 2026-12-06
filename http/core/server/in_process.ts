import { errMessage } from '@caffeinejs/std/err'

import { inProcessPlatform } from './fetch.js'
import type { HTTPServer } from './server.js'

// The methods Node's `fetch` sends under `Content-Length: 0` when they carry no body: undici's `expectsPayload`.
const EXPECTS_PAYLOAD = new Set(['POST', 'PUT', 'PATCH', 'QUERY', 'PROPFIND', 'PROPPATCH'])

const FIX_LENGTH = 'Set Content-Length to the length of the body in bytes, or leave it out for the call to measure it'

/**
 * `IServer.request` for the engine: the request as `fetch(input, init)` describes it, answered with no socket. What
 * `fetch` would refuse to send rejects with its `TypeError`; an abort, or a body that fails once sent, rejects the call
 * while it is pending and fails the body being read once it has been handed over.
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

    const upload = given.body === null ? undefined : framed(given.body, length, signal, error => call.abort(error))
    // The upload is let go once the answer has been sent, as a socket stops carrying it, whether the server read it or
    // not. Until then a route answering from it, such as an echo, still reads it.
    const platform: typeof inProcessPlatform =
      upload === undefined
        ? inProcessPlatform
        : {
            ...inProcessPlatform,
            respond: (request, head, payload, hooks) =>
              inProcessPlatform.respond(request, head, payload, {
                sent: whole => {
                  upload.release()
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

      const prepared = outgoing(given, chunked, measures(init?.body), length, upload?.stream, signal)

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
// cannot measure. One it measures is read whole first and sent under its length, and so is one declared empty: a server
// never reads that one, so it is found empty or not before it is sent. So is any body of a request whose `keepalive` or
// `no-cors` mode takes no stream.
function outgoing(
  given: Request,
  chunked: boolean,
  measured: boolean,
  length: number | undefined,
  body: ReadableStream<Uint8Array> | undefined,
  signal: AbortSignal,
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

  const takesStream = !given.keepalive && given.mode !== 'no-cors'
  if (takesStream && (chunked || (length === undefined ? !measured : length > 0))) {
    return new Request(given, { ...options, body, duplex: 'half' } as RequestInit)
  }

  return new Response(body).arrayBuffer().then(whole => {
    headers.delete('transfer-encoding')
    headers.set('content-length', String(whole.byteLength))
    return new Request(given, { ...options, body: whole })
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

function longer(length: number): TypeError {
  return new TypeError(
    errMessage(`Cannot send the request body: it is longer than its Content-Length of ${length} bytes`)
      .solutions(FIX_LENGTH)
      .build(),
  )
}

function shorter(sent: number, length: number): TypeError {
  return new TypeError(
    errMessage(
      `Cannot send the request body: it ended at ${sent} bytes, short of its Content-Length of ${length} bytes`,
    )
      .solutions(FIX_LENGTH)
      .build(),
  )
}

// The caller's body, framed at `length` when there is one: a byte past it, or an end short of it, fails the call rather
// than reaching the server, which never reads more than the request declared. The call fails first, so it rejects with
// the reason rather than with what the server answers to a body that broke off. Hanging up releases the caller's body,
// as `fetch` cancels it.
function framed(
  body: ReadableStream<Uint8Array>,
  length: number | undefined,
  signal: AbortSignal,
  fail: (error: TypeError) => void,
): { stream: ReadableStream<Uint8Array>; release: (reason?: unknown) => void } {
  const reader = body.getReader()
  let sent = 0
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

  const stream = new ReadableStream<Uint8Array>({
    async pull(controller) {
      let chunk: Awaited<ReturnType<typeof reader.read>>
      try {
        chunk = await reader.read()
      } catch (error) {
        // A read the release settled: what the server still reads ends there, its client gone, not failed.
        if (released) {
          controller.close()
          return
        }
        const failure = new TypeError('Cannot send the request body: its stream failed', { cause: error })
        fail(failure)
        controller.error(failure)
        return
      }

      if (chunk.done) {
        if (released) {
          controller.close()
        } else if (length !== undefined && sent < length) {
          const failure = shorter(sent, length)
          fail(failure)
          controller.error(failure)
        } else {
          controller.close()
        }
        return
      }

      sent += chunk.value.byteLength
      if (length !== undefined && sent > length) {
        const failure = longer(length)
        fail(failure)
        controller.error(failure)
        release(failure)
        return
      }

      controller.enqueue(chunk.value)
    },
    cancel: release,
  })

  return { stream, release }
}
