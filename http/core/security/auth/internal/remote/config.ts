import { type Duration, formatDuration, MAX_TIMER_DELAY, Second } from '@caffeinejs/std/duration'
import { errMessage } from '@caffeinejs/std/err'

import { resolveAppURL } from '../../../../../base_path.js'
import type { IContext } from '../../../../../context.js'
import { isNavigation } from '../../../../../navigation.js'
import { cookieRuleViolation } from '../../../../cookie/rules.js'
import { MIN_COOKIE_SECRET_LENGTH } from '../../../../cookie/signer.js'
import type { AuthenticationProperties } from '../../ticket.js'
import { sealingSecrets, type SealingSecrets } from '../sealed_jwt.js'
import { ErrOAuthConfiguration } from './errors.js'

/**
 * What is wrong with a scheme's `sessionSecret`, or `undefined`, naming a secret of a list by its position and never by
 * its value.
 */
export function sessionSecretViolation(secret: SealingSecrets): string | undefined {
  const secrets = sealingSecrets(secret)
  if (secrets.length === 0) {
    return 'the list of sessionSecret is empty'
  }

  const listed = Array.isArray(secret)
  for (let i = 0; i < secrets.length; i++) {
    if (secrets[i]!.length < MIN_COOKIE_SECRET_LENGTH) {
      const which = listed ? `sessionSecret ${i} of the list` : 'sessionSecret'
      return `${which} must be at least ${MIN_COOKIE_SECRET_LENGTH} characters`
    }
  }

  return undefined
}

/** Why a browser would drop a strategy's state cookie, or `undefined`. */
export function remoteCookieViolation(options: {
  stateCookieName: string
  secureCookie: boolean
  cookieDomain?: string
  cookiePartitioned?: boolean
}): string | undefined {
  const attributes = {
    httpOnly: true,
    sameSite: 'lax',
    path: '/',
    secure: options.secureCookie,
    domain: options.cookieDomain,
    partitioned: options.cookiePartitioned,
  } as const

  // A state cookie is named for its flow, so the name is checked with a state appended.
  const violation = cookieRuleViolation(`${options.stateCookieName}.state`, attributes)
  return violation === undefined ? undefined : `stateCookieName "${options.stateCookieName}": ${violation}`
}

/** The deadline of an outbound provider call when nothing sets another. */
export const DEFAULT_HTTP_TIMEOUT: Duration = 5 * Second

/**
 * The `httpTimeout` a scheme was given, or {@link DEFAULT_HTTP_TIMEOUT}.
 *
 * @throws `ConfigError` when it is not above 0 or is longer than {@link MAX_TIMER_DELAY}.
 */
export function resolveHTTPTimeout(
  timeout: Duration | undefined,
  scheme: string,
  ConfigError: new (message: string) => Error,
): Duration {
  const resolved = timeout ?? DEFAULT_HTTP_TIMEOUT
  if (resolved > 0 && resolved <= MAX_TIMER_DELAY) {
    return resolved
  }

  throw new ConfigError(
    errMessage(
      `Cannot configure ${scheme}: httpTimeout must be a duration above 0 and at most "${formatDuration(MAX_TIMER_DELAY)}", got "${formatDuration(resolved)}"`,
    )
      .solutions(
        `Set httpTimeout to a positive duration of at most ${formatDuration(MAX_TIMER_DELAY)}, such as 5 * Second`,
      )
      .reference('@caffeinejs/http', ConfigError)
      .build(),
  )
}

/**
 * How a scheme whose challenge is a redirect answers an unauthenticated request: `auto` redirects a navigation and
 * answers 401 to anything else, `redirect` always redirects, and `status` always answers 401.
 */
export type ChallengeMode = 'auto' | 'redirect' | 'status'

/** The request headers {@link shouldRedirectChallenge} reads. */
export interface ChallengeRequestHeaders {
  secFetchMode: string | undefined
  secFetchDest: string | undefined
  accept: string | undefined
}

/** Reads the headers {@link shouldRedirectChallenge} needs off a request context. */
export function challengeHeaders(ctx: { req: { header(key: string): string | undefined } }): ChallengeRequestHeaders {
  return {
    secFetchMode: ctx.req.header('sec-fetch-mode'),
    secFetchDest: ctx.req.header('sec-fetch-dest'),
    accept: ctx.req.header('accept'),
  }
}

