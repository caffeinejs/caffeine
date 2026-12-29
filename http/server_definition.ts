import { ErrPipelineSealed } from './core/error/common.js'
import type { FlatParent } from './core/routing/programmatic/flatten.js'
import type { AnyRouter } from './core/routing/programmatic/programmatic.js'
import { ScopeChains } from './core/routing/scope_chain.js'
import type { RouteGroupLevel } from './core/routing/spec.js'
import type { Context } from './core/server/context.js'
import type { HTTPSetupContext } from './plugin.js'
import type { PluginTarget } from './plugin_slot.js'
import type { ServerConfigurer } from './server.js'

/** What `.basePath(...)` takes besides a string: resolved once at start-up, like a `.server(...)` configurer. */
export type BasePathConfigurer<C> = (
  context: Omit<HTTPSetupContext<C>, 'server'>,
) => string | undefined | Promise<string | undefined>

/** A server's `use()` and `on…` entries in the order written, sealed once its server resolves them. */
export class UseList {
  readonly #entries: PluginTarget[] = []
  #sealed = false

  /** @throws ErrPipelineSealed once sealed. */
  add(target: PluginTarget): this {
    if (this.#sealed) {
      throw new ErrPipelineSealed()
    }

    this.#entries.push(target)
    return this
  }

  /** Seals the list and returns its entries. */
  seal(): readonly PluginTarget[] {
    this.#sealed = true
    return this.#entries
  }
}

/** What one server is built from, the application's own or a listener: its settings, its plugins and its routers. */
export class ServerDefinition<C = unknown> {
  /** What its `.server(...)` calls were given, in call order. */
  readonly server: ServerConfigurer<object, C>[] = []
  /** Its `use` and `on…` method calls in the order written, sealed when its server is built. */
  readonly uses = new UseList()
  /** What its `.basePath(...)` set; the last call wins. */
  basePath: BasePathConfigurer<C> | undefined
  /** Its `.mount(...)` routers, in call order. */
  readonly routers: AnyRouter[] = []
  /** Each mount place's own route options and detail, kept so that a router's configurer runs once per place. */
  readonly levels = new ScopeChains<RouteGroupLevel[] | undefined>()
  /** Each mount place's {@link FlatParent}, for a router mounted there once the server registers its routes. */
  readonly parents = new ScopeChains<FlatParent<Context>>()

  /** @param name - The listener's name; `undefined` for the application's own server. */
  constructor(readonly name?: string) {}
}
