import type { Feature, FeatureConfigurer } from '@caffeinejs/application'

import { IdempotencyBuilder } from './builder.js'

/** The callback an application writes to configure the idempotency feature. */
export type IdempotencyConfigurer<C = unknown> = FeatureConfigurer<IdempotencyBuilder<C>, C>

/**
 * Installs one idempotency instance: its `IdempotencyService`, and the `@Idempotent` methods that run on it. A store is
 * required, such as `PostgresIdempotencyStore`, or `MemoryIdempotencyStore` for one process.
 *
 * @example
 * ```ts
 * .install(Idempotency(i => i.store(new PostgresIdempotencyStore(pool)).ttl(24 * Hour)))
 * ```
 * @param name - Names this instance, so that an application can install several, each with its own store and settings.
 */
export function Idempotency<C = unknown>(configure?: IdempotencyConfigurer<C>): Feature<C>
export function Idempotency<C = unknown>(name: string, configure: IdempotencyConfigurer<C>): Feature<C>
export function Idempotency<C = unknown>(
  nameOrConfigure?: string | IdempotencyConfigurer<C>,
  maybeConfigure?: IdempotencyConfigurer<C>,
): Feature<C> {
  return typeof nameOrConfigure === 'string'
    ? new IdempotencyBuilder<C>(maybeConfigure, nameOrConfigure)
    : new IdempotencyBuilder<C>(nameOrConfigure)
}
