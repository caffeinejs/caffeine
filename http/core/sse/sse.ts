import { formatDuration, Second, type Duration } from '@caffeinejs/std/duration'
import { errMessage } from '@caffeinejs/std/err'

import type { IContext } from '../../context.js'
import { MediaType } from '../../media.js'
import { Responder, type ActionResult, type ResponderKit } from '../../response.js'
import { ErrInvalidPayloadType, isBytes, kOnClientLeave, releaseChunks } from '../server/answer.js'
import type { Context } from '../server/context.js'
import { configurationError, kindOf } from '../server/error.js'
import { isTimeout, MAX_TIMEOUT } from '../server/settings.js'

/** One server-sent event. A member left out is not written. */
export interface SSEEvent {
  /**
   * A string goes out as it is, one `data` line per line of it; any other value as its JSON.
   *
   * It is not written through the route's response schema, which leaves out what a JSON answer would not show: give it
   * only the fields its client may see.
   */
  readonly data?: unknown
  /** The event's type: what a client listens for. Without one, a client dispatches `message`. */
  readonly event?: string
  /** What a client sends back as `Last-Event-ID` when it reconnects. */
  readonly id?: string
  /** How long a client waits before it reconnects. */
  readonly retry?: Duration
  /** A comment, which a client ignores. */
  readonly comment?: string
}

export interface SSEOptions {
  /**
   * How long the stream may stay silent before a comment line is sent, so no proxy cuts it as idle. While the client
   * reads, the comment leaves once the stream was silent this long, and no later than twice that. 15 seconds by
   * default.
   */
  readonly keepAlive?: Duration
}

/** What {@link SSE} calls for its events, with the stream's signal. */
type SSESourceOf = (signal: AbortSignal) => AsyncIterable<SSEEvent | string>

const DEFAULT_KEEP_ALIVE: Duration = 15 * Second
const PREAMBLE = ':\n\n'
const DONE: IteratorReturnResult<undefined> = { done: true, value: undefined }

/**
 * Sends the events `events` yields as server-sent events under `text/event-stream`, one event per chunk the connection
 * can take.
 *
 * The stream opens when the handler returns, before the first event: a failure that must answer as an HTTP error
 * belongs in the handler before `return SSE(...)`, and a failure in the source cuts the stream. A string is an event's
 * data. `events` is called when the first event is read, never when the client left before it, with a signal that
 * aborts when the stream should end: the client left, the source ended, or the server began closing. Pass it to what
 * the source waits on. While the server closes, what the source still yields is sent, and a source that never ends
 * holds the close until its budget.
 *
 * The type stands over the route's, and a `Content-Length` is dropped. `Cache-Control` and `X-Accel-Buffering` are set
 * unless the handler set them.
 *
 * @throws ErrConfiguration for a `keepAlive` that is not a duration above 0 and at most 2,147,483,647 milliseconds.
 *
 * @example
 * ```ts
 * .get('/events').handler(() =>
 *   SSE(async function* (signal) {
 *     for await (const order of orders.watch(signal)) {
 *       yield { event: 'order', id: order.id, data: order }
 *     }
 *   }),
 * )
 * ```
 */
export function SSE(
  events: (signal: AbortSignal) => AsyncIterable<SSEEvent | string>,
  options?: SSEOptions,
): Responder {
  // Checked before the default: an explicit `null` is refused, not taken as missing.
  if (options?.keepAlive !== undefined && !isTimeout(options.keepAlive)) {
    throw configurationError(
      `Cannot build SSE(): "keepAlive" must be a duration above 0 and at most ${formatDuration(MAX_TIMEOUT)}`,
      'Give a duration such as 15 * Second',
    )
  }

  return new SSEResult(events, options?.keepAlive ?? DEFAULT_KEEP_ALIVE)
}

class SSEResult extends Responder {
  constructor(
    readonly events: SSESourceOf,
    readonly keepAlive: Duration,
  ) {
    super()
  }

  respond(ctx: IContext, kit: ResponderKit): ActionResult {
    ctx.header('content-type', MediaType.TEXT_EVENT_STREAM)
    ctx.removeHeader('content-length')
    if (!ctx.hasHeader('cache-control')) {
      ctx.header('cache-control', 'no-store, no-transform')
    }
    if (!ctx.hasHeader('x-accel-buffering')) {
      ctx.header('x-accel-buffering', 'no')
    }
    const context = ctx as unknown as Context
    return new SSEBody(this.events, this.keepAlive, kit.closing, listener => context[kOnClientLeave](listener))
  }
}

type Settled = { readonly result: IteratorResult<SSEEvent | string> } | { readonly error: unknown }

