import type { Feature, FeatureConfigurer } from '@caffeinejs/application'

import { defaultKafkaClients } from './clients.js'
import { KafkaBuilder } from './kafka_builder.js'
import { DEFAULT_INSTANCE } from './symbols.js'

/** The builder callback that configures one kafka instance, over an application config type `C`. */
export type KafkaConfigurer<C = unknown> = FeatureConfigurer<KafkaBuilder<C>, C>

/**
 * Installs a Kafka instance, the default one or a named one. Its consumers start with `run()`: an application only
 * readied with `bootstrap()` consumes nothing.
 *
 * @example
 * ```ts
 * const app = createApplication()
 *   .install(Kafka(k => k.brokers('localhost:9092').groupID('svc')))
 *   .install(Kafka('orders', k => k.brokers('localhost:9092').groupID('orders')))
 * await app.run()
 * ```
 */
export function Kafka<C = unknown>(configure?: KafkaConfigurer<C>): Feature<C>
export function Kafka<C = unknown>(instance: string, configure?: KafkaConfigurer<C>): Feature<C>
export function Kafka<C = unknown>(
  instanceOrConfigure?: string | KafkaConfigurer<C>,
  maybeConfigure?: KafkaConfigurer<C>,
): Feature<C> {
  const named = typeof instanceOrConfigure === 'string'
  const instance = named ? instanceOrConfigure : DEFAULT_INSTANCE
  const configure = named ? maybeConfigure : instanceOrConfigure
  return new KafkaBuilder<C>(defaultKafkaClients, instance, configure)
}