/** Whether a challenge should redirect: with `auto`, only for a request that is known to be a navigation. */
export function shouldRedirectChallenge(mode: ChallengeMode, headers: ChallengeRequestHeaders): boolean {
  if (mode !== 'auto') {
    return mode === 'redirect'
  }

  return isNavigation(headers) ?? false
}

/** The default of `secureCookie`: on, unless the callback URL is a valid one that does not use `https:`. */
export function defaultSecureCookie(callbackURL: string): boolean {
  try {
    return new URL(callbackURL).protocol === 'https:'
  } catch {
    return true
  }
}

// The URL parser strips tab, LF and CR before it resolves, so "/\t/evil.com" would leave the origin. A redirect target
// has no use for the other control characters either.
// oxlint-disable-next-line no-control-regex -- matching control characters is the point
const CONTROL_CHARACTERS = /[\x00-\x1F\x7F]/

/**
 * Whether a post-login redirect target stays on this origin. Check a target that comes from a request before
 * redirecting to it.
 */
export function isSafeReturnPath(path: string): boolean {
  return path.startsWith('/') && !path.startsWith('//') && !path.startsWith('/\\') && !CONTROL_CHARACTERS.test(path)
}

/**
 * Where a challenge sends the browser back to after sign-in, base path included, which the caller must still check with
 * {@link isSafeReturnPath}.
 */
export function returnTargetOf(ctx: IContext, properties: AuthenticationProperties | undefined): string {
  const requested = properties?.redirectURI
  if (requested === undefined) {
    return ctx.req.basePath + ctx.req.url
  }

  // A caller written in plain JavaScript may hand over anything. What is not a string is dropped: `''` fails the
  // check that follows, and names no destination on the callback either.
  return typeof requested === 'string' ? resolveAppURL(requested, ctx.req.basePath) : ''
}

const LOOPBACK_HOSTS = new Set(['localhost', '127.0.0.1', '[::1]', '::1'])

/** Refuses a protocol endpoint that does not use TLS, except `http:` on a loopback host. */
export function assertSecureEndpoint(label: string, value: string): void {
  let url: URL
  try {
    url = new URL(value)
  } catch {
    throw new ErrOAuthConfiguration(
      errMessage(`Cannot configure authentication: ${label} "${value}" is not a valid URL`)
        .reference('@caffeinejs/http', ErrOAuthConfiguration)
        .build(),
    )
  }

  if (url.protocol === 'https:') {
    return
  }

  if (url.protocol === 'http:' && LOOPBACK_HOSTS.has(url.hostname)) {
    return
  }

  throw new ErrOAuthConfiguration(
    errMessage(
      `Cannot configure authentication: ${label} "${value}" must use https (http is allowed only for loopback)`,
    )
      .reference('@caffeinejs/http', ErrOAuthConfiguration)
      .build(),
  )
}

/** Reduces a strategy name to the characters a cookie name can hold, and refuses a name that has none. */
export function sanitizeSchemeName(scheme: string): string {
  const sanitized = scheme.replace(/[^A-Za-z0-9_-]/g, '_')
  if (sanitized.length === 0 || /^_+$/.test(sanitized)) {
    throw new ErrOAuthConfiguration(
      errMessage(`Cannot configure authentication: strategy name "${scheme}" has no characters usable in a cookie name`)
        .reference('@caffeinejs/http', ErrOAuthConfiguration)
        .build(),
    )
  }
  return sanitized
}

/**
 * A cookie name of the strategy's own, prefixed `__Host-`, or `__Secure-` with a domain, when the cookie is `Secure`.
 */
export function cookieName(kind: 'state', scheme: string, secure: boolean, protocol: string, domain?: string): string {
  return `${cookiePrefix(secure, domain)}${protocol}_${sanitizeSchemeName(scheme)}_${kind}`
}

function cookiePrefix(secure: boolean, domain: string | undefined): string {
  if (!secure) {
    return '__'
  }

  return domain === undefined ? '__Host-' : '__Secure-'
}
