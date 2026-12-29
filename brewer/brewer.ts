import { discard } from './_discard.js'
import { encodeParam } from './_path.js'
import { authenticate, MAX_FOLLOW_UPS, type Answering, type Authenticator } from './authenticator.js'
import { fileOf, filenameOf } from './download.js'
import { eventsOf } from './events.js'
import type { FileHelpers } from './files.js'
import { formData } from './form.js'
import { intercept, type Interceptor } from './interceptor.js'
import type { HeaderValues, RawBody } from './platform.js'
import { progress } from './progress.js'
import type { BrewClient } from './tree.js'
import { buildQuery, fillPath, joinURL } from './url.js'
import { isVerb } from './verbs.js'

/** How the client reaches the server, and what every request starts from. */
export interface BrewOptions extends Omit<RequestInit, 'method' | 'body' | 'headers'> {
  /**
   * Headers sent with every request. A function is called for each request, so it can return the current token, and a
   * name given `undefined` is left out.
   */
  headers?: HeaderValues | (() => HeaderValues | Promise<HeaderValues>)

  /**
   * Replaces the `fetch` the client calls: the global one, or the application's own `request`. With interceptors or an
   * authenticator it is called with one `Request`, and otherwise with a URL and an init.
   */
  fetch?: Requestable['request']

  /** Run around every request, the first listed outermost. Outside a browser they need a base URL with an origin. */
  interceptors?: readonly Interceptor[]

  /** Answers a 401 with a follow-up request that carries credentials. */
  authenticator?: Authenticator

  /** The most follow-ups the authenticator may send in one call, 3 by default. */
  maxFollowUps?: number
}

/**
 * Anything that answers a request in process and takes `fetch`'s arguments, such as a running application or a stub.
 */
export interface Requestable {
  request(input: Request | string | URL, options?: RequestInit): Promise<Response>
}

/** Where a client built over a {@link Requestable} addresses its requests, since there is no origin to speak of. */
const IN_PROCESS_ORIGIN = 'http://localhost'

/** What the root answers beside its routes, under the names `FileHelpers` gives them. */
const fileHelpers: FileHelpers = {
  $file: fileOf,
  $filename: filenameOf,
  $progress: progress,
  $formData: formData,
  $events: eventsOf as FileHelpers['$events'],
}

/** The bodies `fetch` sends as they are, by the brand each carries whatever realm made it. */
const RAW_BODIES = new Set(['Blob', 'File', 'FormData', 'URLSearchParams', 'ArrayBuffer', 'ReadableStream'])

/** What one call adds on top of the client's own options. */
interface RequestArgs {
  params?: Record<string, unknown>
  query?: unknown
  body?: unknown
  headers?: HeaderValues
  [key: string]: unknown
}

/**
 * A typed client for an application or a router, given its URL or the application itself. Read a route as properties,
 * call a segment to fill a path parameter, and send with the verb.
 *
 * @example
 * ```ts
 * const client = brewer<App>('http://localhost:3000')
 * const res = await client.pets({ id: 1 }).get()
 * ```
 */
export function brewer<T>(baseURL: string, options?: BrewOptions): BrewClient<T>
export function brewer<T extends Requestable>(target: T, options?: BrewOptions): BrewClient<T>
export function brewer<T>(target: Requestable, options?: BrewOptions): BrewClient<T>
export function brewer<T>(target: string | Requestable, options: BrewOptions = {}): BrewClient<T> {
  if (typeof target === 'string') {
    return node(target, options, [], undefined) as BrewClient<T>
  }

  // Bound, because a target's `request` may read what it serves off `this`.
  const resolved: BrewOptions = { ...options, fetch: options.fetch ?? target.request.bind(target) }

  return node(IN_PROCESS_ORIGIN, resolved, [], undefined) as BrewClient<T>
}

/** A segment the proxy walked: a name as written, or a path parameter, encoded when the request is sent. */
type Segment = string | { readonly name: string; readonly value: unknown }

