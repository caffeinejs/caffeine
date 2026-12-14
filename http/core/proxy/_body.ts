import { finished, Readable } from 'node:stream'
import type { ReadableStream as NodeReadableStream } from 'node:stream/web'

import type { Duration } from '@caffeinejs/std/duration'

import { ErrHTTPBadRequest, ErrHTTPGatewayTimeout } from '../error/http.js'
import { whenAborted } from '../server/answer.js'
import { BODY_METHODS, ErrRequestBodyConsumed } from '../server/body.js'
import { kDecodeBody, type Context, type ContextRequest } from '../server/context.js'
import { configurationError } from '../server/error.js'
import type { ResolvedCall } from './_options.js'

/** The body a request is forwarded with. */
export interface OutgoingBody {
  readonly body: ReadableStream<Uint8Array> | Uint8Array | null
  /** Its length in bytes; `undefined` for a stream that declares none, and for no body on a method that expects none. */
  readonly length: number | undefined
  /** Whether it can be sent again: no body, or bytes in memory. */
  readonly replayable: boolean
}

const ENCODER = new TextEncoder()
// RFC 9110 §8.6: a request with one of these says so when it has no body.
const EXPECTS_BODY = new Set(['POST', 'PUT', 'PATCH'])

/**
 * The body to forward: the call's, else the client's bytes. How the route reads its body decides where those are, never
 * what `ctx.req.body()` holds: a validator may have put something else there.
 *
 * @throws ErrConfiguration when the route parses the body, whose bytes it does not keep, and for a body given to a `GET` or a
 * `HEAD`.
 * @throws ErrRequestBodyConsumed when something read the body before it could be forwarded.
 * @throws ErrHTTPBadRequest for a body declared on a method this server reads none of, whatever the call sends in its place.
 */
export function outgoingBody(ctx: Context, call: ResolvedCall): OutgoingBody {
  const req = ctx.req
  if (!BODY_METHODS.has(req.method) && declaresBody(req)) {
    // Sent on without it, the request would ask something else.
    throw new ErrHTTPBadRequest(`Cannot forward the request: a ${req.method} request carries no body`)
  }

  const method = call.method ?? req.method
  const bodiless = method === 'GET' || method === 'HEAD'
  const none: OutgoingBody = { body: null, length: EXPECTS_BODY.has(method) ? 0 : undefined, replayable: true }

  if (call.body === null) {
    return none
  }
  if (call.body !== undefined) {
    if (bodiless) {
      throw configurationError(
        `Cannot forward the request with a body: its method is ${method}`,
        'Leave body out, or forward it with a method that takes one, such as method: "POST"',
      )
    }
    return givenBody(call.body)
  }

  if (bodiless || !BODY_METHODS.has(req.method) || !req.hasBody()) {
    return none
  }
  return ctx.bodyMode === 'parse' ? parsedBody(req, none) : unparsedBody(ctx)
}

/** The body a call gave. */
function givenBody(body: NonNullable<ResolvedCall['body']>): OutgoingBody {
  if (body instanceof ReadableStream) {
    return { body, length: undefined, replayable: false }
  }
  if (typeof body === 'string') {
    return whole(ENCODER.encode(body))
  }
  if (body instanceof Uint8Array) {
    return whole(body)
  }
  throw configurationError(
    'Cannot forward the request body: it is neither text, bytes nor a web stream',
    'Serialize a value first, such as forward({ body: JSON.stringify(value), headers: { "content-type": "application/json" } })',
  )
}

/** `none` when nothing says the route parsed a body: the bytes of one it parsed are not kept. */
function parsedBody(req: ContextRequest, none: OutgoingBody): OutgoingBody {
  // The route refuses a body it is told of with no type: one no header declares is taken for none.
  if (req.wireHeader('content-type') === undefined && !declaresBody(req)) {
    return none
  }
  throw configurationError(
    'Cannot forward the request body: the route parses it, and does not keep the bytes the client sent',
    "Declare the route with .body('stream'), or @Body('stream') on a controller method, to forward the body as it arrives",
    'Pass the body to send, such as forward({ body: JSON.stringify(value), headers: { "content-type": "application/json" } })',
  )
}

