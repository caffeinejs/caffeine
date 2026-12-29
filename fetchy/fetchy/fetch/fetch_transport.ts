import { type ByteSize, formatBytes } from '@caffeinejs/std/bytes'
import { errMessage } from '@caffeinejs/std/err'

import {
  ErrFetchy,
  ErrFetchyInvalidMultipartBody,
  ErrFetchyInvalidRequest,
  ErrFetchyInvalidResponse,
  ErrFetchyNetwork,
  ErrFetchyResponseTooLarge,
  transportCodeOf,
} from '../errors.js'
import { discard } from '../internal/discard.js'
import { isAnyFormData, isFormData } from '../internal/form_data.js'
import { encodeMultipart } from '../internal/multipart.js'
import { isReplayable } from '../internal/replayable.js'
import type { FetchyRequest } from '../request.js'
import type { FetchyResponse } from '../response.js'
import type { Transport } from '../transport.js'

// Node's fetch is undici's. Given a FormData, it sends the parts again after a 307 or a 308 under a boundary its
// content-type does not name, and on Node 24 reads every part ahead of the server and leaves a part it cannot read as an
// unhandled rejection. Where it runs, the transport encodes the FormData itself; elsewhere fetch encodes it.
const UNDICI_FETCH = typeof process === 'object' && typeof process.versions?.undici === 'string'

// A Blob as the platform built it. One that overrides `size` or `stream()`, as a file made up as it is read does, holds
// other bytes than the ones a Blob composed of it would send.
function isPlainBlob(value: Blob): boolean {
  const prototype: unknown = Object.getPrototypeOf(value)

  return (
    (prototype === Blob.prototype || prototype === File.prototype) &&
    !Object.hasOwn(value, 'size') &&
    !Object.hasOwn(value, 'stream')
  )
}

// A FormData of any implementation as a Blob composed of its parts: fetch reads it as the connection takes it, and sends
// the same bytes again after a 307 or a 308. A body holding a part that makes its own bytes is left to fetch, which reads
// them through `stream()`: `undefined`.
function encodeFormData(form: FormData): { contentType: string; body: Blob } | undefined {
  const { contentType, parts } = encodeMultipart(form)

  return parts.every(part => typeof part === 'string' || isPlainBlob(part))
    ? { contentType, body: new Blob(parts) }
    : undefined
}

// fetch encodes a FormData of its own class only, and sends one of any other, undici's included, as the text
// "[object FormData]". Its parts go into one fetch encodes; a Blob of another implementation would go in as text too.
function toGlobalFormData(form: FormData): FormData {
  const copy = new FormData()

  for (const [name, value] of form as Iterable<[string, unknown]>) {
    if (typeof value !== 'string' && !(value instanceof Blob)) {
      throw new ErrFetchyInvalidMultipartBody(value, name)
    }

    copy.append(name, value)
  }

  return copy
}

/**
 * The `RequestInit` fields a {@link FetchTransport} applies to every request. A redirect to another origin keeps a
 * header such as `x-api-key`: set `redirect: 'manual'` when a request carries one.
 */
export type FetchInit = Omit<
  RequestInit,
  'method' | 'headers' | 'body' | 'signal' | 'duplex' | 'window' | 'integrity' | 'dispatcher'
>

export interface FetchTransportOptions {
  /**
   * Sends each request, in place of the global `fetch`. Hand the init on whole: without its signal, neither the call's
   * timeout nor a `Signal()` argument ends the call.
   */
  fetch?: (url: string, init: RequestInit) => Promise<Response>
  init?: FetchInit
  /**
   * The largest response body, once decoded, past which the read fails with `ErrFetchyResponseTooLarge`. Unset, there
   * is no limit.
   */
  maxResponseSize?: ByteSize
}

/**
 * Thrown by `new FetchTransport()` and `new FetchTransportFactory()` for an option out of range.
 */
