# Sign-in

How the cookie, OAuth 2.0, OpenID Connect and forwarding schemes sign users in and out, how refresh tokens work, and how
a backend for frontend joins its downstream calls.

## Cookie scheme

`addCookie(...)` keeps the session in an encrypted cookie. `AuthenticationService.persist` signs a user in and `revoke`
signs them out:

```ts
await auth.persist(ctx, 'Cookie', new AuthenticationTicket(principal, 'Cookie', { isPersistent: true }))
```

Without a session store, the cookie is the whole session. Signing out clears it from the browser that answers, and a
copy of it stays valid until it expires. Two options give the server a say:

| Option                   | What it does                                                                                                                                                                                                                                   |
| ------------------------ | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `validatePrincipal(...)` | Takes a function or the container key of a `PrincipalValidator`. Runs for each session a request presents, and for a user restored by remember-me. Return a principal to accept it or replace it, or `null` to end the session. Keep it cheap. |
| `sessionStore(store)`    | Keeps the session on the server, so `revoke` and `CookieSessionStore.removeBySubject` end it at once. The principal must have a `sub` claim.                                                                                                   |

A check that needs dependencies is a class. Bind it, and hand its key to `validatePrincipal(...)`:

```ts
@Injectable([Users])
class SessionValidator implements PrincipalValidator {
  constructor(private readonly users: Users) {}

  async validate(_ctx: IContext, principal: Principal): Promise<Principal | null> {
    const user = await this.users.findById(String(principal.findFirst('sub')?.value))
    return user && hasCurrentStamp(principal, user) ? principal : null
  }
}

auth.addCookie(o => o.sessionSecret(secret).validatePrincipal(SessionValidator))
```

### Paths

`loginPath` and `accessDeniedPath` are written as the application sees them. The base path is put in front of a path on
this origin, so `~/login` is refused at start-up, and an absolute URL is used as it is. Do not set `accessDeniedPath` to
the login page: signing in again does not give the user the permission.

A challenge redirects a browser navigation to `loginPath`, with the page the user asked for in the `returnUrl`
parameter. Anything else gets a `401` with the login URL in `location` and in the body, as `loginURL`. Check the
parameter with `isSafeReturnPath` before you redirect to it, or the login page becomes an open redirect.

By default the cookie's `Path` is the base path of the request that signed the user in. A request that came without the
base path does not get that cookie. `path('/')` shares one session across both.

### Remember-me

`isPersistent` on the ticket asks for a session that outlives the browser. What it does depends on `rememberMe()`:

| `rememberMe()` | What the browser keeps                                       | Lifetime                                                                                        |
| -------------- | ------------------------------------------------------------ | ----------------------------------------------------------------------------------------------- |
| off            | The session cookie, made persistent                          | `rememberMeMaxAge`, from the sign-in                                                            |
| on             | A credential that is replaced on each use and can be revoked | `rememberMeMaxAge`, from the last use, and `rememberMeAbsoluteMaxAge`, from the sign-in, if set |

With `rememberMe()` on:

1. Bind a `RememberMeTokenStore`, and implement `UserProvider.findById`.
2. Build the principal with `buildCredentialPrincipal(...)` from the user's current record. `persist` refuses any other
   with `ErrAuthConfiguration`.
3. Replace the user's `securityStamp` when their password or access changes: that ends their remembered sign-ins.
4. A credential used again after `rememberMeRotationGrace` is taken for stolen and revoked. A captured one works until
   then, so keep the grace short.
5. A restored session has the claim `REMEMBERED_CLAIM`. Refuse it where the user must have just signed in.

```ts
@Injectable(RememberMeTokenStore, [Database])
class DBRememberMeTokenStore implements RememberMeTokenStore {
  constructor(private readonly db: Database) {}
  // create, findBySeries, rotate, remove and removeBySubject
}
```

`rotate` must compare the token hash and replace it in one atomic step. Otherwise two requests can spend one token, and a
stolen one goes unnoticed.

### Session store

No production store ships with this package. `TestCookieSessionStore` from `@caffeinejs/testing/http` is for tests. A
store of your own needs three lookups:

