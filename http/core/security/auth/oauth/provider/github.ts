import type { Duration } from '@caffeinejs/std/duration'

import { DEFAULT_HTTP_TIMEOUT } from '../../internal/remote/config.js'
import { discardBody } from '../../internal/remote/discard.js'
import type { RemoteAuthenticationTokens } from '../../ticket.js'
import { type OAuth2AuthenticationOptions, OAuth2AuthenticationOptionsBuilder } from '../options.js'

export const GITHUB_ENDPOINTS = {
  authorizationEndpoint: 'https://github.com/login/oauth/authorize',
  tokenEndpoint: 'https://github.com/login/oauth/access_token',
  userInfoEndpoint: 'https://api.github.com/user',
  emailsEndpoint: 'https://api.github.com/user/emails',
} as const

export interface GithubPresetOptions {
  /**
   * Fetches the user's verified primary email when their profile shows none, off by default; scopes you set yourself
   * must then include `user:email`.
   */
  includeEmail?: boolean
  /** The default `User-Agent` of the calls to GitHub. */
  userAgent?: string
}

type GithubInput = Omit<
  OAuth2AuthenticationOptions,
  'authorizationEndpoint' | 'tokenEndpoint' | 'userInfoEndpoint' | 'subjectClaim'
>

/** Completes the options of a GitHub sign-in with its endpoints, scopes and claims. */
export function githubOAuth2Preset(opts: GithubInput & GithubPresetOptions): OAuth2AuthenticationOptions {
  const { includeEmail, userAgent = 'caffeinejs', ...rest } = opts

  return {
    ...rest,
    authorizationEndpoint: GITHUB_ENDPOINTS.authorizationEndpoint,
    tokenEndpoint: GITHUB_ENDPOINTS.tokenEndpoint,
    userInfoEndpoint: GITHUB_ENDPOINTS.userInfoEndpoint,
    // GitHub's numeric id is immutable; `login` is a display name the user can change, and
    // reusing a freed login is possible, so it must never be the subject.
    subjectClaim: 'id',
    claimActions: {
      ...rest.claimActions,
      // The claim mapping is an allowlist, so this is the whole claim set a GitHub sign-in produces
      // unless the caller adds to it. Identity plus the handful of display fields an application actually
      // renders. Everything else GitHub returns from `/user` — roughly thirty fields, mostly long
      // `*_url` strings — stays out, which is both the security boundary and what keeps the sealed
      // session cookie under the browser's ~4 KB per-cookie limit.
      //
      // `sub` in particular: authorization policies look for it, and without it the subject exists on
      // the ticket but never as a claim, so `@Authorize` cannot see who signed in.
      map: {
        sub: 'id',
        login: 'login',
        name: 'name',
        email: 'email',
        avatar_url: 'avatar_url',
        ...rest.claimActions?.map,
      },
    },
    // `?? ` alone is not enough: a resolved option bag arrives with `scopes: []`, which is not
    // nullish, and an empty scope means GitHub grants nothing — no `user:email`, so the email
    // enrichment silently 403s. Treat empty as unset; GitHub always needs at least read:user.
    scopes: rest.scopes?.length ? rest.scopes : includeEmail ? ['read:user', 'user:email'] : ['read:user'],
    userInfoHeaders: {
      'User-Agent': userAgent,
      'X-GitHub-Api-Version': '2022-11-28',
      ...rest.userInfoHeaders,
    },
    tokenRequestHeaders: {
      'User-Agent': userAgent,
      ...rest.tokenRequestHeaders,
    },
    // The caller's own enrichment runs second, so it sees the email this one found.
    enrichUserInfo: includeEmail
      ? async (userInfo, tokens, signal) => {
          const withEmail = {
            ...userInfo,
            email:
              userInfo.email ??
              (await fetchPrimaryEmail(tokens, userAgent, rest.httpTimeout ?? DEFAULT_HTTP_TIMEOUT, signal)),
          }
          // The lookup answers `undefined` for a failure it forgives, and a client that left is not one: signing in
          // would store a session whose cookie nobody receives.
          signal.throwIfAborted()

          return rest.enrichUserInfo === undefined ? withEmail : rest.enrichUserInfo(withEmail, tokens, signal)
        }
      : rest.enrichUserInfo,
  }
}

export class GithubAuthenticationOptionsBuilder extends OAuth2AuthenticationOptionsBuilder {
  readonly #preset: GithubPresetOptions = {}

  /**
   * Fetches the user's verified primary email when their profile shows none. Scopes you set yourself must then include
   * `user:email`.
   */
  includeEmail(include = true): this {
    this.#preset.includeEmail = include
    return this
  }

  /** The default `User-Agent` of the calls to GitHub, `'caffeinejs'` unless set. */
  userAgent(value: string): this {
    this.#preset.userAgent = value
    return this
  }

  /** The options as they were set, completed with GitHub's endpoints, scopes and claims. */
  override toOptions(): OAuth2AuthenticationOptions {
    return githubOAuth2Preset({ ...super.toOptions(), ...this.#preset })
  }
}

interface GithubEmail {
  email: string
  primary: boolean
  verified: boolean
}

/** The verified primary email, or `undefined` when there is none or it could not be fetched. */
async function fetchPrimaryEmail(
  tokens: RemoteAuthenticationTokens,
  userAgent: string,
  timeout: Duration,
  signal: AbortSignal,
): Promise<string | undefined> {
  if (!tokens.accessToken) {
    return undefined
  }

  let response: Response
  try {
    response = await fetch(GITHUB_ENDPOINTS.emailsEndpoint, {
      headers: {
        Authorization: `Bearer ${tokens.accessToken}`,
        Accept: 'application/vnd.github+json',
        'User-Agent': userAgent,
      },
      // Every other provider call in the flow carries a deadline; without one here a hung
      // endpoint holds the callback request open, and the email is an optional supplement
      // that is not worth blocking a sign-in for.
      signal: AbortSignal.any([signal, AbortSignal.timeout(Math.ceil(timeout))]),
    })
  } catch {
    return undefined
  }

  if (!response.ok) {
    await discardBody(response)
    return undefined
  }

  const emails = (await response.json().catch(() => [])) as GithubEmail[]
  // An unverified address is ignored: it would let a user claim someone else's email.
  return Array.isArray(emails) ? emails.find(e => e.primary && e.verified)?.email : undefined
}
