import type { InjectionToken } from '@caffeinejs/di'
import { Day, type Duration, Hour, Minute } from '@caffeinejs/std/duration'
import { errMessage } from '@caffeinejs/std/err'

import type { IContext } from '../../../../context.js'
import type { CookiePriority, CookieSameSite } from '../../../cookie/options.js'
import { cookieRuleViolation } from '../../../cookie/rules.js'
import type { Principal } from '../../identity.js'
import { ErrAuthConfiguration } from '../errors.js'
import { lifetimeViolation } from '../internal/lifetime.js'
import { sessionSecretViolation, type ChallengeMode } from '../internal/remote/config.js'
import type { SealingSecrets } from '../internal/sealed_jwt.js'
import type { CookieSessionStore } from './cookie_session_store.js'
import type { PrincipalValidator } from './principal_validator.js'

export interface CookieAuthenticationOptions {
  /**
   * Derives the key that seals the session cookie; at least 32 characters. With an array the first seals and any of
   * them opens: drop an old secret once the longest session has run out.
   */
  sessionSecret: SealingSecrets
  /** Cookie name. Default `'caf.session'`. */
  cookieName?: string
  /**
   * Keeps remember-me in a revocable server-side credential, which needs a bound `RememberMeTokenStore` and a
   * `UserProvider` with `findById`. Off by default: remember-me is then a persistent session cookie.
   */
  rememberMe?: boolean
  /** Remember-me cookie name (durable mode). Default `'caf.remember'`. */
  rememberMeCookieName?: string
  /**
   * How long a durable remember-me credential may live from its sign-in, however often it is used. At least one second;
   * no limit by default.
   */
  rememberMeAbsoluteMaxAge?: Duration
  /**
   * How long a just-rotated remember-me token stays valid, for the requests a browser sends in parallel. Defaults to
   * one minute; under one second, a token works once.
   */
  rememberMeRotationGrace?: Duration
  /**
   * The login page, written without the base path; an absolute URL is used as it is. Without it, a challenge answers
   * 401.
   */
  loginPath?: string
  /**
   * Whether a challenge or a refusal redirects or answers a status. Defaults to `'auto'`, which redirects only a
   * browser navigation.
   */
  challengeMode?: ChallengeMode
  /**
   * Where a signed-in caller without permission is sent, written like {@link loginPath}. Without it, `forbid` answers
   * 403.
   */
  accessDeniedPath?: string
  /**
   * The query parameter that tells the login page where to go after sign-in, `'returnUrl'` by default. Anyone can write
   * that link: check the value with `isSafeReturnPath` before you redirect to it.
   */
  returnURLParameter?: string
  /**
   * Decides whether a valid session is still accepted, as a function or the container key of a
   * {@link PrincipalValidator}: return `null` to end it. Without it or a session store, a revoked account keeps its
   * session until it expires.
   */
  validatePrincipal?:
    | ((ctx: IContext, principal: Principal) => Promise<Principal | null> | Principal | null)
    | InjectionToken<PrincipalValidator>
  /**
   * Answers a refusal instead of the default. `accessDeniedURL` is {@link accessDeniedPath} with the base path,
   * `undefined` when there is none.
   */
  onForbid?: (ctx: IContext, accessDeniedURL: string | undefined) => Promise<void> | void
  /**
   * Called with the reason a session cookie or a remember-me credential was refused, or the session store could not be
   * read.
   */
  onFail?: (ctx: IContext, error: Error) => Promise<void> | void
  /** Lifetime of a session that is not persistent, at least one second. Defaults to 8 hours. */
  maxAge?: Duration
  /**
   * How long remember-me lasts, at least one second; defaults to 30 days. With {@link rememberMe} on, each use starts
   * it again: {@link rememberMeAbsoluteMaxAge} limits the whole.
   */
  rememberMeMaxAge?: Duration
  /** `Secure` cookie flag. Default `true`. */
  secure?: boolean
  /** `SameSite` cookie flag. Default `'lax'`. */
  sameSite?: CookieSameSite
  /**
   * Cookie `Path`: the request's base path by default, `/` when it has none or for a `__Host-` name. Set `'/'` to share
   * one session across base paths.
   */
  path?: string
  /** Cookie `Domain`. Unset by default, which keeps the cookie to the host that set it. */
  domain?: string
  /** Keeps the cookies apart per top-level site (CHIPS). Requires {@link secure}. */
  partitioned?: boolean
  priority?: CookiePriority
  /** The role claim type restored for a principal that was persisted without an identity. Defaults to `'roles'`. */
  roleClaimType?: string
  /**
   * Keeps sessions server-side, so that they can be revoked before they expire; the cookie carries only a key. An OAuth
   * strategy with `saveTokens` needs it, and this package ships no production store.
   */
  sessionStore?: CookieSessionStore
  /**
   * Answers a challenge instead of the default. `loginURL` is {@link loginPath} with the base path and the return URL,
   * `undefined` when there is none.
   */
  onChallenge?: (ctx: IContext, loginURL: string | undefined) => Promise<void> | void
}

