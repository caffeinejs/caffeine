import type { ConfigSnapshot } from '@caffeinejs/application/config'
import { token } from '@caffeinejs/di'
import { errMessage } from '@caffeinejs/std/err'

import type { CookieSerializeOptions } from './core/cookie/options.js'
import { ErrCaffeineWebApplication } from './core/error/common.js'
import type { RouteOptions } from './core/routing/options.js'
import type { Route } from './core/routing/route.js'
import type { AuthenticationState } from './core/security/auth/authentication_state.js'
import { type Principal } from './core/security/identity.js'
import type { ContextPlatform } from './core/server/platform.js'
import type { CompiledSerializer } from './core/validation/validation.js'
import type { IRequest } from './request.js'

/** The server capabilities available to this request. */
export interface ServerContext {
  /** The peer as reported by the adapter, or `undefined` if unknown. An in-process request uses loopback. */
  readonly remoteAddress: string | undefined

  /**
   * Registers background work that a graceful shutdown waits for, without delaying the response; absent where nothing
   * can hold it. The request scope ends with the response, so give the work application-owned services.
   *
   * @throws ErrWaitUntilClosed once the response is handed off, or the request was given up, as when it timed out.
   */
  readonly waitUntil?: (work: Promise<unknown>) => void
}

export class ErrWaitUntilClosed extends ErrCaffeineWebApplication {
  constructor() {
    super(
      errMessage('Cannot register background work: the request is no longer accepting work')
        .solutions('Call ctx.server.waitUntil before the request expires or the response is handed off')
        .reference('@caffeinejs/http', ErrWaitUntilClosed)
        .build(),
      'ERR_WAIT_UNTIL_CLOSED',
    )
    this.name = 'ErrWaitUntilClosed'
  }
}

/**
 * The entries every request's `ctx.vars` may hold: augment it with a field for each of yours. Make it optional when
 * what writes it does not cover every route, or declare it on those routes alone with `Router.vars`.
 *
 * @example
 * ```ts
 * import '@caffeinejs/http'
 *
 * declare module '@caffeinejs/http' {
 *   interface ContextVariableMap {
 *     requestTag?: string
 *   }
 * }
 * ```
 */
export interface ContextVariableMap {}

/**
 * The variables a request carries between its hooks, guards and handler: an entry is read as a property or with `get`,
 * and written with `set`. No entry can be named `get` or `set`.
 */
export type ContextVars<V = Record<never, never>> = Readonly<ContextVariableMap & V> &
  VarsMethods<ContextVariableMap & V>

// A class, never constructed, because a spread drops the methods of a class and keeps those of an interface: a copy of
// `ctx.vars` holds the entries alone.
declare class VarsMethods<E> {
  get<K extends keyof E>(key: K): E[K]
  set<K extends keyof E>(key: K, value: E[K]): void
}

/** How {@link IContext.header} writes a response header. */
export interface HeaderOptions {
  /** Adds the value to the header instead of replacing what it holds, so the header goes out once per value. */
  append?: boolean
}

/** Computes a trailer's value from the body as it goes out: its text or bytes, or `null` for a streamed body or none. */
export type TrailerValue = (payload: string | Uint8Array | null) => string | Promise<string>

/**
 * What a hook, a guard, an error handler and a route handler see of the request they serve.
 */
export interface IContext<
  V = Record<never, never>,
  C = Record<never, never>,
  TParams = Record<string, string>,
  TQuery = Record<string, string>,
  THeaders = Record<string, string>,
  TBody = unknown,
