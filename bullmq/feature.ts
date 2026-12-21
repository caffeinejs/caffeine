import type { Feature, FeatureConfigurer } from '@caffeinejs/application'

import { BullMQBuilder } from './builder.js'
import { DEFAULT_INSTANCE } from './symbols.js'

/** The builder callback that configures one BullMQ instance, over an application config type `C`. */
export type BullMQConfigurer<C = unknown> = FeatureConfigurer<BullMQBuilder<C>, C>

/**
 * Installs BullMQ: a shared connection, the queues it serves, and the workers that run their jobs. A queue, a worker, a
 * queue events object, a queue events producer and the flow producer may each have a connection of their own. A named
 * instance, `BullMQ('reports', b => …)`, is a separate set of queues and settings.
 *
 * Workers start in `Application.run()`, once every component is ready, and drain in `Application.close()`, before any
 * component is destroyed. An application only readied with `bootstrap()` can add jobs and runs none.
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
