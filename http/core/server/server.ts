import { ConfigStore } from '@caffeinejs/application/config'
import type { Logger } from '@caffeinejs/application/logger'
import { ContextStorage, ExecutionContext, type Container, type ContextKey, type Ctor } from '@caffeinejs/di'
import { formatDuration, type Duration } from '@caffeinejs/std/duration'

import { stripBasePath } from '../../base_path.js'
import { ErrWaitUntilClosed, type IContext, type ServerContext } from '../../context.js'
import type { RouteScopeServer, ScopedServer } from '../../plugin.js'
import { compileConstraints, type CompiledConstraints } from '../constraints/derive.js'
import { kCookieSettings } from '../cookie/keys.js'
import { ServerCookies, type CookieWriter } from '../cookie/server_cookies.js'
import type { CorrelationIDProvider } from '../correlation/correlation.js'
import { problemEncoder } from '../error/encode.js'
import { ErrorHandlerProvider } from '../error/handler.js'
import { ErrHTTPNotFound, ErrHTTPServiceUnavailable } from '../error/http.js'
import { kErrorHandlingOptions } from '../error/keys.js'
import type { GuardTarget } from '../guards/guard.js'
import { closeHooks, type HookBatch } from '../lifecycle/batch.js'
import { asError, isThenable } from '../lifecycle/lifecycle.js'
import { withinPluginTimeout } from '../lifecycle/plugin_timeout.js'
import { callOnRoute, groupOf, openDefinition, routeOf, type RouteDefinition } from '../lifecycle/route_definition.js'
import { ErrRouteConflict, type DerivedConstraints, type RouteMatch, type RouteMatcher } from '../matcher/matcher.js'
import { joinRoutePath } from '../routing/paths.js'
import { assertRequirements, kRouteRequirements } from '../routing/requirement.js'
import type { IRoute, IRouteGroup, Route, RouteGroupScope } from '../routing/route.js'
import { ScopeChains } from '../routing/scope_chain.js'
import { assertGated } from '../security/gate.js'
import { compileSerializers, NO_SERIALIZER, type SerializerLookup } from './answer.js'
import { BodyParserTable, compileBodyParser } from './body_parser.js'
import { Context, decodedPath, kAppendCookies, pathEnd, type ServerShared } from './context.js'
import { Drain } from './drain.js'
import { configurationError } from './error.js'
import { compileLevel, composeRouteHooks, type StoreHooks } from './hooks.js'
import { compileRouteInput, type RouteInput } from './input.js'
import { engineCompilers } from './parameters.js'
import { Pipeline, type RouteSteps, type Step } from './pipeline.js'
import type { ContextPlatform, SendHooks, ServerPlatform } from './platform.js'
import { isTimeout, MAX_TIMEOUT, type ResolvedServerSettings } from './settings.js'

/** What one route resolves to in the matcher; a miss resolves to the server's not-found store. */
export interface RouteStore extends RouteSteps {
  readonly route: IRoute<Context> | undefined
  readonly group: IRouteGroup<Context> | undefined
  /** Every hook of the route, in the fixed order, one array per point. */
  readonly hooks: StoreHooks
  /** What `onRoute` was handed; `undefined` for a miss. */
  readonly definition: RouteDefinition | undefined
  /** The route's `@Timeout`, else the server's `handlerTimeout`. */
  readonly timeout: Duration | undefined
  /** The automatic HEAD route of a GET. */
  readonly twin: boolean
  /** How the route reads its body and validates its request; `undefined` for a miss, which reads neither. */
  readonly input: RouteInput | undefined
  /** The serializer an answer of a status is written with, when the route's response schema declares one. */
  readonly serializerFor: SerializerLookup
}

