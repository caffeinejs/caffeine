import { ErrApplicationClosed } from '@caffeinejs/application'
import type { Logger } from '@caffeinejs/application/logger'
import { contextKey, ContextStorage, Scopes, type Container, type ContextKey } from '@caffeinejs/di'
import { Second, type Duration } from '@caffeinejs/std/duration'

import { IContext } from '../../context.js'
import type { HTTPSetupContext, RouteScopeServer } from '../../plugin.js'
import type { IServer, ServerAddress } from '../../server.js'
import type { CorrelationIDProvider } from '../correlation/correlation.js'
import type { HookBatch } from '../lifecycle/batch.js'
import type { IRouteGroup, Route, RouteGroupScope } from '../routing/route.js'
import { assertAuthorizationConfigured } from '../security/authz/index.js'
import { assertAuthenticationConfigured, assertRouteSchemesResolve } from '../security/security.js'
import { Context } from './context.js'
import { fetchPlatform } from './fetch.js'
import { requestInProcess } from './in_process.js'
import { HTTPServer } from './server.js'
import { resolveServerSettings, type ResolvedServerSettings, type ServerSettings } from './settings.js'

/**
 * The key of an adapter's hosting function: how it hosts each server. Kept out of the root barrel: an adapter takes it
 * from `@caffeinejs/http/platform`.
 */
export const kHosting: unique symbol = Symbol('@caffeinejs/http:hosting')

/** A server the application runs: the engine behind it, and its lifecycle. `L` is what its `run` listens with. */
export interface HostedServer<I = unknown, L = unknown> extends IServer<I> {
  /**
   * Starts listening, on a server that listens; resolves at once on one that does not. `options` is what `run(options)`
   * was given, for the application's own server; `undefined` for a listener.
   */
  run(options: L | undefined): Promise<void>
  teardown(): Promise<void>
  /** Abandons what is in flight, once the shutdown budget is spent. */
  forceTeardown(): Promise<void>
}

/** How an application hosts one server: the settings its engine runs with, and what serves the ready engine. */
export interface ServerHosting<I = unknown, L = unknown> {
  readonly settings: ResolvedServerSettings
  /**
   * `customize` runs the `serverCallback`s on the server: the adapter awaits it as soon as its server exists, and on a
   * failure closes what it built and rethrows.
   */
  serve(
    engine: HTTPServer,
    context: HTTPSetupContext,
    customize: (instance: NonNullable<I>) => Promise<void>,
  ): Promise<HostedServer<I, L>>
}

/**
 * What serves an application on a runtime: `node()` from `@caffeinejs/http-node`, `bun()` from `@caffeinejs/http-bun`.
 * `S` is what `.server(...)` returns under it, `I` what `app.instance` is, `L` what `run(options)` takes. An
 * application given none answers through `fetch` alone.
 */
export interface ServerAdapter<S extends object = object, I = unknown, L = never> {
  /** Never set: carries `S`, `I` and `L` for the application's types. */
  readonly __types?: { readonly settings: S; readonly instance: I; readonly listen: L }
  /** How one server is hosted, the application's own or a listener alike. */
  readonly [kHosting]: (settings: object) => ServerHosting<I, L>
}

/** Any adapter: a bare `WebApplication` takes an application under any of them. */
export type AnyServerAdapter = ServerAdapter<object, unknown, unknown>

/** What `.server(...)` returns under `A`. */
export type AdapterSettings<A extends AnyServerAdapter> = NonNullable<A['__types']>['settings']

/** What `app.instance` is under `A`. */
export type AdapterInstance<A extends AnyServerAdapter> = NonNullable<A['__types']>['instance']

/** What `run(options)` takes under `A`: `never` under an adapter that does not listen. */
export type AdapterListen<A extends AnyServerAdapter> = NonNullable<A['__types']>['listen']

/** The adapter an application gets when given none: no socket, answering through `app.fetch`. */
export type FetchAdapter = ServerAdapter<ServerSettings, undefined, never>

