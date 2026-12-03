import { ErrApplicationStarted, type FeatureConfigureKit } from '@caffeinejs/application'
import type { InjectionToken } from '@caffeinejs/di'
import { errMessage } from '@caffeinejs/std/err'

import type { HTTPPlugin, HTTPPluginFactory, HTTPSetupContext } from '../../plugin.js'
import type { ServerConfigurer } from '../../server.js'
import { ServerDefinition } from '../../server_definition.js'
import { ErrConfiguration } from '../error/common.js'
import { HookRegistration } from '../lifecycle/batch.js'
import type { HookFn, HookName, RequestHookMethods, ServerHookMethods } from '../lifecycle/lifecycle.js'
import {
  parseUse,
  type MiddlewareFactory,
  type MiddlewareOptions,
  type MiddlewarePath,
  type MiddlewareResolvable,
  type MiddlewareTarget,
  type UsedMiddlewareFn,
} from '../middleware/middleware.js'
import { useEntry } from '../middleware/use_list.js'
import type { AnyRouter } from '../routing/programmatic/programmatic.js'
import type { ServerSettings } from '../server/settings.js'

/**
 * Fluently builds one listener: a server of its own, on its own port, serving the routers mounted on it with
 * `mount(...)` and the controllers bound to it with `@BindTo(name)`, and nothing else. Handed to the callback of
 * `app.listener(name, ...)` or `listenersOf(kit).add(name, ...)`.
 *
 * The application builds it the way it builds its own server — the same request context, error handling, cookies
 * and start-up checks — and starts it after its own, closing it after its own. Its plugins and middleware are
 * its own, added here with `use(...)`, `useFn(...)` and the `on…` methods: nothing the application registers on its
 * own server reaches it, an authentication gate included, and neither do the base path and the server callbacks. A
 * router's own plugins and guards, `router.use(...)` or `@Use(...)` and `router.guards(...)` or
 * `@UseGuards(...)`, go wherever the router does.
 *
 * What a route on it requires is what its router or controller declares, `router.authorize(...)` or
 * `@Authorize(...)`, exactly as on the application's own server. Authenticating takes a gate registered here,
 * `use(authentication())`.
 */
