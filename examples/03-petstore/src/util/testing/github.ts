import type { Requestable } from '@caffeinejs/brewer'
import { vi } from 'vitest'

import { GITHUB_SESSION_COOKIE, GITHUB_STATE_COOKIE } from '../../app.config.js'

/**
 * Test helpers for driving the GitHub OAuth flow without a network.
 *
 * Shared because the Cookie scheme, which GitHub signs users in to, is the application's default authentication
 * scheme: any test that needs an authenticated caller — not just the auth tests — has to complete this flow to obtain
 * the session cookie. `GITHUB_SESSION_COOKIE` is that Cookie scheme's cookie name.
 *
 * Lives under `util/` rather than beside the auth feature because `pets/` and `orders/` need it too, and a
 * `_`-prefixed module would be private to its own directory.
 */

// GitHub's OAuth endpoints. Hardcoded because GITHUB_ENDPOINTS is not re-exported from the package's public
// surface; these URLs are the ones the OAuth2 handler calls.
const GITHUB_TOKEN_URL = 'https://github.com/login/oauth/access_token'
const GITHUB_USER_URL = 'https://api.github.com/user'
const GITHUB_EMAILS_URL = 'https://api.github.com/user/emails'

/**
 * What a browser address-bar request looks like.
 *
 * The GitHub challenge redirects a navigation and answers everything else 401 with, in `location`, the route
 * that starts a sign-in, because a redirect to github.com is something only a browser can follow. Any test that expects
 * the 302 has to say it is a navigation.
 */
export const NAVIGATION = { 'sec-fetch-mode': 'navigate' }

/**
 * Stubs GitHub's token/user/emails endpoints. `app.request` drives the app in process, so only
 * the handler's own outbound fetch is replaced here — the request pipeline is untouched.
 *
 * The `/user` body is deliberately realistic: GitHub returns ~30 fields, many of them long `*_url` strings.
 * The default claim mapper would seal all of them and overflow the browser's ~4096-byte per-cookie limit, so
 * the size assertion in the flow test is what guards the claimMapper whitelist.
 */
function href(input: RequestInfo | URL): string {
  if (typeof input === 'string') {
    return input
  }
  if (input instanceof URL) {
    return input.href
  }
  return input.url
}

/**
 * Stubs GitHub's OAuth endpoints with one user: octocat, id 4242, unless `identity` names another, so a test can sign
 * in two different customers.
 */
export function stubGithub(identity: { id: number; login: string } = { id: 4242, login: 'octocat' }): void {
  vi.stubGlobal(
    'fetch',
    vi.fn(async (input: RequestInfo | URL) => {
      const url = href(input)
      if (url === GITHUB_TOKEN_URL) {
        return Response.json({
          access_token: 'gho_test',
          token_type: 'bearer',
        })
      }
      if (url === GITHUB_USER_URL) {
        return Response.json({
          login: identity.login,
          id: identity.id,
          node_id: 'MDQ6VXNlcjQyNDI=',
          avatar_url: 'https://avatars.githubusercontent.com/u/4242?v=4',
          gravatar_id: '',
          url: 'https://api.github.com/users/octocat',
          html_url: 'https://github.com/octocat',
          followers_url: 'https://api.github.com/users/octocat/followers',
          following_url: 'https://api.github.com/users/octocat/following{/other_user}',
          gists_url: 'https://api.github.com/users/octocat/gists{/gist_id}',
          starred_url: 'https://api.github.com/users/octocat/starred{/owner}{/repo}',
          subscriptions_url: 'https://api.github.com/users/octocat/subscriptions',
          organizations_url: 'https://api.github.com/users/octocat/orgs',
          repos_url: 'https://api.github.com/users/octocat/repos',
          events_url: 'https://api.github.com/users/octocat/events{/privacy}',
          received_events_url: 'https://api.github.com/users/octocat/received_events',
          type: 'User',
          site_admin: false,
          name: 'The Octocat',
          company: '@github',
          blog: 'https://github.blog',
          location: 'San Francisco',
          email: null,
          hireable: null,
          bio: 'A mysterious cat that lives in the GitHub logo and enjoys long walks on the keyboard.',
          twitter_username: 'octocat',
          public_repos: 8,
          public_gists: 8,
          followers: 9001,
          following: 9,
          created_at: '2011-01-25T18:44:36Z',
          updated_at: '2024-01-25T18:44:36Z',
        })
      }
      if (url === GITHUB_EMAILS_URL) {
        return Response.json([{ email: 'octocat@github.com', primary: true, verified: true }])
      }
      return Response.json({}, { status: 404 })
    }),
  )
}

/** Extracts a Set-Cookie value by name from a Response, without following redirects. */
export function setCookie(res: Response, name: string): string {
  const headers = res.headers as Headers & { getSetCookie?: () => string[] }
  const all = headers.getSetCookie?.() ?? (res.headers.get('set-cookie') ? [res.headers.get('set-cookie')!] : [])
  const found = all.find(c => c.startsWith(`${name}=`))
  return found ? found.slice(name.length + 1).split(';')[0] : ''
}

/**
 * Completes the whole OAuth flow against a stubbed GitHub and returns the session cookie value.
 *
 * Call `stubGithub()` first, and remember to `vi.unstubAllGlobals()` afterwards.
 */
export async function signInWithGithub(app: Requestable): Promise<string> {
  // Sign-in is a browser navigation, and the challenge answers a non-navigation with 401 instead of the
  // 302 this helper follows — so say what this is.
  const login = await app.request('/login/github', { headers: NAVIGATION })
  const state = new URL(login.headers.get('location')!).searchParams.get('state')!

  // The state cookie is named per flow — `<base>.<state>` — so two sign-ins in flight at once get a
  // cookie each instead of overwriting one another.
  const stateCookieName = `${GITHUB_STATE_COOKIE}.${state}`
  const stateCookie = setCookie(login, stateCookieName)

  const callback = await app.request(`/login/github/callback?code=fake-code&state=${state}`, {
    headers: { cookie: `${stateCookieName}=${stateCookie}` },
  })

  return setCookie(callback, GITHUB_SESSION_COOKIE)
}

/** The `cookie` header carrying a signed-in GitHub session. */
export function sessionHeader(session: string): Record<string, string> {
  return { cookie: `${GITHUB_SESSION_COOKIE}=${session}` }
}