> {
  get req(): IRequest<TParams, TQuery, THeaders, TBody>

  /** The peer and server capabilities for this exchange. */
  get server(): ServerContext

  /**
   * The runtime's own objects behind this request: the escape hatch for what the context does not cover. Narrow on
   * `name` to reach them: `'node'` holds Node's request and response, `'fetch'` what the runtime handed `fetch`.
   */
  get platform(): ContextPlatform

  /**
   * The variables this request carries between the hooks, guards and handler serving it. One object for the life
   * of the request.
   */
  get vars(): ContextVars<V>

  /**
   * The application configuration, as a snapshot taken the first time it is read: a later reload is not observed. Its
   * type is declared where the routes are, with `.configType<C>()`.
   */
  get config(): ConfigSnapshot<C>

  get statusCode(): number

  /**
   * Aborts when the client leaves, when the handler times out, or when the answer could not leave whole. An answer sent
   * in full never aborts it.
   */
  get signal(): AbortSignal

  /**
   * Whether the request was given up, as when its handler timed out: what the handler settles with later is not sent. A
   * client that left does not set it, but aborts {@link signal}.
   */
  get expired(): boolean

  /**
   * The route's compiled response serializer for `status` and the answer's media type `type`, `'application/json'` by
   * default; `undefined` when its schema declares none.
   *
   * @throws ErrInvalidPayloadType when the status's response `content` declares a schema and lists neither `type` nor
   * `'*\/*'`
   */
  serializerFor(status: number, type?: string): CompiledSerializer | undefined

  /**
   * The request's principal, `null` where no `authentication()` plugin ran. Pass another identity to a call explicitly
   * rather than reassign it.
   */
  user: Principal

  /** What each authentication scheme decided for this request, written by authentication: `user` is the outcome. */
  auth?: AuthenticationState

  /**
   * Whether this request has been answered through this context, which a hook checks before it answers. An answer
   * written on `ctx.platform` does not set it.
   */
  get sent(): boolean

  /** The route the request matched, as `onRoute` hooks saw it, or `undefined` when no route matched. */
  get route(): Route | undefined

  /**
   * The options of the matched route: what it and its groups set with `config(...)` or `@RouteOptions(...)`, and what
   * plugins wrote for it in `onRoute`. Empty when no route matched.
   */
  get options(): Readonly<Partial<RouteOptions>>

  status(code: number): this

  /**
   * Writes a response header, replacing what it holds unless `opts.append` is set. `Set-Cookie` is always added to:
   * one cookie never replaces another.
   */
  header(key: string, value: string, opts?: HeaderOptions): this
  headers(headers: Record<string, string>): this
  hasHeader(key: string): boolean
  /**
   * Reads back a response header written so far, several values joined with `, `. Not for `Set-Cookie`, whose values
   * cannot be joined.
   */
  getHeader(key: string): string | undefined
  /**
   * A copy of the response headers written so far, by lower-case name. A header holding several values comes back as a
   * list.
   */
  getHeaders(): Record<string, string | string[]>
  /**
   * Removes a response header. Once the response is sent, outside an `onBeforeSerialization` or an `onSend` hook, it
   * changes nothing.
   */
  removeHeader(key: string): this
  /**
   * Sends a trailer field after the body, holding what `value` returns once the body is written. Only `node()` sends
   * trailers: elsewhere the call is accepted and nothing is sent.
   *
   * @throws ErrConfiguration for a name that cannot be a trailer, such as `content-type` or `set-cookie`, or a `value`
   *   that is not a function.
   */
  trailer(name: string, value: TrailerValue): this
  /** Whether a trailer of `name`, in any case, is set to be sent with {@link IContext.trailer}. */
  hasTrailer(name: string): boolean
  /**
   * Removes the trailer of `name`, in any case: it is neither announced nor computed. Once the answer's head is sent it
   * changes nothing.
   */
  removeTrailer(name: string): this

  /**
   * Sets a cookie on the response, `opts` laid over the server's `parseOptions`.
   *
   * @throws ErrInvalidCookie when a browser would drop or misread the cookie.
   * @throws ErrCookieConfiguration when it is to be signed and there is no secret to sign with.
   * @throws ErrCookieTooLate when it can no longer go out, as once the response's headers are sent or the handler has
   *   timed out.
   * @throws ErrCookiesDisabled when the server has cookies off.
   */
  cookie(name: string, value: string, opts?: CookieSerializeOptions): this

  /**
   * Tells the browser to drop a cookie. `opts` must name the domain, the path and `partitioned` it was set with: a
   * browser drops only the cookie they match.
   *
   * @throws ErrInvalidCookie when a browser would ignore the deletion.
   * @throws ErrCookieTooLate when the response's headers are already sent, or the handler has timed out.
   * @throws ErrCookiesDisabled when the server has cookies off.
   */
  deleteCookie(name: string, opts?: CookieSerializeOptions): this

  /**
   * Sends `body` as the answer, shaped as a value the handler returns is. Return a promise or a `Responder` from the
   * handler instead.
   *
   * @throws ErrConfiguration for a promise or a `Responder`.
   */
  body(body?: unknown): this

  notFound(body?: unknown): this

  badRequest(body?: unknown): this

  unprocessableContent(body?: unknown): this

  internalServerError(body: unknown): this

  /**
   * Sends the browser to `url`, with `status` or a `302`. A leading `~/` is resolved against the application's base
   * path, which a URL such as `/done` leaves out.
   */
  redirect(url: string, status?: number): this
}

/**
 * The request the current code serves, to inject: `undefined` in a request scope that serves no HTTP request. A class
 * that is not request-scoped injects it with `$i.provide(IContext)` and calls `get()` while the request runs.
 */
export const IContext = token<IContext>(Symbol.for('@caffeinejs/http:context'))
