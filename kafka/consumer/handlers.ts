import type { ConfigSnapshot } from '@caffeinejs/application/config'

import { getHandlerInstance, getHandlerListeners, type ListenerSpec } from '../decorators/registrar.js'
import { ErrKafkaUnknownHandler, ErrKafkaUnknownInstance } from '../errors.js'

/** A `@KafkaHandler` object: its listener methods, by name. */
export type HandlerObject = Record<string | symbol, (...args: unknown[]) => unknown>

/** A `@KafkaHandler` object and the listeners its class declares. */
export interface Handler {
  readonly target: HandlerObject
  readonly listeners: readonly ListenerSpec[]
}

/** The `@KafkaHandler` objects of one Kafka instance, taken from those of the whole application. */
export class Handlers implements Iterable<Handler> {
  readonly #handlers: readonly Handler[]

  constructor(instance: string, config: ConfigSnapshot<unknown>, targets: readonly HandlerObject[]) {
    this.#handlers = targets
      .filter(target => getHandlerInstance(target.constructor) === instance)
      .map(target => ({ target, listeners: getHandlerListeners(target.constructor, config) }))
  }

  [Symbol.iterator](): Iterator<Handler> {
    return this.#handlers[Symbol.iterator]()
  }
}

/**
 * Checks every handler against the installed instances.
 *
 * @throws ErrKafkaUnknownHandler when a handler's object is not an instance of a `@KafkaHandler` class.
 * @throws ErrKafkaUnknownInstance when a handler names an instance that is not installed.
 */
export function assertHandlersServed(targets: readonly HandlerObject[], instances: readonly string[]): void {
  for (const { constructor: handler } of targets) {
    const instance = getHandlerInstance(handler)
    if (instance === undefined) {
      throw new ErrKafkaUnknownHandler(handler.name)
    }
    if (!instances.includes(instance)) {
      throw new ErrKafkaUnknownInstance(handler.name, instance, [...instances])
    }
  }
}
