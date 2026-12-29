// What the Redis backends share. It loads no Redis client, so each backend needs only its own.

import type { HolderNameOptions } from '../../holder.js'

export interface RedisLockBackendOptions extends HolderNameOptions {
  /**
   * Put in front of every key as given, with no separator added. Defaults to `locks:`; on a Redis Cluster it needs a
   * hash tag, such as `{locks}:`.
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
