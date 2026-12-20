import { ErrApplicationStarted, type FeatureConfigureKit } from '@caffeinejs/application'
import type { NamedToken } from '@caffeinejs/di'
import { errMessage } from '@caffeinejs/std/err'

import type { HTTPPlugin, HTTPSetupContext } from '../../plugin.js'
import type { ServerConfigurer } from '../../server.js'
import { ServerDefinition } from '../../server_definition.js'
import { ErrConfiguration } from '../error/common.js'
import { hookPlugin } from '../lifecycle/batch.js'
import { HookAdder, kAddHook, type HookFn, type HookName } from '../lifecycle/lifecycle.js'
import type { AnyRouter } from '../routing/programmatic/programmatic.js'
import type { BodyMode } from '../routing/spec.js'
import type {
  BodyOf,
  BodyParserMethods,
  BodyParserArgs,
  BodyParserSource,
  BodyParserType,
} from '../server/body_parser.js'
import type { ServerSettings } from '../server/settings.js'

/**
 * Fluently builds one listener: a server of its own, on its own port, serving the routers mounted on it with
 * `mount(...)` and the controllers bound to it with `@BindTo(name)`, and nothing else. Handed to the callback of
 * `app.listener(name, ...)` or `listenersOf(kit).add(name, ...)`.
 *
 * The application builds it the way it builds its own server — the same request context, error handling, cookies
 * and start-up checks — and starts it after its own, closing it after its own. Its plugins are its own, added here
 * with `use(...)` and the `on…` methods: nothing the application registers on its
 * own server reaches it, an authentication gate included, and neither do the base path and the server callbacks. A
 * router's own plugins and guards, `router.use(...)` or `@Use(...)` and `router.guards(...)` or
 * `@UseGuards(...)`, go wherever the router does.
 *
 * What a route on it requires is what its router or controller declares, `router.authorize(...)` or
 * `@Authorize(...)`, exactly as on the application's own server. Authenticating takes a gate registered here,
 * `use(authentication())`.
 *
 * Its `on…` methods add to this listener's server, at their place among the `.use(...)` calls, as the application's
 * `on…` methods add to its own: nothing the application adds there reaches this server. They throw `ErrPipelineSealed`
 * once this server is built.
 */
export class ListenerBuilder<C = unknown, S extends object = ServerSettings>
  extends HookAdder<C>
  implements BodyParserMethods
{
  readonly #definition: ServerDefinition<C>

  constructor(definition: ServerDefinition<C>) {
    super()
    this.#definition = definition
  }

  /**
   * Configures the server, the way `.server(...)` configures the application's own. The settings are what the
   * application's adapter takes: `ServerSettings` under none, `NodeServerSettings` under `node()`, with `listen` for
   * where it listens and `http`, `https` or `http2` for Node's own options. Resolved once, at start-up, against the
   * setup context; several calls shallow-merge section by section, in call order. Under `node()`:
   *
   * ```ts
   * .listener('admin', (l, { config }) => l.server(() => ({ listen: config.app.admin })))
   * ```
   */
  server(configure: ServerConfigurer<S, C>): this {
    this.#definition.server.push(configure)
    return this
  }

  /**
   * Mounts programmatic routers on this server alone, the way `app.mount(...)` mounts them on the application's own:
   * compiled the same, nested routers included, and listed in `app.routeGroups` with `boundTo` naming this listener.
   * A router mounted here and on the application is served on both. Mounting it here alone does not add its routes
   * to `RoutesOf<typeof app>`: a typed client for this listener takes the router's own, `RoutesOf<typeof router>`.
   *
   * ```ts
   * .listener('admin', l => l.mount(new Router('/jobs').get('/', () => listJobs())))
   * ```
   */
  mount(...routers: AnyRouter[]): this {
    this.#definition.routers.push(...routers)
    return this
  }

  /**
   * Adds a plugin, or the plugin a container key is bound to, to this server, taking what `app.use(...)` takes, and
   * runs it in the order these calls are written, after the framework's head slots (error handling, cookies).
   *
   * ```ts
   * .listener('admin', l => l
   *   .use(authentication())
   *   .use(kAuditPlugin))
   * ```
   *
   * @throws ErrPipelineSealed once this server is built.
   */
  use(plugin: HTTPPlugin<C> | NamedToken<HTTPPlugin<C>>): this {
    this.#definition.uses.add(plugin)
    return this
  }

  /**
   * Adds a parser for request bodies of `type` to this server: see {@link BodyParserMethods.bodyParser}.
   *
   * @throws ErrPipelineSealed once this server is built.
   */
  bodyParser<M extends BodyMode = 'buffer'>(
    type: BodyParserType,
    parser: BodyParserSource<BodyOf<M>>,
    ...options: BodyParserArgs<M>
  ): this {
    return this.use(({ server }) => {
      server.bodyParser<M>(type, parser, ...options)
    })
  }

  /**
   * Removes the parser this server has for each `type`: see {@link BodyParserMethods.removeBodyParser}.
   *
   * @throws ErrPipelineSealed once this server is built.
   */
  removeBodyParser(type: BodyParserType): this {
    return this.use(({ server }) => {
      server.removeBodyParser(type)
    })
  }

  /**
   * Removes every parser of this server: see {@link BodyParserMethods.removeAllBodyParsers}.
   *
   * @throws ErrPipelineSealed once this server is built.
   */
  removeAllBodyParsers(): this {
    return this.use(({ server }) => {
      server.removeAllBodyParsers()
    })
  }

  protected override [kAddHook](name: HookName, fn: HookFn<HookName, C>): void {
    this.#definition.uses.add(hookPlugin(name, fn as HookFn<HookName>))
  }
}

/**
 * Fills a listener's builder. Runs at start-up, once the container has initialized, with the setup context but the
 * server, which the builder is still describing: `config`, `store`, `logger`, a container that
 * resolves, and `hasFeature`.
 */
export type ListenerConfigurer<C = unknown, S extends object = ServerSettings> = (
  listener: ListenerBuilder<C, S>,
  context: Omit<HTTPSetupContext<C>, 'server'>,
) => void

/**
 * What can add a listener: `app.listener(...)` on the application, `listenersOf(kit)` in a feature. `S` is the
 * settings type the listener's `.server(...)` writes.
 */
export interface ListenerAdder<C = unknown, S extends object = ServerSettings> {
  /**
   * Adds a listener named `name`, serving what is mounted on it or bound to it. The name is taken at once;
   * `configure` runs at start-up.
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

  /** Runs every listener's callback, in add order, and hands back what each server is built from. */
  build(context: Omit<HTTPSetupContext<C>, 'server'>): ServerDefinition<C>[] {
    this.#built = true

    return this.#added.map(({ definition, configure }) => {
      configure?.(new ListenerBuilder(definition), context)
      return definition
    })
  }
}

/** The configure kit a web application hands its features: the usual one, and a way to add a listener. */
export interface HTTPFeatureConfigureKit<C = unknown> extends FeatureConfigureKit<C> {
  readonly listeners: ListenerAdder<C, object>
}

/**
 * Lets a feature add a listener from its configure step, when the application installing it is a web application.
 *
 * `S` is the settings type the feature writes: `NodeServerSettings` for a `listen` section, which an adapter that
 * listens takes; an application under no adapter refuses it at start-up.
 *
 * ```ts
 * protected configure(kit: FeatureConfigureKit<C>): void {
 *   listenersOf<C, NodeServerSettings>(kit).add('metrics', l =>
 *     l.server(() => ({ listen: { port: this.#port } })).use(metrics()),
 *   )
 * }
 * ```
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
