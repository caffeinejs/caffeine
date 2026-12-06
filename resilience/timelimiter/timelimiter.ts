import { type Duration, formatDuration } from '@caffeinejs/std/duration'
import { errMessage } from '@caffeinejs/std/err'

import { lift, mark } from '../compose.js'
import { detached, Emitter } from '../emitter.js'
import { ErrResilience } from '../errors.js'
import { Options } from '../options.js'
import type { Operation, Wrapper } from '../policy.js'
import { clampDelay, type Clock } from '../timers.js'
import { type Waiter, Waiters } from '../waiters.js'

/**
 * The rest of the chain ran past the time limit. The operation was told through its signal, which aborted with
 * this error as its reason; whether it stopped is up to the operation.
 */
export class ErrTimeLimitExceeded extends ErrResilience {
  /** The name of the time limiter whose limit was exceeded. */
  readonly timeLimiter: string
  readonly timeoutDuration: Duration

  constructor(timeLimiter: string, timeoutDuration: Duration) {
    super(
      errMessage(`Cannot complete "${timeLimiter}": time limit of ${formatDuration(timeoutDuration)} exceeded`)
        .reference('@caffeinejs/resilience', ErrTimeLimitExceeded)
        .build(),
      'ERR_TIME_LIMIT_EXCEEDED',
    )
    this.name = 'ErrTimeLimitExceeded'
    this.timeLimiter = timeLimiter
    this.timeoutDuration = timeoutDuration
  }
}

export interface TimeLimiterOptions {
  /** Names the time limiter in errors, events and metrics. */
  name: string
  /** How long the rest of the chain may run. Required. */
  timeoutDuration: Duration
  /**
   * Releases a value that arrives after the call ended, by the time limit or by the caller, such as a response whose
   * body nobody will read: `discard: response => response.body?.cancel()`. Without it, the late value is dropped as
   * it is. What it throws or rejects with is dropped too.
   *
   * The value was made under a signal that has already aborted, so a body tied to that signal has already failed and
   * let go of its connection, and `cancel()` on it rejects.
   */
  discard?: (value: unknown) => unknown
  /** Where the time limiter reads the time and sets its timer. Defaults to the runtime's. */
  clock?: Clock
}

/** Lifetime counts, one per call, by how it ended. A call the caller aborted is in none of them. */
export interface TimeLimiterMetrics {
  readonly successfulCalls: number
  readonly failedCalls: number
  readonly timedOutCalls: number
}

export interface TimeLimiterEvents {
  success: { readonly name: string; readonly duration: Duration }
  failure: { readonly name: string; readonly duration: Duration; readonly error: unknown }
  timeout: { readonly name: string; readonly timeoutDuration: Duration }
}

// A call the time limiter is timing. Every call has the same limit, so the line is in deadline order. `expire` times
// the call out on a later microtask, in the async context the call was made in; `due` says, from the moment the timer
// fires, that the time-out is the call's outcome, whatever reaches the call before that microtask.
interface TimedCall extends Waiter {
  readonly deadline: number
  readonly expire: () => void
  due: boolean
}

/**
 * Bounds how long the rest of the chain may run.
 *
 * The rest of the chain gets a signal of its own, which aborts with an {@link ErrTimeLimitExceeded} when the limit
 * passes, and with the caller's reason when the caller's signal aborts. Either way the call rejects at once, even if
 * the operation ignores its signal and never settles. The signal stays linked to the caller's after the call settles,
 * so a body the operation streams still learns that the caller left. An outcome that arrives after the call settled
 * is dropped, a value through `discard` when one is given.
 *
 * The limit counts from the call: time the operation spends before it returns, such as work before its first
 * `await`, counts too. A timer cannot interrupt that work, so a call that outruns the limit before it returns times
 * out as soon as it does. An outcome that arrives after the limit times out even when the timer has not fired yet, as
 * when the event loop was busy.
 *
 * Its place in the chain decides what it bounds: inside a retry, each attempt; outside it, every attempt and every
 * wait between them.
 */
export class TimeLimiter implements Wrapper {
  readonly #name: string
  readonly #timeoutDuration: Duration
  readonly #timeoutMs: number
  // Names the timer in a refused delay; built once, as every call clamps one.
  readonly #delayLabel: string
  readonly #discard: ((value: unknown) => unknown) | undefined
  readonly #clock: Clock
  readonly #emitter = new Emitter<TimeLimiterEvents>()
  // The calls in flight, oldest deadline first, and the one timer, armed for a deadline at or before the first one's
  // while any call is in flight. Not unref'd: it is what settles a call whose operation ignores its signal.
  readonly #timing = new Waiters<TimedCall>()
  // Kept apart from the handle: a clock may hand back any value as one, `undefined` included.
  #armed = false
  #timer: unknown
  #armedFor = 0
  readonly #onTimer = (): void => this.#expire()
  #successful = 0
  #failed = 0
  #timedOut = 0

