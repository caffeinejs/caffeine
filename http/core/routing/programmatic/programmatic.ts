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
 * A group of routes, written as code rather than declared on a class.
 *
 * A router is inert: it records what its routes are and how they are configured, and does nothing until an
 * application mounts it. Once mounted, its routes go through the same compilation a `@Controller`'s do, so they
 * get the same authentication, authorization, guards, error handling and validation.
 *
 * ```ts
 * const pets = new Router('/pets')
 *   .inject({ svc: PetService })
 *
 * pets
 *   .get('/:id')
 *   .schema({ params: $t.Object({ id: $t.Integer() }) })
 *   .handler((ctx, deps) => deps.svc.find(ctx.req.param().id))
 *
 * app.mount(pets)
 * ```
 *
 * Declared as a chain — `router.get('/a').handler(f).get('/b').handler(g)` — the router's type accumulates a
 * descriptor per route, which is what a generated client reads. See {@link RoutesOf}.
 *
 * Its `on…` methods cover every route of this router and the routers nested under it, after the hooks of the routers it
 * is nested in and before each route's own. A hook runs at its point, answers with `ctx.body(...)`, and fails by
 * throwing.
 *
 * ```ts
 * new Router('/pets').onRequest(ctx => { ctx.header('x-served-by', 'pets') })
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
  /** Phantom — names the routes this router declares, for `RoutesOf`. Never assigned, never read. */
  declare readonly __routes?: R

  /** Phantom — names what `ctx.vars` carries under this router, for `VarsOf`. Never assigned, never read. */
  declare readonly __vars?: V

  /** Phantom — names what `ctx.vars` carries where the `.vars(...)` functions may not have run, for `HookVarsOf`. */
  declare readonly __hookVars?: H

  /** Phantom — names what `ctx.config` is typed as under this router. Never assigned, never read. */
  declare readonly __config?: C

  /** Phantom — names what this router's `inject()` declared, for `DepsOf`. Never assigned, never read. */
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

  /**
   * The group's identity: the OpenAPI tag and the prefix of its operation names, and what diagnostics call it.
   * Defaults to the group's path in Pascal case.
   */
  name(name: string): this {
    this.#state.name = name
    return this
  }

  /**
   * Adds to `ctx.vars` for every route of the group and of the groups nested under it.
   *
   * Given a function, `ctx.vars` gains what it returns, typed from it:
   *
   * ```ts
   * new Router('/pets')
   *   .vars({ tenants: Tenants }, async (ctx, { tenants }) => {
   *     const tenant = await tenants.find(ctx.req.header('x-tenant'))
   *     return tenant === undefined ? ctx.notFound() : { tenant }
   *   })
   *   .get('/', ctx => ctx.vars.tenant.name)
   * ```
   *
   * It runs once per request, after the body is read and before the guards and validation, so `ctx.req` holds what the
   * client sent, unchecked. An outer router's functions run before a nested one's, in the order written, and each reads
   * what those before it added. A function ends the request by throwing, or by returning the context: `ctx.notFound()`
   * answers with a problem, `ctx.status(404)` with that status and no body, and no guard or handler runs.
   *
   * With services, only this function is handed them. Without, it is handed what `inject(...)` declared before it.
   *
   * A hook at `onRequest`, `onSend`, `onResponse`, `onError`, `onRequestAborted` or `onRequestEnd` may run for a request
   * the function did not run for, so it reads the values as possibly `undefined`.
   *
   * With a type and no function, only declares entries that something else writes:
   *
   * ```ts
   * new Router('/pets').vars<{ tenant: Tenant }>()
   * ```
   *
   * Every hook reads such an entry with the type given, so write `tenant?: Tenant` when what sets it does not cover every
   * route. `ContextVariableMap` declares the entries of every route.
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
   * Declares what `ctx.config` is typed as for every route of the group and of the groups nested under it, and
   * what an `.inject()` callback's `$i.config` selector reads from.
   *
   * ```ts
   * const pets = new Router('/pets').configType<AppConfig>()
   *
   * pets.get('/').handler(ctx => ctx.config.catalog.pageSize)
   * ```
   *
   * Only the type: the values come from the application's own configuration either way. A function handed to
   * {@link config} reads the same type.
   */
  configType<C2>(): Router<V, C2, GD, GP, R, H> {
    return this as unknown as Router<V, C2, GD, GP, R, H>
  }

  /**
   * Sets route options for every route of this router and of the routers nested under it. A nested router's key, or a
   * route's own `config(...)` key, replaces what is set here, except a Map, which merges by key; within this
   * router, objects merge key by key, in the order written. A function runs while routes compile, handed the setup
   * context and its start-up configuration.
   *
   * Named apart from {@link options}, which registers an OPTIONS route.
   *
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
   * Values are container keys or any `$i` helper. A name injected again is the new dependency from there on. A route or
   * a group opened before keeps what it was opened with; a mounted router gets every dependency, wherever its `mount`
   * is written.
   *
   * A function is handed `$i`, so a group reaching for `optional`, `allOf`, `provide` or `config` does not have to
   * import it. Both forms produce the same dependencies and type the handler the same way, but only the function
   * form types `$i.config`: the `$i` imported for the object form cannot know which application it is in, so a
   * selector there reads `unknown` unless the call names the type itself.
   *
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
   * Nests independently declared routers under this one, optionally beneath an extra path segment.
   *
   * Composition, as opposed to {@link group}: a mounted router was written elsewhere and keeps its own routes
   * and configuration, inheriting this group's on top.
   *
   * Mounting the same router twice adds it once — which is what makes routes declared as separate statements
   * mountable, since every value `.handler()` returns names the one router it was opened from. A router nested in
   * itself, directly or through the routers under it, is refused at start-up.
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
   * Declares a route, either opening a chain to configure it or closing it there and then.
   *
   * Given a handler the route is complete, and what comes back is the group rather than the chain — so the next
   * route is written straight off it. A schema before the handler types the context the handler receives; without
   * one the path still types `ctx.req.param()`.
   *
   * ```ts
   * pets
   *   .get('/', (ctx, deps) => deps.svc.all())
   *   .get('/:id', { params: $t.Object({ id: $t.Integer() }) }, (ctx, deps) => deps.svc.find(ctx.req.param().id))
   * ```
   *
   * The chain is what a route needing a name, guards, authorization or a detail is written with: the inline
   * form closes the route immediately, so there is nothing left to hang those on.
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

  /**
   * OpenAPI 3.2's QUERY method: a GET-shaped read with a request body — safe and idempotent like a `GET`, for
   * search criteria too structured to fit in a query string.
   *
   * The default matcher carries QUERY in its method set, so nothing has to be opted into. Documenting it does need
   * `.version('3.2.0')` on `@caffeinejs/openapi`: a 3.1 path item has no field for a method outside the fixed set.
   */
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

  /** The escape hatch for a method the verb helpers do not name, or for one route answering a chosen few. */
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
   * Adds an authorization declaration to the group. Calling it again adds another, and a router mounted inside
   * this one adds to it: every `roles` list declared along the way has to be satisfied, and every policy named.
   *
   * With no options, asks for the application's default policy.
   *
   * `{ allowAnonymous: true }` opens the routes that declare nothing themselves; one that calls `.authorize(...)`
   * on its own chain stays protected.
   *
   * `schemes` do not add up across levels: a route, or a router mounted inside this one, that names schemes of its
   * own replaces these, and one that names none uses them.
   */
  authorize(options: RouteAuthzOptions = {}): this {
    this.#state.builder.authorize(options)
    return this
  }

  /**
   * Adds guards to every route of the group: container keys of a `Guard`, or functions handed the context and what
   * `inject(...)` declared before them. They run after the `.vars(...)` functions, before the request is validated.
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
   * Describes the router to a reader of the application's routes, such as a generated document: the name its routes are
   * listed under, a description. A later call replaces the fields it sets and keeps the others, and a nested router
   * starts from its parent's. Settings a plugin acts on go through {@link config} instead.
   *
   * A function runs once at start-up, handed what this router's earlier calls set and the start-up configuration. It
   * clears a field by assigning `undefined`, which a plain object does not.
   *
   * ```ts
   * new Router('/orders')
   *   .configType<{ store: { name: string } }>()
   *   .detail({ name: 'Orders' })
   *   .detail((detail, { config }) => {
   *     detail.description = `Orders of ${config.store.name}`
   *   })
   * ```
   */
  detail(input: RouteDetailInput<RouteGroupDetail, C>): this {
    this.#state.builder.detail(input)
    return this
  }

  protected override [kAddHook](name: RequestHookName, fn: RequestHooks<V, C, H>[RequestHookName]): void {
    this.#state.builder[name](fn as never)
  }

  /**
   * Adds a plugin, or the plugin a container key is bound to, in front of this group's routes and the groups nested
   * under it, and nowhere else, in the order written with every other `use`. It runs on each server the router is
   * mounted on, once per place, with `context.server` scoped to this router there: what it mounts nests under the
   * router, and the hooks it adds run in front of the router's routes.
   *
   * Those hooks run before the hooks the router's own `on…` methods add at the same point, whatever order the calls are
   * written in, and at `onBeforeValidation` the `.vars(...)` functions and the guards run between the two. A router is
   * written without knowing which application it will be mounted into, so the configuration there is typed `unknown`.
   *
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
