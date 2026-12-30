import type { Duration } from '@caffeinejs/std/duration'

import { ErrPluginTimeout } from '../error/common.js'
import { isThenable } from './lifecycle.js'

/**
 * Runs a plugin or an `onReady` hook and waits for it, for at most `limit`, `0` waiting indefinitely.
 *
 * @throws ErrPluginTimeout once `limit` has passed.
 */
export function withinPluginTimeout(
  run: () => void | PromiseLike<void>,
  limit: Duration,
  what: string,
): void | PromiseLike<void> {
  const startedAt = performance.now()
  const result = run()

  // A runtime may refuse a timer at module scope, so none is set for what has already finished.
  if (limit === 0 || !isThenable(result)) {
    return result
  }

  // What it ran before it first waited counts too.
  const left = limit - (performance.now() - startedAt)
  let timer: ReturnType<typeof setTimeout> | undefined
  const expired = new Promise<never>((_, reject) => {
    const expire = (): void => reject(new ErrPluginTimeout(what, limit))

    if (left <= 0) {
      expire()
    } else {
      // Referenced on purpose: it is what ends a start-up that nothing else keeps alive.
      timer = setTimeout(expire, Math.ceil(left))
    }
  })

  return Promise.race([result, expired]).finally(() => clearTimeout(timer))
}