1. By the key, as it was given. The key is a credential: do not derive or replace it.
2. By `subject`, for `removeBySubject(subject)`.
3. By `issuingScheme` with `loginSubject`, or with `subject` when the session has no `loginSubject`, for
   `removeBySubject(subject, issuingScheme)`. Two providers can use the same subject for different users.

Keep every field of a session. One that comes back malformed is refused, and the user signs in again.

## OAuth 2.0 and OpenID Connect

`addOIDC`, `addOIDCGoogle`, `addOAuth2` and `addGithub` sign users in through a provider. A strategy keeps no session: its
callback signs the user in to a cookie scheme, the default scheme or the one `signInScheme(...)` names.

```ts
Authentication((auth, { config }) =>
  auth
    .addCookie(o => o.sessionSecret(config.auth.sessionSecret))
    .addOIDCGoogle('Google', o =>
      o
        .clientID(config.auth.google.clientId)
        .clientSecret(config.auth.google.clientSecret)
        .sessionSecret(config.auth.sessionSecret)
        .callbackURL('https://app.example.com/auth/google')
        .scopes('openid', 'email'),
    )
    .default('Cookie')
    .defaultChallenge('Google'),
)
```

### Routes

Each strategy serves two routes, open to anonymous callers: the path of `callbackURL`, and `loginPath`, which is
`<callback path>/login` by default. Both are the paths the browser sees, so they include the application's base path. The
cookie scheme's `loginPath` does not: it names a page of yours.

Link to `loginPath` to start a sign-in. Its `returnTo` parameter says where the user goes afterwards, and one that leaves
this origin is ignored. An authentication gate on a router or a controller serves the two routes only when their paths
are under its own, and start-up fails otherwise. Turn them off on that gate with `authentication(g => g.oidcRoutes(false))`
when another gate serves them.

A challenge redirects a browser navigation to the provider. Anything else gets a `401` with the URL of `loginPath` as
`loginURL`. `challengeMode('redirect')` and `challengeMode('status')` give every caller the same answer.

### Claims

| Strategy       | What becomes a claim by default                                                                                    |
| -------------- | ------------------------------------------------------------------------------------------------------------------ |
| OpenID Connect | Every id_token claim that is not a protocol one. Only the `openid` scope is asked for, so add `email` or `profile` |
| OAuth 2.0      | `sub`, from the field `subjectClaim` names, and the fields `mapClaims(...)` names                                  |
| GitHub         | `sub`, `login`, `name`, `email` and `avatar_url`, and the fields `mapClaims(...)` names                            |

In plain OAuth 2.0 the user info is not signed, and users write much of it themselves. So `mapClaims(...)` refuses to
fill the role claim: grant roles in a `claimMapper(...)`, which then builds every claim, `sub` included. `subjectClaim`
must name a field the user cannot change: GitHub's `id`, never its `login`.

`includeEmail()` on the `addGithub` builder fetches the verified primary email when the user's profile shows none. When
you set `scopes(...)` yourself, include `user:email`.

### Your own users

`localUsers()` signs in the application's user linked to the provider's user, found with
`UserProvider.findByLogin(scheme, subject)`. A provider user without a link still signs in, as the provider's user. To
refuse them, throw from `onTicketReceived`, whose `user` is then `null`.

`onTicketReceived` can also return another ticket to sign in. Mark it `isPersistent` with `rememberMe()` on, and its
principal must come from `buildCredentialPrincipal(...)`, or the callback fails. Pass `ctx.signal` to every call the hook
makes.

### Provider tokens

`saveTokens()` keeps the provider's tokens with the session, as `properties.tokens` on the ticket. They never go into the
cookie: start-up fails when the cookie scheme has no `sessionStore(...)`. To keep them elsewhere, store them in
`onTokenValidated`.

### Failed callbacks

`onFail` receives the error with its details, which also go to the log. The client gets a message that does not say which
check failed. Answer in the hook to send the user to a page of yours: `ctx.redirect('~/sign-in?failed=1')`.

### Signing out at the provider

`AuthenticationService.revoke(ctx, scheme)` ends only the session here, so the next sign-in can go through without a
prompt. For an OpenID Connect strategy, `signOut(ctx, scheme)` ends it here first and then sends the browser to the
provider. Call it last in the handler.

