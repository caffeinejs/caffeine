import { Buffer } from 'node:buffer'

import { ConfigStore } from '@caffeinejs/application/config'
import type { Logger } from '@caffeinejs/application/logger'
import { ContextStorage, ExecutionContext, type Container, type ContextKey, type Ctor } from '@caffeinejs/di'
import { formatDuration, type Duration } from '@caffeinejs/std/duration'

import { stripBasePath } from '../../base_path.js'
import { ErrWaitUntilClosed, type IContext, type ServerContext, type TrailerValue } from '../../context.js'
import type { HTTPSetupContext, RouteScopeServer } from '../../plugin.js'
import { compileConstraints, type CompiledConstraints } from '../constraints/derive.js'
import { kCookieSettings } from '../cookie/keys.js'
import { kCookieFlush, kPendingCookies, ServerCookies, type CookieWriter } from '../cookie/server_cookies.js'
import type { CorrelationIDProvider } from '../correlation/correlation.js'
import { problemEncoder } from '../error/encode.js'
import { ErrorHandlerProvider } from '../error/handler.js'
import { ErrHTTPNotFound, ErrHTTPServiceUnavailable } from '../error/http.js'
import { kErrorHandlingOptions } from '../error/keys.js'
import { newProblem } from '../error/problem.js'
import type { GuardTarget } from '../guards/guard.js'
import type { HookBatch } from '../lifecycle/batch.js'
import {
  adopt,
  asError,
  follow,
  inside,
  isThenable,
  runAll,
  runErrorHooks,
  runHooks,
  runRequestHooks,
  runSendHooks,
  type Runs,
  type SendPayload,
  type ServerHooks,
  type Wrapping,
} from '../lifecycle/lifecycle.js'
import { callOnRoute, groupOf, openDefinition, routeOf, type RouteDefinition } from '../lifecycle/route_definition.js'
import { ErrRouteConflict, type DerivedConstraints, type RouteMatch, type RouteMatcher } from '../matcher/matcher.js'
import { joinRoutePath } from '../routing/paths.js'
import { assertRequirements, kRouteRequirements } from '../routing/requirement.js'
import type { IRoute, IRouteGroup, Route, RouteGroupScope } from '../routing/route.js'
import { ScopeChains } from '../routing/scope_chain.js'
import { assertGated } from '../security/gate.js'
import {
  answer,
  compileSerializers,
  connectionFields,
  HeldStream,
  kChunkBody,
  kAbandon,
  kClientLeft,
  kOnClientLeave,
  kUnlinkClient,
  NO_SERIALIZER,
  readAhead,
  type SerializerLookup,
} from './answer.js'
import { BODY_METHODS } from './body.js'
import { BodyParserTable, compileBodyParser } from './body_parser.js'
import {
  Context,
  decodedPath,
  kAppendCookies,
  logWrapperFailure,
  pathEnd,
  type ServerShared,
  type WorkKeeper,
} from './context.js'
import { Drain, type Drainable } from './drain.js'
import { answerError, configurationError, defaultProblem, globalStage, sendProblem } from './error.js'
import { compileLevel, composeRouteHooks, type StoreHooks } from './hooks.js'
import { compileRouteInput, readBody, runBeforeValidation, validate, type RouteInput } from './input.js'
import { engineCompilers } from './parameters.js'
import type { ContextPlatform, ResponseHead, ResponseTrailers, SendHooks, ServerPlatform } from './platform.js'
import { isTimeout, MAX_TIMEOUT, type ResolvedServerSettings } from './settings.js'

/** What one route resolves to in the matcher. A miss resolves to the server's not-found store. */
export interface RouteStore {
  readonly route: IRoute<Context> | undefined
  readonly group: IRouteGroup<Context> | undefined
  readonly handle: (req: Context, res: Context) => unknown
  /** Every hook of the route, in the fixed order, one array per point. */
  readonly hooks: StoreHooks
  /** What `onRoute` was handed; `undefined` for a miss. */
  readonly definition: RouteDefinition | undefined
  readonly headers: readonly (readonly [string, string | string[]])[]
  readonly contentType: string | undefined
  readonly status: number | undefined
  /** The route's `@Timeout`, else the server's `handlerTimeout`. */
  readonly timeout: Duration | undefined
  /** The automatic HEAD route of a GET, which replaces `content-length`. */
  readonly twin: boolean
  /** How the route reads its body and validates its request; `undefined` for a miss, which reads neither. */
  readonly input: RouteInput | undefined
  /** The serializer an answer of a status is written with, when the route's response schema declares one. */
  readonly serializerFor: SerializerLookup
  /** The `wrap` hooks a request to this route runs: the root's, then each scope's of its mount chain. */
  readonly wrap: readonly WrapHook[]
}

/** A `wrap` hook, with the kit of the plugin or application that added it. */
interface WrapHook {
  readonly fn: ServerHooks['wrap']
  readonly kit: HTTPSetupContext
}

export interface HTTPServerInput {
  readonly routeGroups: readonly IRouteGroup<Context>[]
  readonly settings: ResolvedServerSettings
  readonly basePath: string | undefined
  readonly container: Container
  /** The slot of each request's frame that holds its context: what the container resolves `IContext` from. */
  readonly contextKey: ContextKey<Context>
  readonly logger: Logger
  readonly correlationID: CorrelationIDProvider
  /**
   * The hooks in front of the routes, in the order written: the server's root level, and each scope's at one place,
   * the mount chain `scopes[0..at]`. `scoped` is every scope's hooks, in the order they registered: their server hooks
   * run whatever routes the scope holds.
   */
  readonly levels: {
    readonly root: readonly HookBatch[]
    readonly scoped: Iterable<HookBatch>
    of(scopes: readonly RouteGroupScope[], at: number): readonly HookBatch[]
    /** The server an `onRoute` hook is handed for a route at the place `scopes`: the server's own for none. */
    serverOf(scopes: readonly RouteGroupScope[]): RouteScopeServer
  }
  /**
   * Called with what registers a group while the routes register, and with `undefined` once they have: a route mounted
   * from an `onRoute` hook is handed to it, and registers at once.
   */
  readonly registering?: (add: ((groups: readonly IRouteGroup<Context>[]) => void) | undefined) => void
}

const EMPTY_PARAMS: Readonly<Record<string, string | undefined>> = Object.freeze({})

// The engine's cookie writer, one for every server: a context appends its own lines.
const writeCookies: CookieWriter<Context> = (ctx, lines) => ctx[kAppendCookies](lines)

const CLOSED_BODY = 'Service Unavailable'
// The 503 of a closed server is tracked by no request.
const NO_HOOKS: SendHooks = { sent: () => undefined, cancelWith: () => undefined }
// RFC 9110 §5.5 `field-value`: visible characters and obs-text, with spaces and tabs only between them.
const TRAILER_VALUE = /^(?:[\x21-\x7e\x80-\xff](?:[\t\x20-\x7e\x80-\xff]*[\x21-\x7e\x80-\xff])?)?$/

/** One server of the engine: its routes, and the pipeline every request of every platform goes through. */
export class HTTPServer {
  /** Every route as it registered, for the registry. */
  readonly routes: readonly Route[]

