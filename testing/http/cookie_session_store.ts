import type { CookieSessionStore, StoredCookieSession } from '@caffeinejs/http'
import type { Duration } from '@caffeinejs/std/duration'

export interface TestCookieSessionStoreOptions {
  /**
   * Time source for session expiry, in milliseconds. Defaults to a monotonic clock, which fake timers do not reach:
   * pass one of your own to drive expiry.
   */
  clock?: { now: () => number }
}

interface StoredEntry {
  session: StoredCookieSession
  expiresAt: number
}

/**
 * In-process cookie session store for tests, never for production: each process keeps its own sessions, so
 * `removeBySubject` leaves a user signed in on every other process.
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

  /** How many sessions are stored and not expired. */
  get size(): number {
    this.#purgeExpired()
    return this.#sessions.size
  }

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
