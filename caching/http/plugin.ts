import type { Logger } from '@caffeinejs/application/logger'
import { isValidKey, type Container, type InjectionToken } from '@caffeinejs/di'
import { ErrConfiguration, type HTTPPlugin, type HTTPPluginConfigurer, type HTTPSetupContext } from '@caffeinejs/http'
import { type ByteSize, formatBytes } from '@caffeinejs/std/bytes'
import { type Duration, formatDuration, MAX_TIMER_DELAY, Second } from '@caffeinejs/std/duration'
import { errMessage } from '@caffeinejs/std/err'

import { guardObserver, storeErrorLogger } from './_observe.js'
import { attachCacheHooks, type CacheDeps, type ETagGenerator } from './cache_control.js'
import { attachCacheInvalidateHook } from './cache_invalidate.js'
import type { FlightTable } from './flight.js'
import { composeObservers, type CacheObserver } from './observer.js'
import { DEFAULT_STATUS_HEADER, type HTTPCachingOptions } from './options.js'
import { kBuild, HTTPCachingOptionsBuilder } from './options_builder.js'
import type { HTTPCacheStore } from './store.js'

/** Authors {@link HTTPCachingOptions} through {@link HTTPCachingOptionsBuilder} instead of the plain object. */
export type HTTPCachingConfigurer<C = unknown> = HTTPPluginConfigurer<HTTPCachingOptionsBuilder, C>

/**
 * Caches the responses of the routes that declare `@CacheControl`, and evicts by tag after those that declare
 * `@CacheInvalidate`. Install it once over each route, on the application or on a route group.
 *
 * @throws ErrConfiguration at start-up without a `store`, for a token bound to nothing, or for a setting out of range.
 */
export function HTTPCaching<C = unknown>(options?: HTTPCachingOptions | HTTPCachingConfigurer<C>): HTTPPlugin<C> {
  return context => {
    const { container, logger } = context
    const resolved = typeof options === 'function' ? build(options, context) : (options ?? {})

    const store = resolveCache(resolved.store, container)
    const observer = resolveOptional(resolved.observer, container, 'observer')

    return cachePlugin({
      store,
      etagGenerator: resolveETagGenerator(resolved.etagGenerator, container),
      statusHeader: resolved.statusHeader ?? DEFAULT_STATUS_HEADER,
      observer: guardObserver(withStoreErrorLogger(observer, logger), logger),
      storeTimeout: resolveTimeout('storeTimeout', resolved.storeTimeout, DEFAULT_STORE_TIMEOUT),
      // One table per install: a root install and a group install have stores of their own, and flights too.
      flights: new Map() as FlightTable,
      lockTimeout: resolveTimeout('lockTimeout', resolved.lockTimeout, DEFAULT_LOCK_TIMEOUT),
      lock: resolveOptional(resolved.lock, container, 'lock'),
      varyByQuery: resolved.varyByQuery === undefined ? undefined : Object.freeze([...resolved.varyByQuery]),
      maxEntrySize: resolveMaxEntrySize(resolved.maxEntrySize),
      tagHeader: resolved.tagHeader,
    })(context)
  }
}

const DEFAULT_STORE_TIMEOUT = 2 * Second
const DEFAULT_LOCK_TIMEOUT = 10 * Second

function resolveTimeout(
  option: 'storeTimeout' | 'lockTimeout',
  value: Duration | undefined,
  fallback: Duration,
): Duration {
  if (value === undefined) {
    return fallback
  }

  if (!Number.isFinite(value) || value <= 0 || value > MAX_TIMER_DELAY) {
    throw new ErrConfiguration(
      errMessage(
        `Cannot install HTTP caching: ${option} must be a positive duration of at most ${formatDuration(MAX_TIMER_DELAY)} such as 250 * Millisecond, got "${formatDuration(value)}"`,
      )
        .reference('@caffeinejs/http', ErrConfiguration)
        .build(),
    )
  }

  return value
}

function resolveMaxEntrySize(value: ByteSize | undefined): ByteSize | undefined {
  if (value === undefined) {
    return undefined
  }

  if (!Number.isSafeInteger(value) || value < 0) {
    throw new ErrConfiguration(
      errMessage(
        `Cannot install HTTP caching: maxEntrySize must be a whole number of bytes such as 1 * MiB, got "${formatBytes(value)}"`,
      )
        .reference('@caffeinejs/http', ErrConfiguration)
        .build(),
    )
  }

  return value
}