  readonly #shared: ServerShared
  readonly #matcher: RouteMatcher<RouteStore>
  readonly #constraints: CompiledConstraints
  readonly #notFound: RouteStore
  readonly #basePath: string | undefined
  readonly #container: Container
  readonly #contextKey: ContextKey<Context>
  readonly #storage: ContextStorage | undefined
  readonly #input: HTTPServerInput
  readonly #root: StoreHooks
  /** The server's own parsers: what a route outside every scope reads its body with. */
  readonly #parsers: BodyParserTable
  /** Each scope's level, by mount chain. */
  readonly #scoped = new ScopeChains<ScopeLevel>()
  /** Every batch whose server hooks run on this server: the root's, then each scope's, in the order they registered. */
  readonly #batches = new Set<HookBatch>()

  readonly #drain = new Drain()
  readonly #return503OnClosing: boolean
  #closedOnce: Promise<void> | undefined

  /**
   * @throws ErrConfiguration for a route the engine cannot serve yet.
   * @throws ErrRouteConflict for a method and path taken twice.
   */
  constructor(input: HTTPServerInput) {
    const { container, settings } = input
    const options = container.get(kErrorHandlingOptions)
    const cookieSettings = container.get(kCookieSettings)
    // Absent, the request scope fails each request at `enter`, as it did before hooks existed.
    const storage = container.getOptional(ContextStorage)

    this.#constraints = compileConstraints(settings.constraints)
    this.#shared = {
      correlationID: input.correlationID,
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
      storage,
      contextKey: input.contextKey,
      responderKit: Object.freeze({ container, closing: this.#drain.signal }),
      constraints: this.#constraints,
    }
    this.#return503OnClosing = settings.return503OnClosing
    this.#basePath = input.basePath
    this.#container = container
    this.#contextKey = input.contextKey
    this.#storage = storage
    this.#input = input
    this.#matcher = settings.matcher<RouteStore>(settings.constraints)
    this.#root = compileLevel(input.levels.root)
    for (const batch of [...input.levels.root, ...input.levels.scoped]) {
      this.#batches.add(batch)
    }
    this.#parsers = this.#parsersOf(BodyParserTable.builtIn(), input.levels.root)
    this.#notFound = {
      route: undefined,
      group: undefined,
      handle: ctx => {
        throw new ErrHTTPNotFound(`Route ${ctx.req.method}:${ctx.req.url} not found`)
      },
      hooks: this.#root,
      definition: undefined,
      headers: [],
      contentType: undefined,
      status: undefined,
      timeout: undefined,
      twin: false,
      input: undefined,
      serializerFor: NO_SERIALIZER,
      wrap: wrapHooks(input.levels.root),
    }
    this.routes = this.#register(input.routeGroups, settings)
  }

  /**
   * Serves one request on `platform`. A failure no answer could be sent for is thrown; once the request has to wait, it
   * rejects the promise returned.
   */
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

    const flight = new InFlight(this.#drain, this.#contextKey)
    this.#drain.admit(flight)

    try {
      const method = platform.method(native)
      const target = platform.target(native)
      const stripped = this.#basePath === undefined ? undefined : stripBasePath(target, this.#basePath)
      const url = stripped ?? target
      const seenBase = stripped === undefined ? '' : this.#basePath!

      let failure: Error | undefined
      let match: RouteMatch<RouteStore> | null = null
      const end = pathEnd(url)
      // As sent until it is read: what a request refused before that carries.
      let path = url.slice(0, end)

      try {
        path = decodedPath(path)
      } catch (err) {
        failure = asError(err)
      }
      try {
        // Refused whatever its path: one that cannot be decoded stays as sent.
        if (closing && this.#return503OnClosing) {
          failure = new ErrHTTPServiceUnavailable('The server is closing')
        } else if (failure === undefined) {
          match = this.#matcher.match(
            method,
            path,
            this.#constraints.derives
              ? this.#constraints.derive({ header: name => platform.header(native, name) })
              : undefined,
          )
        }
      } catch (err) {
        failure = asError(err)
      }

      const store = match?.store ?? this.#notFound
      const current = new Context(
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
        flight,
        !closing,
      )
      flight.ctx = current
      flight.hooks = store.hooks

      // Before the request's frame opens: a hook reads the continuation that handed the server the request.
      if (store.wrap.length > 0) {
        failure = runWraps(store.wrap, current, failure)
      }

      const pipeline = new Pipeline<N, R>(this.#shared, platform, native, current, store, flight, method === 'HEAD')
      current.pipeline = pipeline

      if (store.wrap.length === 0) {
        return this.#open(pipeline, flight, current, failure)
      }

      // A wrapper that throws fails the request, which runs without that one: each turn leaves one out.
      let opened = false
      for (;;) {
        try {
          return current.run(() => {
            opened = true
            return this.#open(pipeline, flight, current, failure)
          })
        } catch (err) {
          if (opened) {
            throw err
          }
          failure ??= asError(err)
        }
      }
    } catch (err) {
      flight.run(() => failed(this.#shared, flight, err))
      throw err
    }
  }

  // With a context storage, one frame per request, holding its context and its request scope, built from the root so no slot of the caller
  // leaks into it. A request served inside an open request scope is still refused. The scope ends in `sent`, once
  // the answer has left, and the request is emptied from the frame once it is over.
  // A promise only when the work turned asynchronous: the pipeline's completion, which a forced close rejects.
  #open<N, R>(pipeline: Pipeline<N, R>, flight: InFlight, ctx: Context, failure: Error | undefined): R | Promise<R> {
    const start = (): R | Promise<R> => {
      flight.started = true
      if (flight.hooks!.onRequestAborted.length > 0) {
        flight.watch(ctx)
      }
      return pipeline.run(failure)
    }

    const storage = this.#storage
    if (storage === undefined) {
      return start()
    }
    return this.#container.requestScopeManager.enter(
      end => {
        flight.scope = end
        flight.frame = storage.getStore()
        return start()
      },
      ExecutionContext.ROOT.with(this.#contextKey, ctx),
    )
  }

  /** Runs every `onReady`, the root's plugins' first, then each scope's, in the order they registered. */
  async ready(): Promise<void> {
    for (const batch of this.#batches) {
      for (const onReady of batch.onReady) {
        await onReady(batch.kit)
      }
    }
  }

  /**
   * Runs every `onListen`, in the order `ready` runs its hooks, until the server begins to close. A failure is logged
   * and the next one runs. Never rejects.
   */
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
   * Until every `onBeforeClose` has ended and what is in flight has drained, refuses a request that arrives with a 503
   * through the error handlers, or serves it when `return503OnClosing` is `false`; from then on, `onClose` included,
   * answers it with a plain 503. Resolves once every `onBeforeClose` has ended, every request in flight has been
   * answered, its answer has left and its request scope is torn down, registered work has settled, and every `onClose`
   * has run. A streamed body `request()` handed over is its caller's, and is not waited for. Every hook runs; the first
   * that failed rejects.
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
    await this.#runCloseHooks('onBeforeClose', failures)
    held?.()
    await this.#drain.drained
    await this.#runCloseHooks('onClose', failures)
    if (failures.length > 0) {
      throw failures[0]
    }
  }

