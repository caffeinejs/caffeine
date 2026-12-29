import { CaffeineIoC, Snapshot } from '@caffeinejs/di'
import type {
  Binding,
  BindingSpec,
  Container,
  InjectionToken,
  Module,
  ModuleFn,
  OverrideOps,
  TokenValue,
} from '@caffeinejs/di'

import { allTransitiveDeps, exclusiveDeps, focusedDeps } from './_graph.js'

interface IsolationEntry {
  configure: (spec: BindingSpec<any, any>) => void
  pruneSharedDependencies: boolean
}

/**
 * Builds a {@link Container} for a test from a container or a {@link Snapshot}, with bindings added, replaced or
 * removed.
 */
export class TestContainer {
  readonly #snap: Snapshot
  readonly #overrides = new Map<InjectionToken, (spec: BindingSpec<any, any>) => void>()
  readonly #isolations = new Map<InjectionToken, IsolationEntry>()
  readonly #skips = new Set<InjectionToken>()

  #asyncPolicy: Set<InjectionToken> | null = null
  #focusRoots: Set<InjectionToken> | null = null
  #profiles: string[] | null = null
  #modules: Array<Module | ModuleFn> = []
  #lazy: boolean = true

  constructor()
  constructor(container: Container)
  constructor(snap: Snapshot)
  constructor(source?: Container | Snapshot) {
    if (source === undefined) {
      this.#snap = new CaffeineIoC().snapshot()
      return
    }

    if (source == null) {
      throw new Error('TestContainer requires either a Container instance or a container Snapshot')
    }

    this.#snap = source instanceof CaffeineIoC ? source.snapshot() : (source as Snapshot)
  }

  /** Whether bindings that do not say so themselves are created on first use, `true` by default. */
  lazy(value: boolean): this {
    this.#lazy = value
    return this
  }

  /** Activates the given profiles in place of the source's. Each call adds to the others. */
  profiles(profile: string, ...rest: string[]): this {
    if (this.#profiles == null) {
      this.#profiles = []
    }
    this.#profiles.push(profile, ...rest)
    return this
  }

  /** Adds modules, which run after the source's. Each call adds to the others. */
  modules(module: Module | ModuleFn, ...rest: Array<Module | ModuleFn>): this {
    this.#modules.push(module, ...rest)
    return this
  }

  /** Replaces the binding for `key`, or adds it when the container has none. */
  override<K extends InjectionToken<any>>(key: K, configure: (spec: BindingSpec<TokenValue<K>, K>) => void): this {
    this.#overrides.set(key, configure as (spec: BindingSpec<any, any>) => void)
    return this
  }

  /** Replaces the binding for `key` with a ready-made value. A partial fake is accepted. */
  overrideWithMock<T>(key: InjectionToken<T>, mock: T | object): this {
    return this.override(key, b => b.toValue(mock as T))
  }

