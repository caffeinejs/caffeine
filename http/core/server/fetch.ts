import { asError, type SendPayload } from '../lifecycle/lifecycle.js'
import { whenAborted } from './answer.js'
import { readLimited } from './body.js'
import type { ResponseHead, SendHooks, ServerPlatform } from './platform.js'

/**
 * What `ctx.platform` is for every other request: under `bun()`, under no adapter, and from `request()` under any
 * adapter.
 */
export interface FetchContextPlatform {
  readonly name: 'fetch'
  /** What the runtime handed `fetch` after the request: Bun's server, a worker's `env` and execution context. */
  readonly runtime: readonly unknown[]
}

/** How a streamed body ended: whether it was read to its end, and what its source failed with if it did. */
interface Ended {
  readonly whole: boolean
  readonly failure?: unknown
}

/** A streamed body being sent: settles when it is over, and can be cut. */
interface Tracked {
  readonly ended: Promise<Ended>
  abort(reason: Error): void
}

// An in-process request names its host in its URL alone.
function hostOf(request: Request): string {
  return new URL(request.url).host
}

// A name `Headers` refuses, such as an HTTP/2 pseudo-header's, names no field of the request.
function fieldOf(headers: Headers, name: string): string | undefined {
  try {
    return headers.get(name) ?? undefined
  } catch {
    return undefined
  }
}

/** The fetch runtime's platform: a `Request` in, a `Response` out. */
export const fetchPlatform: ServerPlatform<Request, FetchContextPlatform, Response> = {
  name: 'fetch',
  method: request => request.method,
  target: request => {
    const url = request.url
    const path = url.indexOf('/', url.indexOf('://') + 3)
    if (path === -1) {
      return '/'
    }
    // A client never sends the fragment.
    const fragment = url.indexOf('#', path)
    return fragment === -1 ? url.slice(path) : url.slice(path, fragment)
  },
  protocol: request => (request.url.startsWith('https:') ? 'https' : 'http'),
  header: (request, name) =>
    fieldOf(request.headers, name) ??
    (name.length === 4 && name.toLowerCase() === 'host' ? hostOf(request) : undefined),
  headers: request => {
    const all = Object.fromEntries(request.headers)
    all.host ??= hostOf(request)
    return all
  },
  request: request => request,
  hasBody: request => request.body !== null && request.headers.get('content-length') !== '0',
  bodyConsumed,
  // A client that leaves lets go of its body: the read does not wait on what it would have sent.
  readBody: (request, limit, _declared, done) => {
    readLimited(request.body, limit, request.signal).then(
      bytes => done(undefined, bytes),
      (err: unknown) => done(asError(err), undefined),
    )
  },
  watch: (request, onLeave) => whenAborted(request.signal, onLeave),
  remoteAddress: () => undefined,
  context: (_request, extra) => ({ name: 'fetch', runtime: (extra as readonly unknown[] | undefined) ?? [] }),
  respond: (request, head, payload, given) => {
    const hooks = linkedTo(request.signal, given)
    const tracked = payload instanceof ReadableStream ? trackEnd(payload) : undefined
    // A `Blob` goes to the `Response` as it is: a runtime sends it under its length, where it sends a stream chunked.
    let answer: Response
    try {
      answer = new Response(tracked?.stream ?? (payload as Exclude<SendPayload | Blob, ReadableStream>), {
        status: head.status,
        headers: headersOf(head),
      })
    } catch (err) {
      // Locked by now, so only this reader can cancel it.
      tracked?.abort(asError(err))
      throw err
    }

    // Registered once the `Response` exists, so one that refuses its head leaves nothing to cut.
    if (tracked === undefined) {
      hooks.sent(!request.signal.aborted)
    } else {
      hooks.cancelWith(reason => tracked.abort(reason))
      void tracked.ended.then(({ whole, failure }) => hooks.sent(whole && !request.signal.aborted, failure))
    }

    return answer
  },
}

/** As {@link fetchPlatform}, for `request()`: no socket, so seen as `http` from `127.0.0.1`. */
export const inProcessPlatform: ServerPlatform<Request, FetchContextPlatform, Response> = {
  ...fetchPlatform,
  requestLifetime: 'local',
  protocol: () => 'http',
  remoteAddress: () => '127.0.0.1',
  respond: (request, head, payload, hooks) => {
    const answer = fetchPlatform.respond(request, head, payload, hooks)
    // A whole body has been sent by now, and the close still waits for the hooks of its end.
    if (payload instanceof ReadableStream) {
      hooks.handedOver?.()
    }
    return answer
  },
}

// Read, or held by a reader that may be reading.
function bodyConsumed(request: Request): boolean {
  return request.bodyUsed || request.body?.locked === true
}

/** `hooks`, with a streamed answer cut when `signal` aborts, until it has been sent. */
function linkedTo(signal: AbortSignal, hooks: SendHooks): SendHooks {
  let onAbort: (() => void) | undefined

  return {
    sent: (whole, failure) => {
      if (onAbort !== undefined) {
        signal.removeEventListener('abort', onAbort)
      }
      hooks.sent(whole, failure)
    },
    cancelWith(cancel) {
      hooks.cancelWith(cancel)

      if (signal.aborted) {
        cancel(signal.reason as Error)
      } else {
        onAbort = () => cancel(signal.reason as Error)
        signal.addEventListener('abort', onAbort, { once: true })
      }
    },
  }
}

// The head's own object when every field has one value, so the runtime builds the headers in one call; name-value
// pairs once a field repeats, such as `set-cookie`.
function headersOf(head: ResponseHead): Readonly<Record<string, string>> | [string, string][] {
  const fields = head.headers

  for (const name in fields) {
    if (typeof fields[name] !== 'string') {
      return pairsOf(fields)
    }
  }

  return fields as Readonly<Record<string, string>>
}

function pairsOf(fields: ResponseHead['headers']): [string, string][] {
  const pairs: [string, string][] = []

  for (const name in fields) {
    const value = fields[name]

    if (typeof value === 'string') {
      pairs.push([name, value])
    } else {
      for (const item of value) {
        pairs.push([name, item])
      }
    }
  }

  return pairs
}

/**
 * `source` as a stream whose end is known: `ended` settles once it has been read to the end, or failed or been cancelled
 * by its reader. `abort` errors it, so a pending read on a locked stream fails too, which
 * `cancel()` on the stream could not do.
 */
function trackEnd(source: ReadableStream<Uint8Array>): { stream: ReadableStream<Uint8Array> } & Tracked {
  const reader = source.getReader()
  let end!: (how: Ended) => void
  const ended = new Promise<Ended>(resolve => {
    end = resolve
  })
  let controller!: ReadableStreamDefaultController<Uint8Array>

  const stream = new ReadableStream<Uint8Array>({
    start(c) {
      controller = c
    },
    async pull(c) {
      try {
        const { done, value } = await reader.read()

        if (done) {
          c.close()
          end({ whole: true })
        } else {
          c.enqueue(value)
        }
      } catch (err) {
        c.error(err)
        end({ whole: false, failure: err })
      }
    },
    cancel(reason) {
      end({ whole: false })
      return reader.cancel(reason)
    },
  })

  return {
    stream,
    ended,
    abort(reason) {
      try {
        controller.error(reason)
      } catch {
        // Already closed or errored: nothing is being sent.
      }
      void reader.cancel(reason).catch(() => undefined)
      end({ whole: false })
    },
  }
}
