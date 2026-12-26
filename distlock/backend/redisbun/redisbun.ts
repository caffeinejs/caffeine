import type { Duration } from '@caffeinejs/std/duration'
import type { RedisClient } from 'bun'

import type { DistLockBackend, LockLease } from '../../backend.js'
import { holderIDs } from '../../holder.js'
import {
  ACQUIRE,
  counterKey,
  DEFAULT_PREFIX,
  EXTEND,
  lockKey,
  RELEASE,
  type RedisLockBackendOptions,
} from '../redis/protocol.js'

/**
 * A backend that locks on keys of one Redis or Valkey server, through Bun's own client.
 *
 * The client is the caller's, a `RedisClient` from `bun`: it is expected connected, and this backend never connects,
 * closes, or reconnects it. Closing it is the application's job, after the lock service has been disposed.
 *
 * Construct the client with `{ enableOfflineQueue: false, maxRetries: 2 ** 31 - 1 }`. By default it queues commands
 * while the server is away, so a call waits instead of rejecting, and it stops reconnecting after 20 attempts, about
 * half a minute: from then on every call rejects, even once the server is back, until something calls the client's
 * `connect()`.
 *
 * It is a single-instance lock. A server that fails over to a replica which had not yet received a key can
 * hand that key to a second holder while the first still believes it holds it. The fencing counter is lost the
 * same ways a key is: a failover to a replica that missed an increment, or a crash of a server that had not yet
 * written it to disk, hands a number out again.
 */
export class BunRedisLockBackend implements DistLockBackend {
  readonly #client: RedisClient
  readonly #prefix: string
  readonly #counter: string
  readonly #newHolderID: () => string

  constructor(client: RedisClient, options?: RedisLockBackendOptions) {
    this.#client = client
    this.#prefix = options?.prefix ?? DEFAULT_PREFIX
    this.#counter = counterKey(this.#prefix)
    this.#newHolderID = holderIDs(options)
  }

  async tryAcquire(key: string, ttl: Duration, signal?: AbortSignal): Promise<LockLease | undefined> {
    signal?.throwIfAborted()

    // `PX` takes whole milliseconds.
    const px = Math.ceil(ttl)
    const holderID = this.#newHolderID()
    const start = Date.now()
    const reply: unknown = await this.#client.eval(ACQUIRE, 2, lockKey(this.#prefix, key), this.#counter, holderID, px)
    if (reply === 0) {
      return undefined
    }

    // The key was written at or after `start`, so this is the earliest the server can expire it.
    return { key, holderID, fencingToken: reply as number, expiresAt: start + px }
  }

  async extend(lease: LockLease, ttl: Duration): Promise<number | undefined> {
    const px = Math.ceil(ttl)
    const start = Date.now()
    const reply: unknown = await this.#client.eval(EXTEND, 1, lockKey(this.#prefix, lease.key), lease.holderID, px)
    if (reply !== 1) {
      return undefined
    }

    // The script never shortens the key's validity, so the lease keeps a later deadline it already had.
    return Math.max(lease.expiresAt, start + px)
  }

  async release(lease: LockLease): Promise<boolean> {
    const reply: unknown = await this.#client.eval(RELEASE, 1, lockKey(this.#prefix, lease.key), lease.holderID)

    return reply === 1
  }
}
