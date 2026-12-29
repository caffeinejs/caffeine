import { $i, type InjectedOf, type InjectionHelpers, type NamedToken, type ObjectInjectionSpec } from '@caffeinejs/di'
import type { ByteSize } from '@caffeinejs/std/bytes'
import type { Duration } from '@caffeinejs/std/duration'

import type { HTTPPlugin } from '../../../plugin.js'
import type { ErrorHandlerRef } from '../../error/handler.js'
import { toRouteGuards, type GuardRef } from '../../guards/guard.js'
import { kAddHook, RequestHookAdder, type RequestHookName, type RequestHooks } from '../../lifecycle/lifecycle.js'
import { RouteBuilder, RouteGroupBuilder } from '../builder.js'
import type { RouteDetailInput, RouteGroupDetail } from '../detail.js'
import type { RouteOptionsInput } from '../options.js'
import type { RouteAuthzOptions, RouteValidationSchema } from '../spec.js'
import { RouteChain } from './route_chain.js'
import { attachState, stateOf, type RouterState } from './state.js'
import type {
  DeclaredRoute,
  JoinGroupPath,
  JoinPath,
  LiteralGroupPath,
  MergeDeps,
  PrefixRoutePaths,
  RouteHandler,
  RoutesOf,
} from './types.js'
import { varsSteps, type AddedVars, type MergeVars, type VarsArgs, type VarsFunction, type VarsResult } from './vars.js'

const ALL_METHODS = ['GET', 'POST', 'PUT', 'PATCH', 'DELETE', 'HEAD', 'OPTIONS']

/** What `all()` answers, as a type. */
type AllMethod = 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE' | 'HEAD' | 'OPTIONS'

/**
 * A group of routes, written as code rather than declared on a class. It serves nothing until it is mounted.
 *
 * @example
 * ```ts
 * const pets = new Router('/pets').inject({ svc: PetService })
 *
 * pets
 *   .get('/:id')
 *   .schema({ params: $t.Object({ id: $t.Integer() }) })
 *   .handler((ctx, deps) => deps.svc.find(ctx.req.param().id))
 *
 * app.mount(pets)
 * ```
 */
export class Router<
  V = Record<never, never>,
  C = Record<never, never>,
  GD = undefined,
  GP extends string = '',
  R = never,
  H = V,
