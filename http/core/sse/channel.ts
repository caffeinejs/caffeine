import { configurationError } from '../server/error.js'
import { encodeFrame, isPlainObject, type Frame } from './_encode.js'
import type { SSEEvent, SSEFrame } from './sse.js'

export interface SSEChannelOptions {
  /**
   * How many events a subscriber may have waiting to be read. One more drops the subscriber: its stream ends, and
   * its client reconnects from the last id it received. 256 by default.
   */
  readonly maxBuffered?: number
}

/** A subscriber's events, in the order they were published. It ends when its signal aborts. */
export interface SSESubscription extends AsyncIterableIterator<SSEFrame, undefined, undefined> {
  return(): Promise<IteratorResult<SSEFrame, undefined>>
}

const DEFAULT_MAX_BUFFERED = 256

/**
 * Sends each published event to every subscriber, in this process. An event is encoded once, whatever the number of
 * subscribers, and a subscriber that falls `maxBuffered` events behind is dropped rather than buffered without end.
 *
 * A client that reconnects resumes from the id of the last event it received. The pattern below sends the history
 * after that id and then the live events, with no gap and no duplicate. It assumes ids that are growing safe integers,
 * validated before the stream opens. It also assumes fewer than `maxBuffered` events are published while the history
 * is replayed: more drop the subscriber, whose client then resumes from the last id it read.
 *
 * @example
 * ```ts
 * .get('/rooms/:room/events').handler(ctx => {
 *   const cursor = Number(lastEventID(ctx) ?? 0)
 *   if (!Number.isSafeInteger(cursor) || cursor < 0) {
 *     throw new ErrHTTPBadRequest()
 *   }
 *   return SSE(async function* (signal) {
 *     const live = room.subscribe(signal) // before the history is read, so nothing published meanwhile is lost
 *     let last = cursor
 *     for await (const message of history.after(last)) {
 *       last = Number(message.id)
 *       yield message
 *     }
 *     for await (const frame of live) {
 *       if (Number(frame.id) > last) {
 *         yield frame // history already sent the ones before
 *       }
 *     }
 *   })
 * })
 * ```
 */
export class SSEChannel {
  readonly #subscriptions = new Set<Subscription>()
  readonly #maxBuffered: number
  #closed = false

  /** @throws ErrConfiguration for a `maxBuffered` that is not an integer of at least 1. */
  constructor(options?: SSEChannelOptions) {
    if (options !== undefined) {
      if (!isPlainObject(options as unknown)) {
        throw configurationError(
          'Cannot build SSEChannel: its options are not an object',
          'Pass options such as { maxBuffered: 256 }',
        )
      }
      if (Reflect.ownKeys(options).some(key => key !== 'maxBuffered')) {
        throw configurationError(
          'Cannot build SSEChannel: its options have a member that is not "maxBuffered"',
          'Pass only maxBuffered, such as { maxBuffered: 256 }',
        )
      }
      const { maxBuffered } = options
      if (maxBuffered !== undefined && (!Number.isSafeInteger(maxBuffered) || maxBuffered < 1)) {
        throw configurationError(
          'Cannot build SSEChannel: "maxBuffered" must be an integer of at least 1',
          'Give a count such as 256',
        )
      }
    }
    this.#maxBuffered = options?.maxBuffered ?? DEFAULT_MAX_BUFFERED
  }

  /**
   * @returns How many subscribers took the event: 0 once closed.
   * @throws ErrInvalidPayloadType for an event `SSE()` would refuse, closed or not; no subscriber receives it.
   */
  publish(event: SSEEvent | string): number {
    const frame = encodeFrame(event)
    if (this.#closed) {
      return 0
    }

    let taken = 0
    for (const subscription of this.#subscriptions) {
      if (subscription.push(frame)) {
        taken++
      }
    }
    return taken
  }

  /**
   * Subscribed from this call on: an event published before the first read is kept. The subscription ends when
   * `signal` aborts, which is what releases it: pass the signal `SSE()` hands its function.
   */
  subscribe(signal: AbortSignal): SSESubscription {
    const subscription = new Subscription(this.#maxBuffered, found => this.#subscriptions.delete(found), signal)
    if (signal.aborted) {
      subscription.end()
    } else if (this.#closed) {
      subscription.finish()
    } else {
      this.#subscriptions.add(subscription)
    }
    return subscription as unknown as SSESubscription
  }

  /** How many subscriptions are open: 0 says a room is empty. */
  get subscribers(): number {
    return this.#subscriptions.size
  }

  /** Takes no more events. Each subscription ends once it has read what was published before. */
  close(): void {
    this.#closed = true
    for (const subscription of [...this.#subscriptions]) {
      subscription.finish()
    }
  }
}

const DONE: IteratorReturnResult<undefined> = { done: true, value: undefined }

class Subscription {
  readonly #queue: Frame[] = []
  readonly #waiting: ((result: IteratorResult<Frame, undefined>) => void)[] = []
  readonly #maxBuffered: number
  readonly #leave: (subscription: Subscription) => void
  readonly #signal: AbortSignal
  #ended = false
  readonly #onAbort = (): void => this.end()

  constructor(maxBuffered: number, leave: (subscription: Subscription) => void, signal: AbortSignal) {
    this.#maxBuffered = maxBuffered
    this.#leave = leave
    this.#signal = signal
    signal.addEventListener('abort', this.#onAbort, { once: true })
  }

  /** Whether the subscription took the frame. */
  push(frame: Frame): boolean {
    if (this.#ended) {
      return false
    }
    const reader = this.#waiting.shift()
    if (reader !== undefined) {
      reader({ done: false, value: frame })
      return true
    }
    if (this.#queue.length >= this.#maxBuffered) {
      this.end()
      return false
    }
    this.#queue.push(frame)
    return true
  }

  /** The channel closed: no more frames, and those queued stay to be read. */
  finish(): void {
    if (this.#ended) {
      return
    }
    this.#ended = true
    this.#leave(this)
    this.#letGoWhenRead()
    // A reader waits only on an empty queue: it has nothing left to read.
    for (const reader of this.#waiting.splice(0)) {
      reader(DONE)
    }
  }

  /** The signal aborted, the reader fell behind or it returned: what is queued is dropped. */
  end(): void {
    this.#queue.length = 0
    this.#signal.removeEventListener('abort', this.#onAbort)
    this.finish()
  }

  next(): Promise<IteratorResult<Frame, undefined>> {
    const frame = this.#queue.shift()
    if (frame !== undefined) {
      this.#letGoWhenRead()
      return Promise.resolve({ done: false, value: frame })
    }
    if (this.#ended) {
      return Promise.resolve(DONE)
    }
    return new Promise(resolve => this.#waiting.push(resolve))
  }

  // Ended with nothing left to read: an abort has nothing to drop, and a signal that outlives the subscription must not
  // hold it.
  #letGoWhenRead(): void {
    if (this.#ended && this.#queue.length === 0) {
      this.#signal.removeEventListener('abort', this.#onAbort)
    }
  }

  return(): Promise<IteratorResult<Frame, undefined>> {
    this.end()
    return Promise.resolve(DONE)
  }

  [Symbol.asyncIterator](): this {
    return this
  }
}