export interface HTTPServerInput {
  readonly routeGroups: readonly IRouteGroup<Context>[]
  readonly settings: ResolvedServerSettings
  readonly basePath: string | undefined
  readonly container: Container
  /** The slot of each request's frame that holds its context. */
  readonly contextKey: ContextKey<Context>
  readonly logger: Logger
  readonly correlationID: CorrelationIDProvider
  /**
   * The hooks in front of the routes, in the order written: the server's root level, and each scope's at one place, the
   * mount chain `scopes[0..at]`.
   */
  readonly levels: {
    readonly root: readonly HookBatch[]
    // Every scope's hooks, in the order they registered: their server hooks run whatever routes the scope holds.
    readonly scoped: Iterable<HookBatch>
    of(scopes: readonly RouteGroupScope[], at: number): readonly HookBatch[]
    /** The server an `onRoute` hook is handed for a route mounted at `scopes`. */
    serverOf(scopes: readonly RouteGroupScope[]): RouteScopeServer
  }
  /** Every batch of the server, in the order the plugins added them. */
  readonly added: readonly HookBatch[]
  /** Receives what adds route groups while the routes register, and `undefined` once none can be added. */
  readonly registering?: (add: ((groups: readonly IRouteGroup<Context>[]) => void) | undefined) => void
}

const EMPTY_PARAMS: Readonly<Record<string, string | undefined>> = Object.freeze({})

// The engine's cookie writer, one for every server: a context appends its own lines.
const writeCookies: CookieWriter<Context> = (ctx, lines) => ctx[kAppendCookies](lines)

const CLOSED_BODY = 'Service Unavailable'
// The 503 of a closed server is tracked by no request.
const NO_HOOKS: SendHooks = { sent: () => undefined, cancelWith: () => undefined }

/** One server of the engine: its routes, and the pipeline every request of every platform goes through. */
export class HTTPServer {
  /** Every route as it registered, for the registry. */
  readonly routes: readonly Route[]

  readonly #shared: ServerShared
  readonly #matcher: RouteMatcher<RouteStore>
  readonly #constraints: CompiledConstraints
  readonly #notFound: RouteStore
  /** What a request refused before it is routed runs. */
  readonly #refused: RouteStore
  readonly #basePath: string | undefined
  readonly #container: Container
  readonly #storage: ContextStorage | undefined
  readonly #input: HTTPServerInput
  readonly #root: StoreHooks
  /** The server's own parsers: what a route outside every scope reads its body with. */
  readonly #parsers: BodyParserTable
  /** Each scope's level, by mount chain. */
  readonly #scoped = new ScopeChains<ScopeLevel>()
  /** The batches whose server hooks run on this server. */
  readonly #batches = new Set<HookBatch>()

  readonly #drain = new Drain()
  readonly #return503OnClosing: boolean
  #closedOnce: Promise<void> | undefined

