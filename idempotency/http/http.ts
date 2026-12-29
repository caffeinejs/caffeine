import { ErrFeatureNotInstalled } from '@caffeinejs/application'
import { Conditional, Injectable, Lifetime, Scopes } from '@caffeinejs/di'
import {
  IContext,
  RouteOptions,
  type HTTPPlugin,
  type HTTPPluginConfigurer,
  type HTTPSetupContext,
} from '@caffeinejs/http'
import type { Duration } from '@caffeinejs/std/duration'
import { errMessage } from '@caffeinejs/std/err'

import { ErrIdempotencyConfiguration } from '../errors.js'
import { DEFAULT_INSTANCE, idempotencyFeatureName, IIdempotencyService, installSolution } from '../idempotency.js'
import { kIdempotencyClaimed } from '../route_requirement.js'
import { attachIdempotencyHooks, stateOf } from './_hooks.js'

/**
 * Tells callers apart: the value becomes part of the record key, so one caller never receives another's stored
 * response. Return the authenticated principal, a tenant, an API client.
 */
export type HTTPIdempotencyScope = (ctx: IContext) => string | number | bigint | undefined

/** What `@HTTPIdempotent` takes. Every member left out takes the plugin's setting. */
export interface HTTPIdempotentOptions {
  /** Refuse a request without a key. Default: the plugin's, which is `true`. */
  required?: boolean
  /** Reads the key in place of the header. `undefined` means the request carries none. Synchronous: a promise is refused. */
  key?: (ctx: IContext) => string | undefined
  scope?: HTTPIdempotencyScope | false
  /**
   * Replaces the request body in the fingerprint; `false` leaves only the listener, method, route, its
   * constraints, path parameters and query. A route that takes `multipart/form-data` needs one, or `false`.
   *
   * May be async: it is awaited before the key is claimed, and a request whose fingerprint rejects fails with that error
   * and runs nothing. A `FormData`, a `Blob` or a promise inside its value is refused: return the fields that tell two
   * requests apart.
   */
  fingerprint?: ((ctx: IContext) => unknown) | false
  /**
   * Whether the response is stored, asked once it is known. `false` releases the key, so a retry runs the handler
   * again: answer it only for a response given before any effect, as `ctx => ctx.statusCode !== 429` does on a route
   * whose 429 is answered before it charges. A request its handler timeout, a forced close or a client that left cut
   * off is never released, since its handler may still be running. Default: every response.
   *
   * Synchronous: do a lookup in the handler, and read its result here.
   *
   * One that throws completes the record without the response: a retry is refused with 409, never run again.
   */
  storeIf?: (ctx: IContext) => boolean
  ttl?: Duration
  /**
   * The instance whose service claims the key, as named in `Idempotency(name, ...)`. Default: the plugin's. A method's own
   * options replace its controller's whole, so repeat it there.
   */
  instance?: string
}

declare module '@caffeinejs/http' {
  interface RouteOptions {
    /** Read by the idempotency plugin: this route's settings, or `false` to leave it unprotected. */
    idempotency?: HTTPIdempotentOptions | false
    /** Written by the idempotency plugin on each route it serves. */
    [kIdempotencyClaimed]?: true
  }
}

/**
 * Protects a route with the `idempotency()` plugin: the first request with an `Idempotency-Key` claims it, and a retry
 * with the same key receives the stored response with `Idempotent-Replayed: true`. Only methods that are not safe are
 * protected: a `GET` under a protected controller is not.
 *
 * On a controller it covers every route; a method's own replaces it whole, and `false` turns it off.
 */
export function HTTPIdempotent(options: HTTPIdempotentOptions | false = {}) {
  return RouteOptions({ idempotency: options })
}