  /**
   * Replaces the binding for `key` and removes the dependencies that only it uses.
   *
   * @param pruneSharedDependencies - `true` removes all its dependencies, the ones other bindings use included.
   */
  isolate<K extends InjectionToken<any>>(
    key: K,
    pruneSharedDependencies: boolean,
    configure: (spec: BindingSpec<TokenValue<K>, K>) => void,
  ): this {
    this.#isolations.set(key, {
      configure: configure as (spec: BindingSpec<any, any>) => void,
      pruneSharedDependencies,
    })
    return this
  }

  /**
   * Replaces the binding for `key` with a ready-made value and removes its dependencies, as {@link isolate} does. A
   * partial fake is accepted.
   */
  isolateWithMock<T>(key: InjectionToken<T>, pruneSharedDependencies: boolean, mock: T | object): this {
    return this.isolate(key, pruneSharedDependencies, b => b.toValue(mock as T))
  }

  /**
   * Removes every async binding, except `exceptions` and the keys given to {@link override} or {@link isolate}. Each
   * call adds exceptions.
   */
  skipAsyncBindings(...exceptions: InjectionToken[]): this {
    if (this.#asyncPolicy == null) {
      this.#asyncPolicy = new Set()
    }
    for (const k of exceptions) {
      this.#asyncPolicy.add(k)
    }
    return this
  }

  /**
   * Removes the listed bindings from the test container.
   */
  skip(key: InjectionToken, ...rest: InjectionToken[]): this {
    this.#skips.add(key)
    for (const k of rest) {
      this.#skips.add(k)
    }
    return this
  }

  /** Keeps only the given keys and everything they depend on. Each call adds to the others. */
  focus(root: InjectionToken, ...rest: InjectionToken[]): this {
    if (this.#focusRoots == null) {
      this.#focusRoots = new Set()
    }
    this.#focusRoots.add(root)
    for (const k of rest) {
      this.#focusRoots.add(k)
    }
    return this
  }

  /** Builds the {@link Container}, not yet initialized. */
  build(): Container {
    const snap =
      this.#profiles == null
        ? this.#snap
        : new Snapshot({
            declarations: this.#snap.declarations(),
            modules: this.#snap.modules,
            profiles: this.#profiles,
            decorators: this.#snap.decorators,
            values: this.#snap.values,
            scopedConfig: this.#snap.scopedConfig,
          })

    const di = new CaffeineIoC({ lazy: this.#lazy })
    di.restore(snap)

    if (this.#modules.length > 0) {
      di.addModules(this.#modules[0]!, ...this.#modules.slice(1))
    }

    di.overrides(ops => this.#apply(ops))

    return di
  }

  /**
   * Filters and replaces the bindings of the container once every one is registered.
   */
  #apply(ops: OverrideOps): void {
    const all = [...ops.entries()]
    let entries: [InjectionToken, Binding][] = all
    const keep = (predicate: (key: InjectionToken, binding: Binding) => boolean): void => {
      entries = entries.filter(([k, b]) => predicate(k, b))
    }

    if (this.#asyncPolicy != null) {
      const exempt = new Set<InjectionToken>([...this.#overrides.keys(), ...this.#isolations.keys()])
      keep((k, b) => !b.async || this.#asyncPolicy!.has(k) || exempt.has(k))
    }

    if (this.#focusRoots != null) {
      const focused = focusedKeys(entries, this.#focusRoots)
      keep(k => focused.has(k))
    }

    if (this.#isolations.size > 0) {
      const pruned = this.#prunedByIsolation(entries)
      keep(k => !pruned.has(k))
    }

    if (this.#skips.size > 0) {
      keep(k => !this.#skips.has(k))
    }

    const kept = new Set(entries.map(([k]) => k))
    for (const [key] of all) {
      if (!kept.has(key)) {
        ops.unbind(key)
      }
    }

    for (const [key, { configure }] of this.#isolations) {
      ops.rebind(key, configure)
    }

    for (const [key, configure] of this.#overrides) {
      ops.rebind(key, configure)
    }
  }

  /**
   * The isolated keys, and the dependencies each isolation prunes: only its exclusive ones, or all of them when it
   * prunes shared dependencies too.
   */
  #prunedByIsolation(entries: [InjectionToken, Binding][]): Set<InjectionToken> {
    const exclusiveKeys = new Set<InjectionToken>()
    const allDepKeys = new Set<InjectionToken>()

    for (const [key, { pruneSharedDependencies }] of this.#isolations) {
      if (pruneSharedDependencies) {
        allDepKeys.add(key)
      } else {
        exclusiveKeys.add(key)
      }
    }

    const pruned = new Set<InjectionToken>(this.#isolations.keys())

    if (exclusiveKeys.size > 0) {
      for (const k of exclusiveDeps(entries, exclusiveKeys)) {
        pruned.add(k)
      }
    }

    if (allDepKeys.size > 0) {
      for (const k of allTransitiveDeps(entries, allDepKeys)) {
        pruned.add(k)
      }
    }

    return pruned
  }
}

/**
 * The roots and everything they depend on.
 */
function focusedKeys(entries: [InjectionToken, Binding][], roots: Set<InjectionToken>): Set<InjectionToken> {
  const focused = new Set<InjectionToken>(roots)
  for (const k of focusedDeps(entries, roots)) {
    focused.add(k)
  }

  return focused
}

/**
 * Creates a test container with no source: it holds the decorated classes the test imports and what
 * {@link TestContainer.modules} adds.
 */
export function newTestContainer(): TestContainer
/** Creates a test container from the bindings, modules, profiles and configuration of `container`. */
export function newTestContainer(container: Container): TestContainer
/** Creates a test container from the bindings, modules, profiles and configuration of a {@link Snapshot}. */
export function newTestContainer(snap: Snapshot): TestContainer
export function newTestContainer(source?: Container | Snapshot): TestContainer {
  if (source === undefined) {
    return new TestContainer()
  }
  return new TestContainer(source as Container)
}
