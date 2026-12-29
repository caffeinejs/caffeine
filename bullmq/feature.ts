import type { Feature, FeatureConfigurer } from '@caffeinejs/application'

import { BullMQBuilder } from './builder.js'
import { DEFAULT_INSTANCE } from './symbols.js'

/** The builder callback that configures one BullMQ instance, over an application config type `C`. */
export type BullMQConfigurer<C = unknown> = FeatureConfigurer<BullMQBuilder<C>, C>

/**
 * Installs one BullMQ instance: its connection, the queues it serves and the workers that run their jobs. A name, as in
 * `BullMQ('reports', b => …)`, makes it a separate instance with queues and settings of its own.
 *
 * @example
 * ```ts
 * const app = createApplication()
 *   .install(BullMQ(b => b.connection({ host: 'localhost' }).queue(Emails, { defaultJobOptions: { attempts: 3 } })))
 * await app.run()
 * ```
 */
export function BullMQ<C = unknown>(configure?: BullMQConfigurer<C>): Feature<C>
export function BullMQ<C = unknown>(instance: string, configure?: BullMQConfigurer<C>): Feature<C>
export function BullMQ<C = unknown>(
  instanceOrConfigure?: string | BullMQConfigurer<C>,
  maybeConfigure?: BullMQConfigurer<C>,
): Feature<C> {
  return typeof instanceOrConfigure === 'string'
    ? new BullMQBuilder<C>(instanceOrConfigure, maybeConfigure)
    : new BullMQBuilder<C>(DEFAULT_INSTANCE, instanceOrConfigure)
}
