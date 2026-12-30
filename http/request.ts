import type { AnySchema, InferSchema } from '@caffeinejs/application/schema'

import type { CookieSecret, CookieUnsignResult } from './core/cookie/signer.js'
import type { RouteValidationSchema } from './core/routing/spec.js'

export type UnsignedCookie = string | false | undefined

export interface IRequest<
  TParams = Record<string, string>,
  TQuery = Record<string, string>,
  THeaders = Record<string, string>,
  TBody = unknown,
> {
  /**
   * The request as a web `Request`, whose body is held to the route's `bodyLimit` only under `node()`. A body the route
   * has read cannot be read from it again: use {@link body}.
   */
  get raw(): Request

  /** The request's correlation ID, the same on every read. */
  get id(): string

  /** The request's path and query as the application sees it: without the {@link basePath} the server took off. */
  get url(): string

  /**
   * The request's path, decoded, without the query and the {@link basePath}. The escapes of `%` and of reserved
   * characters, such as `%2F`, stay as sent.
   */
  get path(): string

  /**
   * What the server took off the front of the request's path, or `''` when it took nothing. Put it back in a link in a
   * page: `ctx.req.basePath + '/signed-out'`.
   */
  get basePath(): string

  get method(): string

  /**
   * The authority the server trusts for this request, `host[:port]`: the `Host` header, `:authority` over HTTP/2,
   * or `X-Forwarded-Host` behind a proxy the server was told to trust (`trustProxy`).
   */
  get host(): string

  /**
   * The scheme, lower-cased: `https` or `http` as the socket says, or `X-Forwarded-Proto` behind a proxy the server
   * was told to trust (`trustProxy`). Empty when neither says.
   */
  get protocol(): string

  /**
   * The client's address: the socket's peer, or the one `X-Forwarded-For` gives behind a proxy the server was told to
   * trust (`trustProxy`). `undefined` when neither says.
   */
  get ip(): string | undefined

  /**
   * The addresses from the socket's peer to the client, nearest first, as far as `trustProxy` trusts them; `undefined`
   * without it. With `trustProxy: true` a client can forge the last ones: identify it by {@link ip}.
   */
  get ips(): string[] | undefined

  /**
   * The request body, as the server's body parser produced it, an `onBeforeValidation` hook replaced it or the route's
   * `body` schema produced it.
   */
  body(): TBody

  query(): TQuery
  query(key: string): string | undefined

  queries(key: string): string[] | undefined

  header(): THeaders
  header(key: string): string | undefined

  hasHeader(key: string): boolean

  param(): TParams
  param(key: string): string | undefined

  /**
   * The cookies the request carries. Of two sharing a name, the first wins.
   *
   * @throws ErrCookiesDisabled when the server has cookies off.
   */
  cookie(): Record<string, string>
  cookie(name: string): string | undefined

  /**
   * Every cookie the request carries, verified with the server's signer: the value, or `false` for one that does not
   * verify. A cookie signed with a secret of its own reads as `false` here.
   */
  signedCookie(): Promise<Record<string, UnsignedCookie>>
  /**
   * The value a signed cookie carries, `false` when it does not verify, or `undefined` when the request did not send
   * it.
   *
   * @param secret - Verifies with this secret instead of the server's signer: with any entry of an array.
   * @throws ErrCookieConfiguration when there is no secret to verify with.
   */
  signedCookie(name: string, secret?: CookieSecret): Promise<UnsignedCookie>

  /**
   * Verifies a signed value, such as a cookie's. `renew` is `true` when a secret other than the first verified it: set
   * the cookie again, and it is signed with the first.
   *
   * @example
   * ```ts
   * const result = await ctx.req.unsignCookie(ctx.req.cookie('session') ?? '')
   *
   * if (result.valid && result.renew) {
   *   ctx.cookie('session', result.value, { path: '/', signed: true })
   * }
   * ```
   *
   * @throws ErrCookieConfiguration when there is no secret to verify with.
   * @throws ErrCookiesDisabled when the server has cookies off.
   */
  unsignCookie(value: string, secret?: CookieSecret): Promise<CookieUnsignResult>
}

/** The type of a request slot, from the schema declared for it, or `Fallback` when the route declares none. */
export type InferSlot<S, Slot extends keyof RouteValidationSchema, Fallback> =
  S extends Record<Slot, infer Schema extends AnySchema> ? InferSchema<Schema> : Fallback

export type InferParams<S> = InferSlot<S, 'params', Record<string, string>>
export type InferQuery<S> = InferSlot<S, 'querystring', Record<string, string>>
export type InferHeaders<S> = InferSlot<S, 'headers', Record<string, string>>
export type InferBody<S> = InferSlot<S, 'body', unknown>