  /**
   * Runs every hook at `point`, in the order `ready` runs its hooks, each one even when one before it failed, and adds
   * what failed to `failures`.
   */
  async #runCloseHooks(point: 'onBeforeClose' | 'onClose', failures: unknown[]): Promise<void> {
    for (const batch of this.#batches) {
      for (const hook of batch[point]) {
        try {
          await hook(batch.kit)
        } catch (err) {
          this.#shared.logger.error({ err }, `${point} hook failed`)
          failures.push(err)
        }
      }
    }
  }

  /**
   * Cuts every answer still being sent; fails every request not yet answered with an `ErrHTTPServiceUnavailable` and
   * aborts its handler's signal; settles {@link close}; and answers the plain 503 from then on.
   */
  forceClose(): void {
    this.#drain.force()
  }

  // What observes `work`, the one subscription to it: settles once `work` has, and never rejects.
  #trackWork(work: Promise<unknown>, reqId: string, open: boolean, host?: ServerContext['waitUntil']): Promise<void> {
    const release = open ? this.#drain.holdWork() : undefined
    const observed = this.#outsideRequest(async () => {
      try {
        await work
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
    return observed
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

        const store: RouteStore = {
          route,
          group,
          handle: handler === initial ? handle : (ctx: Context) => handler(ctx),
          headers: [...definition.header],
          contentType: definition.contentType || undefined,
          status:
            typeof definition.statusCode === 'number' && definition.statusCode > 0 ? definition.statusCode : undefined,
          timeout: definition.timeout ?? settings.handlerTimeout,
          input: compileRouteInput(
            { schema: definition.schema, bodyLimit: definition.bodyLimit, bodyAs: definition.bodyAs, method: methods },
            name,
            settings,
            levels.at(-1)!.parsers,
          ),
          serializerFor: compileSerializers(definition, name, settings.schemaCompiler),
          hooks: composeRouteHooks({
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
          }),
          definition,
          twin: false,
          wrap: wrapHooks(batches.flat()),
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

/**
 * One scope's level at one path: its compiled hooks, the batches its `onRoute` and server hooks come from, and its
 * parsers, laid over its parent's.
 */
interface ScopeLevel {
  readonly hooks: StoreHooks
  readonly batches: readonly HookBatch[]
  readonly parsers: BodyParserTable
}

// A failure that escapes the pipeline. One past respond was logged there, and a forced close's is no failure of the
// request: both marked the context responded. Anything else, such as a scope that cannot open, is logged here.
function failed(shared: ServerShared, flight: InFlight, err: unknown): void {
  const ctx = flight.ctx
  if (ctx?.responded !== true) {
    try {
      shared.logger.error({ reqId: ctx?.req.id, err }, 'Cannot serve the request')
    } catch {
      // A logger that throws loses the line, never the end of the request.
    }
  }
  // No answer left: `onRequestAborted` runs, not `onResponse`.
  flight.sent(false)
}

/** One request in flight: what a forced close cuts, and what releases it once its answer has left. */
class InFlight implements SendHooks, WorkKeeper, Drainable {
  ctx: Context | undefined
  /** Ends the request scope: set as the request enters it. */
  scope: ((each: Runs['run']) => void | Promise<void>) | undefined
  /** Whether its pipeline has started. */
  started = false
  /**
   * The request's frame, set as the request enters its scope: the hooks of its end run in it, and the request is
   * emptied from it once it is over.
   */
  frame: ExecutionContext | undefined
  hooks: StoreHooks | undefined
  /** The request's pipeline, set once the request waits: what a forced close fails. */
  pipeline: { fail(reason: unknown): void } | undefined

  readonly #drain: Drain
  #cancel: ((reason: Error) => void) | undefined
  #finished = false
  #cutReason: Error | undefined
  #leaving: Promise<void> | undefined
  #unwatch: (() => void) | undefined
  #unkeep: (() => void) | undefined
  /** The `waitUntil` tasks still running: the request stays in its frame until the last one settles. */
  #kept = 0
  /** The answer has gone, and the end hooks and the request scope are over. */
  #released = false

  readonly #contextKey: ContextKey<Context>

  constructor(drain: Drain, contextKey: ContextKey<Context>) {
    this.#contextKey = contextKey
    this.#drain = drain
  }

  /** Runs `onRequestAborted` as soon as the client of `ctx` leaves. */
  watch(ctx: Context): void {
    this.#unwatch = ctx[kOnClientLeave](reason => void this.#leave(reason))
  }

  /**
   * Runs `onResponse` or `onRequestAborted`, then `onRequestEnd`, then releases the request scope and the drain,
   * once. An arrow: a platform may call it detached.
   */
  readonly sent = (whole: boolean, failure?: unknown): void => {
    if (!this.#finished) {
      this.#finished = true
      this.run(() => this.#end(whole, failure))
    }
  }

  /**
   * Runs `fn` inside the request. By now it is answered, or cut: a wrapper that throws is logged, and the request ends
   * without it.
   */
  run<R>(fn: () => R): R {
    return this.ctx === undefined ? fn() : this.ctx.runAnyway(fn)
  }

  #end(whole: boolean, failure: unknown): void {
    this.#unwatch?.()
    this.ctx?.[kUnlinkClient]()
    this.ctx?.markResponded()

    const gone = !whole || this.#leaving !== undefined || this.#cutReason !== undefined
    const first = gone ? this.#leave(this.#cutReason ?? failure) : this.#run('onResponse')
    const ran = isThenable(first) ? follow(this, first, () => this.#run('onRequestEnd')) : this.#run('onRequestEnd')
    if (isThenable(ran)) {
      const release = (): void => this.#release()
      void follow(this, ran, release, release)
    } else {
      this.#release()
    }
  }

  // Once: the client leaving and the answer finding it gone are one abort. `#leaving` is set before a hook runs: one that
  // answers the request comes back here, and must wait for the rest.
  #leave(reason: unknown): Promise<void> {
    if (this.#leaving === undefined) {
      const { promise, resolve } = Promise.withResolvers<void>()
      this.#leaving = promise
      // Found by the answer: the client's own reason, where the platform gives one. Read, not listened to.
      let why = reason
      if (why === undefined) {
        const client = this.ctx?.[kClientLeft]()
        why = client === undefined ? new DOMException('This operation was aborted', 'AbortError') : client.reason
      }
      this.ctx?.abort(why)
      const ran = this.run(() => this.#run('onRequestAborted'))
      if (isThenable(ran)) {
        const settle = (): void => resolve()
        void ran.then(settle, settle)
      } else {
        resolve()
      }
    }

    return this.#leaving
  }

  // Called inside the request. One that never started, as a scope that cannot open leaves it, runs none.
  #run(point: 'onResponse' | 'onRequestAborted' | 'onRequestEnd'): void | Promise<void> {
    const ctx = this.ctx
    const hooks = this.hooks

    if (ctx === undefined || !this.started || hooks === undefined || hooks[point].length === 0) {
      return
    }

    const failed = (err: Error): void => {
      try {
        ctx.logger.error({ reqId: ctx.req.id, err }, `${point} hook failed`)
      } catch {
        // A logger that throws loses the line, never the hooks after it nor the end of the request.
      }
    }
    return runAll(hooks[point], ctx, failed, this)
  }

  #release(): void {
    this.ctx?.markScopeEnded()
    const ended = this.#endScope()

    // Once the scope's teardown is over, so its destroy hooks still find the request.
    if (isThenable(ended)) {
      const over = (): void => this.#over()
      void ended.then(over, over)
    } else {
      this.#over()
    }
  }

  #over(): void {
    // Leaves the drain once the scope's teardown has settled: `close()` and `onClose` wait for destroy hooks.
    this.#drain.release(this)
    this.#released = true
    if (this.#kept === 0) {
      this.#letGo()
    }
  }

  /** Keeps the request in its frame until `observed` settles: what observes a task `waitUntil` registered. */
  keep(observed: Promise<unknown>): void {
    this.#kept++
    const unkeep = (this.#unkeep ??= () => {
      if (--this.#kept === 0 && this.#released) {
        this.#letGo()
      }
    })
    void observed.then(unkeep, unkeep)
  }

  // Empties the request's slot, for every frame of the request and every timer that captured one.
  #letGo(): void {
    this.frame?.remove(this.#contextKey)
  }

  cancelWith(cancel: (reason: Error) => void): void {
    if (this.#finished) {
      return
    }
    if (this.#cutReason !== undefined) {
      if (this.#cancel === undefined) {
        this.#cancel = cancel
        cancel(this.#cutReason)
      }
      return
    }
    this.#cancel = cancel
  }

  handedOver(): void {
    this.#drain.release(this)
  }

  // A forced close cuts the request: an answer being sent fails its reader, and a
  // request not yet answered fails its caller and aborts its handler, whose late result then goes nowhere.
  // A request whose answer is over is not cut: the hooks of its end settle on their own.
  cut(reason: Error): void {
    if (this.#cutReason !== undefined || this.#finished) {
      return
    }
    this.#cutReason = reason
    // Not heard as the client leaving: `sent` runs the hooks of the leave once.
    this.#unwatch?.()
    this.#unwatch = undefined

    if (this.#cancel !== undefined) {
      // Before the connection goes: what the handler watches aborts with the close's reason, not the client leaving.
      this.ctx?.abort(reason)
      this.#cancel(reason)
      return
    }

    this.ctx?.expire()
    this.ctx?.markResponded()
    this.ctx?.abort(reason)
    this.ctx?.[kAbandon](reason)
    this.pipeline?.fail(reason)
  }

  // A destroy hook that fails is logged: the answer has left by now. What it returns never rejects.
  #endScope(): void | Promise<void> {
    const ending = this.scope?.(hook => this.run(hook))
    if (!isThenable(ending)) {
      return
    }

    const ctx = this.ctx!
    return follow(
      this,
      ending,
      () => undefined,
      (err: unknown) => {
        try {
          ctx.logger.error({ reqId: ctx.req.id, err }, 'Cannot tear down the request scope')
        } catch {
          // A logger that throws loses the line, never the release of the request.
        }
      },
    )
  }
}

