import { token } from '@caffeinejs/di'
import { Second } from '@caffeinejs/std/duration'

import type { HealthRegistryOptions } from './registry.js'

/**
 * The injection key of the budgets `ApplicationHealth` evaluates with. With nothing bound,
 * {@link defaultHealthRegistryOptions} applies.
 */
export const kHealthRegistryOptions = token<HealthRegistryOptions>(Symbol('caffeine.health.registry.options'))

/** The budgets an application gets when nothing configured them. */
export function defaultHealthRegistryOptions(): HealthRegistryOptions {
  return { indicatorTimeout: 2 * Second, probeDeadline: 3 * Second, cacheTTL: 1 * Second }
}