const EIGHT_HOURS = 8 * Hour
const THIRTY_DAYS = 30 * Day

export class CookieAuthenticationOptionsBuilder {
  readonly #options: Partial<CookieAuthenticationOptions> = {}

  /** With an array, the first secret seals and any of them opens. */
  sessionSecret(secret: SealingSecrets): this {
    this.#options.sessionSecret = secret
    return this
  }

  cookieName(name: string): this {
    this.#options.cookieName = name
    return this
  }

  rememberMe(enable = true): this {
    this.#options.rememberMe = enable
    return this
  }

  rememberMeCookieName(name: string): this {
    this.#options.rememberMeCookieName = name
    return this
  }

  /** Limits how long a remember-me credential lives from its sign-in, however often it is used. */
  rememberMeAbsoluteMaxAge(maxAge: Duration): this {
    this.#options.rememberMeAbsoluteMaxAge = maxAge
    return this
  }

  /** How long a just-rotated remember-me token stays valid. */
  rememberMeRotationGrace(grace: Duration): this {
    this.#options.rememberMeRotationGrace = grace
    return this
  }

  /** Whether a challenge or a refusal redirects or answers a status. */
  challengeMode(mode: ChallengeMode): this {
    this.#options.challengeMode = mode
    return this
  }

  loginPath(path: string): this {
    this.#options.loginPath = path
    return this
  }

  /** Where a signed-in caller without permission is sent. Without it, `forbid` answers 403. */
  accessDeniedPath(path: string): this {
    this.#options.accessDeniedPath = path
    return this
  }

  /**
   * The query parameter that tells the login page where to go after sign-in. Check its value with `isSafeReturnPath`
   * before you redirect to it.
   */
  returnURLParameter(name: string): this {
    this.#options.returnURLParameter = name
    return this
  }

  /**
   * Decides whether a valid session is still accepted, with a function or the container key of a
   * {@link PrincipalValidator}. Return `null` to end it.
   */
  validatePrincipal(validate: NonNullable<CookieAuthenticationOptions['validatePrincipal']>): this {
    this.#options.validatePrincipal = validate
    return this
  }

  /** Answers a refusal instead of the default 403 or redirect. */
  onForbid(onForbid: NonNullable<CookieAuthenticationOptions['onForbid']>): this {
    this.#options.onForbid = onForbid
    return this
  }

  onFail(onFail: NonNullable<CookieAuthenticationOptions['onFail']>): this {
    this.#options.onFail = onFail
    return this
  }

  maxAge(maxAge: Duration): this {
    this.#options.maxAge = maxAge
    return this
  }

  rememberMeMaxAge(maxAge: Duration): this {
    this.#options.rememberMeMaxAge = maxAge
    return this
  }

  secure(secure: boolean): this {
    this.#options.secure = secure
    return this
  }

  sameSite(sameSite: CookieSameSite): this {
    this.#options.sameSite = sameSite
    return this
  }

  path(path: string): this {
    this.#options.path = path
    return this
  }

  domain(domain: string): this {
    this.#options.domain = domain
    return this
  }

  partitioned(partitioned = true): this {
    this.#options.partitioned = partitioned
    return this
  }

  priority(priority: CookiePriority): this {
    this.#options.priority = priority
    return this
  }

  roleClaimType(type: string): this {
    this.#options.roleClaimType = type
    return this
  }

  /** Keeps sessions server-side, so that they can be revoked before they expire. */
  sessionStore(store: CookieSessionStore): this {
    this.#options.sessionStore = store
    return this
  }

  /** Answers a challenge instead of the default 401 or redirect. */
  onChallenge(onChallenge: NonNullable<CookieAuthenticationOptions['onChallenge']>): this {
    this.#options.onChallenge = onChallenge
    return this
  }

