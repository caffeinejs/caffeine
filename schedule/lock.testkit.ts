import type { Duration } from '@caffeinejs/std/duration'

import type { JobLease, JobLock } from './lock.js'

interface Held extends JobLease {
  readonly controller: AbortController
}

/** A lock for schedulers of one process that stand in for replicas. A key stays taken until it is given back or lost. */
export class MemoryLock implements JobLock {
  /** Each key asked for, granted or not, in order. */
  readonly attempts: string[] = []
  /** What was granted, in order. */
  readonly taken: Array<{ key: string; ttl: Duration | undefined }> = []
  /** Each key a holder tried to give back, in order. */
  readonly releases: string[] = []
  /** What `tryAcquire` rejects with, while it is set. */
  failure: unknown
  /** What `release` rejects with, while it is set. The key stays taken. */
  releaseFailure: unknown
  /** What `release` waits for first, while it is set. */
  releaseGate: Promise<void> | undefined
  /** What `tryAcquire` waits for first, while it is set. */
  gate: Promise<void> | undefined
  /** Why each lock is lost already when it is granted, while it is set. */
  lostOnGrant: unknown

  readonly #held = new Map<string, Held>()

  async tryAcquire(key: string, { ttl }: { ttl?: Duration }): Promise<JobLease | undefined> {
    this.attempts.push(key)
    await this.gate
    if (this.failure !== undefined) {
      throw this.failure
    }
    if (this.#held.has(key)) {
      return undefined
    }

    const controller = new AbortController()
    const lease: Held = {
      controller,
      signal: controller.signal,
      fencingToken: this.taken.length + 1,
      release: async () => {
        this.releases.push(key)
        await this.releaseGate
        if (this.releaseFailure !== undefined) {
          throw this.releaseFailure
        }
        this.#free(key, lease)
      },
    }
    this.#held.set(key, lease)
    this.taken.push({ key, ttl })
    if (this.lostOnGrant !== undefined) {
      this.lose(key, this.lostOnGrant)
    }

    return lease
  }

  held(key: string): boolean {
    return this.#held.has(key)
  }

  /** Takes the key from its holder, whose signal aborts with `reason`. */
  lose(key: string, reason: unknown): void {
    this.#free(key, this.#held.get(key)!, reason)
  }

  /** Gives every key back, as a lock service that shuts down does. */
  close(): void {
    for (const [key, lease] of this.#held) {
      this.#free(key, lease)
    }
  }

  #free(key: string, lease: Held, reason?: unknown): void {
    // The key may be with a later holder by now.
    if (this.#held.get(key) === lease) {
      this.#held.delete(key)
    }
    lease.controller.abort(reason)
  }
}
