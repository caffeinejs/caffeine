# @caffeinejs/testing

Test helpers for CaffeineJS applications: a test container for `@caffeinejs/di`, with HTTP helpers under
`@caffeinejs/testing/http` and TLS helpers under `@caffeinejs/testing/tls`.

```sh
npm install -E -D @caffeinejs/testing
```

Install every `@caffeinejs/*` package at the same exact version: [Versioning](https://github.com/caffeinejs/caffeine/blob/main/docs/versioning.md).

## Test routes

`testClient` takes one router, a list of routers or an application, and returns a typed client for its routes. It sends in
process, and needs `@caffeinejs/brewer`, `@caffeinejs/http`, `@caffeinejs/http-node` and `@caffeinejs/std`.

```ts
import { testClient } from '@caffeinejs/testing/http'

await using client = testClient(pets, { inject: { repository: fake } })

const res = await client.pets({ id: 1 }).get()
expect(res.status).toBe(200)
```

| Option                                      | What it does                                                                                              |
| ------------------------------------------- | --------------------------------------------------------------------------------------------------------- |
| `inject`                                    | replaces dependencies by the name `.inject()` gives them                                                  |
| `bind`                                      | binds into the container before the application is readied                                                |
| `container`                                 | the container the routers resolve against, for routers only                                               |
| `configure`                                 | sets up the application, such as its authentication, for routers only                                     |
| `headers`, `interceptors`, `authenticator`… | the options of [`brewer`](https://github.com/caffeinejs/caffeine/tree/main/brewer#readme), except `fetch` |

- The first request readies the application. Until then `client.$app` can still be configured.
- `inject` and `bind` fail with `ErrTestClientAlreadyReady` on an application that is already ready.
- Given routers, only those routers answer: a `@Controller` the test file imports is not routed. To add the decorated
  classes, pass `container: new CaffeineIoC()`.
- `$fetch(path)` sends a request the typed routes cannot express, without the client's headers, interceptors and
  authenticator.
- Close the client with `await using` or `$close()`. It also closes an application you passed, if the client sent a request or
  `$ready()` was called. Otherwise, close a running application yourself.

### Controllers

`controllerClient(Controller, target)` has one function per route method, and `controllerTypedClient` returns the body
instead of the response, throwing `ErrFetchFailed` on a failing status. `target` is an application that is ready, or a base URL. Build the
URL of a route with parameters with `newURL`:

```ts
import { controllerClient, newReq, newURL } from '@caffeinejs/testing/http'

const client = controllerClient(PetsController, app)

await client.create(newReq().json({ name: 'Rex' }).build())
await client.byID(new Request(newURL('/pets/:id').param('id', 1).build()))
```

## Test container

`newTestContainer(source)` starts from a container or a snapshot. Without a source, it holds the decorated classes the test
imports and the modules you add.

```ts
import { newTestContainer } from '@caffeinejs/testing'

const di = newTestContainer(source).focus(PetsService).overrideWithMock(PetsRepository, fake).build()
await di.init()
```

| Method                                      | What it does                                                            |
| ------------------------------------------- | ----------------------------------------------------------------------- |
| `override(key, configure)`                  | replaces the binding, or adds it                                        |
| `overrideWithMock(key, value)`              | the same, with a value                                                  |
| `isolate(key, pruneShared, configure)`      | replaces the binding and removes its dependencies                       |
| `isolateWithMock(key, pruneShared, value)`  | the same, with a value                                                  |
| `focus(...keys)`                            | keeps the keys and everything they depend on                            |
| `skip(...keys)`                             | removes the bindings                                                    |
| `skipAsyncBindings(...exceptions)`          | removes the async bindings, except the exceptions and the replaced keys |
| `modules(...modules)`, `profiles(...names)` | adds modules, and replaces the source's profiles                        |
| `lazy(false)`                               | creates the singletons at `init()` instead of on first use              |

With `pruneShared` set to `false`, `isolate` keeps a dependency that another binding uses. A key you replace is in the
container whatever `focus`, `skip` and `skipAsyncBindings` removed.

## Cookie sessions

`TestCookieSessionStore` from `@caffeinejs/testing/http` keeps the sessions of one process in memory. Fake timers do not
reach its clock: pass `clock` to expire a session in a test. Never use it in production, where signing a user out would
miss the sessions of every other process.

## TLS

`testTLS()` returns a key and a certificate for `localhost`, `127.0.0.1` and `::1`, and `testTLSCertificate()` the
certificate for a client's `ca` option. The key is public: never use it for a deployed server.

```ts
import { createServer } from 'node:https'

import { testTLS } from '@caffeinejs/testing/tls'

createServer(testTLS(), handler).listen(0, '127.0.0.1')
```

## License

[MIT](LICENSE)
