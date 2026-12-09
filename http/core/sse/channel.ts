import { KiB, type ByteSize } from '@caffeinejs/std/bytes'

import { isThenable } from '../lifecycle/lifecycle.js'
import { isBodyLimit } from '../server/body.js'
import { configurationError } from '../server/error.js'
import { encodeFrame, isPlainObject, type Frame } from './_encode.js'
import type { SSEEvent, SSEFrame } from './sse.js'

export interface SSEChannelOptions {
  /**
   * How many events a subscriber may have waiting to be read. One more drops the subscriber: its stream ends, and
   * its client reconnects from the last id it received. 256 by default.
   */
  readonly maxBuffered?: number
  /**
   * How many bytes of encoded events a subscriber may have waiting to be read, in all. An event that would take it
   * past drops the subscriber, as `maxBuffered` does, so an event larger than this drops every subscriber not
   * already waiting on a read. 256 KiB by default.
   */
  readonly maxBufferedSize?: ByteSize
  /**
   * Called for each subscriber a `publish()` dropped for falling behind, once that `publish()` has delivered to the
   * others. An abort, a `return()` or `close()` is not a drop. One that throws or rejects is ignored: `publish()`
   * still returns, and the other drops are still reported.
   */
  readonly onDrop?: (drop: SSEChannelDrop) => void
}

/** A subscriber dropped for falling behind. */
export interface SSEChannelDrop {
  /** The limit it would have passed: `maxBuffered` is checked first. */
  readonly limit: 'maxBuffered' | 'maxBufferedSize'
  /** The subscription `subscribe()` returned, now ended. */
  readonly subscription: SSESubscription
}

/** A subscriber's events, in the order they were published. It ends when its signal aborts. */
export interface SSESubscription extends AsyncIterableIterator<SSEFrame, undefined, undefined> {
  return(): Promise<IteratorResult<SSEFrame, undefined>>
}

const DEFAULT_MAX_BUFFERED = 256
const DEFAULT_MAX_BUFFERED_SIZE: ByteSize = 256 * KiB
const OPTION_KEYS: readonly PropertyKey[] = ['maxBuffered', 'maxBufferedSize', 'onDrop']

