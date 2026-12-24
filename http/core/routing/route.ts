import type { CompiledGuard, ParameterPickOptions } from '@caffeinejs/application/framework'
import { Ctor, Provider } from '@caffeinejs/di'
import type { ByteSize } from '@caffeinejs/std/bytes'
import type { Duration } from '@caffeinejs/std/duration'

import type { IContext } from '../../context.js'
import type { ErrorHandler } from '../error/handler.js'
import type { Guard } from '../guards/guard.js'
import type { SendPayload } from '../lifecycle/lifecycle.js'
import { AuthzRouteService } from '../security/authz/index.js'
import type { RouteDetail, RouteGroupDetail } from './detail.js'
import type { RouteOptions } from './options.js'
import type { VarsEntry } from './programmatic/vars.js'
import type { BodyMode, RouteAuthz, RouteInvoker, RouteValidationSchema } from './spec.js'

/** Error types mapped to the handler class that renders them, as declared by `@CatchWith`. */
export type CatchByMap = Map<Ctor<Error>, Provider<ErrorHandler<Error>>>

/**
 * A group of routes, compiled and ready to register.
 *
 * Nothing here says where the routes came from. A controller class, a programmatic registration and — later — a
 * functional route definition all produce this same shape, and the engine cannot tell them apart.
 */
export interface IRouteGroup<R = unknown> {
  path: string
  prefix?: string
  /** The controller's class name, or the name the group was given. Used for diagnostics and documentation. */
  name: string
  /**
   * The class that declared the group, when one did. Guards read it to reach `Symbol.metadata`, and the OpenAPI
   * generator names operations after it. A group with no class leaves it undefined.
   */
  target?: Function
  routes: IRoute<R>[]
  /**
   * A hook covering every route of the group, registered by the engine exactly as given.
   *
   * Set by a source that needs per-request preparation — resolving the instance a `@Catch` method will be
   * invoked on, for one — and left undefined by every source that does not.
   */
  onRequest?: RouteGroupHook<R, unknown>
  /**
   * The group's own error handling, if it has any: a `@Catch` method on the controller, or whatever the
   * equivalent is for the source that built the group. Runs after the `@CatchWith` handlers of the route and
   * of the group, and returns {@link kErrorUnhandled} to pass the error on to the application-wide handler.
   */
  handleError?: RouteGroupErrorHandler<R>
  catchBy?: CatchByMap
  detail?: RouteGroupDetail

  /**
   * The listener that serves the group: the one it is mounted on, or the one its controller's `@BindTo(...)` names;
   * `undefined` on the application's own server. Metadata: which server serves the group was decided before it
   * compiled.
   */
  boundTo?: string

  /**
   * What registered plugins inside this group's context, each with the path it starts at, outermost first.
   *
   * A programmatic group lists its own router and every router it is nested under, so a plugin a parent registered
   * with `router.use(...)` reaches the groups below it the way `router.config(...)` does. A
   * controller group lists the class. Never empty.
   */
  readonly scopes: readonly RouteGroupScope[]
}

/** One scope a group's routes are installed under: what registered plugins for them, and where it starts. */
export interface RouteGroupScope {
  /** The router (its state) or the controller class whose plugins install in front of the routes. */
  readonly key: object
  /**
   * The scope's full path in this group. A router nested under two parents is one key with two paths.
   */
  readonly path: string
}

/**
 * A group's own error handling. Returns {@link kErrorUnhandled} — not `undefined`, which is a legitimate
 * result meaning "responded, with no body" — when it declines the error.
 */
export type RouteGroupErrorHandler<R = unknown> = (req: R, ctx: IContext, err: Error) => unknown | Promise<unknown>

/** Returned by a {@link RouteGroupErrorHandler} that does not handle the error. */
export const kErrorUnhandled: unique symbol = Symbol('caffeine.http.errorUnhandled')

export interface IRoute<R = unknown> {
  path: string
  method: string[]
  accept: string[]
  contentType: string
  parameters: ParameterPickOptions<R>[]
  /** Identity within the group: a controller's method key, or the name the route was given. */
  name: string | symbol
  /** Builds the function this route dispatches to. Called once, while the route is being registered. */
  dispatch: RouteDispatch<R, unknown>
  schema?: RouteValidationSchema
  bodyLimit?: ByteSize
  timeout?: Duration
  header: Map<string, string | string[]>
  hasHeader?: boolean
  statusCode?: number
  /** How the raw body reaches the handler. Set by `@Body(...)` or `.body(...)`. */
  bodyAs?: BodyMode
  /**
   * What the route and its groups set with `config(...)`, frozen shallowly: nested values are the inputs' own.
   */
  readonly options: Readonly<Partial<RouteOptions>>
  /**
   * What describes this route.
   *
   * Resolved while the route compiles onto an object of its own, so a plugin enriching it from an `onRoute` hook never
   * writes back into what was authored. A GET route's automatic HEAD twin carries the *same* object, so an
   * enrichment is written once and both spellings observe it.
   */
  detail?: RouteDetail
  catchBy?: CatchByMap
  /** What its routers and the route itself add to `ctx.vars`, in the order they run: ahead of its guards. */
  vars?: readonly VarsEntry[]
  guards?: readonly CompiledGuard<Guard>[]
  authorization: RouteAuthorization
  /**
   * The route's hooks: its groups', outermost first, then a controller's hook methods, then its own. `undefined` when
   * none declared one.
   */
  hooks?: CompiledHooks<R>
}

/**
 * A route group as its server registered it. Every route of one group on one server holds the same object, so routes
 * are grouped by comparing it.
 */
