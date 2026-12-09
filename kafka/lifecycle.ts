import type { ContainerOps } from '@caffeinejs/di'

import type { KafkaListenerContainer } from './consumer/consumer.js'
import { ErrKafkaUnknownInstance } from './errors.js'
import { DEFAULT_INSTANCE, Keys } from './symbols.js'

/**
 * Starts the Kafka engines during `container.init()`. One is bound per instance; the first instance's starts every
 * instance's engine, so Kafka start-up is one operation. Each engine's binding stops it on `container.dispose()`.
 */
export class KafkaLifecycle {
  readonly #container: ContainerOps
  readonly #engine: KafkaListenerContainer

  constructor(container: ContainerOps, engine: KafkaListenerContainer) {
    this.#container = container
    this.#engine = engine
  }

  async onBootstrap(): Promise<void> {
    const engines = this.#container
      .getBindingsByLabel(Keys.KAFKA_CONTAINER)
      .map(({ binding }) => this.#container.wrapBinding<KafkaListenerContainer>(binding).get())

    // The first instance's lifecycle starts them all; the others have nothing left to do.
    if (engines[0] !== this.#engine) {
      return
    }

    const configured = new Set(engines.map(engine => engine.name))

    // Fail fast: a handler tagged for an instance that was never configured would otherwise never run.
    for (const { key, binding } of this.#container.getBindingsByLabel(Keys.KAFKA_HANDLER)) {
      const instance = (binding.tags.get(Keys.KAFKA_INSTANCE) as string | undefined) ?? DEFAULT_INSTANCE
      if (!configured.has(instance)) {
        const handler = (binding.type as { name?: string } | undefined)?.name ?? String(key)
        throw new ErrKafkaUnknownInstance(handler, instance, [...configured])
      }
    }

    // A failure part-way stops the instances already started before it is reported: the start failure is the cause,
    // so an error stopping must not replace it.
    const started: KafkaListenerContainer[] = []
    try {
      for (const engine of engines) {
        started.push(engine)
        await engine.start()
      }
    } catch (error) {
      await Promise.allSettled(started.map(engine => engine.stop()))
      throw error
    }
  }
}