/** One request through the engine: hooks, handler and answer, then respond, with no `async` function on the way. */
class Pipeline<N, R> {
  readonly #shared: ServerShared
  readonly #platform: ServerPlatform<N, ContextPlatform, R>
  readonly #native: N
  /** What hooks and handlers are given: another view of the same context once the timeout is being answered. */
  #ctx: Context
  readonly #store: RouteStore
  readonly #hooks: InFlight
  readonly #head: boolean
  #answeringError = false
  /** The error's answer came from the route's or the group's own handling: the global handlers were not asked yet. */
  #scoped = false
  /** The plain 500 is going out with none of the application's headers: nothing is left to answer with after it. */
  #bare = false
  /** A last-resort answer carries no trailers, whatever sets one before it goes out. */
  #trailerFree = false
  /** What ends the request was decided: its answer, its failure or its timeout. What comes after is logged or dropped. */
  #done = false
  #timedOut = false
  #timer: ReturnType<typeof setTimeout> | undefined
  #resolve: ((result: R) => void) | undefined
  #reject: ((reason: unknown) => void) | undefined

  constructor(
    shared: ServerShared,
    platform: ServerPlatform<N, ContextPlatform, R>,
    native: N,
    ctx: Context,
    store: RouteStore,
    hooks: InFlight,
    head: boolean,
  ) {
    this.#shared = shared
    this.#platform = platform
    this.#native = native
    this.#ctx = ctx
    this.#store = store
    this.#hooks = hooks
    this.#head = head
  }