  /**
   * @throws ErrConfiguration for a route the engine cannot serve.
   * @throws ErrRouteConflict for a method and path taken twice.
   */
  constructor(input: HTTPServerInput) {
    const { container, settings } = input
    const options = container.get(kErrorHandlingOptions)
    const cookieSettings = container.get(kCookieSettings)
    // With none, a request runs in no request scope.
    const storage = container.getOptional(ContextStorage)

    this.#constraints = compileConstraints(settings.constraints)
    this.#shared = {
      correlationID: input.correlationID,
      contextKey: input.contextKey,
      store: container.get(ConfigStore),
      logger: input.logger,
      trackWork: (work, reqId, open, host) => this.#trackWork(work, reqId, open, host),
      errors: container.get(ErrorHandlerProvider),
      options,
      encodeProblem: problemEncoder(options),
      application: settings.application,
      trustProxy: settings.trustProxy,
      requestIDHeader: settings.requestIDHeader,
      bodyLimit: settings.bodyLimit,
      cookies: cookieSettings.enabled ? ServerCookies.resolve(cookieSettings, container, writeCookies) : undefined,
      responderKit: Object.freeze({ container, closing: this.#drain.signal }),
      constraints: this.#constraints,
    }
    this.#return503OnClosing = settings.return503OnClosing
    this.#basePath = input.basePath
    this.#container = container
    this.#storage = storage
    this.#input = input
    this.#matcher = settings.matcher<RouteStore>(settings.constraints)
    this.#root = compileLevel(input.levels.root)
    for (const batch of [...input.levels.root, ...input.levels.scoped]) {
      this.#batches.add(batch)
    }
    this.#parsers = this.#parsersOf(BodyParserTable.builtIn(), input.levels.root)
    const wraps = wrapSteps(input.levels.root)
    this.#notFound = {
      route: undefined,
      group: undefined,
      ...Pipeline.stepsOf(wraps, this.#root, undefined, ctx => {
        throw new ErrHTTPNotFound(`Route ${ctx.req.method}:${ctx.req.url} not found`)
      }),
      hooks: this.#root,
      definition: undefined,
      timeout: undefined,
      twin: false,
      input: undefined,
      serializerFor: NO_SERIALIZER,
    }
    this.#refused = {
      ...this.#notFound,
      ...Pipeline.stepsOf(
        wraps,
        { ...this.#root, onRequest: [], onBeforeValidation: [], onBeforeHandler: [] },
        undefined,
        ctx => {
          throw ctx.refusal
        },
      ),
    }
    this.routes = this.#register(input.routeGroups, settings)
  }

  /** Serves one request on `platform`. It throws, or rejects, when no answer could be sent. */
  serve<N, R>(platform: ServerPlatform<N, ContextPlatform, R>, native: N, extra: unknown): R | Promise<R> {
    const closing = this.#drain.signal.aborted
    if (closing) {
      platform.closeConnection?.(native)
    }

    // The container may be disposed by now: answer without it.
    if (this.#drain.closed) {
      return platform.respond(
        native,
        {
          status: 503,
          headers: { 'content-type': 'text/plain; charset=utf-8', 'content-length': String(CLOSED_BODY.length) },
        },
        CLOSED_BODY,
        NO_HOOKS,
      )
    }

    const method = platform.method(native)
    const target = platform.target(native)
    const stripped = this.#basePath === undefined ? undefined : stripBasePath(target, this.#basePath)
    const url = stripped ?? target
    const seenBase = stripped === undefined ? '' : this.#basePath!

    let refusal: Error | undefined
    let match: RouteMatch<RouteStore> | null = null
    const end = pathEnd(url)
    // As sent until it is read: what a request refused before that carries.
    let path = url.slice(0, end)

    try {
      path = decodedPath(path)
    } catch (err) {
      refusal = asError(err)
    }
    try {
      // Refused whatever its path: one that cannot be decoded stays as sent.
      if (closing && this.#return503OnClosing) {
        refusal = new ErrHTTPServiceUnavailable('The server is closing')
      } else if (refusal === undefined) {
        match = this.#matcher.match(
          method,
          path,
          this.#constraints.derives
            ? this.#constraints.derive({ header: name => platform.header(native, name) })
            : undefined,
        )
      }
    } catch (err) {
      refusal = asError(err)
    }

    const store = refusal === undefined ? (match?.store ?? this.#notFound) : this.#refused
    const request = new Pipeline(this.#shared, this.#drain, platform, native, store)
    const ctx = new Context(
      this.#shared,
      platform,
      native,
      extra,
      method,
      url,
      path,
      seenBase,
      match?.params ?? EMPTY_PARAMS,
      queryAfter(url, end),
      store,
      request,
      !closing,
      refusal,
    )
    request.ctx = ctx
    this.#drain.admit(request)

    const storage = this.#storage
    if (storage === undefined) {
      request.run()
      return request.outcome() as R | Promise<R>
    }

    // One frame per request, holding its context and its request scope, built from the root so no slot of the caller
    // leaks into it. A request served inside an open request scope is refused.
    try {
      this.#container.requestScopeManager.enter(
        end => request.run(end, storage.getStore()),
        ExecutionContext.ROOT.with(this.#shared.contextKey, ctx),
      )
    } catch (err) {
      this.#logBackgroundError({ reqId: ctx.req.id, err }, 'Cannot serve the request')
      this.#drain.release(request)
      throw err
    }
    return request.outcome() as R | Promise<R>
  }

  /** Runs every `onReady` hook. */
  async ready(): Promise<void> {
    const limit = this.#input.settings.pluginTimeout

    for (const batch of this.#batches) {
      for (const onReady of batch.onReady) {
        const name = onReady.name === '' ? 'an onReady hook with no name' : `onReady hook "${onReady.name}"`
        await withinPluginTimeout(() => onReady(batch.kit), limit, `${name} ${placeOf(batch.kit.server)}`)
      }
    }
  }

  /** Runs every `onListen` hook until the server begins to close. A failure is logged, and it never rejects. */
  async listening(): Promise<void> {
    for (const batch of this.#batches) {
      for (const onListen of batch.onListen) {
        // Aborted by a graceful and by a forced close.
        if (this.#drain.signal.aborted) {
          return
        }
        try {
          await onListen(batch.kit)
        } catch (err) {
          this.#logBackgroundError({ err }, 'onListen hook failed')
        }
      }
    }
  }

  /**
   * Resolves once every request in flight has been answered, registered work has settled and every close hook has run.
   * Rejects with the first failure of a close hook.
   */
  close(): Promise<void> {
    // A second call waits for what the first started, both hook points included.
    if (this.#closedOnce !== undefined) {
      return this.#closedOnce
    }
    // Held before the drain begins: until every `onBeforeClose` has ended, a request is answered as
    // `return503OnClosing` says. `undefined` once a forced close has closed the drain.
    const held = this.#drain.holdWork()
    // Set before the drain begins, since a listener on the closing signal may call close() again; the hooks start
    // once it has begun.
    this.#closedOnce = Promise.resolve().then(() => this.#closeInOrder(held))
    this.#drain.close()
    return this.#closedOnce
  }

  async #closeInOrder(held: (() => void) | undefined): Promise<void> {
    const failures: unknown[] = []
    const beforeClose = [...this.#batches].flatMap(({ kit, onBeforeClose }) =>
      onBeforeClose.map(hook => () => hook(kit)),
    )
    await this.#runCloseHooks('onBeforeClose', beforeClose, failures)
    held?.()
    await this.#drain.drained
    await this.#runCloseHooks('onClose', closeHooks(this.#input.added), failures)
    if (failures.length > 0) {
      throw failures[0]
    }
  }

  /** Runs every hook of `point`, each one even when one before it failed, and adds what failed to `failures`. */
  async #runCloseHooks(
    point: 'onBeforeClose' | 'onClose',
    hooks: readonly (() => void | Promise<void>)[],
    failures: unknown[],
  ): Promise<void> {
    for (const hook of hooks) {
      try {
        await hook()
      } catch (err) {
        this.#shared.logger.error({ err }, `${point} hook failed`)
        failures.push(err)
      }
    }
  }

  /**
   * Cuts every answer still being sent and fails every request not yet answered with an `ErrHTTPServiceUnavailable`. A
   * request that arrives from then on gets a plain 503.
   */
  forceClose(): void {
    this.#drain.force()
  }

  #trackWork(work: Promise<unknown>, reqId: string, open: boolean, host?: ServerContext['waitUntil']): void {
    const release = open ? this.#drain.holdWork() : undefined
    // Subscribed to here, in the frame that registered it: a task that starts as it is subscribed to finds its request.
    const task = Promise.resolve(work)
    // Settles once the task has, and never rejects.
    const observed = this.#outsideRequest(async () => {
      try {
        await task
      } catch (err) {
        this.#logBackgroundError({ reqId, err }, 'Background work failed')
      } finally {
        release?.()
      }
    })

    if (release === undefined) {
      throw new ErrWaitUntilClosed()
    }
    try {
      const registration: unknown = host?.(observed)
      if (isThenable(registration)) {
        void this.#outsideRequest(async () => {
          try {
            await registration
          } catch (err) {
            release()
            this.#logBackgroundError({ reqId, err }, 'Host rejected background work registration')
          }
        })
      }
    } catch (err) {
      release()
      throw err
    }
  }

  // Both the task and the host's registration can outlive the request scope.
  #outsideRequest(observe: () => Promise<void>): Promise<void> {
    return this.#storage === undefined ? observe() : this.#storage.run(ExecutionContext.ROOT, observe)
  }

  #logBackgroundError(fields: { reqId?: string; err: unknown }, message: string): void {
    try {
      this.#shared.logger.error(fields, message)
    } catch {
      // Nothing awaits what failed: a failing log transport must not produce an unhandled rejection.
    }
  }

  /** Registers a route that gives way to one already at its method and path: whether it registered. */
  #yielding(method: string, path: string, declared: DerivedConstraints | undefined, store: RouteStore): boolean {
    try {
      this.#matcher.add(method, path, declared, store)
      return true
    } catch (err) {
      if (!(err instanceof ErrRouteConflict)) {
        throw err
      }
      return false
    }
  }

  #register(groups: readonly IRouteGroup<Context>[], settings: ResolvedServerSettings): Route[] {
    const registered: Array<{
      readonly definition: RouteDefinition
      readonly methods: string[]
      readonly url: string
    }> = []
    // A GET route's HEAD twin, registered after every explicit route, giving way to what is there.
    type Twin = {
      readonly store: RouteStore
      readonly path: string
      readonly methods: string[]
      readonly declared: DerivedConstraints | undefined
    }
    const twins: Twin[] = []

    // One group's routes. Each is compiled with the hooks run first and the route read after, so a hook may write it.
    const registerGroup = (group: IRouteGroup<Context>): void => {
      const view = groupOf(group)
      const scopes = group.scopes
      const levels = scopes.map((_scope, at) => this.#level(scopes, at))
      const batches = [this.#input.levels.root, ...levels.map(level => level.batches)]

      for (const route of group.routes) {
        const written = [...new Set(route.method.map(method => method.toUpperCase()))]
        const path = joinRoutePath((group.prefix ?? '') + group.path, route.path)
        // The same object for every request on this route.
        const target: GuardTarget = { clazz: group.target as Ctor<unknown> | undefined, handler: route.name }

        const handle = route.dispatch(engineCompilers) as (req: Context, res: Context) => unknown
        const initial = (ctx: IContext): unknown => handle(ctx as unknown as Context, ctx as unknown as Context)

        // Before the hooks, which may edit the declared map in place: the route registers under what it declared.
        const declared = this.#constraints.of(route, written, path)

        const open = openDefinition(route, view, Object.freeze(written), path, initial)
        const definition = open.definition as RouteDefinition
        try {
          for (const level of batches) {
            callOnRoute(level, definition, this.#input.levels.serverOf(scopes))
          }
        } finally {
          open.close()
        }

        const methods = [...definition.methods]
        const url = definition.url
        const handler = definition.handler
        const name = `${methods.join('|')} ${url}`

        assertServable(definition, methods, url)

        const input = compileRouteInput(
          { schema: definition.schema, bodyLimit: definition.bodyLimit, bodyAs: definition.bodyAs, method: methods },
          name,
          settings,
          levels.at(-1)!.parsers,
        )
        const serializerFor = compileSerializers(definition, name, settings.schemaCompiler)
        const hooks = composeRouteHooks({
          root: this.#root,
          scopes: levels.map(level => level.hooks),
          group,
          vars: route.vars,
          guards: route.guards,
          target,
          own: route.hooks,
          added: open.added,
          first: open.placed.first,
          last: open.placed.last,
          trace: definition.trace,
        })
        const store: RouteStore = {
          route,
          group,
          ...Pipeline.stepsOf(
            wrapSteps(batches.flat()),
            hooks,
            input,
            handlerStep(definition, handler === initial ? handle : (ctx: Context) => handler(ctx)),
          ),
          timeout: definition.timeout ?? settings.handlerTimeout,
          input,
          serializerFor,
          hooks,
          definition,
          twin: false,
        }

        for (const method of methods) {
          this.#matcher.add(method, url, declared, store)
        }

        registered.push({ definition, methods, url })

        if (methods.includes('GET')) {
          twins.push({ store: { ...store, twin: true }, path: url, methods, declared })
        }
      }
    }

    this.#input.registering?.(added => {
      for (const group of added) {
        registerGroup(group)
      }
    })
    try {
      for (const group of [...groups]) {
        registerGroup(group)
      }
    } finally {
      this.#input.registering?.(undefined)
    }

    // After every explicit route, so an explicit HEAD route wins whichever was declared first.
    for (const twin of twins) {
      if (this.#yielding('HEAD', twin.path, twin.declared, twin.store) && !twin.methods.includes('HEAD')) {
        twin.methods.push('HEAD')
      }
    }

    // Once every gate's `onRoute` has run, and the HEAD twins are in `methods`.
    assertGated(registered)
    assertRequirements(registered, this.#container.getManyOptional(kRouteRequirements))

    return registered.map(({ definition, methods }) =>
      routeOf(definition, definition.group, methods, definition.url, definition.options),
    )
  }

  // A scope's level at one place, the mount chain `scopes[0..at]`, compiled on first use.
  #level(scopes: readonly RouteGroupScope[], at: number): ScopeLevel {
    return this.#scoped.at(
      scopes,
      () => {
        const batches = this.#input.levels.of(scopes, at)
        const above = at === 0 ? this.#parsers : this.#level(scopes, at - 1).parsers
        return { hooks: compileLevel(batches), batches, parsers: this.#parsersOf(above, batches) }
      },
      at,
    )
  }

  // `parent` with these batches' parser calls applied over a copy, in the order written; `parent` itself when
  // they made none.
  #parsersOf(parent: BodyParserTable, batches: readonly HookBatch[]): BodyParserTable {
    if (batches.every(batch => batch.parsers.length === 0)) {
      return parent
    }

    const table = parent.copy()
    for (const batch of batches) {
      for (const op of batch.parsers) {
        table.apply(
          op,
          source => compileBodyParser(this.#container, source),
          pattern =>
            this.#shared.logger.warn(
              { pattern: String(pattern) },
              'A body parser RegExp that neither starts with "^" nor holds ";?" can match a media type through a parameter',
            ),
        )
      }
    }
    return table
  }
}

