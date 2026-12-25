import type { Duration } from '@caffeinejs/std/duration'
import { errMessage } from '@caffeinejs/std/err'

import { ErrDistLockConfiguration } from './errors.js'

// Refuses a duration nothing can run on: one that is not finite, a `ttl` that is not above 0, or a `wait` or a
// `retryDelay` below 0. `refused` opens the message, such as `Cannot acquire lock "k"`, and `example` is code that sets
// a good one.
export function requireDuration(
  setting: 'ttl' | 'wait' | 'retryDelay',
  value: Duration,
  refused: string,
  example: string,
): void {
  const positive = setting === 'ttl'
  if (Number.isFinite(value) && (positive ? value > 0 : value >= 0)) {
    return
  }

  const allowed = positive ? 'above 0' : 'of 0 or more'
  // Not `formatDuration`: it rounds to the nanosecond, so a `wait` just below 0 would read as the 0 it may be.
  const written = Number.isFinite(value) ? `${value}ms` : String(value)
  throw new ErrDistLockConfiguration(
    errMessage(`${refused}: ${setting} "${written}" is not a finite duration ${allowed}`)
      .solutions(`Pass a finite duration ${allowed}, for example ${example}`)
      .reference('@caffeinejs/distlock', ErrDistLockConfiguration)
      .build(),
  )
}
