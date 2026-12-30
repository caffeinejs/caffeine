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

/** What `@HTTPIdempotent` takes. */
export interface HTTPIdempotentOptions {
  /** Refuses a request without a key. Defaults to the plugin's setting. */
  required?: boolean
  /**
   * Reads the key in place of the header; `undefined` means the request carries none. Synchronous: a promise is
   * refused.
   */
  key?: (ctx: IContext) => string | undefined
  scope?: HTTPIdempotencyScope | false
  /**
   * Replaces the request body in the fingerprint; `false` leaves the body out. A route that takes `multipart/form-data`
   * needs one or `false`: return the fields that tell two requests apart, never a `FormData`, a `Blob` or a promise
   * inside the value.
   */
  fingerprint?: ((ctx: IContext) => unknown) | false
  /**
   * Whether to store the response, in place of the plugin's `storeIf`; `error` is what failed the request, if anything.
   * Return `false` only for a response given before any effect: a retry may then run the handler again.
   */
  storeIf?: (ctx: IContext, error?: Error) => boolean
  ttl?: Duration
  /**
   * The instance whose service claims the key, as named in `Idempotency(name, ...)`. Defaults to the plugin's; a
   * method's own options replace its controller's whole, so repeat it there.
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
 * Protects a route with the `idempotency()` plugin: a retry with the same `Idempotency-Key` receives the stored
 * response. Only methods that are not safe are protected; on a controller it covers every route, and `false` on a
 * method leaves it open.
 */
export function HTTPIdempotent(options: HTTPIdempotentOptions | false = {}) {
  return RouteOptions({ idempotency: options })
}

/** The execution of a protected request, from {@link HTTPIdempotencyContext}. */
export interface HTTPIdempotentExecution {
  /** The key of the request. Two callers may send the same one: give a payment provider `keyHash` instead. */
  readonly key: string
  /** The same on every retry, and different for each scope: the idempotency key to send to a payment provider. */
  readonly keyHash: string
  /** Aborted when the lease is found taken over, or when `maxLockHold` passes. Advice: nothing is cancelled for you. */
  readonly signal: AbortSignal
  /**
   * Stores, now, the JSON response a retry will receive. With `transaction`, the record commits or rolls back with it:
   * pass the client that ran `BEGIN`, never the pool, and roll back when the call rejects, whatever the error.
   *
   * @throws `ErrIdempotencyLeaseLost` once the handler timeout answered the request, or when the lease was taken over.
   */
  complete(body: unknown, options?: { transaction?: unknown; status?: number }): Promise<void>
}

/**
 * The execution of the request being served; a class that is not request-scoped injects
 * `$i.provide(HTTPIdempotencyContext)`. Read the execution before the handler's first `await` and keep it: after the
 * request, resolving this class throws `ErrOutOfScope`.
 */
@Conditional(c => c.present(IContext))
@Injectable([IContext])
@Lifetime(Scopes.REQUEST)
export class HTTPIdempotencyContext {
  readonly #ctx: IContext | undefined

  constructor(ctx: IContext | undefined) {
    this.#ctx = ctx
  }

  /** `undefined` when this request claimed no key, such as on an unprotected route or for a replay. */
  get execution(): HTTPIdempotentExecution | undefined {
    return this.#ctx === undefined ? undefined : stateOf(this.#ctx)?.http
  }
}

/** What the plugin was configured with, validated. */
export interface PluginSettings {
  readonly header: string
  readonly required: boolean
  readonly scope: HTTPIdempotencyScope | false
  readonly replayHeaders: readonly string[]
  readonly storeIf: HTTPIdempotentOptions['storeIf']
}

/** The key the plugin reads the validated settings by. */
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
   * Tells callers apart, so that one caller never receives another's stored response. Required: `false` shares one key
   * namespace across every caller, on purpose.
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
   * Whether to store a response, where `error` is what failed the request, if anything; unset, every one that can be
   * stored is. Return `false` only for a response given before any effect: a retry may then run the handler again.
   */
  storeIf(storeIf: (ctx: IContext, error?: Error) => boolean): this {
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
 * Protects the routes that declare `@HTTPIdempotent`: the first request with a key claims it, and a retry receives the
 * stored response. Scope the key by the authenticated caller, never by a header the client sends.
 *
 * @example
 * ```ts
 * app.use(idempotency(i => i.scope(ctx => ctx.user.findFirst('sub')?.value as string | undefined)))
 * ```
 * @param instance - The instance of every covered route that names none. Defaults to the unnamed one.
 * @throws `ErrFeatureNotInstalled` at start-up when the plugin's own instance, or one a route names, is not installed.
 * @throws {@link ErrIdempotencyConfiguration} at start-up without a scope decision, or for a setting or a route that
 *   cannot work.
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