export class ErrFetchyInvalidTransportOptions extends ErrFetchy {
  constructor(maxResponseSize: unknown) {
    super(
      errMessage(
        `Cannot apply FetchTransport options: maxResponseSize must be a whole number of bytes of 0 or more, got "${String(maxResponseSize)}"`,
      )
        .solutions('Pass a ByteSize such as 10 * MiB')
        .reference('@caffeinejs/fetchy', ErrFetchyInvalidTransportOptions)
        .build(),
      'ERR_FETCHY_INVALID_TRANSPORT_OPTIONS',
    )
    this.name = 'ErrFetchyInvalidTransportOptions'
  }
}

/** Sends requests with `fetch`. It is the {@link Transport} of a client that names none. */
export class FetchTransport implements Transport {
  readonly #fetch: FetchTransportOptions['fetch']
  readonly #init: FetchInit | undefined
  readonly #maxResponseSize: ByteSize | undefined

  /**
   * @throws {@link ErrFetchyInvalidTransportOptions} when `maxResponseSize` is not a whole number of bytes of 0 or more
   */
  constructor(options: FetchTransportOptions = {}) {
    const max = options.maxResponseSize

    if (max !== undefined && !(Number.isSafeInteger(max) && max >= 0)) {
      throw new ErrFetchyInvalidTransportOptions(max)
    }

    this.#fetch = options.fetch
    // A copy: every client of a FetchTransportFactory shares this transport, and the caller's object may change.
    this.#init = options.init === undefined ? undefined : { ...options.init }
    this.#maxResponseSize = max
  }

  send(request: FetchyRequest): Promise<FetchyResponse> {
    let body = request.body
    let headers = request.headers.record

    if (isAnyFormData(body)) {
      try {
        const encoded = UNDICI_FETCH ? encodeFormData(body) : undefined
        // No content-type or content-length set before the parts are encoded can be theirs, and an interceptor may have
        // set either: under a boundary the body does not use, or past its end, the call would fail or never end. The
        // request keeps them: a retry or an authentication follow-up sends that request again.
        const { 'content-type': _contentType, 'content-length': _contentLength, ...rest } = headers

        if (encoded === undefined) {
          body = isFormData(body) ? body : toGlobalFormData(body)
          headers = rest
        } else {
          body = encoded.body
          headers = { ...rest, 'content-type': encoded.contentType }
        }
      } catch (err) {
        return Promise.reject(err)
      }
    }

    const init: RequestInit = {
      ...this.#init,
      method: request.method,
      headers,
      body,
      signal: request.signal,
      // fetch refuses a stream body without it, and ignores it on any other.
      duplex: 'half',
    }
    const sent = sendThrough(this.#fetch ?? fetch, request, init)
    const max = this.#maxResponseSize

    return max === undefined ? sent : sent.then(response => bounded(response, request, max))
  }
}

// A fetch, called without a receiver, as a browser requires of its own, and given the URL and the init rather than a
// Request built first, which it would build again. It rejects with a TypeError both for a request it cannot build and
// for a network error: only then is the request built again, to tell them apart. A network error without a code becomes
// `ErrFetchyNetwork`; a coded one is classified further up, as is any failure of an aborted call.
async function sendThrough(
  send: (url: string, init: RequestInit) => Promise<Response>,
  request: FetchyRequest,
  init: RequestInit,
): Promise<Response> {
  // A custom fetch may throw where fetch rejects: its failure takes the same path.
  try {
    return await send(request.url, init)
  } catch (error) {
    if (!(error instanceof TypeError)) {
      throw error
    }

    if (!buildsRequest(request.url, init)) {
      throw new ErrFetchyInvalidRequest(request, error)
    }

    throw transportCodeOf(error) === undefined ? new ErrFetchyNetwork(request, error) : error
  }
}

// Whether the platform builds a Request from `init`: the checks fetch runs before it sends anything. A body fetch reads
// once, such as a stream, stands in as an empty stream: fetch has already read the one it was given. So a stream that
// was read before the send passes for a network failure, not for an invalid request.
function buildsRequest(url: string, init: RequestInit): boolean {
  const { body } = init

  try {
    new Request(url, {
      ...init,
      body: isReplayable(body) ? body : new ReadableStream(),
      signal: null,
    })
    return true
  } catch {
    return false
  }
}

// The response, its body counted as it is read. A body that content-length already says is too large is refused
// without reading it. A response with no body, such as a HEAD, 204 or 304, is left alone.
function bounded(response: Response, request: FetchyRequest, max: ByteSize): Response | Promise<never> {
  if (response.body === null) {
    return response
  }

  // HTTP's final statuses end at 599, as a Response's do: a server must not sidestep the limit with another one.
  if (response.status < 200 || response.status > 599) {
    return discard(response).then(() => {
      throw new ErrFetchyInvalidResponse(
        request,
        new RangeError(`The response status ${response.status} is outside 200 to 599`),
      )
    })
  }

  const tooLarge = (): ErrFetchyResponseTooLarge =>
    new ErrFetchyResponseTooLarge(
      request,
      new RangeError(`The response body is larger than maxResponseSize, ${formatBytes(max)}`),
    )
  const length = response.headers.get('content-length')

  // content-length counts the bytes on the wire: it says what is read only when no content coding changes them. A
  // cross-origin response hides its coding unless the server exposes it, so no coding seen there is no coding known. An
  // error status is handed back, its body counted: the status decides the call, whatever the body holds.
  if (response.ok && length !== null && Number(length) > max) {
    const encoding = response.headers.get('content-encoding')
    const identity = encoding === null ? response.type !== 'cors' : encoding.trim().toLowerCase() === 'identity'

    if (identity) {
      return discard(response).then(() => {
        throw tooLarge()
      })
    }
  }

  return new CountedResponse(response, response.body, max, tooLarge)
}

// The error a counted body failed with, once it did.
interface Overflow {
  error?: ErrFetchyResponseTooLarge
}

// A response whose body is counted as it is read, and fails past `max`. Chromium rejects a read of a body stream that
// errors midway with its own TypeError instead of the stream's error: each read puts back the error the count failed
// with.
class CountedResponse extends Response {
  readonly #overflow: Overflow

