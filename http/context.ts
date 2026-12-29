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
   * Registers work for graceful shutdown without delaying the response. The Node and Bun server adapters and
   * in-process `app.request()` calls provide it for requests admitted before shutdown. An adapter-free
   * `app.fetch()` provides it when `fetchWaitUntil` supplies a host binding for the invocation.
   *
   * The request scope ends with the response. Use application-owned services for work that may outlive it.
   * A forced shutdown stops waiting for the work. Caffeine logs task rejections with the request ID.
   *
   * The request stays in its async context until its answer has gone and every task it registered here has settled:
   * until then, any work the request started finds it through the server's `contextKey`; after that, none does.
   *
   * If the host binding throws, the caller receives that error. If the binding returns a promise that
   * rejects, Caffeine logs the host error with the request ID. Either failure releases this registration
   * from graceful shutdown while Caffeine continues to observe the task. If the binding's promise fulfills
   * first, graceful shutdown still waits for the task.
   *
   * @throws ErrWaitUntilClosed when called after response handoff, the request's timeout, an answer taken back because
   * an `onSend` hook failed, its cookies could not be signed, its stream failed before its first chunk or, for one given
   * through the context, an `onBeforeSerialization` hook failed, or a forced shutdown.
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
 * The entries every request's `ctx.vars` may hold, whatever route it matched.
 *
 * Empty here. An application or an extension that writes an entry for any route augments it with its own field:
 *
 * ```ts
 * import '@caffeinejs/http'
 *
 * declare module '@caffeinejs/http' {
 *   interface ContextVariableMap {
 *     requestTag?: string
 *   }
 * }
 * ```
 *
 * The import keeps the file a module, so the block adds to the package's types instead of replacing them. Every
 * extension shares these names, so an extension picks one specific to it. An entry only some routes carry is declared
 * where they are, with `Router.vars`, which also types one a function computes.
 *
 * An entry holds `undefined` until something writes it, whatever its declared type: declare it optional when what
 * writes it may not cover every route that reads it.
 */
export interface ContextVariableMap {}

