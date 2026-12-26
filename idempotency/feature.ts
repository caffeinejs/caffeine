import type { Feature, FeatureConfigurer } from '@caffeinejs/application'

import { IdempotencyBuilder } from './builder.js'

/** The callback an application writes to configure the idempotency feature. */
export type IdempotencyConfigurer<C = unknown> = FeatureConfigurer<IdempotencyBuilder<C>, C>

/**
 * Installs one idempotency instance: binds its `IdempotencyService` and weaves the `@Idempotent` methods that run on it.
 * `IdempotencyContext`, which every instance shares, is bound too, except where its own documentation says to bind it by
 * hand. The HTTP plugin `idempotency()` from `@caffeinejs/idempotency/http` runs on what it binds.
 *
 * A store is mandatory: any `IdempotencyStore`, such as `PostgresIdempotencyStore` from
 * `@caffeinejs/idempotency/store/postgres`, or `MemoryIdempotencyStore` from `@caffeinejs/idempotency/store/memory` for
 * one process:
 *
 * ```ts
 * .install(Idempotency(i => i.store(new PostgresIdempotencyStore(pool)).ttl(24 * Hour)))
 * ```
 *
 * @param name - Names this instance, so an application can install several, each with a store and settings of its own.
 *   The unnamed one is bound under `IdempotencyService`; a named one under `IIdempotencyService(name)` alone. The name
 *   `'default'` is the unnamed one.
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
