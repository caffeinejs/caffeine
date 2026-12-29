import { ErrApplicationStarted, type FeatureConfigureKit } from '@caffeinejs/application'
import type { NamedToken } from '@caffeinejs/di'
import { errMessage } from '@caffeinejs/std/err'

import type { HTTPPlugin, HTTPSetupContext } from '../../plugin.js'
import type { ServerConfigurer } from '../../server.js'
import { ServerDefinition } from '../../server_definition.js'
import { ErrConfiguration } from '../error/common.js'
import { hookPlugin } from '../lifecycle/batch.js'
import { HookAdder, kAddBodyParser, kAddHook, type HookFn, type HookName } from '../lifecycle/lifecycle.js'
import type { AnyRouter } from '../routing/programmatic/programmatic.js'
import { applyBodyParserOp, type BodyParserOp } from '../server/body_parser.js'
import type { ServerSettings } from '../server/settings.js'

/**
 * Builds one listener: a server that serves only the routers mounted on it and the controllers bound to it with
 * `@BindTo(name)`. Plugins and hooks of the application's own server do not reach it, `authentication()` included: add
 * them here.
 */
export class ListenerBuilder<C = unknown, S extends object = ServerSettings> extends HookAdder<C> {
  readonly #definition: ServerDefinition<C>

  constructor(definition: ServerDefinition<C>) {
    super()
    this.#definition = definition
  }

  /**
   * Configures this listener's server with the settings the application's adapter takes. Several calls merge section by
   * section, the later ones winning.
   */
  server(configure: ServerConfigurer<S, C>): this {
    this.#definition.server.push(configure)
    return this
  }

  /**
   * Mounts routers on this server alone. `RoutesOf<typeof app>` leaves their routes out: a typed client takes
   * `RoutesOf<typeof router>`.
   */
  mount(...routers: AnyRouter[]): this {
    this.#definition.routers.push(...routers)
    return this
  }

  /**
   * Adds a plugin, or the plugin a container key is bound to, to this server alone.
   *
   * @throws ErrPipelineSealed once this server is built.
   */
  use(plugin: HTTPPlugin<C> | NamedToken<HTTPPlugin<C>>): this {
    this.#definition.uses.add(plugin)
    return this
  }

  protected override [kAddHook](name: HookName, fn: HookFn<HookName, C>): void {
    this.#definition.uses.add(hookPlugin(name, fn as HookFn<HookName>))
  }

  protected override [kAddBodyParser](_name: string, op: BodyParserOp): void {
    this.#definition.uses.add(({ server }) => {
      applyBodyParserOp(server, op)
    })
  }
}

/** Fills a listener's builder at start-up, with the setup context except `server`. */
export type ListenerConfigurer<C = unknown, S extends object = ServerSettings> = (
  listener: ListenerBuilder<C, S>,
  context: Omit<HTTPSetupContext<C>, 'server'>,
) => void

/**
 * Adds listeners from a feature: what {@link listenersOf} returns. `S` is the settings type the listener's
 * `.server(...)` writes.
 */
export interface ListenerAdder<C = unknown, S extends object = ServerSettings> {
  /**
   * Adds a listener named `name`, which `configure` fills at start-up.
   *
   * @throws ErrConfiguration when a listener of that name is already added.
   * @throws ErrApplicationStarted once the application has built its servers.
   */
  add(name: string, configure?: ListenerConfigurer<C, S>): void
}

/** The listeners an application runs besides its own server, in the order they were added. */
export class Listeners<C = unknown> implements ListenerAdder<C, object> {
  readonly #added: { definition: ServerDefinition<C>; configure?: ListenerConfigurer<C, object> }[] = []
  #built = false

  add(name: string, configure?: ListenerConfigurer<C, object>): void {
    if (this.#built) {
      throw new ErrApplicationStarted()
    }

    if (this.#added.some(({ definition }) => definition.name === name)) {
      throw new ErrConfiguration(
        errMessage(`Cannot add listener "${name}": a listener named "${name}" is already added`)
          .solutions(
            'Add one of them under another name, in its ".listener(name, ...)" or "listenersOf(kit).add(name, ...)"',
          )
          .reference('@caffeinejs/http', ErrConfiguration)
          .build(),
      )
    }

    this.#added.push({ definition: new ServerDefinition<C>(name), configure })
  }

  /** Runs every listener's callback and returns what each server is built from. */
  build(context: Omit<HTTPSetupContext<C>, 'server'>): ServerDefinition<C>[] {
    this.#built = true

    return this.#added.map(({ definition, configure }) => {
      configure?.(new ListenerBuilder(definition), context)
      return definition
    })
  }
}

/** What a web application hands a feature's configure step. Add a listener to it with {@link listenersOf}. */
export interface HTTPFeatureConfigureKit<C = unknown> extends FeatureConfigureKit<C> {
  readonly listeners: ListenerAdder<C, object>
}

/**
 * Lets a feature add a listener from its configure step. `S` is the settings type the feature writes, such as
 * `NodeServerSettings` for a `listen` section.
 *
 * @throws ErrConfiguration when the application is not a web application.
 */
export function listenersOf<C, S extends object = ServerSettings>(kit: FeatureConfigureKit<C>): ListenerAdder<C, S> {
  const listeners = (kit as Partial<HTTPFeatureConfigureKit<C>>).listeners

  if (listeners === undefined) {
    throw new ErrConfiguration(
      errMessage('Cannot add a listener: the application is not a web application')
        .solutions('Install the feature on createWebApplication()')
        .reference('@caffeinejs/http', ErrConfiguration)
        .build(),
    )
  }

  return listeners as ListenerAdder<C, S>
}