  run(failure: Error | undefined): R | Promise<R> {
    if (failure !== undefined) {
      return this.#rejectable(this.#errorThenRespond(failure))
    }

    // Hooks, the route's statics, then the handler and its answer: whether the request waits for one of them.
    // Each step goes on in the same call when the one before it stayed synchronous: no closure on that path.
    const startedAt = this.#store.timeout === undefined ? 0 : performance.now()
    let waits = false
    let wrapping: Wrapping | undefined

    try {
      const ran = runRequestHooks(this.#store.hooks.onRequest, this.#ctx, 0)
      if (isThenable(ran)) {
        waits = this.#wait(ran, next => this.#goOn(next))
      } else if (ran === undefined) {
        waits = this.#afterOnRequest()
      } else {
        wrapping = ran
      }
    } catch (err) {
      return this.#rejectable(this.#errorThenRespond(err))
    }

    // As a request that waits: what runs inside the wrapper answers it there.
    if (wrapping !== undefined) {
      const completion = this.#settle(startedAt)
      this.#resume(next => this.#goOn(next), wrapping)
      return completion
    }

    return waits || this.#ctx.serializing !== undefined || this.#unstarted() !== undefined
      ? this.#settle(startedAt)
      : this.#rejectable(this.#respond())
  }

  /**
   * A wrapper of the request threw once it had called `next`: the error handlers answer, unless something has. What it
   * had started is dropped.
   */
  wrapperFailed(err: unknown): void {
    if (this.#done || this.#answeringError || this.#ctx.sent) {
      logWrapperFailure(this.#shared.logger, this.#ctx.req.id, err)
      return
    }
    this.#ctx.expire()
    // Entered again: it is told as the wrapper returns, outside those it was around.
    this.#enter(() => this.#workFailed(err))
  }

  // Runs `step`, which never throws, inside the request: every callback of the runtime comes in through here. A wrapper
  // that throws fails the request, through `failed`, outside that wrapper.
  #enter(step: () => void, failed: (err: unknown) => void = err => this.#workFailed(err)): void {
    try {
      this.#ctx.run(step)
    } catch (err) {
      this.#enter(() => failed(err), failed)
    }
  }

  // Goes on with `next` once `pending` settles, or with `failed` when it rejects or a wrapper throws, inside the request.
  #after<T, U>(
    pending: PromiseLike<T>,
    next: (value: Awaited<T>) => U | Promise<U>,
    failed: (err: unknown) => U | Promise<U>,
  ): Promise<U> {
    const enter = (step: () => U | Promise<U>): U | Promise<U> => {
      let called = false
      try {
        return this.#ctx.run(() => {
          called = true
          return step()
        })
      } catch (err) {
        if (called) {
          throw err
        }
        return enter(() => failed(err))
      }
    }
    return adopt(pending).then(
      value => enter(() => next(value)),
      (err: unknown) => enter(() => failed(err)),
    )
  }

  // Work that turned asynchronous after the handler, such as an async `onSend` hook or error handler: the request's
  // completion, which a forced close fails.
  #rejectable(result: R | Promise<R>): R | Promise<R> {
    if (!isThenable(result)) {
      return result
    }

    const completion = this.#completion()
    this.#follow(result)
    return completion
  }

  // What serving a request that waits returns. From here on a forced close fails the request through `fail`.
  #completion(): Promise<R> {
    this.#hooks.pipeline = this

    return new Promise<R>((resolve, reject) => {
      this.#resolve = resolve
      this.#reject = reject
    })
  }

  #follow(result: Promise<R>): void {
    result.then(
      answer => this.#succeed(answer),
      (err: unknown) => this.#hooks.run(() => this.fail(err)),
    )
  }

  #succeed(result: R): void {
    this.#resolve?.(result)
  }

  /**
   * Fails the request, as a forced close does: what its work settles with later is logged. The failure is handled once,
   * as one `serve()` catches is.
   */
  fail(err: unknown): void {
    this.#done = true
    if (this.#timer !== undefined) {
      clearTimeout(this.#timer)
    }

    this.#reject?.(err)
    failed(this.#shared, this.#hooks, err)
  }

  // Goes on with `next` once `pending` settles. A step returns whether the request waits, as this does.
  #wait<T>(pending: PromiseLike<T>, next: (value: T) => boolean): boolean {
    adopt(pending).then(
      value => this.#enter(() => this.#resume(next, value as T)),
      (err: unknown) => this.#enter(() => this.#workFailed(err)),
    )
    return true
  }

  #resume<T>(next: (value: T) => boolean, value: T): void {
    try {
      if (next(value)) {
        return
      }
    } catch (err) {
      this.#workFailed(err)
      return
    }

    // Answered with a stream that has yet to start: `#answered` goes on.
    if (!this.#done && !this.#ctx.sent) {
      this.#finish(false)
    } else if (this.#timedOut) {
      this.#late()
    }
  }

  #workFailed(err: unknown): void {
    if (!this.#done && !this.#ctx.sent) {
      this.#finish(true, err)
    } else if (this.#timedOut) {
      this.#late(err)
    } else {
      this.#logLate({ reqId: this.#ctx.req.id, err }, 'Handler failed after its answer was sent')
    }
  }

  // What follows the `onRequest` hooks or, inside what one of them returned, the hooks after it and what follows: that
  // resumes, and answers, in there, so nothing is left to do once it returns.
  #goOn(wrapping: void | Wrapping): boolean {
    // Answered or expired meanwhile: nothing is left to wrap, and `#afterOnRequest` stops too.
    if (wrapping === undefined || this.#ctx.sent || this.#ctx.expired) {
      return this.#afterOnRequest()
    }

    // Called at once around the rest, and again each time the server goes on with the request.
    this.#ctx.addWrapper(wrapping.wrap)(() =>
      this.#resume(() => {
        const ran = runRequestHooks(this.#store.hooks.onRequest, this.#ctx, wrapping.next)
        return isThenable(ran) ? this.#wait(ran, next => this.#goOn(next)) : this.#goOn(ran)
      }, undefined),
    )
    return true
  }

  // Expired as well as answered: the timeout expires the request at once, while its 503 may still be on its way.
  #afterOnRequest(): boolean {
    if (this.#ctx.sent || this.#ctx.expired) {
      return false
    }

    // The body is read before `onBeforeValidation`, which may replace it, and the request validated before
    // `onBeforeHandler`, which sees what validation produced.
    const input = this.#store.input
    if (input === undefined) {
      return this.#beforeValidation(input)
    }

    // Asked here, so a request with no body to read makes no callback.
    const waits =
      BODY_METHODS.has(this.#ctx.req.method) &&
      readBody(this.#ctx, input, err =>
        this.#enter(() => {
          if (err === undefined) {
            this.#resume(() => this.#beforeValidation(input), undefined)
          } else {
            this.#workFailed(err)
          }
        }),
      )
    return waits || this.#beforeValidation(input)
  }

  #beforeValidation(input: RouteInput | undefined): boolean {
    const ran = runBeforeValidation(this.#ctx, this.#store.hooks.onBeforeValidation)
    return isThenable(ran)
      ? this.#wait(ran, () => this.#afterBeforeValidation(input))
      : this.#afterBeforeValidation(input)
  }

  // A request with no route has nothing to validate.
  #afterBeforeValidation(input: RouteInput | undefined): boolean {
    if (this.#ctx.sent || this.#ctx.expired) {
      return false
    }

    return input === undefined ? this.#beforeHandler() : this.#validate(input)
  }

  #validate(input: RouteInput): boolean {
    const validated = validate(this.#ctx, input)
    return isThenable(validated) ? this.#wait(validated, () => this.#beforeHandler()) : this.#beforeHandler()
  }

  #beforeHandler(): boolean {
    const ran = runHooks(this.#store.hooks.onBeforeHandler, this.#ctx)
    return isThenable(ran) ? this.#wait(ran, () => this.#afterBeforeHandler()) : this.#afterBeforeHandler()
  }

  #afterBeforeHandler(): boolean {
    return this.#ctx.sent || this.#ctx.expired ? false : this.#handle()
  }

  // The route's statics, then the handler and its answer.
  #handle(): boolean {
    const ctx = this.#ctx
    const store = this.#store

    for (const [name, value] of store.headers) {
      if (typeof value === 'string') {
        ctx.header(name, value)
      } else {
        for (const item of value) {
          ctx.header(name, item, { append: true })
        }
      }
    }

    if (store.contentType !== undefined) {
      ctx.header('content-type', store.contentType)
    }

    if (store.status !== undefined) {
      ctx.status(store.status)
    }

    const result = store.handle(ctx, ctx)
    return isThenable(result) ? this.#wait(result, value => this.#answer(value)) : this.#answer(result)
  }

  // What the handler settles with once the first pass is over is dropped: the timeout's or the error handlers' answer
  // stands, whoever is writing it.
  #answer(result: unknown): boolean {
    const answered = answer(this.#ctx, result, false, true)
    return isThenable(answered) ? this.#wait(answered, () => false) : false
  }

  /**
   * Settles with the first of: the answer through `ctx`, the work settling, the timer. What comes after is logged and
   * dropped.
   */
  #settle(startedAt: number): Promise<R> {
    const ctx = this.#ctx
    const timeout = this.#store.timeout
    const completion = this.#completion()

    if (timeout !== undefined) {
      const left = Math.max(timeout - (performance.now() - startedAt), 0)
      this.#timer = setTimeout(() => {
        const err = new ErrHTTPServiceUnavailable(`The request was not answered within ${formatDuration(timeout)}`)
        this.#timedOut = true
        ctx.expire()
        const late = ctx.sent
        ctx.abort(err)
        // An `abort` listener may have answered just now: what its `onSend` hooks still write is then not late.
        if (!this.#done && ctx.sent === late) {
          this.#ctx = this.#hooks.ctx = ctx.openAnswer()
          this.#enter(
            () => this.#finish(true, err),
            thrown => this.#finish(true, thrown),
          )
        }
      }, Math.ceil(left))
    }

    // At once when it is answered already, which clears the timer unless its body has yet to start.
    ctx.onAnswered(() => this.#answered())

    return completion
  }

  // A streamed answer goes out once it has its first chunk, which is still the handler's work: its timeout covers the
  // wait, and a failure before that chunk is answered as a throw is.
  #answered(): void {
    // What an error handler answers with is waited for once, by `#respondHandled`.
    const ready = this.#done ? undefined : this.#unready()
    if (ready === undefined) {
      this.#finish(false)
    } else {
      // The answer has yet to go out: it gives way to what a wrapper throws.
      ready.then(
        () =>
          this.#enter(
            () => this.#finish(false),
            thrown => this.#finish(true, thrown),
          ),
        (err: unknown) =>
          this.#enter(
            () => this.#finish(true, err),
            thrown => this.#finish(true, thrown),
          ),
      )
    }
  }

  // What the answer waits for before it goes out: its `onBeforeSerialization` hooks, or the first chunk of a streamed body.
  // `undefined` when it is ready.
  #unready(): Promise<void> | undefined {
    const serializing = this.#ctx.serializing
    if (serializing === undefined) {
      const body = this.#unstarted()
      return body === undefined ? undefined : bodyStarted(this.#ctx, body)
    }

    // A timeout or a server close may end the first pass meanwhile: what the hooks settle with is then late.
    const firstPass = !this.#answeringError
    return follow(
      this.#ctx,
      serializing,
      () => {
        if (firstPass && this.#done && this.#timedOut) {
          this.#late()
        }
      },
      (err: unknown) => {
        if (firstPass && this.#done) {
          this.#workFailed(err)
        } else if (firstPass && this.#ctx.returned) {
          // Failed, not taken back: the request stays open to the error handlers, as after a throw of the handler.
          this.#ctx.startError(asError(err))
        }
        throw err
      },
    )
  }

  // The streamed body of the answer, unless its first chunk was read ahead already, or none of it is sent.
  #unstarted(): HeldStream | ReadableStream<Uint8Array> | undefined {
    const ctx = this.#ctx
    const status = ctx.statusCode
    if (this.#head || status === 204 || status === 205 || status === 304) {
      return undefined
    }

    const held = ctx.heldStream
    if (held !== undefined) {
      return held.source instanceof Blob ? undefined : held
    }

    const payload = ctx.payload
    return payload instanceof ReadableStream && ctx[kChunkBody]?.begun(payload) !== true ? payload : undefined
  }

  #finish(failure: boolean, err?: unknown): void {
    if (this.#done) {
      return
    }

    this.#done = true
    if (this.#timer !== undefined) {
      clearTimeout(this.#timer)
    }

    try {
      let result: R | Promise<R>
      if (!failure) {
        result = this.#respond()
      } else {
        // Answered, with a stream that failed or was late before its first chunk: taken back.
        result = this.#ctx.sent ? this.#answerAgain(err) : this.#errorThenRespond(err)
      }
      if (isThenable(result)) {
        this.#follow(result)
      } else {
        this.#succeed(result)
      }
    } catch (thrown) {
      this.fail(thrown)
    }
  }

  #late(err?: unknown): void {
    this.#logLate(
      { reqId: this.#ctx.req.id, status: this.#ctx.statusCode, ...(err === undefined ? {} : { err }) },
      'Handler settled after its timeout',
    )
  }

  #logLate(fields: object, message: string): void {
    try {
      this.#shared.logger.error(fields, message)
    } catch {
      // A logger that throws loses the line: the request is over, and nothing above is left to catch it.
    }
  }

  #errorThenRespond(err: unknown): R | Promise<R> {
    return this.#respondHandled(this.#answerError(asError(err)))
  }

  // What the error handlers answered goes out, a streamed body once it has its first chunk.
  #respondHandled(handled: void | Promise<void>): R | Promise<R> {
    if (isThenable(handled)) {
      return this.#after(
        handled,
        () => this.#respondHandled(),
        err => this.#respondHandled(this.#resolveError(asError(err), true)),
      )
    }

    const ready = this.#unready()
    if (ready === undefined) {
      return this.#respond()
    }
    return this.#after(
      ready,
      () => this.#respond(),
      err => this.#bodyFailed(err),
    )
  }

  // The `onError` hooks, which observe; then the error chain, and the default problem for whatever it throws.
  #answerError(err: Error): void | Promise<void> {
    this.#answeringError = true

    // Answered, then failed: the answer stands.
    if (!this.#ctx.sent) {
      this.#ctx.startError(err)
    }

    const observed = this.#runOnError(err)
    return isThenable(observed)
      ? this.#after(
          observed,
          () => this.#resolveError(err),
          failure => this.#resolveError(asError(failure)),
        )
      : this.#resolveError(err)
  }

  // A failing hook is logged, and the error goes on: an observer does not replace the application's answer.
  #runOnError(err: Error): void | Promise<void> {
    const ctx = this.#ctx
    return runErrorHooks(this.#store.hooks.onError, ctx, err, failure =>
      this.#shared.logger.error({ reqId: ctx.req.id, err: failure }, 'onError hook failed'),
    )
  }

  // `global` once the route's or the group's answer failed: only the global handlers are left to ask.
  #resolveError(err: Error, global = false): void | Promise<void> {
    // A forced close cut the request while its `onError` hooks ran: the container may be gone.
    if (this.#ctx.responded) {
      return
    }

    try {
      const handled = global
        ? globalStage(this.#shared, this.#ctx, err)
        : answerError(this.#shared, this.#ctx, this.#store, err)
      if (isThenable(handled)) {
        return this.#after<void | true, void>(
          handled,
          by => {
            this.#scoped = by === true
          },
          failure => this.#lastResort(failure),
        )
      }
      this.#scoped = handled === true
    } catch (failure) {
      this.#lastResort(failure)
    }
  }

  #lastResort(failure: unknown): void {
    const ctx = this.#ctx
    const err = asError(failure)
    this.#shared.logger.error({ reqId: ctx.req.id, err }, 'Cannot answer an error: answering with the default problem')

    if (ctx.sent) {
      return
    }

    this.#trailerFree = true
    try {
      defaultProblem(this.#shared, ctx, err)
    } catch (again) {
      this.#shared.logger.error({ reqId: ctx.req.id, err: again }, 'Cannot answer with the default problem')
      ctx.status(500)
      ctx.body()
    }
  }

  // The cookies, then `onSend`, then the answer the context holds goes out.
  #respond(): R | Promise<R> {
    const ctx = this.#ctx

    if (ctx.responded) {
      return undefined as R
    }

    // The `Set-Cookie` head slot, ahead of every `onSend` hook: inline, so an answer that set no cookie pays one field
    // read and one write.
    if (ctx[kPendingCookies] === null) {
      ctx[kCookieFlush] = 'done'
      return this.#runSend()
    }

    let flushed: void | Promise<void>
    try {
      // A queued cookie means the server's cookies are on.
      flushed = this.#shared.cookies!.flush(ctx)
    } catch (err) {
      return this.#flushFailed(err)
    }

    if (isThenable(flushed)) {
      return this.#after(
        flushed,
        () => this.#runSend(),
        err => this.#flushFailed(err),
      )
    }

    return this.#runSend()
  }

  #flushFailed(failure: unknown): R | Promise<R> {
    if (this.#answeringError && !this.#ctx.responded) {
      this.#logSend(failure, 'Cannot write the response cookies')
    }

    return this.#answerAgain(failure)
  }

  // The `onSend` hooks, then the answer the context holds goes out.
  #runSend(): R | Promise<R> {
    const ctx = this.#ctx

    // A forced close may cut the request while its cookies were signing.
    if (ctx.responded) {
      return undefined as R
    }

    const onSend = this.#store.hooks.onSend
    const vary = this.#shared.constraints.vary
    if (onSend.length === 0 && vary === undefined) {
      return this.#send()
    }

    ctx.openSending()

    const origin = ctx.payload ?? null
    let sent: SendPayload | Promise<SendPayload>
    try {
      sent = runSendHooks(onSend, ctx, origin, afterSend)
    } catch (err) {
      return this.#sendFailed(err)
    }

    if (isThenable(sent)) {
      return this.#after(
        sent,
        payload => this.#sendWith(payload, origin),
        err => this.#sendFailed(err),
      )
    }

    return this.#sendWith(sent, origin)
  }

  #sendWith(payload: SendPayload, origin: SendPayload): R | Promise<R> {
    const ctx = this.#ctx
    // After the hooks, so that one reading `Vary`, such as a cache's, reads what the application and its plugins wrote.
    this.#shared.constraints.vary?.(ctx)
    ctx.closeSending()

    // The stream the first hook was handed, answered in place of with a value that cannot read it: cancelled, so its
    // source stops. A stream a hook answers with may read it still, and one a hook locked is its own: both left to it.
    if (origin instanceof ReadableStream && origin !== payload && !(payload instanceof ReadableStream)) {
      dropped(origin)
    }

    // A forced close cut the request while `onSend` ran.
    if (ctx.responded) {
      dropped(payload)
      return undefined as R
    }

    ctx.replacePayload(payload)
    return this.#send()
  }

  #sendFailed(failure: unknown): R | Promise<R> {
    this.#ctx.closeSending()
    this.#logSend(failure, 'onSend hook failed')
    return this.#answerAgain(failure)
  }

  #logSend(failure: unknown, message: string): void {
    this.#shared.logger.error({ reqId: this.#ctx.req.id, err: asError(failure) }, message)
  }

  // The answer is taken back, and the failure answered as a handler's throw is: `onError`, then the error chain, whose
  // answer gets a cookie pass and an `onSend` pass of its own. A failure over the answer of the route's or the group's
  // handling goes on to the global handlers, and one over any other error's answer gets a plain 500.
  #answerAgain(failure: unknown): R | Promise<R> {
    const ctx = this.#ctx

    // The answer is let go whatever follows: its body will not go out, and a stream it holds would stay open.
    dropped(ctx.payload ?? null)

    // A forced close cut the request meanwhile.
    if (ctx.responded) {
      return undefined as R
    }

    // The handler may still be running: what it settles with later is dropped.
    ctx.expire()
    ctx.startError(asError(failure))

    if (this.#answeringError && !this.#scoped) {
      this.#trailerFree = true
      this.#shared.constraints.vary?.(ctx)
      sendProblem(this.#shared, ctx, newProblem({ status: 500, code: 'ERR_INTERNAL' }))
      return this.#send()
    }

    // Cookies already written stay on the head; those the error chain sets go out in a pass of their own.
    ctx[kCookieFlush] = 'open'
    if (!this.#answeringError) {
      return this.#errorThenRespond(failure)
    }

    this.#scoped = false
    return this.#respondHandled(this.#resolveError(asError(failure), true))
  }

  // The body failed with nothing of the answer out.
  #bodyFailed(failure: unknown): R | Promise<R> {
    if (this.#answeringError) {
      this.#logSend(failure, 'Cannot send the answer')
    }
    return this.#answerAgain(failure)
  }

  // The platform refused the head, such as a header value holding a CR or LF, and nothing has gone out. The headers of
  // the application stay for its error handlers, which may remove the one refused, but for those of the refused body,
  // gone as they are for any error. The plain 500 after them has none.
  #refused(err: unknown): R | Promise<R> {
    if (this.#answeringError) {
      this.#logSend(err, 'Cannot send the answer')
    }

    if (this.#bare) {
      // Nothing left: `onRequestAborted` runs, not `onResponse`.
      this.#hooks.sent(false)
      throw err
    }

    if (this.#answeringError && !this.#scoped) {
      this.#bare = true
      this.#ctx.dropHeaders()
    }

    this.#ctx.takeBack()
    return this.#answerAgain(err)
  }

  // What goes out: a `Blob` nothing has read goes to the platform as it is, and so does a Node stream, to a platform
  // that pipes it. Anything else goes out as the payload the hooks left.
  #outgoing(): Outgoing {
    const ctx = this.#ctx
    const held = ctx.heldStream
    if (held?.source instanceof Blob) {
      return held.source
    }
    if (held !== undefined && this.#platform.respondStream !== undefined) {
      return held
    }
    return ctx.payload ?? null
  }

  // Sends what the context holds, under the `content-length` rules of a send and of a HEAD route.
  #send(): R | Promise<R> {
    const ctx = this.#ctx
    const hooks = this.#hooks

    if (ctx.responded) {
      return undefined as R
    }

    const headers = ctx.responseHeaders

    // `Connection` is itself a field of the fixed list, so nothing to drop means no header to look at.
    let isConnectionField: ((name: string) => boolean) | undefined
    if (ctx.hasConnectionFields) {
      isConnectionField = connectionFields({ get: name => ctx.getHeader(name) ?? null })
      for (const name of Object.keys(headers)) {
        if (isConnectionField(name)) {
          delete headers[name]
        }
      }
    }

    const status = ctx.statusCode
    const head = this.#head
    let payload = this.#outgoing()

    if (status === 204) {
      payload = dropped(payload)
      delete headers['content-length']
      delete headers['content-type']
    } else if (payload !== null && status === 304) {
      const length = lengthOf(payload)
      payload = dropped(payload)
      if (length === undefined) {
        delete headers['content-length']
      } else {
        headers['content-length'] = String(length)
      }
    } else if (status === 205) {
      // A `Response` refuses a body here.
      payload = dropped(payload)
      headers['content-length'] = '0'
    } else if (payload === null) {
      if (status !== 304 && (!head || this.#store.twin)) {
        headers['content-length'] = '0'
      }
    } else {
      const length = lengthOf(payload)

      if (length !== undefined && (!head || this.#store.twin || headers['content-length'] === undefined)) {
        headers['content-length'] = String(length)
      }

      if (head) {
        // The answer says 200 where the GET fails: only the log tells.
        const held = ctx.heldStream
        held?.onFailure(err =>
          this.#hooks.run(() => this.#logLate({ reqId: ctx.req.id, err }, 'The body of a HEAD answer failed')),
        )
        // The source itself: cancelled as web bytes, one that works fails with an `AbortError`.
        payload = dropped(held ?? payload)
      }
    }

    // A Node stream that failed while it was held, or while a chunked body was, is answered as an error: nothing has gone
    // out yet.
    const heldFailure = payload === null ? undefined : ctx.heldStream?.failure
    const failure = heldFailure ?? ctx[kChunkBody]?.failureOf(payload)
    if (failure !== undefined) {
      if (heldFailure !== undefined) {
        // Its failure ended it: nothing is left to drop. A chunked body may hold other sources open.
        ctx.replacePayload(null)
      }
      return this.#bodyFailed(failure)
    }

    // No trailer follows an answer that cannot carry one (RFC 9110 §15.3.5, §15.4.5; RFC 9112 §6.3).
    let trailers: ResponseTrailers | undefined
    const set = this.#trailerFree ? undefined : ctx.trailers
    if (set !== undefined && !head && status !== 204 && status !== 304) {
      const names = [...set.keys()].filter(name => isConnectionField?.(name) !== true)
      if (names.length > 0) {
        // Checked by internal slot: bytes an onSend hook made in another realm are bytes too.
        const body =
          typeof payload === 'string' || ArrayBuffer.isView(payload) ? (payload as string | Uint8Array) : null
        trailers = { names, values: () => trailerValues(names, set, body, this.#shared.logger, ctx) }
      }
    }

    ctx.markResponded()
    this.#platform.holdBodyTo?.(this.#native, ctx.bodyLimit)

    const answerHead: ResponseHead = trailers === undefined ? { status, headers } : { status, headers, trailers }
    let result: R
    try {
      result =
        payload instanceof HeldStream
          ? this.#platform.respondStream!(this.#native, answerHead, payload.take(), hooks)
          : this.#platform.respond(this.#native, answerHead, payload, hooks)
    } catch (err) {
      return this.#refused(err)
    }
    // The platform has the answer: a forced close cuts it through `cancelWith` from now on, however late that comes.
    hooks.pipeline = undefined
    return result
  }
}

/**
 * Refuses a route whose `@Timeout` no timer can wait out, at start-up rather than as a route that never times out as
 * declared.
 */
function assertServable(route: { readonly timeout?: Duration }, methods: readonly string[], url: string): void {
  const timeout = route.timeout

  if (timeout !== undefined && !isTimeout(timeout)) {
    throw configurationError(
      `Cannot serve "${methods.join('|')} ${url}": a @Timeout of "${String(timeout)}ms" is not a duration above 0 and at most ${formatDuration(MAX_TIMEOUT)}`,
      'Write a positive duration, such as 30 * Second',
    )
  }
}

/** Computes each trailer: one whose function fails or gives no field value is dropped and logged. */
async function trailerValues(
  names: readonly string[],
  set: ReadonlyMap<string, TrailerValue>,
  payload: string | Uint8Array | null,
  logger: Logger,
  ctx: Context,
): Promise<Record<string, string>> {
  const values: Record<string, string> = Object.create(null)
  await Promise.all(
    names.map(async name => {
      try {
        const value: unknown = await adopt(set.get(name)!(payload))
        if (typeof value === 'string' && TRAILER_VALUE.test(value)) {
          values[name] = value
        } else {
          inside(ctx, () =>
            dropping(
              logger,
              { reqId: ctx.req.id, trailer: name },
              'Cannot send a trailer: its value is not a field value: dropping it',
            ),
          )
        }
      } catch (err) {
        inside(ctx, () =>
          dropping(
            logger,
            { reqId: ctx.req.id, err, trailer: name },
            'Cannot send a trailer: its function failed: dropping it',
          ),
        )
      }
    }),
  )
  return values
}

function dropping(logger: Logger, fields: object, message: string): void {
  try {
    logger.debug(fields, message)
  } catch {
    // A logger that throws loses the line, never the other trailers.
  }
}

/** What the engine hands the platform as the body. */
type Outgoing = SendPayload | Blob | HeldStream

function lengthOf(payload: Outgoing): number | undefined {
  if (typeof payload === 'string') {
    return Buffer.byteLength(payload)
  }

  if (payload instanceof Blob) {
    return payload.size
  }

  return payload instanceof Uint8Array ? payload.byteLength : undefined
}

// The query of the request target `url` whose path ends at `end`: what follows a `?` there, up to a fragment.
function queryAfter(url: string, end: number): string {
  if (url.charCodeAt(end) !== 63) {
    return ''
  }

  const hash = url.indexOf('#', end + 1)
  return hash === -1 ? url.slice(end + 1) : url.slice(end + 1, hash)
}

// The `wrap` hooks of these batches, in order, each with the kit it was added with.
function wrapHooks(batches: Iterable<HookBatch>): readonly WrapHook[] {
  const hooks: WrapHook[] = []
  for (const batch of batches) {
    for (const fn of batch.wrap) {
      hooks.push({ fn, kit: batch.kit })
    }
  }
  return hooks
}

// Runs every hook, and leaves on `ctx` what they returned. The first failure wins: one set before them, then a throw, an
// answer. An answer is dropped and taken back whatever else the hook did, so the error handler answers instead.
function runWraps(hooks: readonly WrapHook[], ctx: Context, failure: Error | undefined): Error | undefined {
  let first = failure
  for (const { fn, kit } of hooks) {
    let refused: Error | undefined
    try {
      ctx.addWrapper(fn(ctx, kit))
    } catch (err) {
      refused = asError(err)
    }
    if (ctx.sent) {
      dropped(ctx.payload)
      refused ??= configurationError(
        'Cannot run a wrap hook: it answered the request',
        'Answer from onRequest or the handler: wrap only returns what the request runs in',
      )
      ctx.startError(refused)
    }
    first ??= refused
  }
  return first
}

// One function for every request: the runner calls it after each `onSend` hook.
function afterSend(ctx: Context, replaced: boolean): void {
  ctx.afterSendHook(replaced)
}

/**
 * Waits until `body`, the streamed answer of `ctx`, has its first chunk or has ended: rejects with what it failed with
 * before that. Over as well once its client leaves, which is the platform's to find, or a server close cuts the request.
 */
async function bodyStarted(ctx: Context, body: HeldStream | ReadableStream<Uint8Array>): Promise<void> {
  const { promise, resolve, reject } = Promise.withResolvers<void>()
  let unwatch: (() => void) | undefined
  if (body instanceof HeldStream) {
    unwatch = body.onStarted(resolve, reject)
  } else {
    const { ahead, first } = readAhead(body)
    ctx.replacePayload(ahead)
    first.then(() => resolve(), reject)
  }
  const stop = ctx[kOnClientLeave](() => {
    // Cut by a server close: no answer follows, and nothing else lets go of the stream.
    if (ctx.responded) {
      dropped(ctx.payload)
    }
    resolve()
  })

  try {
    await promise
  } finally {
    unwatch?.()
    stop()
  }
}

// A body that will not go out: a stream is cancelled, so its source stops.
function dropped(payload: Outgoing | undefined): null {
  if (payload instanceof ReadableStream) {
    void payload.cancel().catch(() => undefined)
  } else if (payload instanceof HeldStream) {
    ;(payload.source as { destroy?: () => void }).destroy?.()
  }

  return null
}
