import type { Feature, FeatureConfigurer } from '@caffeinejs/application'

import { DistLockBuilder } from './builder.js'
import { DEFAULT_INSTANCE } from './distlock.js'

/** The callback an application writes to configure the distributed lock feature. */
export type DistLockConfigurer<C = unknown> = FeatureConfigurer<DistLockBuilder<C>, C>

/**
 * Installs distributed locking, publishing the lock service under the `DistLock` key, or under `IDistLock(name)`
 * when named.
 *
 * A backend is mandatory, and `MemoryLockBackend` comes from `@caffeinejs/distlock/backend/memory`:
 *
 * ```ts
 * .install(DistributedLock(d => d.backend(new MemoryLockBackend()).ttl(1 * Minute)))
 * ```
 *
 * @param name - Names this lock service, so an application can install several. The unnamed one is bound under
 *   `DistLock`; a named one under `IDistLock(name)` alone. The name `'default'` is the unnamed one.
 */
export function DistributedLock<C = unknown>(configure?: DistLockConfigurer<C>): Feature<C>
export function DistributedLock<C = unknown>(name: string, configure: DistLockConfigurer<C>): Feature<C>
export function DistributedLock<C = unknown>(
  nameOrConfigure?: string | DistLockConfigurer<C>,
  maybeConfigure?: DistLockConfigurer<C>,
): Feature<C> {
  return typeof nameOrConfigure === 'string'
    ? new DistLockBuilder<C>(nameOrConfigure, maybeConfigure as never)
    : new DistLockBuilder<C>(DEFAULT_INSTANCE, nameOrConfigure as never)
}
