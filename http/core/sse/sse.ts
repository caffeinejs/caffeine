import { formatDuration, Second, type Duration } from '@caffeinejs/std/duration'

import type { IContext } from '../../context.js'
import { MediaType } from '../../media.js'
import { Responder, type ActionResult, type ResponderKit } from '../../response.js'
import {
  discardChunk,
  isChunkSource,
  isStream,
  kOnClientLeave,
  openNested,
  releaseChunks,
  type OpenSource,
} from '../server/answer.js'
import type { Context } from '../server/context.js'
import { configurationError } from '../server/error.js'
import { isTimeout, MAX_TIMEOUT } from '../server/settings.js'
import { encodeEvent, Frame, isPlainObject } from './_encode.js'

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

declare const kSSEFrame: unique symbol
/** An event an {@link SSEChannel} encoded for its subscribers. Nothing else makes one. */
export interface SSEFrame {
  /** The event's id, to tell an event already sent from a new one. */
  readonly id: string | undefined
  readonly [kSSEFrame]: never
}

/** What {@link SSE} reads its events from, one at a time, as the response is written. */
export type SSESource =
  | AsyncIterable<SSEEvent | SSEFrame | string>
  | Generator<SSEEvent | SSEFrame | string, unknown, unknown>

export interface SSEOptions {
  /**
   * How long the stream may stay silent before a comment line is sent, so no proxy cuts it as idle. While the client
   * reads, the comment leaves once the stream was silent this long, and no later than twice that. 15 seconds by
   * default.
   */
  readonly keepAlive?: Duration
}

const DEFAULT_KEEP_ALIVE: Duration = 15 * Second
const PREAMBLE = ':\n\n'
const DONE: IteratorReturnResult<undefined> = { done: true, value: undefined }
// Keeps a byte order mark that starts the id: it is part of what the client sent.
const DECODER = new TextDecoder('utf-8', { ignoreBOM: true })

/**
 * Sends `events` as server-sent events under `text/event-stream`, one event per chunk the connection can take.
 *
 * The stream opens when the handler returns, before the first event: a failure that must answer as an HTTP error
 * belongs in the handler before `return SSE(...)`, and a failure in the source cuts the stream. A string is an event's
 * data. A function is called when the first event is read, with a signal that aborts when the stream should end: the
 * client left, the source ended, or the server began closing. Pass it to what the source waits on. While the server
 * closes, what the source still yields is sent, and a source that never ends holds the close until its budget.
 *
 * The type stands over the route's, and a `Content-Length` is dropped. `Cache-Control` and `X-Accel-Buffering` are set
 * unless the handler set them.
 *
 * @throws ErrConfiguration for events that are neither a source nor a function, and for options that are not an object
 *   with a `keepAlive` above 0.
 *
 * @example
 * ```ts
 * const room = new SSEChannel()
 *
 * .get('/events').handler(() =>
 *   SSE(async function* (signal) {
 *     for await (const frame of room.subscribe(signal)) {
 *       yield frame
 *     }
 *   }),
 * )
 * ```
 */
export function SSE(events: SSESource | ((signal: AbortSignal) => SSESource), options?: SSEOptions): Responder {
  if (typeof events !== 'function' && !isSource(events)) {
    throw notASource()
  }

  if (options !== undefined) {
    if (!isPlainObject(options as unknown)) {
      throw configurationError(
        'Cannot build SSE(): its options are not an object',
        'Pass options such as { keepAlive: 15 * Second }',
      )
    }
    if (Reflect.ownKeys(options).some(key => key !== 'keepAlive')) {
      throw configurationError(
        'Cannot build SSE(): its options have a member that is not "keepAlive"',
        'Pass only keepAlive, such as { keepAlive: 15 * Second }',
      )
    }
    if (options.keepAlive !== undefined && !isTimeout(options.keepAlive)) {
      throw configurationError(
        `Cannot build SSE(): "keepAlive" must be a duration above 0 and at most ${formatDuration(MAX_TIMEOUT)}`,
        'Give a duration such as 15 * Second',
      )
    }
  }

  return new SSEResult(events, options?.keepAlive ?? DEFAULT_KEEP_ALIVE)
}

/**
 * The id of the last event the client received, which it sends as `Last-Event-ID` when it reconnects: as the client
 * sent it, decoded as UTF-8, whatever a route's header schema makes of the header. `undefined` when the request carries
 * none.
 *
 * It comes from the client and is untrusted input: validate it before it reaches a query or a log.
 */