// A node of the proxy: the segments walked so far, and the method once a verb has been read. Its target is the call
// itself — to supply a parameter, or to send the request — so one object can be both called and indexed.
function node(
  baseURL: string,
  options: BrewOptions,
  segments: readonly Segment[],
  method: string | undefined,
): unknown {
  const call = (init: Record<string, unknown> = {}): unknown => {
    if (method !== undefined) {
      return send(baseURL, options, () => pathOf(segments), method, init)
    }

    // A parameter segment binds exactly one name, so the single value is unambiguous — which is what lets the
    // runtime stay this small: it never has to know the path shape the types know. An optional parameter given
    // no value adds no segment, as `fillPath` leaves it out.
    const [name, value] = Object.entries(init)[0] ?? ['', undefined]
    if (value === undefined || value === null) {
      return node(baseURL, options, segments, method)
    }

    return node(baseURL, options, [...segments, { name, value }], method)
  }

  return new Proxy(call, {
    get(_target, prop) {
      // Nor `then`: whatever is awaited is asked for it, and a node answering it would be taken for a promise that
      // never settles.
      if (typeof prop !== 'string' || prop === 'then') {
        return undefined
      }

      if (segments.length === 0) {
        // The escape hatch, only ever reachable from the root — a nested `$request` would have segments to ignore.
        // Upper-cased because `fetch` normalises only the six methods the standard names, and a route may be
        // declared in lower case.
        if (prop === '$request') {
          return (verb: string, path: string, init: RequestArgs = {}) =>
            send(baseURL, options, () => fillPath(path, init.params), verb.toUpperCase(), init)
        }

        if (Object.hasOwn(fileHelpers, prop)) {
          return fileHelpers[prop as keyof FileHelpers]
        }
      }

      if (method === undefined && isVerb(prop)) {
        return node(baseURL, options, segments, prop.toUpperCase())
      }

      return node(baseURL, options, [...segments, prop], method)
    },
  })
}

/** The path the segments spell, each parameter encoded. */
function pathOf(segments: readonly Segment[]): string {
  // How the route reads — `/users/:id` — named by a value the path refuses to carry.
  const route = `/${segments.map(segment => (typeof segment === 'string' ? segment : marker(segment.name))).join('/')}`
  const parts = segments.map(segment =>
    typeof segment === 'string' ? segment : encodeParam(route, segment.name, segment.value),
  )

  return `/${parts.join('/')}`
}

function marker(name: string): string {
  return name === '*' ? '*' : `:${name}`
}

// The path is built here, inside the promise, so a path the call cannot fill rejects like any other failure.
async function send(
  baseURL: string,
  options: BrewOptions,
  path: () => string,
  method: string,
  init: RequestArgs,
): Promise<Response> {
  const { params: _params, query, body, headers, ...rest } = init
  const url = `${joinURL(baseURL, path())}${buildQuery(query)}`
  // A body given as a function is a stream it opens when the request is sent.
  const opens = typeof body === 'function'
  const brand = opens ? 'ReadableStream' : brandOf(body)

  const merged = headersOf(await resolveHeaders(options.headers))
  const own = headersOf(headers)

  // A Blob that knows its type goes under it: the client's content type is a default for a body that has none, and
  // only the call itself may name another.
  if ((brand === 'Blob' || brand === 'File') && (body as Blob).type !== '' && !own.has('content-type')) {
    merged.delete('content-type')
  }

  for (const [key, value] of own) {
    merged.set(key, value)
  }

  // A body the platform already knows how to send is passed through untouched, so an upload keeps its own
  // content type and its own encoding. Everything else is JSON.
  let payload: RawBody | undefined
  if (body !== undefined && body !== null && !opens) {
    if (isRawBody(body, brand)) {
      payload = body
    } else {
      payload = JSON.stringify(body)
      if (!merged.has('content-type')) {
        merged.set('content-type', 'application/json')
      }
    }
  }

  // The platform writes the content type of a form it encodes, a multipart boundary included, so one set by hand
  // could only replace it with something the server cannot read.
  if (brand === 'FormData' || brand === 'URLSearchParams') {
    merged.delete('content-type')
  }

  const {
    headers: _clientHeaders,
    fetch: fetchImpl,
    interceptors = [],
    authenticator,
    maxFollowUps = MAX_FOLLOW_UPS,
    ...clientRest
  } = options

  // `duplex` is not in the DOM lib's `RequestInit`, so the init is typed with it rather than passed as a literal.
  const request: RequestInit & { duplex?: 'half' } = { ...clientRest, ...rest, method, headers: merged }

  // A stream is sent as it is read, which fetch does only for a request it is told is half duplex.
  if (brand === 'ReadableStream') {
    request.duplex = 'half'
  }

  // The body of one send: a function opens its stream anew, and anything else is extracted again from what the call
  // gave, so a follow-up never needs a copy held in memory.
  const bodyOf = (): RequestInit['body'] =>
    opens ? opened(body as Opener, request.signal) : (payload as RequestInit['body'])

  const transport = fetchImpl ?? globalThis.fetch

  if (interceptors.length === 0 && authenticator === undefined) {
    return transport(url, { ...request, body: bodyOf() })
  }

  // Each call builds its own `Request`, so what an interceptor sets on one never reaches another.
  const first = new Request(url, { ...request, body: bodyOf() })
  const deliver = (sent: Request) => transport(sent)

  if (authenticator === undefined) {
    return untilAborted(intercept(interceptors, deliver)(first), request.signal)
  }

  // A stream passed as the body was read as it was sent, so no copy can carry it.
  const oneShot = brand === 'ReadableStream' && !opens

  const answering: Answering = {
    authenticator,
    limit: maxFollowUps,
    signal: request.signal,
    oneShot,
    copy(sent, sentHeaders) {
      if (oneShot) {
        return new Request(url, { ...request, headers: sentHeaders })
      }

      // A form encoded anew is written under a boundary of its own, which the platform names only when no type is set.
      if (brand === 'FormData') {
        sentHeaders.delete('content-type')
      }

      // Built on `sent` rather than cloned: a clone would hold the body in memory and drop what the platform keeps on
      // the request beside the standard fields, such as Node's dispatcher.
      const again: RequestInit & { duplex?: 'half' } = { headers: sentHeaders, body: bodyOf(), duplex: request.duplex }

      return new Request(sent, again)
    },
  }

  return untilAborted(authenticate(first, interceptors, deliver, answering), request.signal)
}

