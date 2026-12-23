import { $i, type InjectedOf, type InjectionHelpers, type ObjectInjectionSpec } from '@caffeinejs/di'
import type { ByteSize } from '@caffeinejs/std/bytes'
import type { Duration } from '@caffeinejs/std/duration'

import type { ErrorHandlerRef } from '../../error/handler.js'
import { toRouteGuards, type GuardRef } from '../../guards/guard.js'
import { kAddHook, RequestHookAdder, type RequestHookName, type RequestHooks } from '../../lifecycle/lifecycle.js'
import type { RouteExtension } from '../extension.js'
import type { RouteOptionsInput } from '../options.js'
import type { BodyMode, RouteAuthzOptions, RouteDetail, RouteValidationSchema } from '../spec.js'
import type { Router } from './programmatic.js'
import type { RouteState } from './state.js'
import type { DeclaredRoute, JoinPath, MergeDeps, RouteHandler } from './types.js'
import { varsSteps, type AddedVars, type MergeVars, type VarsArgs, type VarsFunction, type VarsResult } from './vars.js'

/**
 * One route, mid-declaration.
 *
 * Opened by a verb method on a {@link Router} and closed by {@link handler}, which returns the group so the next
 * route can be chained off it. Every call re-types the chain: a `schema` narrows the context, an `inject` widens
 * the dependencies, and the handler is checked against both.
 *
 * Its `on…` methods cover this route alone, after its routers' hooks.
 */
export class RouteChain<
  S extends RouteValidationSchema,
  P extends string,
  D,
  V,
  C,
  GD,
  GP extends string,
  M extends string,
  R,
  H = V,
  GV = V,
  GH = H,
