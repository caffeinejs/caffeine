import { ErrHTTPServiceUnavailable } from '../error/http.js'

/** What a drain cuts: one request in flight. */
export interface Drainable {
  /** Cuts the request with `reason`. A request already cut, or whose answer is over, ignores it. */
  cut(reason: Error): void
}

/**
 * What one server's close waits for: the requests in flight and the background work they registered. A forced close
 * cuts the requests.
 */
export class Drain {
  /** Settles once closing has started and nothing is left to wait for, or once the close is forced. Never rejects. */
  readonly drained: Promise<void>
  readonly #resolve: () => void
  readonly #closing = new AbortController()
  /** Every request not yet released. */
  readonly #live = new Set<Drainable>()
  /**
   * Requests no longer holding back the cut of unread bodies: answered and their end hooks over, or answered in
   * process. They still hold {@link drained} until released.
   */
  readonly #answered = new Set<Drainable>()
  /** Requests answered in process whose body can be cut: cut once only answered requests are left. */
  readonly #unread = new Set<Drainable>()
  #work = 0
  #closed = false
  #cutting = false

  constructor() {
    const { promise, resolve } = Promise.withResolvers<void>()
    this.drained = promise
    this.#resolve = resolve
  }

  /** Aborts once closing starts, gracefully or forced. */
  get signal(): AbortSignal {
    return this.#closing.signal
  }

  /** Nothing is left to wait for, or the close was forced. */
  get closed(): boolean {
    return this.#closed
  }

  admit(request: Drainable): void {
    this.#live.add(request)
  }

  /** `request` no longer holds back the cut of unread bodies. It still holds {@link drained} until released. */
  answered(request: Drainable): void {
    if (this.#live.has(request) && !this.#answered.has(request)) {
      this.#answered.add(request)
      this.#settle()
    }
  }

  /** `request`, answered in process, has a body the close cuts once only answered requests are left. */
  unread(request: Drainable): void {
    if (this.#live.has(request)) {
      this.#unread.add(request)
      this.#settle()
    }
  }

  release(request: Drainable): void {
    if (this.#live.delete(request)) {
      this.#answered.delete(request)
      this.#unread.delete(request)
      this.#settle()
    }
  }

  /** Holds {@link drained} until the returned function is first called. `undefined` once the drain is closed. */
  holdWork(): (() => void) | undefined {
    if (this.#closed) {
      return undefined
    }
    this.#work++
    let held = true
    return () => {
      if (held) {
        held = false
        this.#work--
        this.#settle()
      }
    }
  }

  /** Starts closing. A second call does nothing. */
  close(): void {
    if (this.#closing.signal.aborted) {
      return
    }
    this.#closing.abort()
    this.#settle()
  }

  /** Cuts every request in flight and settles {@link drained}. */
  force(): void {
    this.#closed = true
    this.#closing.abort()
    const reason = new ErrHTTPServiceUnavailable('The server was closed')
    for (const request of [...this.#live]) {
      request.cut(reason)
    }
    this.#resolve()
  }

  // Cuts the unread bodies as soon as only answered requests are left, even while work still holds the drain.
  #settle(): void {
    if (!this.#closing.signal.aborted || this.#closed || this.#live.size > this.#answered.size) {
      return
    }
    if (this.#live.size === 0) {
      if (this.#work === 0) {
        // Stop admitting requests before another promise callback can enter the closing 503 pipeline.
        this.#closed = true
        this.#resolve()
      }
      return
    }
    if (this.#unread.size === 0 || this.#cutting) {
      return
    }
    this.#cutting = true
    try {
      const reason = new ErrHTTPServiceUnavailable('The server was closed')
      // The set itself, not a copy: a cut that marks another body unread has it cut in this same sweep.
      for (const request of this.#unread) {
        this.#unread.delete(request)
        request.cut(reason)
      }
    } finally {
      this.#cutting = false
    }
  }
}