  override readonly arrayBuffer = (): Promise<ArrayBuffer> => this.#read(Response.prototype.arrayBuffer.call(this))
  override readonly blob = (): Promise<Blob> => this.#read(Response.prototype.blob.call(this))
  override readonly formData = (): Promise<FormData> => this.#read(Response.prototype.formData.call(this))
  override readonly json = (): Promise<unknown> => this.#read(Response.prototype.json.call(this))
  override readonly text = (): Promise<string> => this.#read(Response.prototype.text.call(this))

  constructor(
    response: Response,
    body: ReadableStream<Uint8Array>,
    max: ByteSize,
    tooLarge: () => ErrFetchyResponseTooLarge,
  ) {
    const overflow: Overflow = {}
    const reader = body.getReader()
    let count = 0
    // Pulled one chunk at a time: the body is read only as fast as the caller reads this one.
    const counted = new ReadableStream<Uint8Array>(
      {
        async pull(controller) {
          const { done, value } = await reader.read()

          if (done) {
            controller.close()
            return
          }

          count += value.byteLength

          if (count > max) {
            overflow.error = tooLarge()
            await reader.cancel(overflow.error)
            throw overflow.error
          }

          controller.enqueue(value)
        },
        cancel: reason => reader.cancel(reason),
      },
      { highWaterMark: 0 },
    )

    super(counted, {
      status: response.status,
      statusText: response.statusText,
      headers: response.headers,
    })
    this.#overflow = overflow
  }

  #read<T>(reading: Promise<T>): Promise<T> {
    return reading.catch((error: unknown) => {
      throw this.#overflow.error ?? error
    })
  }
}