/** The client's body as the route took it, or as it arrives. */
function unparsedBody(ctx: Context): OutgoingBody {
  const req = ctx.req
  // Nothing where no route matched, or where a handler of what failed before the route read it forwards the request.
  const prepared = ctx.bodyMode === undefined ? undefined : (req.body() as unknown)
  if (ctx.bodyMode === 'buffer' && prepared !== undefined) {
    return whole(prepared as Uint8Array)
  }

  const stream = (prepared ?? req.bodyStream()) as ReadableStream<Uint8Array>
  if (stream.locked || Readable.isDisturbed(stream as NodeReadableStream)) {
    throw new ErrRequestBodyConsumed(`${req.method} ${req.path}`)
  }

  const declared = req.wireHeader('content-length')
  if (declared === undefined || req[kDecodeBody] !== undefined) {
    return { body: stream, length: undefined, replayable: false }
  }
  // A runtime handed a request built in code takes any text for a length.
  if (!/^\d+$/.test(declared)) {
    throw new ErrHTTPBadRequest('The request body has a Content-Length that is not a number')
  }
  return { body: stream, length: Number(declared), replayable: false }
}

function declaresBody(req: ContextRequest): boolean {
  return req.wireHeader('transfer-encoding') !== undefined || Number(req.wireHeader('content-length') ?? 0) !== 0
}

function whole(bytes: Uint8Array): OutgoingBody {
  return { body: bytes, length: bytes.byteLength, replayable: true }
}

/**
 * `body` as it goes out, calling `onChunk` for each chunk taken, and `onFailure` with why it failed before its reader
 * learns of it: what a transport makes of that failure is its own. It fails with a 400 when it holds more or fewer bytes
 * than `length`: sent on as declared, the rest would be read as another request, or the next request as the rest.
 */
export function watchUpload(
  body: ReadableStream<Uint8Array>,
  length: number | undefined,
  onChunk: () => void,
  onFailure: (err: unknown) => void = () => undefined,
): ReadableStream<Uint8Array> {
  const reader = body.getReader()
  let received = 0

  return new ReadableStream<Uint8Array>(
    {
      async pull(controller) {
        const fail = (err: unknown): void => {
          onFailure(err)
          controller.error(err)
        }

        let step: Awaited<ReturnType<typeof reader.read>>
        try {
          step = await reader.read()
        } catch (err) {
          fail(err)
          return
        }

        received += step.done ? 0 : step.value.byteLength
        if (length !== undefined && (step.done ? received !== length : received > length)) {
          const mismatch = new ErrHTTPBadRequest('The request body does not match its Content-Length')
          // What is left of it is the client's to send unread.
          reader.cancel(mismatch).catch(() => undefined)
          fail(mismatch)
          return
        }

        if (step.done) {
          controller.close()
          return
        }
        onChunk()
        controller.enqueue(step.value)
      },
      cancel: reason => reader.cancel(reason),
    },
    { highWaterMark: 0 },
  )
}

export interface RelayOptions {
  /** The longest wait for a chunk the reader is ready for; `false` for no limit. */
  readonly idleTimeout: Duration | false
  /** Ends the answer whole when it aborts: for a stream of events, which has no end of its own. */
  readonly closing?: AbortSignal
}

/**
 * An answer's body as the client reads it, failing once the upstream keeps a ready client waiting past `idleTimeout`. A
 * client that is slow to read never counts against the upstream: nothing is waited for while its buffer is full.
 */
export function relay(source: Readable, options: RelayOptions): Readable {
  const { idleTimeout, closing } = options
  let timer: NodeJS.Timeout | undefined
  let unlink = (): void => undefined
  // Set once the answer has had its end: what becomes of the source then is no failure of the answer.
  let ended = false
  const disarm = (): void => clearTimeout(timer)

  const answer = new Readable({
    read() {
      disarm()
      if (idleTimeout !== false) {
        timer = setTimeout(() => {
          answer.destroy(new ErrHTTPGatewayTimeout('The upstream stopped answering'))
        }, idleTimeout)
      }
      source.resume()
    },
    destroy(err, callback) {
      disarm()
      unlink()
      source.destroy()
      callback(err)
    },
  })
  answer.on('error', () => undefined)

  source.pause()
  source.on('data', (chunk: Uint8Array) => {
    disarm()
    if (!ended && !answer.push(chunk)) {
      source.pause()
    }
  })
  finished(source, { writable: false }, err => {
    disarm()
    if (ended || answer.destroyed) {
      return
    }
    if (err === null || err === undefined) {
      ended = true
      answer.push(null)
    } else {
      answer.destroy(err)
    }
  })

  if (closing !== undefined) {
    unlink = whenAborted(closing, () => {
      disarm()
      if (!ended && !answer.destroyed) {
        ended = true
        answer.push(null)
        source.destroy()
      }
    })
  }

  return answer
}
