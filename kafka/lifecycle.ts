import type { ContainerOps } from '@caffeinejs/di'

import type { KafkaListenerContainer } from './consumer/consumer.js'
import { ErrKafkaUnknownInstance } from './errors.js'
import { DEFAULT_INSTANCE, Keys } from './symbols.js'

/**
 * Starts the Kafka engines during `container.init()` and drains them during `container.dispose()`. One is bound per
 * instance; the first instance's starts every instance's engine, so Kafka start-up is one operation, and drains every
 * one before any template closes, so a listener of one instance can still send through another's template while it
 * drains. Each engine's binding also stops it on `container.dispose()`.
 */
export class KafkaLifecycle {
  readonly #container: ContainerOps
  readonly #engine: KafkaListenerContainer
  readonly #engines: KafkaListenerContainer[]

  // Resolving every engine here creates this lifecycle after every engine and template, so the container disposes it
  // before any of them.
  constructor(container: ContainerOps, engine: KafkaListenerContainer) {
    this.#container = container
    this.#engine = engine
    this.#engines = container
      .getBindingsByLabel(Keys.KAFKA_CONTAINER)
      .map(({ binding }) => container.wrapBinding<KafkaListenerContainer>(binding).get())
  }

  async onBootstrap(): Promise<void> {
    const engines = this.#engines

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

  /** Stops every instance's engine: the first instance's lifecycle drains them all, the others have nothing to do. */
  async onDestroy(): Promise<void> {
    if (this.#engines[0] !== this.#engine) {
      return
    }
    const results = await Promise.allSettled(this.#engines.map(engine => engine.stop()))
    const failed = results.find(result => result.status === 'rejected')
    if (failed !== undefined) {
      throw failed.reason
    }
  }
}
