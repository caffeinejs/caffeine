import type { Feature, FeatureConfigurer } from '@caffeinejs/application'

import { IdempotencyBuilder } from './builder.js'

/** The callback an application writes to configure the idempotency feature. */
export type IdempotencyConfigurer<C = unknown> = FeatureConfigurer<IdempotencyBuilder<C>, C>

/**
 * Installs idempotency: binds `IdempotencyService` and `IdempotencyContext`, and weaves every `@Idempotent` method.
 * The HTTP plugin `idempotency()` from `@caffeinejs/idempotency/http` runs on what it binds.
 *
 * A store is mandatory: any `IdempotencyStore`, such as `PostgresIdempotencyStore` from
 * `@caffeinejs/idempotency/store/postgres`, or `MemoryIdempotencyStore` from `@caffeinejs/idempotency/store/memory` for
 * one process:
 *
 * ```ts
 * .install(Idempotency(i => i.store(new PostgresIdempotencyStore(pool)).ttl(24 * Hour)))
 * ```
 */
export function Idempotency<C = unknown>(configure?: IdempotencyConfigurer<C>): Feature<C> {
  return new IdempotencyBuilder<C>(configure)
}