/** What one scope runs at one path: its hooks and its body parsers. */
interface ScopeLevel {
  readonly hooks: StoreHooks
  readonly batches: readonly HookBatch[]
  readonly parsers: BodyParserTable
}

/** Refuses a route whose `@Timeout` no timer can wait out. */
function assertServable(route: { readonly timeout?: Duration }, methods: readonly string[], url: string): void {
  const timeout = route.timeout

  if (timeout !== undefined && !isTimeout(timeout)) {
    throw configurationError(
      `Cannot serve "${methods.join('|')} ${url}": a @Timeout of "${String(timeout)}ms" is not a duration above 0 and at most ${formatDuration(MAX_TIMEOUT)}`,
      'Write a positive duration, such as 30 * Second',
    )
  }
}

// The query of the request target `url` whose path ends at `end`: what follows a `?` there, up to a fragment.
function queryAfter(url: string, end: number): string {
  if (url.charCodeAt(end) !== 63) {
    return ''
  }

  const hash = url.indexOf('#', end + 1)
  return hash === -1 ? url.slice(end + 1) : url.slice(end + 1, hash)
}

// The `wrap` hooks of these batches, each called with the kit it was added with.
function wrapSteps(batches: readonly HookBatch[]): readonly Step[] {
  const steps: Step[] = []
  for (const batch of batches) {
    for (const wrap of batch.wrap) {
      steps.push(ctx => wrap(ctx, batch.kit))
    }
  }
  return steps
}

// The route's statics, then its handler.
function handlerStep(route: RouteDefinition, handle: (req: Context, res: Context) => unknown): Step {
  const headers = [...route.header]
  const contentType = route.contentType || undefined
  const status = typeof route.statusCode === 'number' && route.statusCode > 0 ? route.statusCode : undefined

  return ctx => {
    for (const [name, value] of headers) {
      if (typeof value === 'string') {
        ctx.header(name, value)
      } else {
        for (const item of value) {
          ctx.header(name, item, { append: true })
        }
      }
    }

    if (contentType !== undefined) {
      ctx.header('content-type', contentType)
    }

    if (status !== undefined) {
      ctx.status(status)
    }

    return handle(ctx, ctx)
  }
}

/** Where `server` is, as a message names it. */
function placeOf({ name, prefix }: ScopedServer): string {
  const server = name === undefined ? "on the application's own server" : `on listener "${name}"`
  return prefix === '' ? server : `${server}, under "${prefix}"`
}
