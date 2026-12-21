# Naming

Read this before you name something with an acronym or a function that returns an injection key, or use a project term.

## Glossary

In this repository these names mean **this project**, not a third-party library:

| You say                                  | It means                                                                                                                                                                                                            |
| ---------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Caffeine Framework, Caffeine, CaffeineJS | This monorepo (`caffeinejs/caffeine`). npm scope `@caffeinejs/*`.                                                                                                                                                   |
| CaffeineIoC                              | `@caffeinejs/di` — the container. Brand spelling `IoC`, not `IOC`.                                                                                                                                                  |
| Caffeine HTTP, the HTTP package          | `@caffeinejs/http`, its own web-standards server, run on a runtime by a server adapter: one per runtime (`node()` from `@caffeinejs/http-node`, `bun()` from `@caffeinejs/http-bun`), and none for a fetch runtime. |

This is not NestJS, Express, or Spring Boot.

Package names (`@caffeinejs/kafka`, …) are the npm names; each workspace's `package.json` gives its own. Workspace membership is the root [`package.json`](../../package.json) `workspaces` list. Cross-package imports use the package name (`@caffeinejs/di`), not a relative path into another package.

## Acronym casing

One consistent case — never JS Title-case. Go convention: `URL`, `ID`, `OIDC`, `HTTP`, `JSON`.

- **PascalCase:** acronym uppercase — `HTTPClient`, `OIDCConfig`, `ErrOIDCCallback`
- **camelCase:** leading acronym fully lowercased; mid/trailing fully uppercased — `oidcConfig`, `clientID`, `parseJSON`, `authURL`
- `SCREAMING_SNAKE` already conforms — `ERR_OIDC_CALLBACK`

```ts
// correct
class HTTPClient {}
const oidcConfig = {}
function parseJSON(s: string) {}
const clientID = ''

// wrong
class HttpClient {}
const OidcConfig = {}
function parseJson(s: string) {}
const clientId = ''
```

Exceptions:

1. **`IoC`** stays stylized — `CaffeineIoC`, `IoC`. Not `IOC`.
2. **External / interop names** keep the upstream spelling: Node (`IncomingHttpHeaders`, `executionAsyncId`), WebCrypto (`JsonWebKey`), inspector/CDP (`CallFrameId`), fast-check (`fc.webUrl`), ESLint (`messageId`), JS built-ins (`toJSON`).
3. **Wire / protocol tokens** stay as the spec writes them (`HttpOnly`, `client_id`, `redirect_uri`). Surrounding TS identifiers still follow this file (`redirectURI`).
4. **A substring is not an acronym** — `Identity`, `Identifier`, `Candidate`, `Validate`, `Hidden`. Never rewrite them.
5. **Configuration keys** are spelled the way an environment variable folds: `clientId`, `callbackUrl`, `accessTtl`. `EnvConfigSource` turns `CLIENT_ID` into `clientId`, and only `CLIENT_I_D` would reach `clientID`. The TS identifier a key feeds still follows this file: the key `clientId` is applied with `clientID(...)`.

## Injection key functions

A function that returns a key for an injection list starts with `I`, and the type of the parameter it injects into has the same name. One module declares both.

```ts
// correct
export type IQueue<Q> = Q extends QueueRef<infer S> ? QueueView<S> : never
export function IQueue<S extends JobDefinitions>(queue: QueueRef<S>): NamedToken<QueueView<S>> {}

@Injectable([IQueue(Emails)])
class Signup {
  constructor(private readonly emails: IQueue<typeof Emails>) {}
}

// wrong
export function $queue<S extends JobDefinitions>(queue: QueueRef<S>): NamedToken<QueueView<S>> {}
export type TypedQueue<Q> = Q extends QueueRef<infer S> ? QueueView<S> : never
```

A constant key is not one of these functions and keeps its name. `$` is for helper objects, such as `$i`.
