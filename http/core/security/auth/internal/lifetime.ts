import { type Duration, formatDuration, Second } from '@caffeinejs/std/duration'

/**
 * Why a lifetime written to the wire in whole seconds cannot work, or `undefined` when it can: under one second it
 * would be `0`, which deletes a cookie.
 */
export function lifetimeViolation(option: string, lifetime: Duration | undefined): string | undefined {
  if (lifetime === undefined || (Number.isFinite(lifetime) && lifetime >= Second)) {
    return undefined
  }

  return `${option} must be a finite Duration of at least 1s, got "${formatDuration(lifetime)}"`
}
