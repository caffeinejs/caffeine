import { $i, type InjectedOf, type InjectionHelpers, type ObjectInjectionSpec } from '@caffeinejs/di'
import type { ByteSize } from '@caffeinejs/std/bytes'
import type { Duration } from '@caffeinejs/std/duration'

import type { ErrorHandlerRef } from '../../error/handler.js'
import { toRouteGuards, type GuardRef } from '../../guards/guard.js'
import { kAddHook, RequestHookAdder, type RequestHookName, type RequestHooks } from '../../lifecycle/lifecycle.js'
import type { RouteDetail, RouteDetailInput } from '../detail.js'
import type { RouteOptionsInput } from '../options.js'
import type { BodyMode, RouteAuthzOptions, RouteValidationSchema } from '../spec.js'
import type { Router } from './programmatic.js'
import type { RouteState } from './state.js'
import type { DeclaredRoute, JoinPath, MergeDeps, RouteHandler } from './types.js'
import { varsSteps, type AddedVars, type MergeVars, type VarsArgs, type VarsFunction, type VarsResult } from './vars.js'

/**
 * One route, mid-declaration: opened by a verb method of a {@link Router} and closed by {@link handler}. Its `on…`
 * methods add hooks that cover this route alone.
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

  /** Declares what the route validates, and with it the type of the handler's context. */
  schema<S2 extends RouteValidationSchema>(schema: S2): RouteChain<S2, P, D, V, C, GD, GP, M, R, H, GV, GH> {
    this.#state.builder.schema(schema)
    return this as unknown as RouteChain<S2, P, D, V, C, GD, GP, M, R, H, GV, GH>
  }

  /**
   * Declares the dependencies handed to the handler as its second argument: container keys or `$i` helpers. They add to
   * what the enclosing groups injected, and replace what has the same name.
   *
   * @example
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
   * Adds to `ctx.vars` what `fn` returns, for this route alone. See {@link Router.vars}.
   *
   * @example
   * ```ts
   * pets
   *   .get('/:id')
   *   .vars(ctx => ({ locale: ctx.req.header('accept-language') ?? 'en' }))
   *   .handler(ctx => ctx.vars.locale)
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
   * Adds an authorization declaration to the route, on top of what its router declared. With no options, it asks for
   * the application's default policy.
   */
  authorize(options: RouteAuthzOptions = {}): this {
    this.#state.builder.authorize(options)
    return this
  }

  /**
   * Adds guards to this route: container keys of a `Guard`, or functions handed the context and what `inject(...)`
   * declared before them. They run before the request is validated.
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
   * Hands the handler the raw request body, unparsed whatever its content type and held to the body limit. `'buffer'`
   * reads it whole before the handler runs, and `'stream'` leaves it unread.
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
   * Sets this route's options, which take precedence over those of its routers.
   *
   * @example
   * ```ts
   * pets.post('/import').config({ cors: false }, { csrf: { exempt: true } })
   * ```
   */
  config(...inputs: RouteOptionsInput<C>[]): this {
    this.#state.builder.options(...inputs)
    return this
  }

  /**
   * Describes the route to a reader of the application's routes, such as a generated document. A later call replaces
   * the fields it sets and keeps the others.
   *
   * @example
   * ```ts
   * pets.get('/:id').detail({ summary: 'Get a pet', operationId: 'getPet' })
   * ```
   */
  detail(input: RouteDetailInput<RouteDetail, C>): this {
    this.#state.builder.detail(input)
    return this
  }

  protected override [kAddHook](name: RequestHookName, fn: RequestHooks<V, C, H>[RequestHookName]): void {
    this.#state.builder[name](fn as never)
  }

  /**
   * Sets the function the route calls, closing the chain and returning the router. It takes the context first, then the
   * injected dependencies, `undefined` when there are none.
   */
  handler<O>(
    fn: RouteHandler<S, JoinPath<GP, P>, V, C, D, O>,
  ): Router<GV, C, GD, GP, R | DeclaredRoute<M, JoinPath<GP, P>, S, O>, GH> {
    this.#state.handle = fn as (...args: unknown[]) => unknown
    return this.#owner as Router<GV, C, GD, GP, R | DeclaredRoute<M, JoinPath<GP, P>, S, O>, GH>
  }
}
