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

/**
 * What one server is built from: its settings, and the plugins it uses. The application's own server and
 * every listener, `.listener(name, ...)`, are each one of these, built the same way; a server serves the routers
 * mounted on it and the controllers bound to it with `@BindTo`, and the application's own server also the unbound
 * ones.
 */
export class ServerDefinition<C = unknown> {
  /** What its `.server(...)` calls return, in call order. */
  readonly server: ServerConfigurer<object, C>[] = []
  /** Its `use` and `on…` method calls in the order written, sealed when its server is built. */
  readonly uses = new UseList()
  /** What its `.basePath(...)` set; the last call wins. */
  basePath: BasePathConfigurer<C> | undefined
  /** Its `.mount(...)` routers, in call order. */
  readonly routers: AnyRouter[] = []
  /**
   * Each mount place's own levels, its route options and detail, kept from the walk that compiles its routers to the
   * one that compiles what their plugins mount, so a router's configurer runs once per place.
   */
  readonly levels = new ScopeChains<RouteGroupLevel[] | undefined>()
  /**
   * Each mount place's {@link FlatParent}, recorded by the walk that compiles its routers, so a router mounted at that
   * place once the server registers its routes nests under it.
   */
  readonly parents = new ScopeChains<FlatParent<Context>>()

  /** @param name - The listener's name; `undefined` for the application's own server. */
  constructor(readonly name?: string) {}
}