/** The execution of a protected request, from {@link HTTPIdempotencyContext}. */
export interface HTTPIdempotentExecution {
  readonly key: string
  /** Aborted when the lease is found taken over, or when `maxLockHold` passes. Advice: nothing is cancelled for you. */
  readonly signal: AbortSignal
  /**
   * Stores, now, the response a retry will receive. With `transaction`, the record commits or rolls back with it: pass
   * the client that ran `BEGIN`, never the pool, and roll back when the call rejects, whatever the error.
   *
   * The body is JSON, written by the route's response serializer for `status`, so a field its schema leaves out is
   * never stored, or by `JSON.stringify` when the schema declares none. A string, bytes, a `Blob`, a stream, a
   * `Response`, a promise, `undefined` and a body JSON writes nothing for are refused; `null` is not. Headers come
   * from the response: set them on `ctx` before this call. A content type that is not JSON is refused; left out, it
   * is `application/json; charset=utf-8`. Its charset is the one the server sends. `status` defaults to the route's
   * declared status, else 200, and one outside 200 to 599 is refused. Every refusal is a rejection.
   *
   * A response that goes out under the same status sends what was stored, so the first response and every retry carry
   * the same bytes. Once a write inside `transaction` succeeds, the transaction decides: the response that goes out is
   * not stored over it, and a rollback lets the lease lapse so a retry runs the handler again.
   *
   * @throws `ErrIdempotencyLeaseLost` once the handler timeout answered the request, or when the lease was taken over:
   * roll the transaction back.
   */
  complete(body: unknown, options?: { transaction?: unknown; status?: number }): Promise<void>
}

/**
 * The execution of the request being served, from the container. Request-scoped: a class that is not injects it with
 * `$i.provide(HTTPIdempotencyContext)` and calls `get()` while the request runs.
 *
 * Read the execution before the handler's first `await`, and keep it. From the moment the handler timeout fires, a
 * kept execution's `complete` rejects with `ErrIdempotencyLeaseLost`; once the request's end hooks have run,
 * resolving this class throws `ErrOutOfScope`.
 *
 * Registered by its decorator in a container that binds {@link IContext}, as an HTTP application does. A container
 * built with `decorators: false` binds it with
 * `container.bind(HTTPIdempotencyContext, t => t.toSelf([IContext]).lifetime(Scopes.REQUEST))`.
 *
 * With no context storage, a container has no request scope and does not bind this: build it from the request's own
 * context, `new HTTPIdempotencyContext(ctx).execution`.
 */
@Conditional(c => c.present(IContext))
@Injectable([IContext])
@Lifetime(Scopes.REQUEST)
export class HTTPIdempotencyContext {
  readonly #ctx: IContext | undefined

  constructor(ctx: IContext | undefined) {
    this.#ctx = ctx
  }

  /**
   * `undefined` when this request claimed no key: its route is not protected, it carried no key where none is
   * required, it is a replay, or the request scope serves no HTTP request.
   */
  get execution(): HTTPIdempotentExecution | undefined {
    return this.#ctx === undefined ? undefined : stateOf(this.#ctx)?.http
  }
}

/** What the plugin was configured with, validated. Read by the plugin, not exported from the barrel. */
export interface PluginSettings {
  readonly header: string
  readonly required: boolean
  readonly scope: HTTPIdempotencyScope | false
  readonly replayHeaders: readonly string[]
  readonly storeIf: HTTPIdempotentOptions['storeIf']
}

/** Symbol-keyed, so the settings are read by the plugin and never by application code. */
export const kSettings: unique symbol = Symbol('@caffeinejs/idempotency:settings')

// Headers a replay must never carry: each belongs to one response or one connection.
const NEVER_REPLAYED = new Set([
  'set-cookie',
  'content-length',
  'content-encoding',
  'transfer-encoding',
  'date',
  'connection',
  'keep-alive',
  'upgrade',
  'te',
  'trailer',
])

/** Fluent configuration of the {@link idempotency} plugin. A scope decision is mandatory. */
export class IdempotencyHTTPBuilder {
  #scope: HTTPIdempotencyScope | false | undefined
  #header = 'Idempotency-Key'
  #required = true
  readonly #replayHeaders: string[] = []
  #storeIf: HTTPIdempotentOptions['storeIf']