export interface RouteGroup {
  /** The controller's class name, or the name the group was given. */
  readonly name: string
  readonly path: string
  /** The class that declared the group, when one did. */
  readonly target?: Function
  readonly detail?: RouteGroupDetail
  /** The listener that serves the group; `undefined` on the application's own server. */
  readonly boundTo?: string
}

/**
 * A route as its server registered it: what `ctx.route` gives a request, what a `RouteRegistry` entry is, and what an
 * `onRoute` hook reads. A registry entry is another object than `ctx.route`: it holds the same `group` and `options`,
 * and its `methods` differ.
 */
export interface Route<R = unknown> {
  /**
   * As declared, upper-case and without duplicates, unless an `onRoute` hook wrote them; a `RouteRegistry` entry also
   * lists the HEAD the server adds for a GET, unless another route has it.
   */
  readonly methods: readonly string[]
  /** The first path the route serves: the group's prefix included, the server's base path not. */
  readonly url: string
  /** Identity within the group: a controller's method key, or the name the route was given. */
  readonly name: string | symbol
  readonly group: RouteGroup
  readonly accept: readonly string[]
  readonly contentType: string
  readonly parameters: readonly ParameterPickOptions<R>[]
  readonly schema?: RouteValidationSchema
  readonly bodyLimit?: ByteSize
  readonly timeout?: Duration
  readonly header: ReadonlyMap<string, string | string[]>
  readonly statusCode?: number
  /** How the raw body reaches the handler. Set by `@Body(...)` or `.body(...)`. */
  readonly bodyAs?: BodyMode
  /** What describes this route. An `onRoute` hook may enrich it for readers that come later. */
  readonly detail?: RouteDetail
  readonly guards?: readonly CompiledGuard<Guard>[]
  readonly authorization: Readonly<RouteAuthorization>
  /**
   * What the route and its groups declared with `config(...)` or `@RouteOptions(...)`, and what `onRoute` hooks wrote
   * for it on this server. The same object on `ctx.route` and on the route's registry entry.
   */
  readonly options: Readonly<Partial<RouteOptions>>
}

/**
 * Hooks as a route carries them: handed the request the route is compiled against and the context, as
 * {@link RouteGroupErrorHandler} is, so a source that keeps per-request state on the request reaches it.
 */
export interface CompiledHooks<R = unknown> {
  readonly onRequest: readonly ((req: R, ctx: IContext) => void | PromiseLike<void>)[]
  readonly onBeforeValidation: readonly ((req: R, ctx: IContext, body: unknown) => unknown)[]
  readonly onBeforeHandler: readonly ((req: R, ctx: IContext) => void | PromiseLike<void>)[]
  readonly onAfterHandler: readonly ((req: R, ctx: IContext, value: unknown) => unknown)[]
  readonly onSend: readonly ((
    req: R,
    ctx: IContext,
    payload: SendPayload,
  ) => SendPayload | void | PromiseLike<SendPayload | void>)[]
  readonly onResponse: readonly ((req: R, ctx: IContext) => void | PromiseLike<void>)[]
  readonly onError: readonly ((req: R, ctx: IContext, err: Error) => void | PromiseLike<void>)[]
  readonly onRequestAborted: readonly ((req: R, ctx: IContext) => void | PromiseLike<void>)[]
  readonly onRequestEnd: readonly ((req: R, ctx: IContext) => void | PromiseLike<void>)[]
}

export interface RouteAuthorization {
  hasProtection: boolean
  /** Everything declared for the route, its groups included. Absent when no level declared anything. */
  options?: RouteAuthz
  authorizer?: AuthzRouteService

  /**
   * The scheme names that actually authenticate this route: the ones it named, or the application's default
   * authenticate scheme when it named none. Empty when no scheme is registered.
   *
   * Resolved while the route is compiled, so a reader — the OpenAPI generator, most of all — describes what
   * the route really requires without having to find the authentication feature and ask it what the default
   * is. It says nothing about whether the route is gated: {@link hasProtection} and
   * {@link RouteAuthz.allowAnonymous} answer that, and a route may name schemes without being gated.
   */
  schemes: readonly string[]
}

/**
 * The parameter compilers the engine owns, handed to a route source so it can build its own dispatch without
 * knowing how arguments are picked out of a request.
 */
export interface IRouteCompilers<REQ = unknown, RES = unknown> {
  /** Compiles the pickers around `fn`, returning the function the engine installs as the route handler. */
  handler(parameters: ParameterPickOptions<REQ>[], fn: RouteInvoker): (req: REQ, res: RES) => unknown

  /** Compiles the pickers alone, for a source that resolves its target per request and invokes it itself. */
  args(parameters: ParameterPickOptions<REQ>[]): (req: REQ, res: RES) => unknown[] | Promise<unknown[]>
}

/**
 * Builds a route's dispatch function.
 *
 * Called once, while routes are being registered, and never again. A source with several invocation shapes —
 * a singleton instance, one resolved per request, a plain function — chooses between them here, so the request
 * path never branches on which source declared the route.
 */
export type RouteDispatch<REQ = unknown, RES = unknown> = (
  compilers: IRouteCompilers<REQ, RES>,
) => (req: REQ, res: RES) => unknown

/**
 * A request hook covering every route of one group, supplied by the source that built it.
 *
 * Registered by the engine exactly as given, so it costs what the equivalent hand-written hook costs.
 */
export type RouteGroupHook<REQ = unknown, RES = unknown> = (req: REQ, res: RES, done: (err?: Error) => void) => void
