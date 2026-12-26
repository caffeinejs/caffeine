// What the Redis backends share. It loads no Redis client, so each backend needs only its own.

import type { HolderNameOptions } from '../../holder.js'

export interface RedisLockBackendOptions extends HolderNameOptions {
  /**
   * Put in front of every key this backend writes, as given: no separator is added. Defaults to `locks:`; `''` puts
   * nothing in front.
   *
   * A lock is kept at `<prefix>k:<key>` and the fencing counter at `<prefix>f`. Backends with different prefixes
   * share neither locks nor fencing tokens, unless one prefix begins with the other as `locks:` and `locks:k:` do,
   * and a new prefix starts its counter at 1. On a Redis Cluster the prefix needs a hash tag, such as `{locks}:`:
   * the counter and every lock are then in one slot, which one shard serves.
   */
  prefix?: string
}

export const DEFAULT_PREFIX = 'locks:'

// Takes the key and draws its fencing token in one step. 0 means the key is held.
export const ACQUIRE = `if redis.call("set", KEYS[1], ARGV[1], "NX", "PX", ARGV[2]) then return redis.call("incr", KEYS[2]) else return 0 end`
// Moves the expiry only when the key has less time left than asked, so an extension never shortens a lease.
export const EXTEND = `if redis.call("get", KEYS[1]) == ARGV[1] then if redis.call("pttl", KEYS[1]) < tonumber(ARGV[2]) then redis.call("pexpire", KEYS[1], ARGV[2]) end return 1 else return 0 end`
export const RELEASE = `if redis.call("get", KEYS[1]) == ARGV[1] then return redis.call("del", KEYS[1]) else return 0 end`

export function lockKey(prefix: string, key: string): string {
  return `${prefix}k:${key}`
}

export function counterKey(prefix: string): string {
  return `${prefix}f`
}