  /**
   * Tells callers apart, so one caller never receives another's stored response. `false` shares one key namespace
   * across every caller, on purpose. There is no default. Synchronous: a promise fails the request, as any value but a
   * string, a finite number or a bigint does.
   */
  scope(scope: HTTPIdempotencyScope | false): this {
    this.#scope = scope
    return this
  }

  /** The request header the key is read from. Default `Idempotency-Key`. */
  header(name: string): this {
    this.#header = name
    return this
  }

  /** Whether a protected route refuses a request without a key. Default `true`. */
  required(required: boolean): this {
    this.#required = required
    return this
  }

  /**
   * Response headers a replay carries, beside `content-type`, `content-language`, `content-location`, `location`,
   * `etag` and `last-modified`. `Set-Cookie` and the per-connection headers are refused.
   */
  replayHeaders(...names: string[]): this {
    this.#replayHeaders.push(...names)
    return this
  }

  /**
   * Whether a response is stored, asked once it is known. `false` releases the key, so a retry runs the handler again:
   * answer it only for a response given before any effect, as `ctx => ctx.statusCode !== 429` does on a route
   * whose 429 is answered before it charges. A request the handler
   * timeout cut is never released. Default: every response.
   *
   * Synchronous: do a lookup in the handler, and read its result here.
   *
   * One that throws completes the record without the response: a retry is refused with 409, never run again.
   */
  storeIf(storeIf: (ctx: IContext) => boolean): this {
    this.#storeIf = storeIf
    return this
  }