class SSEBody implements AsyncIterableIterator<string> {
  readonly #events: SSESourceOf
  readonly #keepAlive: Duration
  readonly #closing: AbortSignal
  readonly #onClientLeave: (listener: () => void) => () => void
  #unwatchClient: (() => void) | undefined
  readonly #stream = new AbortController()
  #iterator: AsyncIterator<SSEEvent | string> | undefined
  #reading = false
  #settled: Settled | undefined
  #wake: (() => void) | undefined
  #timer: ReturnType<typeof setTimeout> | undefined
  #started = false
  #released = false
  #wrote = false
  // The server began closing: the source is told, and the stream goes on until the source ends.
  readonly #onClosing = (): void => this.#stream.abort()
  #left = false
  // The client left, whether or not its body is cancelled: the source is told, no comment is sent to nobody, and a
  // waiting pull wakes to let go of the source.
  readonly #onClientLeft = (): void => {
    this.#left = true
    clearTimeout(this.#timer)
    this.#stream.abort()
    this.#wake?.()
  }

  constructor(
    events: SSESourceOf,
    keepAlive: Duration,
    closing: AbortSignal,
    onClientLeave: (listener: () => void) => () => void,
  ) {
    this.#events = events
    this.#keepAlive = keepAlive
    this.#closing = closing
    this.#onClientLeave = onClientLeave
  }

  [Symbol.asyncIterator](): this {
    return this
  }

  async next(): Promise<IteratorResult<string>> {
    if (this.#released) {
      return DONE
    }
    if (!this.#started) {
      // The first chunk, always: it carries the head out before the source is opened. Nothing is armed yet: a body
      // taken back after this chunk is not always released.
      this.#started = true
      return { done: false, value: PREAMBLE }
    }

    if (this.#iterator === undefined) {
      this.#start()
      if (this.#left) {
        // Gone before the source was opened: its function is never called.
        this.#release()
        return DONE
      }
    }

    try {
      // Opened and read before any await, so both run in the request frame this call was made in. Called unbound: the
      // function's `this` is never this body.
      const events = this.#events
      this.#iterator ??= events(this.#stream.signal)[Symbol.asyncIterator]()
      if (!this.#reading && this.#settled === undefined) {
        this.#read(this.#iterator)
      }
    } catch (err) {
      this.#release(err)
      throw err
    }

    if (this.#settled === undefined) {
      await new Promise<void>(resolve => {
        this.#wake = resolve
      })
      this.#wake = undefined
    }
    if (this.#released) {
      return DONE
    }
    if (this.#left) {
      // Released here, in the frame of the request this pull serves.
      this.#release()
      return DONE
    }

    const settled = this.#settled
    if (settled === undefined) {
      // Woken by the timer: the stream was silent for a whole period.
      return { done: false, value: PREAMBLE }
    }
    this.#settled = undefined
    if ('error' in settled) {
      this.#release(settled.error)
      throw settled.error
    }
    if (settled.result.done === true) {
      this.#release()
      return DONE
    }

    try {
      const chunk = encodeEvent(settled.result.value)
      this.#wrote = true
      return { done: false, value: chunk }
    } catch (err) {
      this.#release(err)
      throw err
    }
  }

  return(reason?: unknown): Promise<IteratorResult<string>> {
    this.#release(reason)
    return Promise.resolve(DONE)
  }

  // The body is being sent: it listens for the server closing and the client leaving, and keeps the stream alive.
  #start(): void {
    this.#listen(this.#closing, this.#onClosing)
    // Called at once for a client already gone.
    this.#unwatchClient = this.#onClientLeave(this.#onClientLeft)
    if (!this.#left) {
      this.#arm()
    }
  }

  #listen(signal: AbortSignal, onAbort: () => void): void {
    if (signal.aborted) {
      onAbort()
    } else {
      signal.addEventListener('abort', onAbort, { once: true })
    }
  }

  // One handler per read, however many keep-alive periods pass before it settles.
  #read(iterator: AsyncIterator<SSEEvent | string>): void {
    this.#reading = true
    const settle = (settled: Settled): void => {
      this.#reading = false
      this.#settled = settled
      this.#wake?.()
    }
    // `next()` runs now, in the caller's frame; one that throws at once settles as one that rejects.
    Promise.try(() => iterator.next()).then(
      result => settle({ result }),
      (error: unknown) => settle({ error }),
    )
  }

  // A chained setTimeout. A period with an event only clears the mark; a silent one wakes a waiting pull.
  #arm(): void {
    this.#timer = setTimeout(() => {
      if (this.#wrote) {
        this.#wrote = false
      } else if (this.#settled === undefined) {
        this.#wake?.()
      }
      this.#arm()
    }, Math.ceil(this.#keepAlive))
  }

  // Ends the stream and lets go of the source. Called from `next()` and `return()` only: in the request frame.
  #release(reason?: unknown): void {
    if (this.#released) {
      return
    }
    this.#released = true
    clearTimeout(this.#timer)
    this.#closing.removeEventListener('abort', this.#onClosing)
    this.#unwatchClient?.()
    this.#stream.abort(reason)
    this.#wake?.()

    const iterator = this.#iterator
    if (iterator === undefined) {
      return
    }
    // Not awaited: a source paused at an `await` must not hold the cancel.
    void releaseChunks(iterator, reason)
  }
}

