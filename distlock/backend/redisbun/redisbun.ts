import { randomUUID } from 'node:crypto'

import type { Duration } from '@caffeinejs/std/duration'
import type { RedisClient } from 'bun'

import type { DistLockBackend, LockLease } from '../../backend.js'

const EXTEND = `if redis.call("get", KEYS[1]) == ARGV[1] then return redis.call("pexpire", KEYS[1], ARGV[2]) else return 0 end`
const RELEASE = `if redis.call("get", KEYS[1]) == ARGV[1] then return redis.call("del", KEYS[1]) else return 0 end`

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
 * hand that key to a second holder while the first still believes it holds it.
 */
export class BunRedisLockBackend implements DistLockBackend {
  readonly #client: RedisClient

  constructor(client: RedisClient) {
    this.#client = client
  }

  async tryAcquire(key: string, ttl: Duration, signal?: AbortSignal): Promise<LockLease | undefined> {
    signal?.throwIfAborted()

    // `PX` takes whole milliseconds.
    const px = Math.ceil(ttl)
    const token = randomUUID()
    const start = Date.now()
    const reply = await this.#client.set(key, token, 'PX', String(px), 'NX')
    if (reply !== 'OK') {
      return undefined
    }

    // The key was written at or after `start`, so this is the earliest the server can expire it.
    return { key, token, expiresAt: start + px }
  }

  async extend(lease: LockLease, ttl: Duration): Promise<LockLease | undefined> {
    const px = Math.ceil(ttl)
    const start = Date.now()
    const reply: unknown = await this.#client.eval(EXTEND, 1, lease.key, lease.token, px)
    if (reply !== 1) {
      return undefined
    }

    return { key: lease.key, token: lease.token, expiresAt: start + px }
  }

  async release(lease: LockLease): Promise<void> {
    await this.#client.eval(RELEASE, 1, lease.key, lease.token)
  }
}