> extends RequestHookAdder<V, C, H> {
  /** Type only: the routes this router declares, for `RoutesOf`. */
  declare readonly __routes?: R

  /** Type only: what `ctx.vars` carries under this router, for `VarsOf`. */
  declare readonly __vars?: V

  /** Type only: what `ctx.vars` carries where the `.vars(...)` functions may not have run, for `HookVarsOf`. */
  declare readonly __hookVars?: H

  /** Type only: what `ctx.config` is typed as under this router, for `ConfigOf`. */
  declare readonly __config?: C

  /** Type only: what this router's `inject()` declared, for `DepsOf`. */
  declare readonly __deps?: GD

  readonly #state: RouterState

  constructor(path: LiteralGroupPath<GP> = '' as LiteralGroupPath<GP>) {
    super()
    this.#state = {
      builder: new RouteGroupBuilder(),
      path,
      vars: [],
      routes: [],
      children: [],
      groups: [],
      uses: [],
    }

    attachState(this, this.#state)
  }

  /** The name of the group in diagnostics and in a generated document. Defaults to the group's path in Pascal case. */
  name(name: string): this {
    this.#state.name = name
    return this
  }

  /**
   * Adds to `ctx.vars` what `fn` returns, for every route of the group; without `fn`, it only declares the type of
   * entries that something else writes. `fn` runs before the guards and validation, so `ctx.req` is unchecked.
   *
   * @example
   * ```ts
   * new Router('/pets')
   *   .vars({ tenants: Tenants }, async (ctx, { tenants }) => {
   *     const tenant = await tenants.find(ctx.req.header('x-tenant'))
   *     return tenant === undefined ? ctx.notFound() : { tenant }
   *   })
   *   .get('/', ctx => ctx.vars.tenant.name)
   * ```
   */
  vars<V2>(): Router<MergeVars<V, V2>, C, GD, GP, R, MergeVars<H, V2>>
  vars<O extends VarsResult>(
    fn: VarsFunction<V, C, GD, O>,
  ): Router<MergeVars<V, AddedVars<O>>, C, GD, GP, R, MergeVars<H, Partial<AddedVars<O>>>>
  vars<const S extends ObjectInjectionSpec, O extends VarsResult>(
    services: S,
    fn: VarsFunction<V, C, InjectedOf<S>, O>,
  ): Router<MergeVars<V, AddedVars<O>>, C, GD, GP, R, MergeVars<H, Partial<AddedVars<O>>>>
  vars(...args: VarsArgs): any {
    this.#state.vars.push(...varsSteps(args, this.#state.injection))
    return this
  }

  /**
   * Declares the type of `ctx.config` for every route of the group, and of the configuration that `$i.config` and a
   * {@link config} function read. The values come from the application's own configuration.
   */
  configType<C2>(): Router<V, C2, GD, GP, R, H> {
    return this as unknown as Router<V, C2, GD, GP, R, H>
  }

  /**
   * Sets route options for every route of this router and of the routers nested under it. The options of a nested
   * router or of a route take precedence.
   *
   * @example
   * ```ts
   * new Router('/hooks')
   *   .configType<{ webhooks: { strict: boolean } }>()
   *   .config({ cors: false }, (o, { config }) => {
   *     o.csrf = { exempt: !config.webhooks.strict }
   *   })
   * ```
   */
  config(...inputs: RouteOptionsInput<C>[]): this {
    this.#state.builder.options(...inputs)
    return this
  }

  /**
   * Declares dependencies for the routes and groups written after it, keyed by the name the handlers read them under.
   * The values are container keys or `$i` helpers; use the function form to type what `$i.config` reads.
   *
   * @example
   * ```ts
   * new Router('/pets').inject($i => ({ svc: PetService, audit: $i.optional(Audit) }))
   * ```
   */
  inject<const SPEC extends ObjectInjectionSpec>(spec: SPEC): Router<V, C, MergeDeps<GD, InjectedOf<SPEC>>, GP, R, H>
  inject<const SPEC extends ObjectInjectionSpec>(
    build: (i: InjectionHelpers<C>) => SPEC,
  ): Router<V, C, MergeDeps<GD, InjectedOf<SPEC>>, GP, R, H>
  inject(specOrBuild: ObjectInjectionSpec | ((i: InjectionHelpers) => ObjectInjectionSpec)): any {
    const spec = typeof specOrBuild === 'function' ? specOrBuild($i) : specOrBuild

    this.#state.injection = { ...this.#state.injection, ...spec }

    return this
  }

  /**
   * Nests a group under this one. The child inherits this group's configuration and dependencies, and may add or
   * override its own.
   */
  group<CP extends string, CR>(
    path: LiteralGroupPath<CP>,
    configure: (router: Router<V, C, GD, JoinGroupPath<GP, CP>, never, H>) => Router<any, any, any, any, CR>,
  ): Router<V, C, GD, GP, R | CR, H>
  group<CP extends string>(
    path: LiteralGroupPath<CP>,
    configure: (router: Router<V, C, GD, JoinGroupPath<GP, CP>, never, H>) => unknown,
  ): this
  group<CP extends string>(
    path: LiteralGroupPath<CP>,
    configure: (router: Router<V, C, GD, JoinGroupPath<GP, CP>, never, H>) => unknown,
  ): this {
    const child = new Router<V, C, GD, JoinGroupPath<GP, CP>, never, H>(path as never)
    // What is injected here later is for what is written after this group.
    const state = stateOf(child)!
    state.injection = this.#state.injection
    configure(child)
    this.#state.children.push(state)
    this.#state.groups.push(state)
    return this
  }

  /**
   * Nests routers written elsewhere under this one, optionally beneath an extra path segment. They inherit this group's
   * configuration and dependencies.
   */
  mount<MP extends string, const RS extends ReadonlyArray<Router<any, any, any, any, any>>>(
    path: LiteralGroupPath<MP>,
    ...routers: RS
  ): Router<V, C, GD, GP, R | PrefixRoutePaths<RoutesOf<RS[number]>, JoinGroupPath<GP, MP>>, H>
  mount<const RS extends ReadonlyArray<Router<any, any, any, any, any>>>(
    ...routers: RS
  ): Router<V, C, GD, GP, R | PrefixRoutePaths<RoutesOf<RS[number]>, GP>, H>
  mount(...args: Array<string | Router<any, any, any, any, any>>): this {
    const path = typeof args[0] === 'string' ? args[0] : ''
    const routers = (typeof args[0] === 'string' ? args.slice(1) : args) as Array<Router<any, any, any, any, any>>

    for (const router of routers) {
      const state = stateOf(router)!

      this.#adopt(path === '' ? state : { ...state, path: `${path}${state.path}`, at: `${path}${state.at ?? ''}` })
    }

    return this
  }

  /**
   * Declares a GET route. With a handler the route is complete, and the router is returned; without one, a chain is, to
   * configure the route with and close with `.handler(fn)`.
   *
   * @example
   * ```ts
   * pets
   *   .get('/', (ctx, deps) => deps.svc.all())
   *   .get('/:id', { params: $t.Object({ id: $t.Integer() }) }, (ctx, deps) => deps.svc.find(ctx.req.param().id))
   * ```
   */
  get<P extends string>(path: P): Chain<'GET', P, V, C, GD, GP, R, H>
  get<P extends string, O>(
    path: P,
    handler: Handler<Empty, P, V, C, GD, GP, O>,
  ): Closed<'GET', P, Empty, O, V, C, GD, GP, R, H>
  get<P extends string, S extends RouteValidationSchema, O>(
    path: P,
    schema: S,
    handler: Handler<S, P, V, C, GD, GP, O>,
  ): Closed<'GET', P, S, O, V, C, GD, GP, R, H>
  get(path: string, schemaOrHandler?: unknown, handler?: unknown): any {
    return this.#route(['GET'], path, schemaOrHandler, handler)
  }

  post<P extends string>(path: P): Chain<'POST', P, V, C, GD, GP, R, H>
  post<P extends string, O>(
    path: P,
    handler: Handler<Empty, P, V, C, GD, GP, O>,
  ): Closed<'POST', P, Empty, O, V, C, GD, GP, R, H>
  post<P extends string, S extends RouteValidationSchema, O>(
    path: P,
    schema: S,
    handler: Handler<S, P, V, C, GD, GP, O>,
  ): Closed<'POST', P, S, O, V, C, GD, GP, R, H>
  post(path: string, schemaOrHandler?: unknown, handler?: unknown): any {
    return this.#route(['POST'], path, schemaOrHandler, handler)
  }

  put<P extends string>(path: P): Chain<'PUT', P, V, C, GD, GP, R, H>
  put<P extends string, O>(
    path: P,
    handler: Handler<Empty, P, V, C, GD, GP, O>,
  ): Closed<'PUT', P, Empty, O, V, C, GD, GP, R, H>
  put<P extends string, S extends RouteValidationSchema, O>(
    path: P,
    schema: S,
    handler: Handler<S, P, V, C, GD, GP, O>,
  ): Closed<'PUT', P, S, O, V, C, GD, GP, R, H>
  put(path: string, schemaOrHandler?: unknown, handler?: unknown): any {
    return this.#route(['PUT'], path, schemaOrHandler, handler)
  }

  patch<P extends string>(path: P): Chain<'PATCH', P, V, C, GD, GP, R, H>
  patch<P extends string, O>(
    path: P,
    handler: Handler<Empty, P, V, C, GD, GP, O>,
  ): Closed<'PATCH', P, Empty, O, V, C, GD, GP, R, H>
  patch<P extends string, S extends RouteValidationSchema, O>(
    path: P,
    schema: S,
    handler: Handler<S, P, V, C, GD, GP, O>,
  ): Closed<'PATCH', P, S, O, V, C, GD, GP, R, H>
  patch(path: string, schemaOrHandler?: unknown, handler?: unknown): any {
    return this.#route(['PATCH'], path, schemaOrHandler, handler)
  }

  delete<P extends string>(path: P): Chain<'DELETE', P, V, C, GD, GP, R, H>
  delete<P extends string, O>(
    path: P,
    handler: Handler<Empty, P, V, C, GD, GP, O>,
  ): Closed<'DELETE', P, Empty, O, V, C, GD, GP, R, H>
  delete<P extends string, S extends RouteValidationSchema, O>(
    path: P,
    schema: S,
    handler: Handler<S, P, V, C, GD, GP, O>,
  ): Closed<'DELETE', P, S, O, V, C, GD, GP, R, H>
  delete(path: string, schemaOrHandler?: unknown, handler?: unknown): any {
    return this.#route(['DELETE'], path, schemaOrHandler, handler)
  }

  head<P extends string>(path: P): Chain<'HEAD', P, V, C, GD, GP, R, H>
  head<P extends string, O>(
    path: P,
    handler: Handler<Empty, P, V, C, GD, GP, O>,
  ): Closed<'HEAD', P, Empty, O, V, C, GD, GP, R, H>
  head<P extends string, S extends RouteValidationSchema, O>(
    path: P,
    schema: S,
    handler: Handler<S, P, V, C, GD, GP, O>,
  ): Closed<'HEAD', P, S, O, V, C, GD, GP, R, H>
  head(path: string, schemaOrHandler?: unknown, handler?: unknown): any {
    return this.#route(['HEAD'], path, schemaOrHandler, handler)
  }

  options<P extends string>(path: P): Chain<'OPTIONS', P, V, C, GD, GP, R, H>
  options<P extends string, O>(
    path: P,
    handler: Handler<Empty, P, V, C, GD, GP, O>,
  ): Closed<'OPTIONS', P, Empty, O, V, C, GD, GP, R, H>
  options<P extends string, S extends RouteValidationSchema, O>(
    path: P,
    schema: S,
    handler: Handler<S, P, V, C, GD, GP, O>,
  ): Closed<'OPTIONS', P, S, O, V, C, GD, GP, R, H>
  options(path: string, schemaOrHandler?: unknown, handler?: unknown): any {
    return this.#route(['OPTIONS'], path, schemaOrHandler, handler)
  }

  /** Declares a route for the QUERY method: a read with a request body, safe and idempotent as a `GET` is. */
  query<P extends string>(path: P): Chain<'QUERY', P, V, C, GD, GP, R, H>
  query<P extends string, O>(
    path: P,
    handler: Handler<Empty, P, V, C, GD, GP, O>,
  ): Closed<'QUERY', P, Empty, O, V, C, GD, GP, R, H>
  query<P extends string, S extends RouteValidationSchema, O>(
    path: P,
    schema: S,
    handler: Handler<S, P, V, C, GD, GP, O>,
  ): Closed<'QUERY', P, S, O, V, C, GD, GP, R, H>
  query(path: string, schemaOrHandler?: unknown, handler?: unknown): any {
    return this.#route(['QUERY'], path, schemaOrHandler, handler)
  }

  /**
   * GET, POST, PUT, PATCH, DELETE, HEAD and OPTIONS, for a path that answers all of them. QUERY is not among them:
   * declare it with {@link query}.
   */
  all<P extends string>(path: P): Chain<AllMethod, P, V, C, GD, GP, R, H>
  all<P extends string, O>(
    path: P,
    handler: Handler<Empty, P, V, C, GD, GP, O>,
  ): Closed<AllMethod, P, Empty, O, V, C, GD, GP, R, H>
  all<P extends string, S extends RouteValidationSchema, O>(
    path: P,
    schema: S,
    handler: Handler<S, P, V, C, GD, GP, O>,
  ): Closed<AllMethod, P, S, O, V, C, GD, GP, R, H>
  all(path: string, schemaOrHandler?: unknown, handler?: unknown): any {
    return this.#route([...ALL_METHODS], path, schemaOrHandler, handler)
  }

  /** Declares a route for a method that has no method of its own here, or for several at once. */
  route<M extends string, P extends string>(method: M | M[], path: P): Chain<M, P, V, C, GD, GP, R, H>
  route<M extends string, P extends string, O>(
    method: M | M[],
    path: P,
    handler: Handler<Empty, P, V, C, GD, GP, O>,
  ): Closed<M, P, Empty, O, V, C, GD, GP, R, H>
  route<M extends string, P extends string, S extends RouteValidationSchema, O>(
    method: M | M[],
    path: P,
    schema: S,
    handler: Handler<S, P, V, C, GD, GP, O>,
  ): Closed<M, P, S, O, V, C, GD, GP, R, H>
  route(method: string | string[], path: string, schemaOrHandler?: unknown, handler?: unknown): any {
    return this.#route(Array.isArray(method) ? method : [method], path, schemaOrHandler, handler)
  }

  /**
   * Adds an authorization declaration to the group, on top of those already made; with no options, it asks for the
   * application's default policy. `{ allowAnonymous: true }` opens only what declares no protection of its own.
   */
  authorize(options: RouteAuthzOptions = {}): this {
    this.#state.builder.authorize(options)
    return this
  }

  /**
   * Adds guards to every route of the group: container keys of a `Guard`, or functions handed the context and what
   * `inject(...)` declared before them. They run before the request is validated.
   */
  guards(guards: readonly GuardRef<V, C, GD>[]): this {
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

  consumes(consumes: string | string[]): this {
    this.#state.builder.consumes(consumes)
    return this
  }

  produces(produces: string): this {
    this.#state.builder.produces(produces)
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
   * Describes the router to a reader of the application's routes, such as a generated document. A later call replaces
   * the fields it sets, and a nested router starts from its parent's.
   */
  detail(input: RouteDetailInput<RouteGroupDetail, C>): this {
    this.#state.builder.detail(input)
    return this
  }

  protected override [kAddHook](name: RequestHookName, fn: RequestHooks<V, C, H>[RequestHookName]): void {
    this.#state.builder[name](fn as never)
  }

  /**
   * Adds a plugin, or the plugin a container key is bound to, that covers this group's routes and the groups nested
   * under it, and nowhere else. It runs once for each place the router is mounted at.
   *
   * @example
   * ```ts
   * const pets = new Router('/pets').use(authentication(g => g.name('pets')))
   * ```
   */
  use(plugin: HTTPPlugin | NamedToken<HTTPPlugin>): this {
    this.#state.uses.push(plugin)
    return this
  }

  // Siblings only: two children of the same group start from the same path, so the same state twice is the same
  // routes twice. A state shared between *different* parents resolves to different paths and is kept.
  #adopt(state: RouterState): void {
    if (this.#state.children.includes(state)) {
      return
    }

    this.#state.children.push(state)
  }

  // The inline forms are the chain, called on the caller's behalf: one registration path, so a schema declared
  // inline and one declared with `.schema()` cannot compile differently.
  #route(method: string[], path: string, schemaOrHandler: unknown, handler: unknown): unknown {
    const state = {
      builder: new RouteBuilder(),
      method,
      path,
      // What is injected here later is for the routes written after this one.
      injection: this.#state.injection,
      vars: [],
      named: false,
    }

    this.#state.routes.push(state)

    // The overloads carry the real types; inside, every one of them is an unresolved parameter, so the chain is
    // held loosely rather than threaded through a signature no caller ever sees.
    const chain: AnyRouteChain = new RouteChain(this, state)

    if (schemaOrHandler === undefined) {
      return chain
    }

    if (typeof schemaOrHandler === 'function') {
      return chain.handler(schemaOrHandler as AnyRouteHandler)
    }

    return chain.schema(schemaOrHandler as RouteValidationSchema).handler(handler as AnyRouteHandler)
  }
}