> extends RequestHookAdder<V, C, H> {
  readonly #owner: Router<GV, C, GD, GP, R, GH>
  readonly #state: RouteState

  constructor(owner: Router<GV, C, GD, GP, R, GH>, state: RouteState) {
    super()
    this.#owner = owner
    this.#state = state
  }

  /**
   * Declares what the route validates, and with it what the handler's context is typed as.
   *
   * Same contract as `@Schema`: each slot is compiled once, at registration, and the server's schema
   * compiler does the request-time work.
   */
  schema<S2 extends RouteValidationSchema>(schema: S2): RouteChain<S2, P, D, V, C, GD, GP, M, R, H, GV, GH> {
    this.#state.builder.schema(schema)
    return this as unknown as RouteChain<S2, P, D, V, C, GD, GP, M, R, H, GV, GH>
  }

  /**
   * Declares the dependencies handed to the handler as its second argument, keyed by the name the handler reads
   * them under. Values are container keys or any `$i` helper, and the handler's `deps` is typed from them.
   *
   * Merged over whatever the enclosing groups injected, so a route may take a group's name for a different
   * binding.
   *
   * A function is handed `$i`, so a route reaching for `optional`, `allOf`, `provide` or `config` does not have to
   * import it. Both forms produce the same dependencies and type the handler the same way, but only the function
   * form types `$i.config`: the `$i` imported for the object form cannot know which application it is in, so a
   * selector there reads `unknown` unless the call names the type itself.
   *
   * ```ts
   * pets.get('/:id').inject($i => ({ tracer: $i.provide(Tracer) }))
   * ```
   */
  inject<const SPEC extends ObjectInjectionSpec>(
    spec: SPEC,
  ): RouteChain<S, P, MergeDeps<D, InjectedOf<SPEC>>, V, C, GD, GP, M, R, H, GV, GH>
  inject<const SPEC extends ObjectInjectionSpec>(
    build: (i: InjectionHelpers<C>) => SPEC,
  ): RouteChain<S, P, MergeDeps<D, InjectedOf<SPEC>>, V, C, GD, GP, M, R, H, GV, GH>
  inject(specOrBuild: ObjectInjectionSpec | ((i: InjectionHelpers) => ObjectInjectionSpec)): any {
    const spec = typeof specOrBuild === 'function' ? specOrBuild($i) : specOrBuild

    this.#state.injection = { ...this.#state.injection, ...spec }

    return this
  }

  /**
   * Adds to `ctx.vars` what `fn` returns, for this route alone, after what its routers add. See {@link Router.vars}.
   *
   * ```ts
   * pets.get('/:id').vars(ctx => ({ locale: ctx.req.header('accept-language') ?? 'en' })).handler(ctx => ctx.vars.locale)
   * ```
   */
  vars<O extends VarsResult>(
    fn: VarsFunction<V, C, D, O>,
  ): RouteChain<S, P, D, MergeVars<V, AddedVars<O>>, C, GD, GP, M, R, MergeVars<H, Partial<AddedVars<O>>>, GV, GH>
  vars<const SPEC extends ObjectInjectionSpec, O extends VarsResult>(
    services: SPEC,
    fn: VarsFunction<V, C, InjectedOf<SPEC>, O>,
  ): RouteChain<S, P, D, MergeVars<V, AddedVars<O>>, C, GD, GP, M, R, MergeVars<H, Partial<AddedVars<O>>>, GV, GH>
  vars(...args: VarsArgs): any {
    this.#state.vars.push(...varsSteps(args, this.#state.injection))
    return this
  }

  /** The route's identity within its group: the OpenAPI operation name, and what diagnostics call it. */
  name(name: string): this {
    this.#state.builder.name(name)
    this.#state.named = true
    return this
  }

  /**
   * Adds an authorization declaration to the route, on top of what its router declared. Calling it again adds
   * another rather than replacing the first. With no options, asks for the application's default policy.
   */
  authorize(options: RouteAuthzOptions = {}): this {
    this.#state.builder.authorize(options)
    return this
  }

  /**
   * Adds guards to this route: container keys of a `Guard`, or functions handed the context and what `inject(...)`
   * declared before them. They run after its routers' guards.
   */
  guards(guards: readonly GuardRef<V, C, D>[]): this {
    this.#state.builder.guards(toRouteGuards(guards, this.#state.injection))
    return this
  }

  catchBy(handlers: ErrorHandlerRef[]): this {
    this.#state.builder.catchBy(handlers)
    return this
  }

  header(name: string, value: string | string[]): this {
    this.#state.builder.header(name, value)
    return this
  }

  status(code: number): this {
    this.#state.builder.statusCode(code)
    return this
  }

  consumes(consumes: string | string[]): this {
    this.#state.builder.consumes(consumes)
    return this
  }

  produces(produces: string): this {
    this.#state.builder.produces(produces)
    return this
  }

  /**
   * Hands the handler the raw request body, unparsed whatever its content type, held to the route's `bodyLimit` or the
   * server's. It is `undefined` for a request that carries neither a body nor a Content-Type.
   *
   * `'buffer'` reads it whole: a longer body is refused with a 413 before the handler runs. The bytes are a `Buffer`
   * for a request a socket brought to `node()`, and a `Uint8Array` otherwise, from `request()` too.
   *
   * `'stream'` leaves it unread: a body declaring a longer Content-Length is refused with a 413 before the handler
   * runs, and one declaring none fails the stream with a 413 as it passes the limit.
   */
  body(mode: BodyMode): this {
    this.#state.builder.bodyAs(mode)
    return this
  }

  bodyLimit(limit: ByteSize): this {
    this.#state.builder.bodyLimit(limit)
    return this
  }

  timeout(timeout: Duration): this {
    this.#state.builder.timeout(timeout)
    return this
  }

  /**
   * Sets this route's options: its own keys replace its routers', except a Map, which merges by key, and within the
   * route objects merge key by key, in the order written. A function runs while routes compile, handed the setup
   * context and its start-up configuration.
   *
   * ```ts
   * pets.post('/import').config({ cors: false }, { csrf: { exempt: true } })
   * ```
   */
  config(...inputs: RouteOptionsInput<C>[]): this {
    this.#state.builder.options(...inputs)
    return this
  }

  /** Where a package attaches its own per-route metadata, under the namespace it owns. */
  detail<K extends keyof RouteDetail>(key: K, value: RouteDetail[K]): this {
    this.#state.builder.detail(key, value)
    return this
  }

  protected override [kAddHook](name: RequestHookName, fn: RequestHooks<V, C, H>[RequestHookName]): void {
    this.#state.builder[name](fn as never)
  }

  /**
   * Applies extensions to the route, in the order given.
   *
   * How a package describes a route it does not own: `@caffeinejs/openapi` documenting an operation. An extension is
   * the same function a decorator passes to `configureRoute`, so a feature reads the same whichever way the route was
   * declared. A setting a plugin reads goes through {@link config} instead.
   *
   * ```ts
   * pets.get('/:id').extend(operation({ summary: 'Get a pet' }))
   * ```
   */
  extend(extension: RouteExtension, ...rest: RouteExtension[]): this {
    extension(this.#state.builder)

    for (const ext of rest) {
      ext(this.#state.builder)
    }

    return this
  }

  /**
   * Sets the function the route calls, closing the chain and returning the group.
   *
   * The handler takes the context first and the injected dependencies second — `undefined` when neither the route
   * nor any group above it injected anything.
   *
   * The group comes back carrying this route in its type, which is what `RoutesOf` reads back. Chaining the next
   * route off it accumulates the router's whole surface; keeping the returned values as separate variables and
   * combining them with `blend` arrives at the same type.
   */
  handler<O>(
    fn: RouteHandler<S, JoinPath<GP, P>, V, C, D, O>,
  ): Router<GV, C, GD, GP, R | DeclaredRoute<M, JoinPath<GP, P>, S, O>, GH> {
    this.#state.handle = fn as (...args: unknown[]) => unknown
    return this.#owner as Router<GV, C, GD, GP, R | DeclaredRoute<M, JoinPath<GP, P>, S, O>, GH>
  }
}
