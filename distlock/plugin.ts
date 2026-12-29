import type { Feature, FeatureConfigurer } from '@caffeinejs/application'

import { DistLockBuilder } from './builder.js'
import { DEFAULT_INSTANCE } from './distlock.js'

export type DistLockConfigurer<C = unknown> = FeatureConfigurer<DistLockBuilder<C>, C>

/**
 * Installs distributed locking. A backend is required.
 *
 * @example
 * ```ts
 * .install(DistributedLock(d => d.backend(new MemoryLockBackend()).ttl(1 * Minute)))
 * ```
 *
 * @param name - Names this lock service, to install several. It is then injected with `IDistLock(name)`.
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