  constructor(options: TimeLimiterOptions) {
    const o = new Options('time limiter', options)
    this.#name = o.name
    this.#timeoutDuration = o.positiveDuration(
      'timeoutDuration',
      options.timeoutDuration,
      'Pass the longest the call may take, such as timeoutDuration: 2 * Second',
    )
    this.#delayLabel = `time limiter "${o.name}"`
    this.#timeoutMs = clampDelay(this.#timeoutDuration, this.#delayLabel)
    this.#discard = o.function('discard', options.discard)
    this.#clock = o.clock(options.clock)
  }

  get name(): string {
    return this.#name
  }

  get timeoutDuration(): Duration {
    return this.#timeoutDuration
  }

  /**
   * Listens to one kind of event. Listeners run synchronously; one that throws, or returns a promise that
   * rejects, never changes the call's outcome, and its error resurfaces as uncaught on the next microtask.
   */
  on<K extends keyof TimeLimiterEvents>(type: K, listener: (event: TimeLimiterEvents[K]) => unknown): () => void {
    return this.#emitter.on(type, listener)
  }

  metrics(): TimeLimiterMetrics {
    return { successfulCalls: this.#successful, failedCalls: this.#failed, timedOutCalls: this.#timedOut }
  }

  wrap<T, I = void>(op: Operation<T, I>): Operation<T, I> {
    const inner = lift(op)
    return mark((ctx, input) => {
      const parent = ctx.signal
      if (parent !== undefined && parent.aborted) {
        return Promise.reject(parent.reason)
      }

      // Only the owner of a controller can abort its signal, so the operation gets one of the time limiter's own,
      // combined with the caller's when there is one.
      const controller = new AbortController()
      const signal = parent === undefined ? controller.signal : AbortSignal.any([parent, controller.signal])
      const clock = this.#clock
      const limit = this.#timeoutMs
      const start = clock.now()
      // The shared timer settles `expired`; the call's reaction to it, added below in this call's async context, times
      // the call out there rather than in the context of whichever call armed the timer.
      let expire!: () => void
      const expired = new Promise<void>(settle => {
        expire = settle
      })
      // In line before the operation runs: one that calls this time limiter again before it returns joins after it,
      // so the line stays in deadline order.
      const timed: TimedCall = {
        deadline: start + limit,
        expire,
        due: false,
        prev: undefined,
        next: undefined,
        queued: false,
      }
      this.#timing.push(timed)
      const pending = inner({ ...ctx, signal }, input)
      // No timer fires while the operation runs before it returns, so that time is taken off the limit here.
      const now = clock.now()

      return new Promise<T>((resolve, reject) => {
        let done = false
        const finish = (): boolean => {
          if (done) {
            return false
          }
          done = true
          this.#untime(timed)
          if (parent !== undefined) {
            signal.removeEventListener('abort', onAbort)
          }
          return true
        }

        // The combined signal aborts with the caller's reason; listening there leaves the caller's signal alone. A call
        // the timer has made due is left to its time-out.
        const onAbort = (): void => {
          if (!timed.due && finish()) {
            reject(signal.reason)
          }
        }

        const timeOut = (): void => {
          if (finish()) {
            const error = new ErrTimeLimitExceeded(this.#name, this.#timeoutDuration)
            this.#timedOut++
            controller.abort(error)
            if (this.#emitter.has('timeout')) {
              this.#emitter.emit('timeout', { name: this.#name, timeoutDuration: this.#timeoutDuration })
            }
            reject(error)
          }
        }

        void expired.then(timeOut)

        if (parent !== undefined) {
          signal.addEventListener('abort', onAbort, { once: true })
          // An operation may abort the caller's signal while it starts, before there was a listener to hear it.
          if (signal.aborted) {
            onAbort()
          }
        }

        if (timed.due || now - start > limit) {
          timeOut()
        } else if (!done) {
          this.#schedule(now)
        }

        // An outcome past the limit times out even before the timer fires, which a busy event loop delays: a settled
        // promise's continuation runs ahead of any timer.
        pending.then(
          value => {
            const now = clock.now()
            if (timed.due || now - start > limit) {
              timeOut()
            }
            if (finish()) {
              this.#successful++
              if (this.#emitter.has('success')) {
                this.#emitter.emit('success', { name: this.#name, duration: now - start })
              }
              resolve(value)
            } else if (this.#discard !== undefined) {
              detached(this.#discard, value)
            }
          },
          error => {
            const now = clock.now()
            if (timed.due || now - start > limit) {
              timeOut()
            }
            if (finish()) {
              this.#failed++
              if (this.#emitter.has('failure')) {
                this.#emitter.emit('failure', { name: this.#name, duration: now - start, error })
              }
              reject(error)
            }
          },
        )
      })
    })
  }

  // Takes a call out of line; the last one out clears the timer, so an idle time limiter holds none.
  #untime(call: TimedCall): void {
    this.#timing.remove(call)
    if (this.#timing.size === 0 && this.#armed) {
      this.#armed = false
      this.#clock.clearTimeout(this.#timer)
    }
  }

  // Arms the timer for the first call in line, unless it is armed already: it then is for that call or one that left
  // before it, whose deadline is no later. Rounded up, so a runtime that truncates delays never fires it early.
  #schedule(now: number): void {
    const first = this.#timing.first
    if (first === undefined || this.#armed) {
      return
    }
    this.#armed = true
    this.#armedFor = first.deadline
    this.#timer = this.#clock.setTimeout(this.#onTimer, clampDelay(Math.ceil(first.deadline - now), this.#delayLabel))
  }

  // Takes every call whose deadline passed out of line and sets off its time-out, then arms the timer for the next
  // one. The time-outs run on later microtasks, so their listeners take no time from this. A call that settled since
  // the timer was armed already left the line, so the timer may find none due. The timer firing means the deadline it
  // was armed for passed, even on a clock whose time its timers do not follow.
  #expire(): void {
    this.#armed = false
    const now = Math.max(this.#clock.now(), this.#armedFor)
    for (let first = this.#timing.first; first !== undefined && first.deadline <= now; first = this.#timing.first) {
      this.#timing.remove(first)
      first.due = true
      first.expire()
    }
    this.#schedule(now)
  }
}

/**
 * Creates a {@link TimeLimiter}.
 *
 * @throws {@link ErrInvalidOption} when an option is out of range.
 */
export function timeLimiter(options: TimeLimiterOptions): TimeLimiter {
  return new TimeLimiter(options)
}