export class ListenerBuilder<C = unknown, S extends object = ServerSettings>
  implements RequestHookMethods<Record<never, never>, C>, ServerHookMethods<C>
{
  readonly #definition: ServerDefinition<C>

  constructor(definition: ServerDefinition<C>) {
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
   * Adds a hook that runs once the request is routed, for a request no route matched too, with `ctx.route` undefined.
   * Like every `on…` method, it adds to this listener's server, at its place among the `.use(...)` calls, as the
   * application's `on…` methods add to its own: nothing the application adds there reaches this server.
   *
   * @throws ErrPipelineSealed once this server is built.
   */
  onRequest(fn: HookFn<'onRequest', C>): this {
    return this.#hook('onRequest', fn)
  }

  /**
   * Adds a hook to this listener's server that runs right before the handler, once the request is validated.
   *
   * @throws ErrPipelineSealed once this server is built.
   */
  onBeforeHandler(fn: HookFn<'onBeforeHandler', C>): this {
    return this.#hook('onBeforeHandler', fn)
  }

  /**
   * Adds a hook to this listener's server that runs before the answer goes out, and may replace its body.
   *
   * @throws ErrPipelineSealed once this server is built.
   */
  onSend(fn: HookFn<'onSend', C>): this {
    return this.#hook('onSend', fn)
  }

  /**
   * Adds a hook to this listener's server that runs once the answer has left. It does not run for an aborted
   * request.
   *
   * @throws ErrPipelineSealed once this server is built.
   */
  onResponse(fn: HookFn<'onResponse', C>): this {
    return this.#hook('onResponse', fn)
  }

  /**
   * Adds a hook to this listener's server that observes a failure, and cannot handle it.
   *
   * @throws ErrPipelineSealed once this server is built.
   */
  onError(fn: HookFn<'onError', C>): this {
    return this.#hook('onError', fn)
  }

  /**
   * Adds a hook to this listener's server that runs when a request ends before its answer has left whole, in place of
   * `onResponse`. It runs at once, while the handler or an `onRequest` hook may still run: release what a request holds
   * in `onRequestEnd`.
   *
   * @throws ErrPipelineSealed once this server is built.
   */
  onRequestAborted(fn: HookFn<'onRequestAborted', C>): this {
    return this.#hook('onRequestAborted', fn)
  }

  /**
   * Adds a hook to this listener's server that runs last for every request, after `onResponse` or `onRequestAborted`. A
   * handler that timed out, answered early or was cut may still be running.
   *
   * @throws ErrPipelineSealed once this server is built.
   */
  onRequestEnd(fn: HookFn<'onRequestEnd', C>): this {
    return this.#hook('onRequestEnd', fn)
  }

  /**
   * Adds a synchronous hook to this listener's server that runs once for each route, before it serves.
   *
   * @throws ErrPipelineSealed once this server is built.
   */
  onRoute(fn: HookFn<'onRoute', C>): this {
    return this.#hook('onRoute', fn)
  }

  /**
   * Adds a hook to this listener's server that runs once it is built, before it serves a request.
   *
   * @throws ErrPipelineSealed once this server is built.
   */
  onReady(fn: HookFn<'onReady', C>): this {
    return this.#hook('onReady', fn)
  }

  /**
   * Adds a hook to this listener's server that runs once it has stopped serving and answered every request in flight.
   *
   * @throws ErrPipelineSealed once this server is built.
   */
  onClose(fn: HookFn<'onClose', C>): this {
    return this.#hook('onClose', fn)
  }

  /**
   * Adds a middleware or a plugin to this server, taking what `app.use(...)` takes, and runs it in the order these
   * calls are written, middleware and plugins alike, after the framework's head slots (error handling, cookies). A
   * function is always a middleware; an object, a class or a resolved key with a `register` method has it called at
   * start-up with the setup context. A path or `{ hook }` applies to a middleware's `handle`: a plugin takes neither,
   * and an object with both takes them for its `handle` while its `register` covers the whole place. A path is the
   * server's own: a listener has no base path.
   *
   * ```ts
   * .listener('admin', l => l
   *   .use(authentication())
   *   .use(AuditLog)
   *   .use('/jobs', kRateLimiter, { hook: 'onBeforeHandler' }))
   * ```
   *
   * @throws ErrConfiguration when a path is not a literal prefix, or the target is a feature or no target at all.
   * @throws ErrPipelineSealed once this server is built.
   */
  use(target: HTTPPlugin<C>): this
  use<V = Record<never, never>, Conf = Record<never, never>, R = void>(
    target: UsedMiddlewareFn<V, Conf, R>,
    options?: MiddlewareOptions,
  ): this
  use(target: InjectionToken<HTTPPlugin<C>>): this
  use(target: MiddlewareResolvable<C>, options?: MiddlewareOptions): this
  use<V = Record<never, never>, Conf = Record<never, never>, R = void>(
    path: MiddlewarePath,
    target: UsedMiddlewareFn<V, Conf, R>,
    options?: MiddlewareOptions,
  ): this
  use(path: MiddlewarePath, target: MiddlewareResolvable<C>, options?: MiddlewareOptions): this
  use(
    pathOrTarget: MiddlewarePath | MiddlewareTarget<C>,
    targetOrOptions?: MiddlewareTarget<C> | MiddlewareOptions,
    options?: MiddlewareOptions,
  ): this {
    const parsed = parseUse(pathOrTarget, targetOrOptions, options)
    this.#definition.uses.add(useEntry(parsed.path, parsed.target, parsed.hook, false))
    return this
  }

  /**
   * Adds a factory run once at start-up with the setup context, the way `app.useFn(...)` adds one to the application's
   * own server. A factory that returns nothing installs no middleware.
   *
   * ```ts
   * .listener('admin', l => l.useFn(({ config }) => rateLimit(config.app.adminLimits)))
   * ```
   *
   * @throws ErrConfiguration when a path is not a literal prefix, or the target is not a function.
   * @throws ErrPipelineSealed once this server is built.
   */
  useFn(target: HTTPPluginFactory<C>): this
  useFn(target: MiddlewareFactory<C>, options?: MiddlewareOptions): this
  useFn(path: MiddlewarePath, target: MiddlewareFactory<C>, options?: MiddlewareOptions): this
  useFn(
    pathOrTarget: MiddlewarePath | MiddlewareTarget<C>,
    targetOrOptions?: MiddlewareTarget<C> | MiddlewareOptions,
    options?: MiddlewareOptions,
  ): this {
    const parsed = parseUse(pathOrTarget, targetOrOptions, options)
    this.#definition.uses.add(useEntry(parsed.path, parsed.target, parsed.hook, true))
    return this
  }

  #hook(name: HookName, fn: HookFn<HookName, C>): this {
    this.#definition.uses.add(useEntry(undefined, new HookRegistration(name, fn as HookFn<HookName>), undefined, false))
    return this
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
