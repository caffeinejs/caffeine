# Security

How requests are authenticated and authorized, what the JWT, opaque token and password schemes check, how cross-origin
requests are refused, and what a store of rotating tokens must do. [Sign-in](./sign-in.md) covers the cookie, OAuth and
OpenID Connect schemes and refresh tokens.

## Authentication

`Authentication(...)` registers the schemes and the services. The gate, `authentication()`, is what authenticates a
request:

```ts
createWebApplication()
  .install(Authentication(a => a.addJWTBearer(j => j.secret(SECRET).issuer(ISSUER).audience(AUDIENCE))))
  .use(authentication())
```

An application that only issues tokens needs no gate. One that protects a route no gate covers does not start.

| Registered with                                    | The gate covers                             |
| -------------------------------------------------- | ------------------------------------------- |
| `.use(authentication())`                           | Every route of the application's own server |
| `.listener(name, l => l.use(authentication()))`    | Every route of that listener                |
| `router.use(authentication(g => g.name('admin')))` | The routes of that router                   |

1. The gate runs where you write it among the plugins. Write `cors(...)` and `csrf()` before it.
2. It runs before the body is read, so an anonymous caller gets `401` and not a `400` about the body.
3. Where several gates cover a route, the innermost one authenticates it. Two gates that cover one route need different
   names.
4. A protected route that names schemes is authenticated by those alone. Every one of them runs, and the user has the
   identities of all that succeed. A caller only the default scheme accepts is anonymous there. A route open to anonymous
   callers uses the default scheme, whatever it names.
5. Generated API documentation shows the application's default scheme, also where a gate sets `defaultScheme(...)`.

With more than one scheme, name the default one with `default(name)`.

In `config(config.app.auth)`, `schemes` is keyed by the exact name each scheme was registered under, and the defaults are
`Bearer`, `Basic`, `Cookie` and `OpaqueToken`. A value there wins over the one set in code. Keys are spelled `clientId`
and `callbackUrl`, where the builder methods are `clientID(...)` and `callbackURL(...)`.

A scheme of your own extends `BaseAuthenticationHandler` and is registered with `addStrategy(name, handler)`. For an
OAuth strategy to sign users in to it, it implements `SignInAuthenticationHandler`.

## JWT bearer

1. `issuer(...)` and `audience(...)` are required. Without them, every token signed with the same key would be accepted,
   one meant for another service included. `allowAnyIssuer()` and `allowAnyAudience()` waive them.
2. A secret must be at least 32 bytes for `HS256`, 48 for `HS384` and 64 for `HS512`.
3. A key resolver and an asymmetric key pair need an explicit `algorithm(...)`.
4. `JWTService.sign` needs an `expiresIn`, from the call or from the service.
5. `JWTService.verify` rejects a token without `exp`. `requiredClaims: ['sub']` asks for `sub` and `exp`. Only
   `requiredClaims: []` accepts a token that never expires.
6. `clockTolerance` and `maxTokenAge` count whole seconds, and a part of a second is dropped.

`JWTService` is the injection key of the default scheme's service, or of the first JWT scheme's when the default is of
another kind. `jwtServiceKey(name)` is the key of any JWT scheme's.

The principal gets every claim of the token but those that describe the token: `iss`, `aud`, `exp`, `iat`, `nbf`, `jti`,
`nonce`, `azp`, `at_hash`, `c_hash` and `sid`. A `claimMapper(...)` replaces that mapping.

| Request                                         | Answer | `WWW-Authenticate`                                                                              |
| ----------------------------------------------- | ------ | ----------------------------------------------------------------------------------------------- |
| No token                                        | `401`  | `Bearer`                                                                                        |
| A token that was refused                        | `401`  | `Bearer error="invalid_token"`, with an `error_description` unless `includeErrorDetails(false)` |
| A token that failed for the server's own reason | `401`  | `Bearer error="invalid_token"`                                                                  |
| A good token that is not enough for the route   | `403`  | `Bearer error="insufficient_scope"`                                                             |

## Opaque tokens

`addOpaqueToken()` asks an `OpaqueTokenStore` about each token. The store looks the token up, and checks its expiry and
its revocation. Keep a hash of each token, not the token.

```ts
@Injectable(OpaqueTokenStore, [Database])
class DBOpaqueTokenStore implements OpaqueTokenStore {
  constructor(private readonly db: Database) {}

  async validate(token: string): Promise<Principal | null> {
    const row = await this.db.findToken(createHash('sha256').update(token).digest('hex'))
    if (!row || row.revoked || row.expiresAt <= Date.now()) {
      return null
    }

    return new Principal(true, new Identity('OpaqueToken', true, [new Claim('sub', row.userID, '')]))
  }
}
```

A refused token is answered as a JWT is, without a description, while `scheme(...)` is `Bearer`. Another keyword gets
neither `invalid_token` nor `insufficient_scope`.

## Passwords

`addCredentials()` binds `CredentialsService`, which needs a `UserProvider` of yours:

```ts
@Injectable([Database])
class DBUserProvider extends UserProvider {
  constructor(private readonly db: Database) {
    super()
  }

  async findByIdentifier(identifier: string): Promise<CredentialUser | null> {
    return this.db.findUserByEmail(identifier)
  }
}
```

