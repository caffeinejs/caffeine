import type { Logger } from '@caffeinejs/application/logger'

import type { KafkaClients, ResolvedKafkaConfig } from './config.js'

/**
 * What the producer and the container of one instance need: its name, its resolved settings, its clients and its
 * logger.
 */
export interface KafkaRuntime {
  name: string
  config: ResolvedKafkaConfig
  clients: KafkaClients
  /** The instance's logger: the application logger's child named for the instance, or the one `k.logger()` gave. */
  log: Logger
}