// The call as its caller sees it: rejected with the signal's reason the moment it aborts, whatever an interceptor still
// waits on. What is left winds down on the same signal: a response it still resolves with is cancelled, and a failure
// it still rejects with is nobody's to handle.
function untilAborted(call: Promise<Response>, signal: AbortSignal | null | undefined): Promise<Response> {
  if (signal === null || signal === undefined) {
    return call
  }

  return new Promise<Response>((resolve, reject) => {
    const abort = (): void => {
      reject(signal.reason)
      call.then(
        response => discard(response),
        () => undefined,
      )
    }

    if (signal.aborted) {
      abort()
      return
    }

    signal.addEventListener('abort', abort, { once: true })
    call.then(
      response => {
        signal.removeEventListener('abort', abort)
        resolve(response)
      },
      (error: unknown) => {
        signal.removeEventListener('abort', abort)
        reject(error)
      },
    )
  })
}

/** A body given as a function: what it returns is the stream to send. */
type Opener = () => ReadableStream<Uint8Array> | Promise<ReadableStream<Uint8Array>>

// A stream that calls `open` on its first read, not before: a request built and never sent opens nothing. A high-water
// mark of 0 keeps the stream from pulling ahead of its reader. Once open, the call's signal cancels what it opened:
// Node's fetch stops reading a request body it aborts without cancelling it, which would leave a file or a socket open.
function opened(open: Opener, signal: AbortSignal | null | undefined): ReadableStream<Uint8Array> {
  let reader: ReadableStreamDefaultReader<Uint8Array> | undefined
  // A cancel that came while `open` was running: what it opened is cancelled as it arrives, with the same reason.
  let cancelled: { reason: unknown } | undefined
  const release = (): void => {
    reader?.cancel(signal?.reason).catch(() => undefined)
  }
  const settle = (): void => signal?.removeEventListener('abort', release)

  return new ReadableStream<Uint8Array>(
    {
      async pull(controller) {
        try {
          if (reader === undefined) {
            reader = (await open()).getReader()
            if (cancelled !== undefined) {
              await reader.cancel(cancelled.reason)
              return
            }
            signal?.addEventListener('abort', release, { once: true })
            if (signal?.aborted) {
              release()
            }
          }

          const { done, value } = await reader.read()
          if (done) {
            settle()
            controller.close()
          } else {
            controller.enqueue(value)
          }
        } catch (error) {
          settle()
          throw error
        }
      },
      cancel: reason => {
        settle()
        cancelled = { reason }
        return reader?.cancel(reason)
      },
    },
    { highWaterMark: 0 },
  )
}

function resolveHeaders(headers: BrewOptions['headers']): HeaderValues | Promise<HeaderValues> | undefined {
  return typeof headers === 'function' ? headers() : headers
}

/** Headers from any shape a client or a call gives them in, a name given no value left out, as the query does. */
function headersOf(values: HeaderValues | undefined): Headers {
  // Pairs, whoever made them: a `Headers` from another realm or library is not `instanceof Headers`, but iterates.
  if (values === undefined || Symbol.iterator in values) {
    return new Headers(values)
  }

  const headers = new Headers()
  for (const [name, value] of Object.entries(values)) {
    if (value !== undefined && value !== null) {
      headers.append(name, value)
    }
  }

  return headers
}

function isRawBody(body: unknown, brand: string): body is RawBody {
  return typeof body === 'string' || ArrayBuffer.isView(body) || RAW_BODIES.has(brand)
}

// What a value is by the brand it carries, not the class it came from: `instanceof` knows only this realm's classes,
// and a body made in an iframe, or in a window this one opened, would fail it and go as JSON.
function brandOf(value: unknown): string {
  return Object.prototype.toString.call(value).slice(8, -1)
}
