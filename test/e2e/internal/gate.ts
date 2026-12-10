/** A latch a producer waits on and a test opens, once per waiter, in the order they waited. */
export class Gate {
  readonly #waiters: (() => void)[] = []
  #credits = 0
  #closed = false

  /** Resolves at the next `open()`, or when `signal` aborts; an `open()` made before any wait is kept for it. */
  wait(signal?: AbortSignal): Promise<void> {
    if (this.#closed || signal?.aborted === true) {
      return Promise.resolve()
    }

    if (this.#credits > 0) {
      this.#credits--
      return Promise.resolve()
    }

    return new Promise<void>(resolve => {
      const onAbort = (): void => {
        const at = this.#waiters.indexOf(waiter)
        if (at !== -1) {
          this.#waiters.splice(at, 1)
        }
        resolve()
      }
      const waiter = (): void => {
        signal?.removeEventListener('abort', onAbort)
        resolve()
      }
      signal?.addEventListener('abort', onAbort, { once: true })
      this.#waiters.push(waiter)
    })
  }

  /** Lets one waiter go. */
  open(): void {
    const waiter = this.#waiters.shift()
    if (waiter === undefined) {
      this.#credits++
      return
    }

    waiter()
  }

  /** Lets every waiter go, and every later one at once. */
  close(): void {
    this.#closed = true
    for (const waiter of this.#waiters.splice(0)) {
      waiter()
    }
  }
}