/** The adapter an application gets when given none. */
export const fetchAdapter: FetchAdapter = {
  [kHosting]: settings => {
    const resolved = resolveServerSettings(settings)
    const { fetchWaitUntil } = settings as ServerSettings
    return {
      settings: resolved,
      serve: engine => Promise.resolve(new FetchServer(engine, fetchWaitUntil)),
    }
  },
}

/** How long an adapter that listens keeps an idle connection open: 72 seconds. */
export const IDLE_TIMEOUT: Duration = 72 * Second

/**
 * Where a server is bound, as {@link ServerAddress} describes it: `bound` is a Unix socket's path, or the address and
 * port of a TCP bind.
 */
export function addressOf(
  scheme: 'http' | 'https',
  bound: string | { readonly address: string; readonly port: number },
): ServerAddress {
  if (typeof bound === 'string') {
    return { host: '', port: 0, path: bound, origin: '' }
  }

  return { host: bound.address, port: bound.port, path: '', origin: originOf(scheme, bound.address, bound.port) }
}

/**
 * An origin for `host` that can be dialled: `0.0.0.0` and `::` are addresses to accept connections on, not addresses
 * to dial, so both map to their loopback equivalent; IPv6 is bracketed.
 */
function originOf(scheme: 'http' | 'https', host: string, port: number): string {
  if (host === '0.0.0.0') {
    return `${scheme}://127.0.0.1:${port}`
  }

  if (host === '::' || host === '::1') {
    return `${scheme}://[::1]:${port}`
  }

  return host.includes(':') ? `${scheme}://[${host}]:${port}` : `${scheme}://${host}:${port}`
}

/** Logs where a server listens, once it does: the same line under every adapter. */
export function logListening(logger: Logger, address: ServerAddress | undefined): void {
  const where = address === undefined ? '' : address.origin || address.path
  logger.info({ address: where }, `Server listening at ${where}`)
}

/**
 * What `app.listeners` hands out for `server`: what it is and where it listens, read on each access, but not its
 * lifecycle.
 */
export function viewOf<I>(server: IServer<I>): IServer<I> {
  return {
    get instance() {
      return server.instance
    },
    get address() {
      return server.address
    },
    request: (request, options) => server.request(request, options),
    fetch: (request, ...runtime) => server.fetch(request, ...runtime),
  }
}

/** Whether `value` is a server adapter: an object with a hosting function. */
export function isServerAdapter(value: unknown): value is AnyServerAdapter {
  return (
    typeof value === 'object' &&
    value !== null &&
    typeof (value as Partial<Record<typeof kHosting, unknown>>)[kHosting] === 'function'
  )
}

/** What one server's engine is built from. */
export interface EngineInput {
  /** The slot the engine sets in each request's frame, from {@link bindContext}. */
  readonly contextKey: ContextKey<Context>
  readonly correlationID: CorrelationIDProvider
  readonly routeGroups: IRouteGroup<Context>[]
  /** The server's own context; its `container` and `logger` are the engine's. */
  readonly context: HTTPSetupContext
  /** The hooks the server's own `use` and `on…` method calls added, in the order written. */
  readonly root: readonly HookBatch[]
  /** What routers' and controllers' plugins added in front of their own routes. */
  readonly scoped: {
    /** The hooks the place `scopes[0..at]` runs, in the order written. */
    batchesOf(scopes: readonly RouteGroupScope[], at: number): readonly HookBatch[]
    /** Every scope's hooks. */
    readonly batches: Iterable<HookBatch>
    /** The server an `onRoute` hook is handed for a route at the place `scopes`. */
    serverOf(scopes: readonly RouteGroupScope[]): RouteScopeServer
  }
  readonly basePath: string | undefined
  readonly settings: ResolvedServerSettings
  recordRoutes(routes: readonly Route[]): void
  /**
   * Called with what registers a group while the engine registers its routes, and with `undefined` once it has: a route
   * mounted from an `onRoute` hook is handed to it.
   */
  readonly registering: (add: ((groups: readonly IRouteGroup<Context>[]) => void) | undefined) => void
}

