import { $i, Conditional, Injectable, type OnBootstrap, type OnDestroy } from '@caffeinejs/di'

import type { KafkaListenerContainer } from './consumer/consumer.js'
import type { HandlerObject } from './consumer/handlers.js'
import { getHandlerInstance } from './decorators/registrar.js'
import { ErrKafkaUnknownHandler, ErrKafkaUnknownInstance } from './errors.js'
import { kHandler, kListenerContainer } from './symbols.js'

/**
 * Starts every instance's listener container during `container.init()` and drains every one during
 * `container.dispose()`, before any template closes, so a listener of one instance can still send through another's
 * template while it drains. One exists per application that installs Kafka.
 *
 * The containers start in install order. A failed start stops the ones already started, and the start error is what
 * `container.init()` rejects with. Each container's binding also stops it on `container.dispose()`.
 */
@Conditional(c => c.present(kListenerContainer))
@Injectable([$i.allOf(kListenerContainer), $i.allOf(kHandler)])
export class KafkaListenerCoordinator implements OnBootstrap, OnDestroy {
  readonly #containers: readonly KafkaListenerContainer[]
  readonly #handlers: readonly HandlerObject[]

  constructor(containers: KafkaListenerContainer[], handlers: HandlerObject[]) {
    this.#containers = containers
    this.#handlers = handlers
  }

  /**
   * Checks every handler before it starts anything.
   *
   * @throws ErrKafkaUnknownHandler when a handler's object is not an instance of a `@KafkaHandler` class.
   * @throws ErrKafkaUnknownInstance when a handler names an instance that is not installed.
   */
  async onBootstrap(): Promise<void> {
    const configured = this.#containers.map(container => container.name)
    for (const { constructor: handler } of this.#handlers) {
      const instance = getHandlerInstance(handler)
      if (instance === undefined) {
        throw new ErrKafkaUnknownHandler(handler.name)
      }
      if (!configured.includes(instance)) {
        throw new ErrKafkaUnknownInstance(handler.name, instance, configured)
      }
    }

    // A failure part-way stops the instances already started before it is reported: the start failure is the cause,
    // so an error stopping must not replace it.
    const started: KafkaListenerContainer[] = []
    try {
      for (const container of this.#containers) {
        started.push(container)
        await container.start()
      }
    } catch (error) {
      await Promise.allSettled(started.map(container => container.stop()))
      throw error
    }
  }

  async onDestroy(): Promise<void> {
    const results = await Promise.allSettled(this.#containers.map(container => container.stop()))
    const failed = results.find(result => result.status === 'rejected')
    if (failed !== undefined) {
      throw failed.reason
    }
  }
}
