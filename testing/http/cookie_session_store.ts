import type { CookieSessionStore, StoredCookieSession } from '@caffeinejs/http'
import type { Duration } from '@caffeinejs/std/duration'

export interface TestCookieSessionStoreOptions {
  /**
   * Time source for session expiry, in milliseconds.
   *
   * Defaults to a monotonic clock, so a wall-clock adjustment cannot extend a session. Pass
   * a counter to drive expiry deterministically — fake timers do not reach a monotonic clock.
   */
  clock?: { now: () => number }
}

interface StoredEntry {
  session: StoredCookieSession
  expiresAt: number
}

/**
 * In-process cookie session store for tests.
 *
 * Not a production store, and named so that using it as one is visible at the call site. It
 * keeps everything in a `Map` belonging to a single process: behind more than one instance a
 * session created on one node is unknown to the rest, and `removeBySubject` revokes only
 * where it was called — a "sign out everywhere" that silently misses nodes. Back a real
 * deployment with something shared, such as Redis.
 *
 * `removeBySubject` scans rather than maintaining an index. At the scale a test creates that
 * is the right trade: an index has to be kept in step with expiry and eviction, and an index
 * that drifts is worse than no index in exactly the operation that exists for erasure.
 */
export class TestCookieSessionStore implements CookieSessionStore {
  readonly #sessions = new Map<string, StoredEntry>()
  readonly #now: () => number

  constructor(options?: TestCookieSessionStoreOptions) {
    this.#now = options?.clock?.now ?? (() => performance.now())
  }

  store(key: string, session: StoredCookieSession, ttl: Duration): Promise<void> {
    this.#sessions.set(key, { session, expiresAt: this.#now() + ttl })
    return Promise.resolve()
  }

  retrieve(key: string): Promise<StoredCookieSession | undefined> {
    const stored = this.#sessions.get(key)
    if (!stored) {
      return Promise.resolve(undefined)
    }

    if (this.#now() >= stored.expiresAt) {
      this.#sessions.delete(key)
      return Promise.resolve(undefined)
    }

    return Promise.resolve(stored.session)
  }

  remove(key: string): Promise<void> {
    this.#sessions.delete(key)
    return Promise.resolve()
  }

  removeBySubject(subject: string, issuingScheme?: string): Promise<void> {
    for (const [key, stored] of this.#sessions) {
      const { subject: sub, session } = stored.session
      const known = issuingScheme === undefined ? sub : (session.loginSubject ?? sub)
      if (known === subject && (issuingScheme === undefined || session.issuingScheme === issuingScheme)) {
        this.#sessions.delete(key)
      }
    }

    return Promise.resolve()
  }

  /** Live session count, expired entries dropped. For assertions. */
  get size(): number {
    this.#purgeExpired()
    return this.#sessions.size
  }

  /** Forgets every session. Use between test cases sharing one store. */
  clear(): void {
    this.#sessions.clear()
  }

  #purgeExpired(): void {
    const now = this.#now()
    for (const [key, stored] of this.#sessions) {
      if (now >= stored.expiresAt) {
        this.#sessions.delete(key)
      }
    }
  }
}
