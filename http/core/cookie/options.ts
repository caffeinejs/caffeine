import type { Duration } from '@caffeinejs/std/duration'

import type { CookieSecret } from './signer.js'

/** The `SameSite` values, as the attribute takes them. */
export type CookieSameSite = 'strict' | 'lax' | 'none'

/** The `Priority` values a browser understands. */
export type CookiePriority = 'low' | 'medium' | 'high'

/**
 * What `ctx.cookie(...)` and `ctx.deleteCookie(...)` take, over the server's `parseOptions`. An option written as
 * `undefined` clears what the defaults set.
 */
export interface CookieSerializeOptions {
  domain?: string

  /** Defaults to `/`. Under a base path, scope a cookie to the application with `ctx.req.basePath || '/'`. */
  path?: string

  /** A date, or milliseconds since the epoch. */
  expires?: Date | number

  /**
   * How long the cookie lasts, a `Duration`: `1 * Hour` is written `Max-Age=3600`. A span that is not a whole number
   * of seconds is refused.
   */
  maxAge?: Duration

  httpOnly?: boolean

  /**
   * Unset, the cookie has no `Secure`. `'auto'` sets it when the request came over HTTPS, which behind a proxy takes
   * `trustProxy`.
   */
  secure?: boolean | 'auto'

  /** Defaults to `lax`. `true` is `strict`; `false` leaves the attribute off. */
  sameSite?: boolean | CookieSameSite

  /** Keeps the cookie apart per top-level site (CHIPS). Requires `Secure`. */
  partitioned?: boolean

  priority?: CookiePriority

  /** Encodes the value. Mirror it with the server's `decode`. */
  encode?: (value: string) => string

  /** Signs the value with the server's signer. */
  signed?: boolean

  /**
   * Signs the value with this secret instead of the server's, whatever `signed` says. Read it back with
   * `ctx.req.signedCookie(name, secret)`.
   */
  secret?: CookieSecret
}

/** What every cookie a server sets starts from, and how it decodes the ones it reads. */
export interface CookieParseOptions extends Omit<CookieSerializeOptions, 'secret'> {
  /**
   * Decodes a value read from a request; `undefined` leaves the cookie out. Defaults to `decodeURIComponent`, keeping
   * the raw value when it fails.
   */
  decode?: (value: string) => string | undefined
}