/**
 * Sends each published event to every subscriber, in this process. An event is encoded once, whatever the number of
 * subscribers, and a subscriber that falls more than `maxBuffered` events or `maxBufferedSize` bytes behind is dropped
 * rather than buffered without end, and `onDrop` told.
 *
 * A client that reconnects resumes from the id of the last event it received. The pattern below sends the history
 * after that id and then the live events, with no gap and no duplicate. It assumes ids that are growing safe integers,
 * validated before the stream opens. It also assumes at most `maxBuffered` events, of at most `maxBufferedSize` bytes
 * in all, are published while the history is replayed: more drop the subscriber, whose client then resumes from the
 * last id it read.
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
  readonly #maxBufferedSize: ByteSize
  readonly #onDrop: ((drop: SSEChannelDrop) => void) | undefined
  #closed = false

  /**
   * @throws ErrConfiguration for options that are not an object or have another member, a `maxBuffered` that is not an
   * integer of at least 1, a `maxBufferedSize` that is not a whole number of bytes above 0, or an `onDrop` that is not
   * a function.
   */
  constructor(options?: SSEChannelOptions) {
    let maxBuffered: number | undefined
    let maxBufferedSize: ByteSize | undefined
    let onDrop: ((drop: SSEChannelDrop) => void) | undefined
    if (options !== undefined) {
      if (!isPlainObject(options as unknown)) {
        throw configurationError(
          'Cannot build SSEChannel: its options are not an object',
          'Pass options such as { maxBuffered: 256 }',
        )
      }
      const unknown = Reflect.ownKeys(options).find(key => !OPTION_KEYS.includes(key))
      if (unknown !== undefined) {
        throw configurationError(
          `Cannot build SSEChannel: its options have a member "${String(unknown)}" that is not "maxBuffered", "maxBufferedSize" or "onDrop"`,
          'Pass only maxBuffered, maxBufferedSize or onDrop, such as { maxBuffered: 256, maxBufferedSize: 256 * KiB }',
        )
      }
      ;({ maxBuffered, maxBufferedSize, onDrop } = options)
      if (maxBuffered !== undefined && (!Number.isSafeInteger(maxBuffered) || maxBuffered < 1)) {
        throw configurationError(
          'Cannot build SSEChannel: "maxBuffered" must be an integer of at least 1',
          'Give a count such as 256',
        )
      }
      if (maxBufferedSize !== undefined && !isBodyLimit(maxBufferedSize)) {
        throw configurationError(
          'Cannot build SSEChannel: "maxBufferedSize" is not a whole number of bytes above 0',
          'Write a size in bytes, such as 256 * KiB',
        )
      }
      if (onDrop !== undefined && typeof onDrop !== 'function') {
        throw configurationError(
          'Cannot build SSEChannel: "onDrop" is not a function',
          'Pass a function that takes the drop, or leave onDrop out',
        )
      }
    }
    this.#maxBuffered = maxBuffered ?? DEFAULT_MAX_BUFFERED
    this.#maxBufferedSize = maxBufferedSize ?? DEFAULT_MAX_BUFFERED_SIZE
    this.#onDrop = onDrop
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
    let drops: SSEChannelDrop[] | undefined
    for (const subscription of this.#subscriptions) {
      const pushed = subscription.push(frame)
      if (pushed === 'taken') {
        taken++
      } else if (pushed !== 'ended' && this.#onDrop !== undefined) {
        drops ??= []
        drops.push({ limit: pushed, subscription: subscription as unknown as SSESubscription })
      }
    }
    if (drops !== undefined) {
      this.#report(drops)
    }
    return taken
  }

  // After the delivery loop, so a report sees every subscriber served, and one that publishes, subscribes or closes
  // does not change the set being walked.
  #report(drops: readonly SSEChannelDrop[]): void {
    const onDrop = this.#onDrop
    if (onDrop === undefined) {
      return
    }
    for (const drop of drops) {
      try {
        const result: unknown = onDrop(drop)
        if (isThenable(result)) {
          // Observed, so a report that rejects is not an unhandled rejection.
          Promise.resolve(result).catch(() => undefined)
        }
      } catch {
        // The application's report failed: publish() has delivered and still returns, and the next drop is reported.
      }
    }
  }

  /**
   * Subscribed from this call on: an event published before the first read is kept. The subscription ends when
   * `signal` aborts, which is what releases it: pass the signal `SSE()` hands its function.
   */
  subscribe(signal: AbortSignal): SSESubscription {
    const subscription = new Subscription(
      this.#maxBuffered,
      this.#maxBufferedSize,
      found => this.#subscriptions.delete(found),
      signal,
    )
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

type Pushed = 'taken' | 'ended' | SSEChannelDrop['limit']

class Subscription {
  readonly #queue: Frame[] = []
  readonly #waiting: ((result: IteratorResult<Frame, undefined>) => void)[] = []
  readonly #maxBuffered: number
  readonly #maxBufferedSize: ByteSize
  readonly #leave: (subscription: Subscription) => void
  readonly #signal: AbortSignal
  #ended = false
  #queuedSize: ByteSize = 0
  readonly #onAbort = (): void => this.end()

  constructor(
    maxBuffered: number,
    maxBufferedSize: ByteSize,
    leave: (subscription: Subscription) => void,
    signal: AbortSignal,
  ) {
    this.#maxBuffered = maxBuffered
    this.#maxBufferedSize = maxBufferedSize
    this.#leave = leave
    this.#signal = signal
    signal.addEventListener('abort', this.#onAbort, { once: true })
  }

  /** What became of the frame: taken, refused because the subscription had ended, or the limit that dropped it. */
  push(frame: Frame): Pushed {
    if (this.#ended) {
      return 'ended'
    }
    const reader = this.#waiting.shift()
    if (reader !== undefined) {
      reader({ done: false, value: frame })
      return 'taken'
    }
    if (this.#queue.length >= this.#maxBuffered) {
      this.end()
      return 'maxBuffered'
    }
    if (this.#queuedSize + frame.size > this.#maxBufferedSize) {
      this.end()
      return 'maxBufferedSize'
    }
    this.#queue.push(frame)
    this.#queuedSize += frame.size
    return 'taken'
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
    this.#queuedSize = 0
    this.#signal.removeEventListener('abort', this.#onAbort)
    this.finish()
  }

  next(): Promise<IteratorResult<Frame, undefined>> {
    const frame = this.#queue.shift()
    if (frame !== undefined) {
      this.#queuedSize -= frame.size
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
