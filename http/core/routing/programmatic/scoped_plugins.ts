import { errMessage } from '@caffeinejs/std/err'

import type { HTTPSetupContext } from '../../../plugin.js'
import { PluginSlot, type PluginTarget, type SlotIdentity } from '../../../plugin_slot.js'
import { ErrConfiguration } from '../../error/common.js'
import type { HookBatch } from '../../lifecycle/batch.js'
import type { RouteGroupScope } from '../route.js'
import { ScopeChains } from '../scope_chain.js'
import { assertNotNestedInItself, scopePathOf } from './flatten.js'
import type { AnyRouter } from './programmatic.js'
import { stateOf, type RouterState } from './state.js'

/** What one place left: its slot, what it runs in the order written, and the routers its plugins mounted. */
interface Registered {
  readonly slot: PluginSlot
  batches: readonly HookBatch[]
  mounted: readonly AnyRouter[]
}

const NONE: readonly never[] = []

/**
 * What the routers and controllers one server serves use, resolved on that server after its own, once per place each
 * is mounted at.
 *
 * A place is a mount chain: a router or a controller with every router it is nested in. A router's `use(...)` and a
 * controller's `@Use(...)` entries resolve here, each plugin handed `context.server` scoped to that place: the hooks it
 * adds run in front of that scope's routes, and what it mounts nests under it. What it mounts is
 * kept here, never written into the router, so a router mounted in two places, or into two applications, starts from
 * what it declared in each.
 */
export class ScopedPlugins {
  readonly #server: PluginSlot
  readonly #identity: SlotIdentity
  readonly #places = new ScopeChains<Registered>()
  /** The chain each place's slot was made for. */
  readonly #chains = new Map<PluginSlot, readonly RouteGroupScope[]>()
  /** Every place's batches in the order they run, a place that failed partway included. */
  readonly #batches: HookBatch[] = []
  #routersMounted = false

  /**
   * @param server - The server's own slot, around every scope.
   * @param identity - The server every scope belongs to.
   */
  constructor(server: PluginSlot, identity: SlotIdentity) {
    this.#server = server
    this.#identity = identity
  }

  /**
   * A router's children at one place, its mount chain `scopes`, as start-up sees them: those it declared, then those
   * its plugins mounted there.
   */
  readonly childrenOf = (state: RouterState, scopes: readonly RouteGroupScope[]): readonly RouterState[] => {
    const mounted = this.#places.get(scopes)?.mounted ?? NONE
    return mounted.length === 0 ? state.children : [...state.children, ...mounted.map(router => stateOf(router)!)]
  }

  /**
   * The hooks the place `scopes[0..at]` runs in front of its own routes, in the order written.
   */
  batchesOf(scopes: readonly RouteGroupScope[], at: number): readonly HookBatch[] {
    return this.#places.get(scopes, at)?.batches ?? NONE
  }

  /** The mount chain `slot` was made for: none for the server's own. */
  chainOf(slot: PluginSlot): readonly RouteGroupScope[] {
    return this.#chains.get(slot) ?? NONE
  }

  /** The slot of the place `scopes`: the server's own for none. */
  serverOf(scopes: readonly RouteGroupScope[]): PluginSlot {
    return scopes.length === 0 ? this.#server : this.#places.get(scopes)!.slot
  }

  /**
   * Every place's batches in the order they run, a place that failed partway included: their server hooks run whatever
   * routes the scope holds.
   */
  get batches(): readonly HookBatch[] {
    return this.#batches
  }

  /** Whether a router's plugin mounted something: what the server's routers serve grew. */
  get routersMounted(): boolean {
    return this.#routersMounted
  }

  /**
   * Resolves the `use(...)` entries of every router reachable from `routers` at each place it is mounted, parents
   * before children, the routers its plugins mount included. `routers` are mounted at this server's root.
   */
  async resolveRouters(routers: readonly AnyRouter[], context: HTTPSetupContext): Promise<void> {
    for (const router of routers) {
      await this.#visit(stateOf(router)!, '', NONE, this.#server, context, [])
    }
  }

  /**
   * Resolves a controller's `@Use(...)` entries at its place, then those of the routers its plugins mounted, which nest
   * under the controller. Resolves to those routers; none for a place already resolved.
   */
  async resolveController(
    scope: RouteGroupScope,
    entries: readonly PluginTarget[],
    context: HTTPSetupContext,
  ): Promise<readonly AnyRouter[]> {
    const chain = [scope]
    if (this.#places.has(chain)) {
      return NONE
    }

    const where = `on controller "${(scope.key as Function).name}"`
    const registered = await this.#resolve(chain, entries, this.#server, context, where)

    for (const router of registered.mounted) {
      await this.#visit(stateOf(router)!, scope.path, chain, registered.slot, context, [])
    }

    return registered.mounted
  }