1. Give each user a random `securityStamp`, and replace it when the password or the user's access changes. Remembered
   sign-ins and refresh tokens issued under the old one are refused. To end cookie sessions as well, return `null` from
   `validatePrincipal(...)` when `hasCurrentStamp(principal, user)` is `false`.
2. `attempt` takes about as long for an unknown user, or one without a password, as for a wrong password. Give all of them the
   same answer.
3. To raise the hashing cost for existing users, call `attemptWithRehash` and store a new hash when `needsRehash` is
   `true`.

`ScryptPasswordHasher` uses `N` of 2^15, `r` of 8, `p` of 3 and a key of 32 bytes. It refuses a stored hash that needs
more than 512 MiB (`128 * N * r`), a `p` above 16 or a key above 128 bytes, so keep your own parameters under those. To
hash another way, extend `PasswordHasher` and bind the class.

## Authorization

A bare `@Authorize()` asks for an authenticated user, unless `authorizeDecoratorDefaultPolicy(...)` changes it. What the
levels of a route declare adds up: a method keeps the requirements of its controller.

`role('Admin', 'Manager')` asks for either role. `role('Admin').role('Manager')` asks for both.

A route that declares nothing is open. `Authorization(z => z.requireAuthenticatedByDefault())` or `fallbackPolicy(...)`
protects those routes, the ones a plugin mounts included. These stay open:

1. a route marked `@AllowAnonymous()` or `.authorize({ allowAnonymous: true })`
2. the health probes
3. the sign-in and callback routes of an OAuth strategy
4. a URL no route matches, which is answered `404`

To check a policy inside a handler, inject `AuthorizationService`:

| Call                               | When the policy denies                                                                   |
| ---------------------------------- | ---------------------------------------------------------------------------------------- |
| `authorize(ctx, policy, resource)` | Throws `ErrHTTPForbidden`. The client sees `Forbidden`, and `cause` says what refused it |
| `allows(ctx, policy, resource)`    | Resolves `false`                                                                         |
| `check(ctx, user, policy)`         | Resolves the result, with the failed requirement and its reason                          |

Each of them throws `ErrAuthzPolicyNotFound` for a policy that is not registered.

## Cross-origin protection

`csrf()` refuses a cross-origin request with an unsafe method, with a `403` of the code `ERR_CSRF_CROSS_ORIGIN`. The pages
your application serves need no token. `GET`, `HEAD`, `OPTIONS`, `TRACE` and `QUERY` are never refused, so do not change
state on them.

| The request has                         | Result                                                      |
| --------------------------------------- | ----------------------------------------------------------- |
| `Sec-Fetch-Site: same-origin` or `none` | Allowed                                                     |
| Any other `Sec-Fetch-Site`              | Refused, unless its `Origin` is trusted                     |
| No `Sec-Fetch-Site`, and an `Origin`    | Allowed when the origin is trusted, or is the request's own |
| Neither header                          | Allowed: a client that is not a browser                     |

Behind a proxy that rewrites `Host`, trust the public origin or set `trustProxy`. See
[Proxy trust](./server.md#proxy-trust).

To allow more than `trustedOrigins(...)` can list:

```ts
.use(csrf(c => c.trustOrigin((_ctx, origin) => origin.protocol === 'https:' && origin.hostname.endsWith('.example.com'))))
```

1. `trustOrigin(...)` and `allowSecFetchSite(...)` are asked only about a request that would be refused. The first `true`
   lets it through, and an error fails the request.
2. Any page can make a browser send such a request, before anyone is authenticated. Keep a check cheap and cache its
   lookups.
3. They are never asked about `Origin: null`, a malformed origin, or an `http:` origin on an `https` request. Of
   these, only the last can be let through, by `trustedOrigins(...)`.
4. `allowSecFetchSite(...)` is asked only when the request has a `Sec-Fetch-Site` of `same-site` or `cross-site`.

`@CSRFExempt()` or `.config({ csrf: { exempt: true } })` exempts a route, and `exclude(...)` exempts paths you cannot
mark, such as a plugin's. Paths are the registered ones, without the base path. An exempt route must check where a request
came from by itself, as a webhook receiver does with a signature.

`.use(csrf())` covers the application's own server. A listener and a router each take a `csrf()` of their own. To answer a
refusal your own way, write a handler with `@Catch(ErrCSRFCrossOrigin)`.

## Token stores

`RememberMeTokenStore` and `RefreshTokenStore` have one contract, `SeriesTokenStore`. No production store ships with this
package. Keep the records in storage every instance shares, such as Redis or a database.

1. Return every field of a record as it was stored. A missing `securityStamp` gets the credential refused, and without
   `previousTokenHash` and `rotatedAt` two remember-me requests sent together look like a stolen token.
2. `rotate` compares and writes in one atomic step, and leaves the fields it is not given as they are.
3. `removeBySubject` needs an index on `subject`.

```sql
UPDATE tokens
SET token_hash = $1, previous_token_hash = $2, rotated_at = $3, expires_at = $4
WHERE series = $5 AND token_hash = $6
```

`rotate` returns `true` when that changed a row. Reading the record first and writing it after lets two requests spend one
token.
