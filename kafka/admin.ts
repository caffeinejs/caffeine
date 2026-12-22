import { Admin, type AdminOptions } from '@platformatic/kafka'

/**
 * The `@platformatic/kafka` admin client of a Kafka instance, built from the instance's brokers, client id, TLS, SASL
 * and `client` settings. Inject the default instance's as `KafkaAdmin`, and any instance's with `IKafkaAdmin(name)`.
 *
 * It is built at start-up, connects on its first request, and closes with the application. It is shared by everything
 * that injects it: closing it closes it for all of them.
 */
export class KafkaAdmin extends Admin {
  // Declared, not inherited, because the container counts a class's constructor parameters to inject them.
  // oxlint-disable-next-line no-useless-constructor -- the container reads its parameter count
  constructor(options: AdminOptions) {
    super(options)
  }
}