export function lastEventID(ctx: IContext<object, object, object, object, object, unknown>): string | undefined {
  const value = (ctx as unknown as Context).req.wireHeader('last-event-id')
  if (value === undefined) {
    return undefined
  }

  // A header value is a byte string: each code unit is one byte the client sent.
  let ascii = true
  for (let i = 0; i < value.length; i++) {
    const unit = value.charCodeAt(i)
    if (unit > 0xff) {
      // Not a byte string: decoded already.
      return value
    }
    if (unit >= 0x80) {
      ascii = false
    }
  }

  return ascii ? value : DECODER.decode(Uint8Array.from(value, char => char.charCodeAt(0)))
}

function isSource(value: unknown): value is SSESource {
  return typeof value === 'object' && value !== null && (isChunkSource(value) || isStream(value))
}

function notASource(): Error {
  return configurationError(
    'Cannot build SSE(): its events are not an async iterable, a generator or a function that returns one',
    'Pass an async generator function, such as SSE(async function* () { yield { data: 1 } })',
  )
}

class SSEResult extends Responder {
  constructor(
    readonly events: SSESource | ((signal: AbortSignal) => SSESource),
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

type Settled = { readonly result: IteratorResult<unknown> } | { readonly error: unknown }

class SSEBody implements AsyncIterableIterator<string | Uint8Array> {
  readonly #events: SSESource | ((signal: AbortSignal) => SSESource)
  readonly #keepAlive: Duration
  readonly #closing: AbortSignal
  readonly #onClientLeave: (listener: () => void) => () => void
  #unwatchClient: (() => void) | undefined
  readonly #stream = new AbortController()
  #opened: OpenSource | undefined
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
    events: SSESource | ((signal: AbortSignal) => SSESource),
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

  async next(): Promise<IteratorResult<string | Uint8Array>> {
    if (this.#released) {
      return DONE
    }
    if (!this.#started) {
      // The first chunk, always: it carries the head out before the source is opened. Nothing is armed yet: a body
      // taken back after this chunk is not always released.
      this.#started = true
      return { done: false, value: PREAMBLE }
    }

    if (this.#opened === undefined) {
      this.#start()
      if (this.#left) {
        // Gone before the source was opened: a function is never called, and what was handed over is let go here, in
        // the frame of the request this pull serves.
        this.#release()
        return DONE
      }
    }

    try {
      // Opened and read before any await, so both run in the request frame this call was made in.
      this.#opened ??= this.#open()
      if (!this.#reading && this.#settled === undefined) {
        this.#read(this.#opened.iterator)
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

    const value = settled.result.value
    try {
      // A frame's bytes are shared by every subscriber: each delivery gets its own copy.
      const chunk = Frame.is(value) ? value.bytes() : encodeEvent(value)
      this.#wrote = true
      return { done: false, value: chunk }
    } catch (err) {
      this.#release(err)
      try {
        // The refused item may hold a stream of its own.
        discardChunk(value)
      } catch {
        // An item that cannot be read holds nothing to let go of.
      }
      throw err
    }
  }

  return(reason?: unknown): Promise<IteratorResult<string | Uint8Array>> {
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

  #open(): OpenSource {
    const events = this.#events
    const source = typeof events === 'function' ? events(this.#stream.signal) : events
    const opened = isSource(source) ? openNested(source) : undefined
    if (opened === undefined) {
      throw notASource()
    }
    return opened
  }

  // One handler per read, however many keep-alive periods pass before it settles.
  #read(iterator: OpenSource['iterator']): void {
    this.#reading = true
    const settle = (settled: Settled): void => {
      this.#reading = false
      this.#settled = settled
      this.#wake?.()
    }
    let step: IteratorResult<unknown> | Promise<IteratorResult<unknown>>
    try {
      step = iterator.next()
    } catch (error) {
      this.#reading = false
      throw error
    }
    Promise.resolve(step).then(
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

    const opened = this.#opened
    if (opened === undefined) {
      // Never opened: a source handed over as it is still has a stream or an iterator to close.
      if (typeof this.#events !== 'function') {
        discardChunk(this.#events)
      }
      return
    }
    try {
      opened.close?.(reason)
    } catch {
      // The source is dropped; nothing can answer for it.
    }
    // Not awaited: a source paused at an `await` must not hold the cancel.
    void releaseChunks(opened.iterator, reason)
  }
}