/** Any router, whatever its path, routes and dependencies. */
export type AnyRouter = Router<any, any, any, any, any>

/** A route that has declared no schema yet: every slot falls back to what the path gives. */
type Empty = Record<never, never>

type AnyRouteChain = RouteChain<any, any, any, any, any, any, any, any, any>

type AnyRouteHandler = RouteHandler<any, any, any, any, any, any>

/** What a verb answers when it was given no handler: the route, still open for configuration. */
type Chain<M extends string, P extends string, V, C, GD, GP extends string, R, H> = RouteChain<
  Empty,
  P,
  GD,
  V,
  C,
  GD,
  GP,
  M,
  R,
  H
>

/** What a verb answers when a handler closed the route there and then: the group, carrying the route. */
type Closed<
  M extends string,
  P extends string,
  S extends RouteValidationSchema,
  O,
  V,
  C,
  GD,
  GP extends string,
  R,
  H,
> = Router<V, C, GD, GP, R | DeclaredRoute<M, JoinPath<GP, P>, S, O>, H>

/** A handler written inline on a verb, typed against the route's schema and its full path. */
type Handler<S extends RouteValidationSchema, P extends string, V, C, GD, GP extends string, O> = RouteHandler<
  S,
  JoinPath<GP, P>,
  V,
  C,
  GD,
  O
>
