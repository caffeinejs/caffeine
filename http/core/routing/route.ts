import type { CompiledGuard, ParameterPickOptions } from '@caffeinejs/application/framework'
import { Ctor, Provider } from '@caffeinejs/di'
import type { ByteSize } from '@caffeinejs/std/bytes'
import type { Duration } from '@caffeinejs/std/duration'

import type { IContext } from '../../context.js'
import type { ErrorHandler } from '../error/handler.js'
import type { Guard } from '../guards/guard.js'
import type { AuthoredHooks } from '../lifecycle/route_definition.js'
import { AuthzRouteService } from '../security/authz/index.js'
import type { RouteDetail, RouteGroupDetail } from './detail.js'
import type { RouteOptions } from './options.js'
import type { VarsEntry } from './programmatic/vars.js'
import type { BodyMode, RouteAuthz, RouteInvoker, RouteValidationSchema } from './spec.js'

/** Error types mapped to the handler class that renders them, as declared by `@CatchWith`. */
export type CatchByMap = Map<Ctor<Error>, Provider<ErrorHandler<Error>>>

/** A group of routes, compiled and ready to register. */
export interface IRouteGroup<R = unknown> {
  path: string
  prefix?: string
  /** The controller's class name, or the name the group was given. */
  name: string
  /** The class that declared the group, when one did. */
  target?: Function
  routes: IRoute<R>[]
  /** A hook covering every route of the group, for a source that prepares each request. */
  onRequest?: RouteGroupHook<R, unknown>
  /** The hooks of the group and of the groups it is nested in, outermost first. */
  hooks?: AuthoredHooks
  /** A controller's hook methods, which run on the instance that serves the request. */
  methodHooks?: AuthoredHooks
  /**
   * The group's own error handling, such as a controller's `@Catch` methods. Returns {@link kErrorUnhandled} to pass
   * the error on.
   */
  handleError?: RouteGroupErrorHandler<R>
  catchBy?: CatchByMap
  detail?: RouteGroupDetail

  /** The listener that serves the group; `undefined` on the application's own server. */
  boundTo?: string

  /** The routers and the controller the group belongs to, each with its full path, outermost first. Never empty. */
  readonly scopes: readonly RouteGroupScope[]
}

/** A router or a controller a group's routes belong to, and where it starts. */
export interface RouteGroupScope {
  /** What identifies the scope: the router's state, or the controller class. */
  readonly key: object
  /**
   * The scope's full path in this group. A router nested under two parents is one key with two paths.
   */
  readonly path: string
}

/** A group's own error handling. Returns {@link kErrorUnhandled}, not `undefined`, when it declines the error. */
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
  /** Builds the function that handles the route's requests. */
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
  /** What describes this route to a reader of the application's routes. */
  detail?: RouteDetail
  catchBy?: CatchByMap
  /** What its routers and the route itself add to `ctx.vars`, in the order they run. */
  vars?: readonly VarsEntry[]
  guards?: readonly CompiledGuard<Guard>[]
  authorization: RouteAuthorization
  /** The route's own hooks. */
  hooks?: AuthoredHooks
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

/** A route as its server registered it: what `ctx.route`, a `RouteRegistry` entry and an `onRoute` hook give. */
export interface Route<R = unknown> {
  /** The methods the route answers. A `RouteRegistry` entry also lists the HEAD the server adds for a GET. */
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
   * for it on this server.
   */
  readonly options: Readonly<Partial<RouteOptions>>
}

export interface RouteAuthorization {
  hasProtection: boolean
  /** Everything declared for the route, its groups included. Absent when no level declared anything. */
  options?: RouteAuthz
  authorizer?: AuthzRouteService

  /** The scheme names the route and its groups declared, or the application's default when they declared none. */
  schemes: readonly string[]
}

/** The parameter compilers handed to a route source, to build its dispatch with. */
export interface IRouteCompilers<REQ = unknown, RES = unknown> {
  /** Returns a route handler that calls `fn` with the picked arguments. */
  handler(parameters: ParameterPickOptions<REQ>[], fn: RouteInvoker): (req: REQ, res: RES) => unknown

  /** Returns a function that picks the arguments alone, for a source that calls its target itself. */
  args(parameters: ParameterPickOptions<REQ>[]): (req: REQ, res: RES) => unknown[] | Promise<unknown[]>
}

/**
 * Builds the function that handles a route's requests. Called once for each route, while routes are being registered.
 */
export type RouteDispatch<REQ = unknown, RES = unknown> = (
  compilers: IRouteCompilers<REQ, RES>,
) => (req: REQ, res: RES) => unknown

/** A request hook covering every route of one group, supplied by the source that built it. */
export type RouteGroupHook<REQ = unknown, RES = unknown> = (req: REQ, res: RES, done: (err?: Error) => void) => void
