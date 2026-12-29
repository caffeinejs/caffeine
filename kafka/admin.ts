import { Admin, type AdminOptions } from '@platformatic/kafka'

/**
 * The `@platformatic/kafka` admin client of a Kafka instance: inject `KafkaAdmin`, or `IKafkaAdmin(name)` for a named
 * one. Everything that injects it shares it, so do not close it: the application does.
 */
export class KafkaAdmin extends Admin {
  // Declared, not inherited, because the container counts a class's constructor parameters to inject them.
  // oxlint-disable-next-line no-useless-constructor -- the container reads its parameter count
  constructor(options: AdminOptions) {
    super(options)
  }
}