const LINE_BREAK = /\r\n|\r|\n/

function refusal(first: string, solution: string): ErrInvalidPayloadType {
  return new ErrInvalidPayloadType(
    errMessage(`Cannot send a server-sent event: ${first}`)
      .solutions(solution)
      .reference('@caffeinejs/http', ErrInvalidPayloadType)
      .build(),
  )
}

function dataLines(text: string): string {
  if (!text.includes('\r') && !text.includes('\n')) {
    return `data: ${text}\n`
  }

  let lines = ''
  for (const part of text.split(LINE_BREAK)) {
    lines += `data: ${part}\n`
  }
  return lines
}

/** Whether `value` is an object literal or an object with no prototype. */
function isPlainObject(value: unknown): value is Record<PropertyKey, unknown> {
  if (typeof value !== 'object' || value === null) {
    return false
  }

  const proto: unknown = Object.getPrototypeOf(value)
  return proto === Object.prototype || proto === null
}

/** The event-stream text of one event. */
function encodeEvent(message: unknown): string {
  if (typeof message === 'string') {
    return `${dataLines(message)}\n`
  }

  if (!isPlainObject(message)) {
    const kind = message === undefined ? 'undefined' : kindOf(message)
    throw refusal(
      `it is ${kind}, not text or a plain event object`,
      'Yield a string, or an event such as { data: value }',
    )
  }

  // Its own members only: an inherited one is not part of the event.
  const field = (key: string): unknown => (Object.hasOwn(message, key) ? message[key] : undefined)
  const text =
    commentLines(field('comment')) +
    eventLine(field('event')) +
    idLine(field('id')) +
    retryLine(field('retry')) +
    dataField(field('data'))

  if (text === '') {
    throw refusal('it has no member', 'Give the event data, an id, a retry or a comment')
  }

  return `${text}\n`
}

function commentLines(comment: unknown): string {
  if (comment === undefined) {
    return ''
  }
  if (typeof comment !== 'string') {
    throw refusal('"comment" must be a string', 'Give the comment as text')
  }

  let lines = ''
  for (const part of comment.split(LINE_BREAK)) {
    lines += `: ${part}\n`
  }
  return lines
}

function eventLine(event: unknown): string {
  if (event === undefined) {
    return ''
  }
  if (typeof event !== 'string' || event.includes('\r') || event.includes('\n')) {
    throw refusal(
      '"event" must be a string without a line break',
      'Give the event a name of one line, such as "message"',
    )
  }
  return `event: ${event}\n`
}

function idLine(id: unknown): string {
  if (id === undefined) {
    return ''
  }
  if (typeof id !== 'string' || id.includes('\r') || id.includes('\n') || id.includes('\0')) {
    throw refusal(
      '"id" must be a string without a line break or a NUL',
      'Give the event an id of one line, such as a sequence number as text',
    )
  }
  return `id: ${id}\n`
}

function retryLine(retry: unknown): string {
  if (retry === undefined) {
    return ''
  }
  if (typeof retry !== 'number' || !Number.isFinite(retry) || retry < 0 || !Number.isSafeInteger(Math.ceil(retry))) {
    throw refusal('"retry" must be a duration of 0 or more', 'Give a duration such as 5 * Second')
  }
  return `retry: ${Math.ceil(retry)}\n`
}

function dataField(data: unknown): string {
  if (data === undefined) {
    return ''
  }
  return typeof data === 'string' ? dataLines(data) : `data: ${jsonOf(data)}\n`
}

function jsonOf(data: unknown): string {
  let json: string | undefined
  if (!isBytes(data)) {
    try {
      json = JSON.stringify(data)
    } catch {
      // The error is dropped: it may quote a value.
    }
  }
  if (json === undefined) {
    throw refusal('"data" has no JSON form', 'Give data a string or a value JSON.stringify accepts')
  }
  return json
}