// A store failure is never silent: an observer that listens for it owns the report, otherwise it is logged.
function withStoreErrorLogger(observer: CacheObserver | undefined, logger: Logger): CacheObserver {
  if (observer === undefined) {
    return storeErrorLogger(logger)
  }

  return observer.onError === undefined ? composeObservers(observer, storeErrorLogger(logger)) : observer
}

function build<C>(configure: HTTPCachingConfigurer<C>, context: HTTPSetupContext<C>): HTTPCachingOptions {
  const builder = new HTTPCachingOptionsBuilder()
  configure(builder, context)
  return builder[kBuild]()
}

// A real store instance is always an object; an InjectionToken is a class, a DeferredCtor, or a branded
// string/symbol — never a plain object — so the two are told apart by shape. `store` has no default: an omitted
// store, or a token that resolves to nothing, both throw.
function resolveCache(
  value: HTTPCacheStore | InjectionToken<HTTPCacheStore> | undefined,
  container: Container,
): HTTPCacheStore {
  if (value === undefined) {
    throw new ErrConfiguration(
      errMessage(
        'Cannot install HTTP caching without a store: pass one explicitly, e.g. .store(new MemoryHTTPCacheStore())',
      )
        .reference('@caffeinejs/http', ErrConfiguration)
        .build(),
    )
  }

  if (isValidKey(value)) {
    const resolved = container.getOptional(value)
    if (resolved === undefined) {
      throw new ErrConfiguration(
        errMessage('Cannot install HTTP caching: no binding registered for the given store token')
          .reference('@caffeinejs/http', ErrConfiguration)
          .build(),
      )
    }
    return resolved
  }

  return value
}

// Told apart from a token by shape, like `store`: an observer or a lock is a plain object or a class instance. A token
// that resolves to nothing throws: silently running without the observer someone asked for would only show up as
// an empty dashboard, and without the lock, as a herd on every replica.
function resolveOptional<T extends object>(
  value: T | InjectionToken<T> | undefined,
  container: Container,
  option: 'observer' | 'lock',
): T | undefined {
  if (value === undefined) {
    return undefined
  }

  if (isValidKey(value)) {
    const resolved = container.getOptional<T>(value)
    if (resolved === undefined) {
      throw new ErrConfiguration(
        errMessage(`Cannot install HTTP caching: no binding registered for the given ${option} token`)
          .reference('@caffeinejs/http', ErrConfiguration)
          .build(),
      )
    }
    return resolved
  }

  return value as T
}

// `ETagGenerator` is a function type, so a token is told apart by shape instead: a `string`/`symbol` names a
// binding, a `function` is the generator itself. A class-shaped token for a function type is not realistic in
// this DI (a constructor whose instances are callable) and is not supported.
function resolveETagGenerator(
  value: ETagGenerator | InjectionToken<ETagGenerator> | undefined,
  container: Container,
): ETagGenerator | undefined {
  if (value === undefined) {
    return undefined
  }

  if (typeof value === 'string' || typeof value === 'symbol') {
    const resolved = container.getOptional(value)
    if (resolved === undefined) {
      throw new ErrConfiguration(
        errMessage('Cannot install HTTP caching: no binding registered for the given etagGenerator token')
          .reference('@caffeinejs/http', ErrConfiguration)
          .build(),
      )
    }
    return resolved
  }

  // Not a token by elimination — the class-token shapes InjectionToken<T> also allows do not apply to a
  // function-valued T, so what remains is the generator itself.
  return value as ETagGenerator
}

/**
 * The plugin `HTTPCaching` installs, with its dependencies given. Register it once over each route that declares
 * caching: two over one route both run.
 */
export function cachePlugin(deps: CacheDeps): HTTPPlugin {
  return context => {
    context.server.onRoute(route => {
      const cacheOpts = route.options.cache
      if (cacheOpts !== undefined) {
        attachCacheHooks(route, cacheOpts, deps)
      }

      const invalidateOpts = route.options.cacheInvalidate
      if (invalidateOpts !== undefined && invalidateOpts !== false) {
        attachCacheInvalidateHook(route, invalidateOpts, deps)
      }
    })
  }
}
