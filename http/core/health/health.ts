import type { Feature, FeatureConfigurer } from '@caffeinejs/application'

import { HealthBuilder } from './builder.js'

/** Authors the health budgets through {@link HealthBuilder} instead of a plain object. */
export type HealthConfigurer<C = unknown> = FeatureConfigurer<HealthBuilder<C>, C>

/**
 * Sets the budgets of the application's `ApplicationHealth`: `.install(Health(h => h.indicatorTimeout(1 * Second)))`.
 * It mounts no route: `healthProbes()` does.
 */
export function Health<C = unknown>(configure?: HealthConfigurer<C>): Feature<C> {
  return new HealthBuilder<C>(configure as never)
}