  /** Validates and returns what was set. */
  [kSettings](): PluginSettings {
    if (this.#scope === undefined) {
      throw new ErrIdempotencyConfiguration(
        errMessage(
          'Cannot install the idempotency plugin without a scope decision: callers would share one key namespace',
        )
          .solutions(
            "Tell callers apart, for example .scope(ctx => ctx.user?.findFirst('sub')?.value as string)",
            'Or share the namespace on purpose with .scope(false)',
          )
          .reference('@caffeinejs/idempotency', ErrIdempotencyConfiguration)
          .build(),
      )
    }

    for (const name of this.#replayHeaders) {
      const lower = name.toLowerCase()
      if (NEVER_REPLAYED.has(lower) || lower.startsWith('proxy-')) {
        throw new ErrIdempotencyConfiguration(
          errMessage(`Cannot replay the header "${name}": it belongs to one response or one connection`)
            .solutions(`Remove "${name}" from replayHeaders(...)`)
            .reference('@caffeinejs/idempotency', ErrIdempotencyConfiguration)
            .build(),
        )
      }
    }

    return {
      header: this.#header,
      required: this.#required,
      scope: this.#scope,
      replayHeaders: [...this.#replayHeaders],
      storeIf: this.#storeIf,
    }
  }
}

/**
 * The HTTP side of idempotency: claims the key of every route that declares `@HTTPIdempotent` before its handler
 * runs, and stores the response as it goes out. It runs on the `IdempotencyService` that `Idempotency()` binds for the
 * instance a route names, else for the plugin's own.
 *
 * It claims after every other `onBeforeHandler` hook of the route, so the access checks plugins add run before a replay
 * answers, and a request one refuses claims nothing. An access check added at position `'last'` by a plugin registered
 * after this one runs after it.
 *
 * It captures the response before every other `onSend` hook and stores it after all of them: a replay runs each
 * transform once, compression codes it for each request, and a hook that fails keeps a response the client never
 * received from being stored. An `onSend` hook added at position `'last'` by a plugin registered after this one runs
 * after the record is written. Limits, each a consequence of running as hooks around the handler:
 *
 * - A response the handler streamed or coded itself cannot be stored: the record is completed without it, and a retry
 *   is refused with 409 rather than run again.
 * - An `onSend` hook that throws keeps the response from being stored: the record is completed without it, and a retry
 *   is refused with 409 rather than run again, unless `storeIf` answers `false`.
 * - A handler that outlives the server's handler timeout has the 503 stored: a retry replays it and the handler does
 *   not run again, and the late handler's `execution.complete(...)` is refused from the moment the timeout fires;
 *   once the request's end hooks have run, resolving `HTTPIdempotencyContext` throws `ErrOutOfScope`, so the handler
 *   reads the execution before its first `await`.
 *   A transactional `complete` that resolved just before it can still commit behind the 503: a retry then receives the
 *   committed response.
 * - A `multipart/form-data` body `multipart()` leaves unread cannot be fingerprinted: it is answered 415 unless the route
 *   has a `fingerprint` of its own or `fingerprint: false`.
 *
 * Scope the key by the authenticated caller, never by a header the client sends:
 *
 * ```ts
 * app.install(Idempotency(i => i.store(new PostgresIdempotencyStore(pool))))
 * app.use(idempotency(i => i.scope(ctx => ctx.user.findFirst('sub')?.value as string | undefined)))
 * ```
 *
 * Every route that declares idempotency must be covered by exactly one: with `Idempotency()` installed, an uncovered
 * route fails start-up with `ErrRouteRequirementUnmet`, and a route two plugins cover fails it with
 * {@link ErrIdempotencyConfiguration}.
 *
 * @param instance - The instance of every covered route that names none. Default: the unnamed one.
 * @throws `ErrFeatureNotInstalled` at start-up when the plugin's own instance, or one a route names, is not installed.
 * The plugin's own must be, also when every route names another.
 * @throws {@link ErrIdempotencyConfiguration} at start-up without a scope decision, for a refused replay header, a
 * streamed body with no fingerprint of its own, or a bad per-route `ttl`.
 */
export function idempotency<C = unknown>(configure: HTTPPluginConfigurer<IdempotencyHTTPBuilder, C>): HTTPPlugin<C>
export function idempotency<C = unknown>(
  instance: string,
  configure: HTTPPluginConfigurer<IdempotencyHTTPBuilder, C>,
): HTTPPlugin<C>
export function idempotency<C = unknown>(
  instanceOrConfigure: string | HTTPPluginConfigurer<IdempotencyHTTPBuilder, C>,
  maybeConfigure?: HTTPPluginConfigurer<IdempotencyHTTPBuilder, C>,
): HTTPPlugin<C> {
  const named = typeof instanceOrConfigure === 'string'
  const own = named ? instanceOrConfigure : DEFAULT_INSTANCE
  // Given whenever the first argument is a name: the overloads require it.
  const configure = named ? maybeConfigure! : instanceOrConfigure

  return context => {
    requireInstalled(context, own, "Or name an installed instance: idempotency('payments', i => i.scope(...))")

    const builder = new IdempotencyHTTPBuilder()
    configure(builder, context)
    const plugin = builder[kSettings]()

    context.server.onRoute(route => {
      const options = route.options.idempotency
      if (options === undefined || options === false) {
        return
      }

      const where = `${route.methods.join('|')} ${route.url}`

      // Two plugins would each claim the key under an owner of their own, and the second would always find the
      // first's lease.
      if (route.options[kIdempotencyClaimed] === true) {
        throw new ErrIdempotencyConfiguration(
          errMessage(`Cannot protect "${where}": another idempotency() plugin already covers it`)
            .solutions('Register idempotency() once over the route: on the application, or on its router or controller')
            .reference('@caffeinejs/idempotency', ErrIdempotencyConfiguration)
            .build(),
        )
      }

      const instance = options.instance ?? own
      requireInstalled(context, instance, `Or name an installed instance in the idempotency options of "${where}"`)
      // Served here: the start-up check Idempotency() binds finds the route covered.
      route.options[kIdempotencyClaimed] = true
      attachIdempotencyHooks(route, options, plugin, {
        service: context.container.get(IIdempotencyService(instance)),
        logger: context.logger.child({ name: idempotencyFeatureName(instance) }),
        listener: context.server.name,
      })
    })
  }
}

// Refuses an instance the application did not install. `or` is the fix beside installing it.
function requireInstalled(context: Pick<HTTPSetupContext, 'hasFeature'>, instance: string, or: string): void {
  const feature = idempotencyFeatureName(instance)
  if (!context.hasFeature(feature)) {
    throw new ErrFeatureNotInstalled(feature, installSolution(instance), or)
  }
}
