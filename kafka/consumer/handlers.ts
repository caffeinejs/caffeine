import type { ConfigSnapshot } from '@caffeinejs/application/config'
import { type ContainerOps, type NamedToken, type Provider, type Scope, Scopes } from '@caffeinejs/di'

import { getHandlerInstance, getHandlerListeners, type ListenerSpec } from '../decorators/registrar.js'
import { ErrKafkaInvalidHandlerLifetime, ErrKafkaUnknownInstance } from '../errors.js'
import { kHandler } from '../symbols.js'

/** A `@KafkaHandler` object: its listener methods, by name. */
export type HandlerObject = Record<string | symbol, (...args: unknown[]) => unknown>

/** A `@KafkaHandler` class, its scope and the provider of its object. */
export interface HandlerRef {
  readonly type: Function
  readonly scopeID: NamedToken<Scope>
  readonly provider: Provider<HandlerObject>
}

/** The provider of a `@KafkaHandler` object, and the listeners its class declares. */
export interface Handler {
  /** The class's name, for an error that names one of its listeners. */
  readonly name: string
  readonly provider: Provider<HandlerObject>
  /** Whether one object serves every record, so that it can be built before the first one. */
  readonly shared: boolean
  readonly listeners: readonly ListenerSpec[]
}

/**
 * The `@KafkaHandler` classes of one Kafka instance, taken from those of the whole application. They are looked up the
 * first time they are read, and kept. Looking them up creates no handler, so a handler may do it while it is created.
 */
export class Handlers implements Iterable<Handler> {
  readonly #instance: string
  readonly #config: ConfigSnapshot<unknown>
  readonly #find: () => readonly HandlerRef[]
  #handlers?: readonly Handler[]

  constructor(instance: string, config: ConfigSnapshot<unknown>, find: () => readonly HandlerRef[]) {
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
      .filter(({ type }) => getHandlerInstance(type) === this.#instance)
      .map(({ type, scopeID, provider }) => ({
        name: type.name,
        provider,
        shared: scopeID === Scopes.SINGLETON || scopeID === Scopes.REFRESH,
        listeners: getHandlerListeners(type, this.#config),
      }))

    return this.#handlers
  }

  [Symbol.iterator](): Iterator<Handler> {
    return this.load()[Symbol.iterator]()
  }
}

/** Every `@KafkaHandler` in the container, whatever its instance. */
export function findHandlers(container: Pick<ContainerOps, 'getBindingsByLabel' | 'wrapBinding'>): HandlerRef[] {
  // `@KafkaHandler` labels a class's binding, and that one is registered under the class itself.
  return container.getBindingsByLabel(kHandler).map(({ key, binding }) => ({
    type: key as Function,
    scopeID: binding.scopeID,
    provider: container.wrapBinding<HandlerObject>(binding),
  }))
}

/**
 * Checks the instance and the lifetime of every handler. It creates none.
 *
 * @throws ErrKafkaInvalidHandlerLifetime when a handler is transient, by its own lifetime or the container's default.
 * @throws ErrKafkaUnknownInstance when a handler names an instance that is not installed.
 */
export function assertHandlers(handlers: readonly HandlerRef[], instances: readonly string[]): void {
  for (const { type, scopeID } of handlers) {
    if (scopeID === Scopes.TRANSIENT) {
      throw new ErrKafkaInvalidHandlerLifetime(type.name)
    }
    // Set: `@KafkaHandler` registers the instance of every class it labels.
    const instance = getHandlerInstance(type)!
    if (!instances.includes(instance)) {
      throw new ErrKafkaUnknownInstance(type.name, instance, [...instances])
    }
  }
}