1. The session here has ended even when the redirect cannot be built.
2. A session another scheme signed in is left alone, and nobody is sent to the provider.
3. With `saveTokens()` on, the id_token goes along as `id_token_hint`, which some providers require.
4. `postLogoutRedirectURI(...)` must be registered with the provider.

### Provider settings

| Option                          | What to know                                                                                                                |
| ------------------------------- | --------------------------------------------------------------------------------------------------------------------------- |
| `sessionSecret`                 | At least 32 characters. An array rotates secrets: the first seals, and any of them opens                                    |
| `cookieDomain`                  | Sends the state cookie to subdomains too. The default cookie name then starts with `__Secure-` instead of `__Host-`         |
| `discoveryURL`                  | Needs `issuer(...)` as well, so that a changed document cannot name an issuer of its own                                    |
| `discoveryCacheTTL`             | When the provider cannot be reached for a refresh, the document in hand stays in use                                        |
| `getClaimsFromUserInfoEndpoint` | For a provider that leaves claims such as `email` out of the id_token. Costs one request for each sign-in                   |
| `maxAge`                        | Counted in whole seconds. The id_token must then say when the user signed in, or the callback fails                         |
| `extraAuthorizationParams`      | Adds parameters to the authorization URL. It cannot replace the protected ones, listed below                                |
| `onRedirectToProvider`          | Changes the query of the authorization URL, `prompt` for example. It cannot change the endpoint or the protected parameters |

The protected parameters are `client_id`, `redirect_uri`, `response_type`, `scope`, `state`, `nonce`, `code_challenge` and
`code_challenge_method`.

## Refresh tokens

`addRefreshTokens(...)` provides `RefreshTokenService`, which issues an access JWT with a refresh token. It needs a JWT
bearer scheme and a bound `RefreshTokenStore`, written like the remember-me store above.

```ts
Authentication((auth, { config }) =>
  auth
    .addJWTBearer('jwt', o => o.secret(config.auth.secret).issuer(ISSUER).audience(AUDIENCE))
    .addRefreshTokens(o => o.resolve(subject => loadPrincipal(subject)).absoluteTTL(90 * Day)),
)
```

1. A refresh token is good once. Used a second time, it revokes every refresh token from the same sign-in, so both the
   client and a thief have to sign in again.
2. Each refresh starts `refreshTTL` again. Without `absoluteTTL`, a client that keeps refreshing never has to sign in.
3. The resolver reloads the principal on each refresh. Return `null` for a user that is gone or disabled.
4. A principal issued from `buildCredentialPrincipal(...)` must be resolved with it too, from the user's current record,
   and any other principal without it. A refresh that does not match is refused and its token revoked.
5. Revoking refresh tokens does not end access tokens already issued. Keep `accessTTL` short.

`refresh` rejects with `ErrRefreshTokenRejected` when it refuses the token or its user, and the message does not say why.
Any other error, such as a signing key that is unavailable, comes as it is.

## Forwarding

`forward(name, selector)` registers a scheme that picks another one for each request:

```ts
auth.forward('auto', ctx => (ctx.req.header('authorization') ? 'Bearer' : 'Cookie')).default('auto')
```

A selector that names no scheme, or another forwarding scheme, fails the request with `ErrAuthConfiguration`, and one
that names an unregistered scheme with `ErrAuthSchemeNotFound`. An OAuth strategy cannot sign in to a forwarding scheme:
name a cookie scheme with `signInScheme(...)`.

## Backend for frontend

`@caffeinejs/http/bff` joins the calls one screen needs:

```ts
import { join, optional, required, timeout } from '@caffeinejs/http/bff'

const screen = await join(ctx, {
  user: required(signal => users.find(id, { signal })),
  offers: optional(timeout<Offer[]>(2 * Second)(signal => offers.list({ signal }))),
})

screen.user // the value
screen.offers // { ok: true, value } or { ok: false, reason: 'timeout' | 'unavailable' }
```

1. A required call that fails rejects the join with its own error and aborts the other calls.
2. When `ctx.signal` aborts, the join rejects with its reason, even if only optional calls are left.
3. An optional call reports `'timeout'` only for a deadline set with `timeout(...)`, and `'unavailable'` for any other
   error. The error itself is not in the result: log it inside the call.
