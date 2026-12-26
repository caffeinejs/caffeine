import type { Logger } from '@caffeinejs/application/logger'

import type { KafkaClients, ResolvedKafkaConfig } from './config.js'

/**
 * Internal runtime seam bound per instance. It carries everything the DI-managed
 * beans (`KafkaProducer`, `KafkaListenerContainer`) need: the instance name (to correlate handlers), the resolved
 * config, and the client factory (real platformatic clients in production, fakes in tests).
 */
export interface KafkaRuntime {
  name: string
  config: ResolvedKafkaConfig
  clients: KafkaClients
  /** The instance's logger: the application logger's child named for the instance, or the one `k.logger()` gave. */
  log: Logger
}
