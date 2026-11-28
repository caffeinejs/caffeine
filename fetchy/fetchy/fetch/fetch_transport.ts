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
import { isFormData, isFormDataLike } from '../internal/form_data.js'
import { isReplayable } from '../internal/replayable.js'
import type { FetchyRequest } from '../request.js'
import type { FetchyResponse } from '../response.js'
import type { Transport } from '../transport.js'

// Node's fetch is undici's. Given a FormData, it sends the parts again after a 307 or a 308 under a boundary its
// content-type does not name, and on Node 24 reads every part ahead of the server and leaves a part it cannot read as an
// unhandled rejection. Where it runs, the transport encodes the FormData itself; elsewhere fetch encodes it.
const UNDICI_FETCH = typeof process === 'object' && typeof process.versions?.undici === 'string'

// The escapes and line breaks of the HTML multipart/form-data encoding, as undici's fetch writes them.
function escapeQuoted(value: string): string {
  return value.replace(/\n/g, '%0A').replace(/\r/g, '%0D').replace(/"/g, '%22')
}

function normalizeLineBreaks(value: string): string {
  return value.replace(/\r?\n|\r/g, '\r\n')
}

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

function newBoundary(): string {
  const bytes = crypto.getRandomValues(new Uint8Array(16))

  return `----fetchy-${Array.from(bytes, byte => byte.toString(16).padStart(2, '0')).join('')}`
}

// Encodes a FormData of any implementation as undici's fetch does, apart from the boundary, into a Blob composed of the
// parts: fetch reads it as the connection takes it, and sends the same bytes again after a 307 or a 308. A part that is
// a Blob of another implementation would go in as text, and is refused. A body holding a part that makes its own bytes
// is left to fetch, which reads them through `stream()`: `undefined`.
function encodeFormData(form: FormData): { contentType: string; body: Blob } | undefined {
  const boundary = newBoundary()
  const parts: (string | Blob)[] = []

  for (const [name, value] of form as Iterable<[unknown, unknown]>) {
    const disposition = `--${boundary}\r\nContent-Disposition: form-data; name="${escapeQuoted(normalizeLineBreaks(String(name)))}"`

    if (typeof value === 'string') {
      parts.push(`${disposition}\r\n\r\n${normalizeLineBreaks(value)}\r\n`)
      continue
    }

    if (!(value instanceof Blob)) {
      throw new ErrFetchyInvalidMultipartBody(value, String(name))
    }

    if (!isPlainBlob(value)) {
      return undefined
    }

    // FormData names a Blob that is not a File "blob". As undici's fetch does, a File named '' gets no filename, which
    // makes it a text part.
    const filename = value instanceof File ? value.name : 'blob'

    parts.push(
      `${disposition}${filename ? `; filename="${escapeQuoted(filename)}"` : ''}\r\nContent-Type: ${value.type || 'application/octet-stream'}\r\n\r\n`,
      value,
      '\r\n',
    )
  }

  parts.push(`--${boundary}--\r\n`)

  return { contentType: `multipart/form-data; boundary=${boundary}`, body: new Blob(parts) }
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
 * The `RequestInit` a {@link FetchTransport} applies to every request: `redirect`, `credentials`, `mode`, `cache`,
 * `keepalive`, `referrer`, `referrerPolicy`. The request owns its method, headers, body and signal.
 *
 * `redirect: 'manual'` hands back a redirect response instead of following it: in a browser, an opaque one, with status
 * 0 and no `Location`. `redirect: 'error'` fails the call on a redirect, with an `ErrFetchyNetwork` where `fetch` gives
 * the failure no code, which `RetryInterceptor` retries as it does any network error; to stop at a redirect without a
 * retry, use `'manual'`. A cross-origin redirect drops `authorization` and `cookie` but keeps any other header, such as
 * `x-api-key`.
 */
export type FetchInit = Omit<
  RequestInit,
  'method' | 'headers' | 'body' | 'signal' | 'duplex' | 'window' | 'integrity' | 'dispatcher'
>

export interface FetchTransportOptions {
  /**
   * Sends each request, called as the global `fetch` is: with the request's URL and its `RequestInit`. Defaults to the
   * global `fetch`, looked up on each send. It must reject with a `TypeError` only for a network error, as `fetch`
   * does: one without a code fails the call as an `ErrFetchyNetwork`, which `RetryInterceptor` retries for a method in
   * `methods`. Pass options `RequestInit` cannot carry here, such as
   * `(url, init) => fetch(url, { ...init, dispatcher })`. Hand the init on whole: without its signal, the call's
   * timeout and a `Signal()` argument no longer end the call.
   */
  fetch?: (url: string, init: RequestInit) => Promise<Response>
  init?: FetchInit
  /**
   * The largest response body, counted in the bytes read after any content coding is decoded. A body past it fails with
   * `ErrFetchyResponseTooLarge`: a successful response whose `content-length` already says so fails before its body is
   * read, and an error status is handed back, its body failing when read. Each response counts on its own: a body
   * `RetryInterceptor` resumes with range requests can be larger as a whole. A response with a body and a status
   * outside 200 to 599 fails with `ErrFetchyInvalidResponse`. Unset, there is no limit. Set, a response with a body
   * comes back as a new `Response`: its `url` is empty, and its `redirected` and `type` are a new one's.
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

/**
 * Default `fetch()`-based {@link Transport}. Resolves with the {@link Response} `fetch` returns, or with a new one that
 * counts its body when `maxResponseSize` is set.
 *
 * On Node, a `FormData` body of any implementation is encoded by the transport rather than by
 * `fetch`: each part is read as the connection takes it, a file part that cannot be read fails the
 * call, and a 307 or a 308 sends every part again. A body holding a part that makes its own bytes,
 * by overriding `size` or `stream()`, is left to `fetch`, as every `FormData` is elsewhere. A part
 * that is a `Blob` or `File` of another implementation fails the call with
 * `ErrFetchyInvalidMultipartBody`.
 *
 * A `ReadableStream` body is sent as it is read. Browsers send one only over HTTP/2 or later, and
 * Firefox and Safari not at all.
 */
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

    if (typeof body === 'object' && body !== null && (isFormData(body) || isFormDataLike(body))) {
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
function sendThrough(
  send: (url: string, init: RequestInit) => Promise<Response>,
  request: FetchyRequest,
  init: RequestInit,
): Promise<Response> {
  let sent: Promise<Response>

  // A custom fetch may throw where fetch rejects: its failure takes the same path.
  try {
    sent = send(request.url, init)
  } catch (error) {
    sent = Promise.reject(error)
  }

  return sent.then(undefined, (error: unknown) => {
    if (!(error instanceof TypeError)) {
      throw error
    }

    if (!buildsRequest(request.url, init)) {
      throw new ErrFetchyInvalidRequest(request, error)
    }

    throw transportCodeOf(error) === undefined ? new ErrFetchyNetwork(request, error) : error
  })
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