/**
 * The variables a request carries between the hooks, guards and handler that serve it: what
 * {@link ContextVariableMap} declares for every route, and what `V` adds.
 *
 * An entry is read as a property or with `get`, and written with `set`:
 *
 * ```ts
 * ctx.vars.set('tenant', tenant)
 * ctx.vars.tenant
 * ```
 *
 * `get` and `set` are reserved: no entry can take either name. Nothing else is inherited: test for a key with
 * `Object.hasOwn`, not `hasOwnProperty`.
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
  /**
   * Adds the value to the header instead of replacing what it holds, so the header goes out once per value. For a
   * header several parties contribute to: each authentication scheme a route names adds its own `WWW-Authenticate`
   * challenge.
   */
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
   * The application configuration, as a snapshot: one object for the life of this context, taken the first time
   * it is read. A reload that lands mid-request is not observed once the snapshot has been taken.
   *
   * `C` is declared where the routes are, with `.configType<C>()`. This is a getter, not a function: a package
   * that needs its own settings cannot look them up from here: it binds them and resolves them.
   */
  get config(): ConfigSnapshot<C>

  get statusCode(): number

  /**
   * Aborts when the client leaves before the answer is out, or the answer could not leave whole, and on a timed route
   * when its handler timeout fires. Its `reason` is the stream's own error when a streamed answer that failed part-way is
   * what aborts it. An answer sent in full never aborts it, so work a handler started may outlive the
   * answer under it.
   */
  get signal(): AbortSignal

  /**
   * Whether the request's first pass is over: the route's handler timeout fired, a forced close cut the request, or its
   * answer was taken back because an `onSend` hook failed, its cookies could not be signed, its stream failed before
   * its first chunk or, for one given through the context, an `onBeforeSerialization` hook failed, or the
   * function a `wrap` or an `onRequest` hook returned to run the request in failed while the request ran. Another answer is on its way, and what the handler settles with later is not sent. Unlike
   * {@link signal}, a client that left does not set it.
   *
   * From when a timeout is being answered, the hooks and the error handlers are handed another object as their context, and a
   * write to the one the handler holds is refused, as it is after the answer. So is one through an injected
   * {@link IContext}: write through the context you are handed. The two share the rest, such as `vars` and `req`: keep what
   * is yours of a request on `vars`, not in a map keyed by its context.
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
   * The request's principal. The authentication hook is the expected writer; a handler that needs a
   * different identity for a downstream call should pass it explicitly rather than reassign this.
   */
  user: Principal

  /**
   * What each authentication scheme decided for this request, created on first use.
   *
   * The authentication package is the writer. `user` is the outcome and is replaced as a route refines it;
   * this is the record of how each scheme reached it, and is what stops a scheme running twice in one
   * request.
   */
  auth?: AuthenticationState

  /**
   * Whether this request has been answered through this context. A hook checks it before answering itself.
   *
   * It turns true when `body`, `redirect` or a status shorthand sends, not when the bytes leave — a hook that
   * holds the response open has not unanswered the request. A reply written past the context, on `ctx.platform`,
   * is outside that record.
   */
  get sent(): boolean

  /**
   * The route the request matched, as `onRoute` hooks saw it. `undefined` when no route matched, and for a route
   * Caffeine did not compile itself. What the route set for its plugins is {@link IContext.options}.
   */
  get route(): Route | undefined

  /**
   * The options the matched route and its groups set with `config(...)` or `@RouteOptions(...)`, and what plugins wrote
   * for it in `onRoute`: how a hook that covers many routes reads one route's setting,
   * `ctx.options.cors`. An empty object when no route matched.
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
   * Reads back a response header written so far, by the route, a hook or the handler. A header holding several
   * values, from {@link IContext.header} with `append` or a list, comes back as one field line, its values joined
   * with `, `.
   *
   * Not for `Set-Cookie`, whose values cannot be joined: cookies set with {@link IContext.cookie} are written only as
   * the response goes out.
   */
  getHeader(key: string): string | undefined
  /**
   * Every response header written so far, by lower-case name: a copy, so writing to it changes nothing. A header
   * holding several values comes back as its list. Cookies set with {@link IContext.cookie} are in it from the first
   * `onSend` hook on.
   */
  getHeaders(): Record<string, string | string[]>
  /**
   * Removes a response header. Once the response is sent, outside an `onBeforeSerialization` or an `onSend` hook, it
   * changes nothing.
   */
  removeHeader(key: string): this
  /**
   * Sends a trailer field after the body: `value` runs once the whole body has been written to the response, inside this
   * request wherever this is called, and what it returns or resolves to is the field's value. The `Trailer` field
   * announces it; a second call with the same name, in any case, replaces the first. Once the answer's head is sent the
   * call changes nothing: the trailer could no longer be announced.
   *
   * Only `node()` sends trailers, over HTTP/1.1 and HTTP/2; an HTTP/1.0 request, `bun()`, a fetch runtime and
   * `app.request()` accept the call and send nothing. No trailer follows a HEAD answer, a 204, a 304, or a 205 over
   * HTTP/2. An error answer that replaces this one keeps the trailers. `value` gets the body after the `onSend` hooks, coded bytes under
   * `compression()`. A `value` that throws, rejects, or gives what is not a field value is dropped and logged at debug
   * level: the body has already gone.
   *
   * An extension field is yours to choose: its definition must allow it in a trailer section.
   *
   * @throws ErrConfiguration for a name that is not a field name, one that describes the connection, one a recipient
   * needs before the body (such as `content-type`, `content-length` or `set-cookie`), or a `value` that is not a function.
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
   * Sets a cookie on the response, over the server's `parseOptions`. Written when the response is sent; a second
   * cookie with the same name, domain and path replaces the first.
   *
   * A cookie a browser would drop is refused here: a broken `__Host-` or `__Secure-` prefix, `SameSite=None` or
   * `Partitioned` without `Secure`, a name and value past 4096 bytes. A signed one is signed when the response goes
   * out.
   *
   * @throws ErrInvalidCookie when a browser would drop or misread the cookie.
   * @throws ErrCookieConfiguration when it is to be signed and there is no secret to sign with.
   * @throws ErrCookieTooLate when the response's headers are already sent, or, from the handler, once the error handlers
   * answer its timeout.
   * @throws ErrCookiesDisabled when the server has cookies off.
   */
  cookie(name: string, value: string, opts?: CookieSerializeOptions): this

  /**
   * Tells the browser to drop a cookie. `opts` must name the domain and path, and for a partitioned cookie
   * `partitioned`, it was set with: a browser drops only the cookie they match.
   *
   * @throws ErrInvalidCookie when a browser would ignore the deletion, as one of a `__Host-` cookie without `Secure`.
   * @throws ErrCookieTooLate when the response's headers are already sent, or, from the handler, once the error handlers
   * answer its timeout.
   * @throws ErrCookiesDisabled when the server has cookies off.
   */
  deleteCookie(name: string, opts?: CookieSerializeOptions): this

  /**
   * Sends `body` as the answer, shaped as a value the handler returns is: a `Blob`, bytes, a stream or a `Response` go
   * out as what they hold. A `Responder` is not: return it from the handler, which unwraps it. An object, given to this
   * method or to an error helper, goes through the `onBeforeSerialization` hooks first.
   *
   * It takes a value, never a promise: await it first, or return the promise from the handler, which waits for it.
   * The error helpers below take a value alike, and send it under their own status, a `Response`'s included.
   * @throws ErrConfiguration for a promise, or any thenable, which would go out as `{}`, and for a `Responder`. Nothing
   * is sent, so the handler can still answer.
   */
  body(body?: unknown): this

  notFound(body?: unknown): this

  badRequest(body?: unknown): this

  unprocessableContent(body?: unknown): this

  internalServerError(body: unknown): this

  /**
   * Sends the browser to `url`, with `status` or a `302`.
   *
   * `url` is sent as it is written, except that a leading `~/` is resolved against the application's base path:
   * `~/done` is `/api/done` under `.basePath('/api')`, and `/done` with none. A URL the application builds for
   * itself is written that way, since `/done` is sent as `/done` and leaves the base behind.
   */
  redirect(url: string, status?: number): this
}

/**
 * The request the current code serves, resolved from the container. Request-scoped: a class that is not injects it
 * with `$i.provide(IContext)` and calls `get()` while the request runs. Once the request is answered and its end
 * hooks have run, resolving it throws `ErrOutOfScope`. With `@Injectable([IContext])` the parameter is typed `IContext`.
 *
 * Inside a request scope that serves no HTTP request it is `undefined`: code that also runs there checks for it.
 */
export const IContext = token<IContext>(Symbol.for('@caffeinejs/http:context'))
