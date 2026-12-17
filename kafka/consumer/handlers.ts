import type { ConfigSnapshot } from '@caffeinejs/application/config'
import type { ContainerOps } from '@caffeinejs/di'

import { getHandlerInstance, getHandlerListeners, type ListenerSpec } from '../decorators/registrar.js'
import { ErrKafkaUnknownHandler, ErrKafkaUnknownInstance } from '../errors.js'
import { kHandler } from '../symbols.js'

/** A `@KafkaHandler` object: its listener methods, by name. */
export type HandlerObject = Record<string | symbol, (...args: unknown[]) => unknown>

/** A `@KafkaHandler` object and the listeners its class declares. */
export interface Handler {
  readonly target: HandlerObject
  readonly listeners: readonly ListenerSpec[]
}

/**
 * The `@KafkaHandler` objects of one Kafka instance, taken from those of the whole application. They are looked up the
 * first time they are read, and kept.
 */
export class Handlers implements Iterable<Handler> {
  readonly #instance: string
  readonly #config: ConfigSnapshot<unknown>
  readonly #find: () => readonly HandlerObject[]
  #handlers?: readonly Handler[]

  constructor(instance: string, config: ConfigSnapshot<unknown>, find: () => readonly HandlerObject[]) {
    this.#instance = instance
    this.#config = config
    this.#find = find
  }

  /**
   * Looks the handlers up and runs the callbacks of their decorators, unless it is done already.
   *
   * @throws ErrKafkaListenerConfiguration when a callback throws.
   */
  load(): readonly Handler[] {
    this.#handlers ??= this.#find()
      .filter(target => getHandlerInstance(target.constructor) === this.#instance)
      .map(target => ({ target, listeners: getHandlerListeners(target.constructor, this.#config) }))

    return this.#handlers
  }

  [Symbol.iterator](): Iterator<Handler> {
    return this.load()[Symbol.iterator]()
  }
}

/** The objects of every `@KafkaHandler` in the container, whatever their instance. */
export function findHandlers(container: Pick<ContainerOps, 'getBindingsByLabel' | 'wrapBinding'>): HandlerObject[] {
  return container
    .getBindingsByLabel(kHandler)
    .map(({ binding }) => container.wrapBinding<HandlerObject>(binding).get())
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