  async #visit(
    state: RouterState,
    parentPath: string,
    parentChain: readonly RouteGroupScope[],
    parent: PluginSlot,
    context: HTTPSetupContext,
    stack: RouterState[],
  ): Promise<void> {
    // Before its plugins run: a router nested in itself, through any mount, would otherwise be visited without end.
    assertNotNestedInItself(state, stack)
    stack.push(state)

    try {
      const path = scopePathOf(parentPath, state.builder.toRouteGroup().prefix, state)
      const chain = [...parentChain, { key: state, path }]

      let registered = this.#places.get(chain)
      if (registered === undefined) {
        const where = `on router "${state.name ?? state.path}"`
        registered = await this.#resolve(chain, state.uses, parent, context, where)
        this.#routersMounted ||= registered.mounted.length > 0
      }

      // After the router's own plugins, so the routers they mounted are visited too.
      for (const child of this.childrenOf(state, chain)) {
        await this.#visit(child, path, chain, registered.slot, context, stack)
      }
    } finally {
      stack.pop()
    }
  }

  /**
   * Places `routers`, and every router nested in them, under the place `chain`, as resolving them would, with no plugin
   * to run: each gets its slot, so a hook's `server` and the hooks of its place exist for the routes that follow.
   *
   * @throws ErrConfiguration for a router that uses a plugin: it cannot run once the server registers its routes.
   */
  place(routers: readonly AnyRouter[], chain: readonly RouteGroupScope[]): void {
    for (const router of routers) {
      this.#placeOne(stateOf(router)!, chain, [])
    }
  }

  #placeOne(state: RouterState, parentChain: readonly RouteGroupScope[], stack: RouterState[]): void {
    assertNotNestedInItself(state, stack)
    stack.push(state)

    try {
      if (state.uses.length > 0) {
        throw new ErrConfiguration(
          errMessage(
            `Cannot mount router "${state.name ?? state.path}" from an onRoute hook: it uses a plugin, and a plugin cannot run once the server registers its routes`,
          )
            .solutions(
              'Mount the router while the plugin runs, before it returns',
              'Remove ".use(...)" from the router and add its hooks with "route.on…(...)" in the onRoute hook',
            )
            .reference('@caffeinejs/http', ErrConfiguration)
            .build(),
        )
      }

      const path = scopePathOf(parentChain.at(-1)?.path ?? '', state.builder.toRouteGroup().prefix, state)
      const chain = [...parentChain, { key: state, path }]

      if (this.#places.get(chain) === undefined) {
        this.#place(chain, this.serverOf(parentChain))
      }

      for (const child of this.childrenOf(state, chain)) {
        this.#placeOne(child, chain, stack)
      }
    } finally {
      stack.pop()
    }
  }

  // One place's slot, recorded first: a place is resolved once, whatever its plugins do.
  #place(chain: readonly RouteGroupScope[], parent: PluginSlot): Registered {
    const slot = new PluginSlot(chain.at(-1)!.path, parent)
    slot.forServer(this.#identity)
    this.#chains.set(slot, chain)

    return this.#places.at(chain, () => ({ slot, batches: NONE, mounted: NONE }))
  }

  /** Resolves one place's entries in its own slot, scoped to that place. */
  async #resolve(
    chain: readonly RouteGroupScope[],
    entries: readonly PluginTarget[],
    parent: PluginSlot,
    context: HTTPSetupContext,
    where: string,
  ): Promise<Registered> {
    const registered = this.#place(chain, parent)
    const { slot } = registered

    const batches: HookBatch[] = []
    await slot.resolve(entries, context, where, batch => {
      batches.push(batch)
      this.#batches.push(batch)
    })
    registered.batches = batches
    registered.mounted = adopt(chain.at(-1)!.key, slot.mounted)

    return registered
  }
}

// Siblings only, as `Router.mount` adopts: the same router twice under one place is the same routes twice, and one the
// router declares is already its child.
function adopt(key: object, routers: readonly AnyRouter[]): readonly AnyRouter[] {
  const declared: readonly RouterState[] = typeof key === 'function' ? NONE : (key as RouterState).children
  const adopted: AnyRouter[] = []
  const seen = new Set<RouterState>()

  for (const router of routers) {
    const child = stateOf(router)!
    if (!declared.includes(child) && !seen.has(child)) {
      seen.add(child)
      adopted.push(router)
    }
  }

  return adopted
}