/**
 * Binds {@link IContext} request-scoped, read from the slot the engine sets in each request's frame, and returns
 * that slot's key. The key is this binding's own, so two applications on one storage never read each other's request.
 */
export function bindContext(container: Container): ContextKey<Context> {
  const key = contextKey<Context>('@caffeinejs/http:context')

  container.bind(IContext, t =>
    t
      .toFunction(
        (storage: ContextStorage) => {
          const ctx = storage.getStore()?.get(key)
          // A scope opened after the request's own ended, from work the request left running, serves no HTTP request.
          return (ctx?.scopeEnded === true ? undefined : ctx) as IContext
        },
        [ContextStorage],
      )
      // The request scope needs one, and an application runs without: nothing in it can inject the context then.
      .conditional(c => c.present(ContextStorage))
      .lifetime(Scopes.REQUEST)
      .byPassPostProcessors()
      .internal(),
  )

  return key
}

/**
 * Builds the engine for one server: checks authentication and authorization, registers the routes with their hooks,
 * and records them.
 *
 * @throws ErrConfiguration for what the engine cannot serve.
 */
export function buildEngine(input: EngineInput): HTTPServer {
  const { container } = input.context
  const levels = {
    root: input.root,
    scoped: input.scoped.batches,
    of: (scopes: readonly RouteGroupScope[], at: number) => input.scoped.batchesOf(scopes, at),
    serverOf: (scopes: readonly RouteGroupScope[]) => input.scoped.serverOf(scopes),
  }

  const assertGroups = (groups: readonly IRouteGroup<Context>[]): void => {
    assertAuthenticationConfigured(container, groups)
    assertRouteSchemesResolve(container, groups)
    assertAuthorizationConfigured(container, groups)
  }
  assertGroups(input.routeGroups)

  const server = new HTTPServer({
    routeGroups: input.routeGroups,
    settings: input.settings,
    basePath: input.basePath,
    container,
    contextKey: input.contextKey,
    correlationID: input.correlationID,
    logger: input.context.logger,
    levels,
    registering: add =>
      input.registering(
        add &&
          (groups => {
            assertGroups(groups)
            add(groups)
          }),
      ),
  })

  input.recordRoutes(server.routes)

  return server
}

/** One server under no adapter: no socket of its own, answering what the runtime hands `fetch`. */
export class FetchServer implements HostedServer<undefined, never> {
  readonly #server: HTTPServer
  readonly #platform: typeof fetchPlatform
  // Set once the teardown is over: a request() then rejects, while the runtime's fetch keeps the engine's 503.
  #closed = false

  constructor(server: HTTPServer, fetchWaitUntil?: ServerSettings['fetchWaitUntil']) {
    this.#server = server
    this.#platform =
      fetchWaitUntil === undefined
        ? fetchPlatform
        : {
            ...fetchPlatform,
            requestLifetime: extra => fetchWaitUntil(extra as readonly unknown[]),
          }
  }

  readonly fetch = (request: Request, ...runtime: unknown[]): Response | Promise<Response> =>
    this.#server.serve(this.#platform, request, runtime)

  get address(): ServerAddress | undefined {
    return undefined
  }

  get instance(): undefined {
    return undefined
  }

  request(input: Request | string | URL, options?: RequestInit): Promise<Response> {
    if (this.#closed) {
      return Promise.reject(new ErrApplicationClosed('reach the server'))
    }

    return requestInProcess(this.#server, input, options)
  }

  run(): Promise<void> {
    return Promise.resolve()
  }

  teardown(): Promise<void> {
    // A close that rejects, as an `onClose` hook failing does, has torn the server down all the same.
    return this.#server.close().finally(() => {
      this.#closed = true
    })
  }

  forceTeardown(): Promise<void> {
    this.#closed = true
    this.#server.forceClose()
    return Promise.resolve()
  }
}
