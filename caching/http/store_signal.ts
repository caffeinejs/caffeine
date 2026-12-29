import type { Duration } from '@caffeinejs/std/duration'
import { errMessage } from '@caffeinejs/std/err'

import type { CacheOperation } from './observer.js'

/**
 * Reported to `CacheObserver.onError` for a store call that did not settle within `storeTimeout`, or a lock that did not
 * answer within `lockTimeout`.
 */
export class ErrCacheStoreTimeout extends Error {
  readonly code = 'ERR_CACHE_STORE_TIMEOUT'

  constructor(operation: CacheOperation, timeout: Duration) {
    super(
      errMessage(
        `Cannot wait for the cache ${operation === 'lock' ? 'lock' : 'store'}: "${operation}" did not settle within ${timeout}ms`,
      )
        .reference('@caffeinejs/caching', ErrCacheStoreTimeout)
        .build(),
    )
    this.name = 'ErrCacheStoreTimeout'
  }
}

/**
 * Runs one store or lock call under the request's signal and the timeout, and rejects with the reason of the one that
 * aborts it.
 */
export function withStoreSignal<T>(
  operation: CacheOperation,
  requestSignal: AbortSignal | undefined,
  timeout: Duration | undefined,
  call: (signal?: AbortSignal) => Promise<T>,
): Promise<T> {
  if (timeout === undefined) {
    return call(requestSignal)
  }

  if (requestSignal?.aborted) {
    return Promise.reject(requestSignal.reason)
  }

  const controller = new AbortController()
  const { signal } = controller
  const timer = setTimeout(() => controller.abort(new ErrCacheStoreTimeout(operation, timeout)), timeout)
  timer.unref()

  const onRequestAbort = () => controller.abort(requestSignal!.reason)
  requestSignal?.addEventListener('abort', onRequestAbort, { once: true })

  return new Promise<T>((resolve, reject) => {
    function settle() {
      clearTimeout(timer)
      requestSignal?.removeEventListener('abort', onRequestAbort)
      signal.removeEventListener('abort', onAbort)
    }

    function onAbort() {
      settle()
      reject(signal.reason)
    }

    // Ahead of the store's own listener, so that the store's rejection lands on a promise already settled.
    signal.addEventListener('abort', onAbort, { once: true })

    let pending: Promise<T>
    try {
      pending = call(signal)
    } catch (error) {
      settle()
      reject(error)
      return
    }

    pending.then(
      value => {
        settle()
        resolve(value)
      },
      (error: unknown) => {
        settle()
        reject(error)
      },
    )
  })
}