  build(): CookieAuthenticationOptions {
    if (this.#options.sessionSecret === undefined) {
      throw new ErrAuthConfiguration(
        errMessage('Cannot build CookieAuthenticationOptions: sessionSecret is required')
          .reference('@caffeinejs/http', ErrAuthConfiguration)
          .build(),
      )
    }

    // The same HKDF-SHA256 into dir/A256GCM that the OAuth-family strategies seal their cookies with, so
    // the same floor applies: below it the derived key is brute-forceable and the session cookie is
    // forgeable. Enforced here rather than trusted to the caller because a short secret fails silently.
    const secretViolation = sessionSecretViolation(this.#options.sessionSecret)
    if (secretViolation !== undefined) {
      throw new ErrAuthConfiguration(
        errMessage(`Cannot build CookieAuthenticationOptions: ${secretViolation}`)
          .reference('@caffeinejs/http', ErrAuthConfiguration)
          .build(),
      )
    }

    for (const [option, lifetime, example] of [
      ['maxAge', this.#options.maxAge, '8 * Hour'],
      ['rememberMeMaxAge', this.#options.rememberMeMaxAge, '30 * Day'],
      ['rememberMeAbsoluteMaxAge', this.#options.rememberMeAbsoluteMaxAge, '90 * Day'],
    ] as const) {
      const violation = lifetimeViolation(option, lifetime)
      if (violation !== undefined) {
        throw new ErrAuthConfiguration(
          errMessage(`Cannot build CookieAuthenticationOptions: ${violation}`)
            .solutions(`Write it with the constants, such as ${example}`)
            .reference('@caffeinejs/http', ErrAuthConfiguration)
            .build(),
        )
      }
    }

    // Both are written as the application sees them and get the base path in front already. Written with `~/`, a path
    // would reach the browser as it is, which resolves it against whatever page it is on.
    for (const [option, path] of [
      ['loginPath', this.#options.loginPath],
      ['accessDeniedPath', this.#options.accessDeniedPath],
    ] as const) {
      if (path?.startsWith('~/')) {
        throw new ErrAuthConfiguration(
          errMessage(`Cannot build CookieAuthenticationOptions: ${option} "${path}" starts with "~/"`)
            .solutions(`Write it as "${path.slice(1)}", which is put under the base path already`)
            .reference('@caffeinejs/http', ErrAuthConfiguration)
            .build(),
        )
      }
    }

    const cookieName = this.#options.cookieName ?? 'caf.session'
    const rememberMeCookieName = this.#options.rememberMeCookieName ?? 'caf.remember'
    const secure = this.#options.secure ?? true
    const sameSite = this.#options.sameSite ?? 'lax'

    // A cookie a browser would drop fails here, rather than as a sign-in that never sticks. Without a path of its
    // own the cookie goes to the base path, which no rule constrains, or to `/` for a `__Host-` name.
    for (const [option, name] of [
      ['cookieName', cookieName],
      ['rememberMeCookieName', rememberMeCookieName],
    ] as const) {
      const violation = cookieRuleViolation(name, {
        httpOnly: true,
        secure,
        sameSite,
        path: this.#options.path ?? '/',
        domain: this.#options.domain,
        partitioned: this.#options.partitioned,
      })

      if (violation !== undefined) {
        throw new ErrAuthConfiguration(
          errMessage(`Cannot build CookieAuthenticationOptions: ${option} "${name}": ${violation}`)
            .reference('@caffeinejs/http', ErrAuthConfiguration)
            .build(),
        )
      }
    }

    if (this.#options.rememberMe === true && cookieName === rememberMeCookieName) {
      throw new ErrAuthConfiguration(
        errMessage(
          `Cannot build CookieAuthenticationOptions: cookieName and rememberMeCookieName are both "${cookieName}"`,
        )
          .reference('@caffeinejs/http', ErrAuthConfiguration)
          .build(),
      )
    }

    return {
      sessionSecret: this.#options.sessionSecret,
      cookieName,
      rememberMe: this.#options.rememberMe ?? false,
      rememberMeCookieName,
      rememberMeAbsoluteMaxAge: this.#options.rememberMeAbsoluteMaxAge,
      rememberMeRotationGrace: this.#options.rememberMeRotationGrace ?? 1 * Minute,
      loginPath: this.#options.loginPath,
      challengeMode: this.#options.challengeMode ?? 'auto',
      accessDeniedPath: this.#options.accessDeniedPath,
      returnURLParameter: this.#options.returnURLParameter ?? 'returnUrl',
      validatePrincipal: this.#options.validatePrincipal,
      onForbid: this.#options.onForbid,
      onFail: this.#options.onFail,
      maxAge: this.#options.maxAge ?? EIGHT_HOURS,
      rememberMeMaxAge: this.#options.rememberMeMaxAge ?? THIRTY_DAYS,
      secure,
      sameSite,
      path: this.#options.path,
      domain: this.#options.domain,
      partitioned: this.#options.partitioned,
      priority: this.#options.priority,
      roleClaimType: this.#options.roleClaimType ?? 'roles',
      sessionStore: this.#options.sessionStore,
      onChallenge: this.#options.onChallenge,
    }
  }
}
