import type { LogLevel, Logger } from '@caffeinejs/application/logger'
import { Second } from '@caffeinejs/std/duration'

import type { CacheObserver } from './observer.js'

export interface LoggingCacheObserverOptions {
  /** The level of every record but a failure's, which is always written at `error`. Defaults to `debug`. */
  level?: LogLevel
  /**
   * Adds `key` to the records. Off by default: a key carries the request's query string and `Vary` header
   * values, credentials included when a route varies on one.
   */
  includeKeys?: boolean
}

/** A {@link CacheObserver} that writes one structured record per cache outcome to `log`. */
export function loggingCacheObserver(log: Logger, options?: LoggingCacheObserverOptions): CacheObserver {
  const level = options?.level ?? 'debug'
  const includeKeys = options?.includeKeys === true

  return {
    onHit(event) {
      log[level](
        {
          route: event.route,
          revalidated: event.revalidated,
          ageSeconds: event.age / Second,
          coalesced: event.coalesced,
          stale: event.stale,
          ...(includeKeys && { key: event.key }),
        },
        'cache hit',
      )
    },

    onMiss(event) {
      log[level]({ route: event.route, reason: event.reason, ...(includeKeys && { key: event.key }) }, 'cache miss')
    },

    onBypass(event) {
      log[level]({ route: event.route, reason: event.reason }, 'cache bypass')
    },

    onStore(event) {
      log[level](
        {
          route: event.route,
          bytes: event.size,
          ttlSeconds: event.ttl / Second,
          tags: event.tags,
          ...(includeKeys && { key: event.key }),
        },
        'cache store',
      )
    },

    onSkip(event) {
      log[level](
        { route: event.route, reason: event.reason, bytes: event.size, ...(includeKeys && { key: event.key }) },
        'cache skip',
      )
    },

    onInvalidate(event) {
      log[level]({ route: event.route, tags: event.tags }, 'cache invalidate')
    },

    onStaleIfError(event) {
      log[level](
        {
          route: event.route,
          ageSeconds: event.age / Second,
          replaced: event.replaced,
          ...(includeKeys && { key: event.key }),
        },
        'cache stale-if-error',
      )
    },

    onError(event) {
      log.error(
        { route: event.route, operation: event.operation, tags: event.tags, err: event.error },
        event.operation === 'lock'
          ? 'cache lock error'
          : event.operation === 'tag-header'
            ? 'cache tag header error'
            : 'cache store error',
      )
    },
  }
}
