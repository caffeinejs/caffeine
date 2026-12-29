import { Binding } from './binding.js'
import { notNil } from './internal/util/assert/index.js'
import { InjectionToken } from './key.js'

/** The events of a {@link Container}, with what their listeners receive. */
interface Hooks {
  /** A decorated binding is about to be registered, before its profiles and conditions are decided. */
  onDecoratedBinding: { key: InjectionToken; binding: Binding }

  /** A binding is registered, once profiles, conditions and overrides are decided. */
  onBindingRegistered: { key: InjectionToken; binding: Binding }

  /** A binding was dropped by a profile, a condition or an override. */
  onBindingNotRegistered: { key: InjectionToken; binding: Binding }

  onModuleRegistered: { name: string; index: number }

  onModuleRegistrationFailed: { name: string; index: number; error: Error }

  onDisposed: {}

  onBindingInitialized: { key: InjectionToken; binding: Binding; instance: unknown; async: boolean }

  onBindingInitializationFailed: { key: InjectionToken; binding: Binding; error: unknown; async: boolean }
}

/** Registers listeners for the events of a {@link Container}. */
export class HookListener {
  private readonly _listeners = new Map<keyof Hooks, Map<Function, (args: any) => void>>()

  get [Symbol.toStringTag]() {
    return HookListener.name
  }

  /** Calls the listeners of an event. Returns `false` when it has none. */
  emit<E extends keyof Hooks>(event: E, args?: Hooks[E]): boolean {
    notNil(event, `Event name must not be null or undefined`)

    const eventMap = this._listeners.get(event)

    if (eventMap?.size) {
      for (const fn of eventMap.values()) {
        fn(args)
      }

      return true
    }

    return false
  }

  /** Adds a listener. The same function cannot be added twice for one event. */
  on<E extends keyof Hooks>(event: E, listener: (args: Hooks[E]) => void): this {
    notNil(event, `Event name must not be null or undefined`)
    notNil(listener, `Listener function must not be null or undefined`)

    const eventMap = this._listeners.get(event)

    if (eventMap) {
      if (eventMap.has(listener)) {
        throw new Error(`Cannot register listener for event "${String(event)}": a listener is already registered`)
      }

      eventMap.set(listener, listener)

      return this
    }

    this._listeners.set(event, new Map([[listener, listener]]))

    return this
  }

  /** Adds a listener for the next event only. */
  once<E extends keyof Hooks>(event: E, listener: (args: Hooks[E]) => void): this {
    notNil(event, `Event name must not be null or undefined`)
    notNil(listener, `Listener function must not be null or undefined`)

    const eventMap = this._listeners.get(event)

    if (eventMap?.has(listener)) {
      throw new Error(`Cannot register listener for event "${String(event)}": a listener is already registered`)
    }

    const fn = (args: Hooks[E]): void => {
      listener(args)
      const map = this._listeners.get(event)
      map?.delete(listener)
      if (map?.size === 0) {
        this._listeners.delete(event)
      }
    }

    if (eventMap) {
      eventMap.set(listener, fn)

      return this
    }

    this._listeners.set(event, new Map([[listener, fn]]))

    return this
  }

  off<E extends keyof Hooks>(event: E, listener: (args: Hooks[E]) => void): this {
    notNil(event, `Event name must not be null or undefined`)
    notNil(listener, `Listener function must not be null or undefined`)

    const map = this._listeners.get(event)
    map?.delete(listener)

    if (map?.size === 0) {
      this._listeners.delete(event)
    }

    return this
  }

  removeAllListeners<E extends keyof Hooks>(event: E): this {
    this._listeners.delete(notNil(event, `Event name must not be null or undefined`))
    return this
  }
}
