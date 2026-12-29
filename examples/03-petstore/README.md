# 03 — Petstore (caffeine + Prisma/PostgreSQL)

A CaffeineJS HTTP app modelled on the **Modern Petstore OpenAPI 3.2** specification. It exercises more of
`@caffeinejs/http` than the earlier examples:

- **Both ways of declaring routes**, side by side: `@Controller` classes for pets, users and the browser pages,
  and programmatic `Router` chains for orders and inventories.
- **End-to-end type safety** from those routers to the tests, via `@caffeinejs/brewer` — no codegen and no
  schema file, because the server's type _is_ the client's contract.
- **Persistence** via **Prisma Client** over **PostgreSQL** (no in-memory store).
- **Idempotent payments** via `@caffeinejs/idempotency`: `@HTTPIdempotent()` on the payments controller, so a
  retried `POST /payments` with the same `Idempotency-Key` replays the first response instead of charging again. See
  [Payments and idempotency](#payments-and-idempotency).
- **Two layers only**: routes → repository. Repositories own every query and the row → API-DTO mapping; routes
  own validation and status codes.
- **One schema file per feature**, in the `$t` dialect from `@caffeinejs/application/schema`. A `$t` schema is JSON
  Schema, so it compiles straight into a validator — and the DTO types are inferred from it with
  `InferSchema`, so nothing is declared twice.
- **Auth**: two segregated schemes — a Cookie session as the default, which GitHub OAuth 2.0 signs users in to (and the default challenge), and Basic guarding the API docs.
- **Server-side rendering** with `@caffeinejs/html`: JSX components, no template engine and no render step.
- The OpenAPI 3.2 **QUERY** search verb.
- **Generated API docs** via `@caffeinejs/openapi`: an OpenAPI 3.2 document derived from the routes themselves —
  controllers and routers alike — plus a Scalar UI at `/docs`.
- **Configuration** in one YAML file, `config/application.yaml`, validated against the schema in
  `src/app.config.ts`. The secrets and the ports come from the environment, through placeholders in the
  file, each with a default.
  `DATABASE_URL` is Prisma's: the CLI reads it from `prisma.config.ts`, and the client reads it through the
  driver adapter.
- **Structured logging** with pino, at a level the configuration chooses.
- **Kubernetes probes** via `.use(healthProbes())`: `/livez`, `/readyz`, `/startupz`, and a database readiness indicator.
- **Devtools** via `.install(DevTools())`, on a port of their own (`127.0.0.1:9090`): bindings and the dependency
  graph, configuration with secrets masked, every route and what protects it, health and more. See
  [Devtools](#devtools).
- **Graceful shutdown** via `.shutdown()`: a drain that refuses readiness before it stops listening.
- **Dockerised**: `docker-compose` brings up Postgres + the app, runs migrations, seeds demo data, and starts an
  OpenTelemetry Collector, Prometheus, Tempo and Grafana with a provisioned Petstore dashboard.

## Architecture

```text
public/site.css                    static assets, served at /static from the manifest scripts/build_static.ts writes
scripts/build_static.ts            the static build, run by build, start and the test suite
src/main.ts                        bootstrap: builds the container from the generated graph and runs the app
src/app.ts                         the whole wiring, in install order
src/app.config.ts                  the entire configuration schema, its token, and the cookie names
src/app.log.ts                     the pino logger handed to the application
src/app.telemetry.ts               the OpenTelemetry SDK, exporting OTLP over HTTP
src/app.container.ts               createContainer(...modules)
src/root.mod.gen.ts                generated module graph (committed; `npm run generate` refreshes it)

src/<feature>/<feature>.schemas.ts every $t schema the feature declares, and the types inferred from them
src/<feature>/<feature>.repository.ts  @Injectable([PrismaClient]) — data access and the row → DTO mapper
src/<feature>/<feature>.controller.ts  @Controller(path, [Repository]) — decorator-declared routes
src/<feature>/<feature>.routes.ts      new Router(path) — programmatic routes
src/<feature>/html/*.tsx           the feature's JSX components, where it renders pages
src/util/html/Layout.tsx           the page chrome every rendered page shares
src/util/customer/                 customerOf(ctx): the signed-in subject that owns orders and payments
src/util/db/                       the single PrismaClient handle and its @Provides registration
src/util/idempotency/              the PostgreSQL idempotency store, bound under IdempotencyStore
src/util/errors/                   the global @Catch handlers and the error page
src/util/testing/                  the stubbed GitHub OAuth flow the specs sign in with
prisma/schema.prisma               Pet / User / Order / Payment models + enums, and the idempotency table
prisma/migrations/                 committed migration history (applied with `migrate deploy`)
observability/otel-collector.yaml  the collector: OTLP in, metrics to Prometheus, traces to Tempo
observability/tempo.yaml           Tempo, storing traces on local disk
observability/grafana/             the Prometheus and Tempo datasources and the Petstore dashboard, provisioned at start
```

The shared `PrismaClient` is provided once via `@Provides(PrismaClient)` and injected into every repository with
`@Injectable([PrismaClient])`.

Telemetry comes from `@caffeinejs/o11y`. The `O11y` feature starts the SDK built in `src/app.telemetry.ts`, and
`o11y()`, the first plugin, records a span per request, one under it for each hook and guard and for the handler, and one
`http.server.request.duration` measurement.
A traced answer carries a `traceresponse` header.

The decorators of `@caffeinejs/o11y` record the rest, on a few methods:

| Decorator                | On                                                      | Records                                           | Reached by                                   |
| ------------------------ | ------------------------------------------------------- | ------------------------------------------------- | -------------------------------------------- |
| `@Traced()`              | `PetsRepository.list`, `search`                         | a child span of the handler's                     | `GET /pets`, `QUERY /pets`                   |
| `@Traced({ … })`         | `OrdersRepository.create`                               | the span `orders.place`, with `petstore.pet.id`   | `POST /orders`, signed in                    |
| `@Timed(...)`            | `PetsRepository.list`, `search`, `get`, `countByStatus` | the histogram `petstore.pet.query.duration`       | the pet reads; `GET /inventories`, signed in |
| `@InFlightCounted(...)`  | `PetsRepository.list`, `search`                         | the up-down counter `petstore.pet.active_queries` | `GET /pets`, `QUERY /pets`                   |
| `@Counted(...)`          | `UsersRepository.create`                                | the counter `petstore.user.registrations`         | `POST /users`                                |
| `@Counted({ … })`        | `OrdersRepository.create`                               | the counter `petstore.orders`                     | `POST /orders`, signed in                    |
| `@RouteTelemetry(false)` | `HomeController.home`                                   | nothing: the home page is left out                | `GET /`                                      |

A call that fails is recorded too, with `error.type`: an order for a pet that does not exist counts under
`ErrPetNotFound`. The pet's id is on the span only. On the counter, each pet would make a series of its own.

## Two ways to declare a route

Both compile to the same thing — the same guards, authorization, validation, error handling and OpenAPI output.
Pets and users are written with decorators:

```ts
@Controller('/pets', [PetsRepository])
export class PetsController {
  @Get('/:id', p => [p.param('id')])
  @Schema({ params: PetIdParamSchema, response: { 200: PetSchema } })
  get(id: string) { … }
}
```

Orders and inventories are written as chains, in `*.routes.ts`, and mounted in `app.ts` with
`.mount(ordersRouter, inventoriesRouter)`:

```ts
export const ordersRouter = new Router('/orders')
  .inject({ repository: OrdersRepository })
  .authorize()
  .get('/:id')
  .schema({ params: OrderIdParamSchema, response: { 200: OrderSchema, 404: APIErrorSchema } })
  .handler(async (ctx, deps) => {
    // Another customer's order reads as missing.
    const order = await deps.repository.get(ctx.req.param().id, customerOf(ctx))
    if (!order) {
      throw new ErrHTTPNotFound(`The requested order with ID "${ctx.req.param().id}" was not found`)
    }
    return order
  })
```

What the chain adds is its **type**: every `.handler()` returns the group re-typed with the route just closed, so
the exported value carries each route's method, path and schemas. `src/orders/orders.test.ts` drives that surface
with `testClient` (which is `@caffeinejs/brewer` plus the application's lifecycle) — a path is never written out,
a verb's response is a union discriminated by status, and a route that is renamed or removed breaks the test at
compile time:

```ts
const response = await client.orders.post({ body: { petId }, headers: session })

if (response.status === 201) {
  const order = await response.json() // typed from the route's 201 schema
}
```

`src/pets/pets.test.ts` is the same application exercised the other way, through `controllerTypedClient`.

## Run it (Docker)

```sh
docker compose -f examples/03-petstore/docker-compose.yml up --build
```

Postgres comes up, `prisma migrate deploy` applies migrations, the seed adds two pets and a demo user
(`alice` / `wonderland`), and the API listens on **<http://localhost:3000>**. Data survives restarts (named volume
`petstore-pgdata`).

Clones of this repository share these containers unless each has a name: [CONTRIBUTING.md](../../CONTRIBUTING.md) says
how to name them and move their ports.

The `docker` profile turns telemetry on, so the app's metrics reach Grafana through the collector and Prometheus, and its
traces through the collector and Tempo. Every port below but the application's is published on `127.0.0.1` only:

| Service        | Address                 | What                                                            |
| -------------- | ----------------------- | --------------------------------------------------------------- |
| Petstore       | <http://localhost:3000> | the application                                                 |
| Grafana        | <http://localhost:3001> | the Petstore dashboard; anonymous view, `admin`/`admin` to edit |
| Prometheus     | <http://localhost:9092> | the metrics, queried with PromQL                                |
| OTel Collector | `localhost:4318`        | OTLP over HTTP, for the app run outside Docker                  |

Tempo publishes no port: query it through Grafana. The dashboard has nine panels:

- From `http.server.request.duration`: requests per second by route, p95 latency by route, the share of 5xx responses,
  and responses by status code.
- From the decorators: p95 duration of the pet queries by method, pet queries in flight, user registrations and orders
  since the application started, and the latest traces that hold an `@Traced` span. Opening a trace needs
  `admin`/`admin`: an anonymous viewer cannot use Grafana's Explore.

To see the panels move, send some traffic (port `9999` outside Docker). Metrics are exported
and the dashboard refreshes every second, and a trace takes about 3 seconds to show:

```sh
# The pet query panels. In-flight queries are sampled every second, so they need sustained load to show.
npx autocannon -c 50 -d 60 http://localhost:3000/pets

# One registration, then a failed one: run it twice, and the username is taken the second time.
curl -X POST localhost:3000/users -H 'content-type: application/json' \
  -d '{"username":"bob","email":"bob@example.com","password":"builder-123"}'
```

`POST /orders` is not public, so the orders panel needs a GitHub sign-in. Run the application with
`make example:petstore`, with the credentials of a real OAuth app in `.env`, and sign in at <http://localhost:9999>: the
callback URL names that port, and the container gets no GitHub credentials.

Running it outside Docker (`npm start`) uses the base file's port instead — **<http://localhost:9999>** — because
the port `3000` above comes from the `docker` profile, which `docker-compose.yml` activates. Substitute it in the
commands below if that is how you are running it.

## Configuration

Every setting lives in [config/application.yaml](config/application.yaml), validated against the schema in
[src/app.config.ts](src/app.config.ts): the server address, the log level, the devtools address, the docs
credentials, the GitHub OAuth settings and telemetry. The schema declares no defaults, so a key the file misses fails the
start. Nothing in the application reads `process.env`.

Telemetry is off by default (`telemetry.enabled: false`). Set it to `true` to send traces and metrics to an OTLP/HTTP
collector at `telemetry.endpoint` (`http://localhost:4318` unless changed), under the service name
`telemetry.serviceName`. Metrics are exported every second. The `docker` profile turns it on and points it at the
compose file's collector. `make example:petstore` starts the collector, Prometheus, Tempo and Grafana beside Postgres
and runs the app with the `telemetry` profile, which turns it on at the default endpoint, the collector's published port.

A profile file beside it, `application-<profile>.yaml`, is layered over the base when `CAFFEINE_PROFILES` names
the profile: `docker` (port 3000) for `docker-compose.yml`, `telemetry` for `make example:petstore`, `test`
(OS-assigned ports) for the tests.

Secrets are not written in the file. Each is a placeholder, `'${env:NAME:-fallback}'`, read from the environment
when the configuration loads, and falls back to a demo value so `npm start` works with no `.env` at all.
`src/main.ts` loads `.env`, so the variables can live there — see [.env.example](.env.example):

| Variable                         | Sets                              |
| -------------------------------- | --------------------------------- |
| `PETSTORE_DOCS_PASSWORD`         | `docs.password`                   |
| `PETSTORE_GITHUB_CLIENT_ID`      | `auth.github.clientId`            |
| `PETSTORE_GITHUB_CLIENT_SECRET`  | `auth.github.clientSecret`        |
| `PETSTORE_GITHUB_SESSION_SECRET` | `auth.github.sessionSecret`       |
| `DATABASE_URL`                   | Prisma CLI and the driver adapter |

The ports of the server, the devtools and the collector are placeholders too. `make example:petstore` sets them from the
`.env` at the repository root, whose [`.env.example`](../../.env.example) lists them.

`DATABASE_URL` is outside the schema. `prisma.config.ts` reads it for `prisma migrate` and the seed. The driver
adapter in `src/util/db/prisma.ts` reads it for the client. `src/main.ts` and `prisma.config.ts` load `.env` so it
is set for both.

> Earlier revisions of this example read every setting from `PETSTORE_*` variables, such as
> `PETSTORE_AUTH__GITHUB__CLIENT_SECRET`. If you have an old `.env`, rename the secrets as above and move any other
> value into `config/application.yaml`.

## API documentation

The OpenAPI document is generated from the routes themselves and served by the running app:

| URL             | What                                          |
| --------------- | --------------------------------------------- |
| `/docs`         | Scalar API reference, served from this origin |
| `/openapi.json` | The OpenAPI 3.2.0 document                    |
| `/openapi.yaml` | The same document as YAML                     |

There is no endpoint table to maintain here, because there is nothing to maintain it _from_: the paths,
parameters, request bodies, response schemas and security requirements are all read out of what the routes
already declare — `@Schema`, `@Status`, `@Authorize`/`@Roles`/`@AllowAnonymous` and the `$p` pickers on a
controller, `.schema()` and `.authorize()` on a router. `@APIGroup`/`@Operation` (`.detail()` and
`.config({ openapi })` on the routers) add only what none of those can express: tag descriptions, summaries and
`operationId`s.

One consequence worth noticing:

- `QUERY /pets` is why the app asks for `.version('3.2.0')` — a 3.1 path item has no field for a method outside
  the fixed set, so a 3.1 document would silently omit the route.

## Auth

Two schemes guard routes, deliberately segregated, and a third signs users in:

| Scheme                 | Covers                                    | How a route selects it                                                           |
| ---------------------- | ----------------------------------------- | -------------------------------------------------------------------------------- |
| **Cookie**             | every application route                   | it holds the session and is the **default** — no route names a scheme            |
| **GitHub** (OAuth 2.0) | the sign-in, at `/login/github`           | it signs users in to Cookie and is the **default challenge** for anonymous calls |
| **Basic**              | `/docs`, `/openapi.json`, `/openapi.yaml` | `.secure(s => s.schemes('Basic'))`, the one scheme-naming site                   |

A route accepts **only** the schemes it names. So a signed-in GitHub session does not open the documentation, and
Basic credentials do not authenticate the API — which is what makes the split real rather than cosmetic.

`.install(Authentication(...))` binds the schemes; the gate is `.use(authentication())`, written **first** among
the `use` calls in `app.ts` because it has no reserved slot: it runs exactly where that call appears, so anything
used after it runs only for a request the gate let through.

The two schemes also challenge differently, because they are obtained differently. Basic answers `401` with
`WWW-Authenticate: Basic`, and the browser prompts. GitHub is a round trip to github.com that ends in a session
cookie, so it answers `302` to a **browser navigation** and `401` to anything else. The `401` names, in `location`
and as `loginURL` in the body, the route of this application that starts the sign-in: `/login/github`, the
scheme's `loginPath`, with where to come back to as `returnTo`. Nothing is started for a caller that cannot go
there, so a page that polls while signed out costs nothing. A redirect an API client cannot follow is worse than
useless: `fetch` follows it itself, lands on github.com, which sends no CORS headers, and the caller sees a
network error rather than "you are not signed in". `.challengeMode('redirect' | 'status')` overrides the choice.

That is also why the Scalar UI shows GitHub as a **cookie** scheme with no "Authorize" button, and why the
document's `servers` entry is the relative `/`. The sign-in cannot happen inside the documentation page —
github.com refuses the browser-side token exchange, and the server would ignore the resulting bearer token
anyway, since it reads only the session cookie. Sign in at `/login/github` first; "Try it" is then same-origin and
the browser attaches the cookie on its own.

Note that the application registers no cookie plugin: `@caffeinejs/http` parses cookies for every request, ahead
of anything an application installs.

```sh
# Public reads need nothing
curl localhost:3000/pets
curl -X QUERY localhost:3000/pets -H 'content-type: application/json' \
  -d '{"criteria":{"species":["DOG"],"ageRange":{"min":12,"max":72}}}'

# The documentation is Basic-protected
curl -i localhost:3000/openapi.json                      # 401 + WWW-Authenticate: Basic
curl -u admin:admin123 localhost:3000/openapi.json       # 200

# Writes need a GitHub session — sign in at http://localhost:3000/login/github in a browser.
# curl does not look like a navigation, so it gets a 401 naming where to sign in:
curl -i -X POST localhost:3000/pets \
  -H 'content-type: application/json' \
  -d '{"species":"DOG","name":"Buddy","ageMonths":24,"price":"150.00"}'   # 401 + location: /login/github?returnTo=%2Fpets

# Ask for HTML and you get the redirect a browser would have followed:
curl -i -H 'accept: text/html' localhost:3000/users/1                     # 302 → github.com
```

The GitHub claim mapper grants every signed-in user the `write:pets` role that the pet write routes gate on. That
means **any GitHub account can write** — fine for a demo, and stated here because it is a decision rather than an
oversight. A real deployment would map the role from org or team membership.

## Payments and idempotency

`POST /payments` pays an order, for the order's amount, and approves it. A client that timed out cannot tell whether
the order was charged, so it retries, and the retry must answer what the first request did. The controller is marked
`@HTTPIdempotent()`, `app.ts` installs `Idempotency(...)` and uses the `idempotency()` plugin, and each payment carries
an `Idempotency-Key` of the client's choosing:

```sh
curl -i -X POST http://localhost:3000/payments \
  -H 'cookie: petstore_gh_session=…' -H 'content-type: application/json' \
  -H 'Idempotency-Key: 6f1c0a52-pay-order-1' \
  -d '{"orderId":"<order id>","method":"CARD"}'
```

The first request runs and answers `201`. A retry with the same key and body answers the stored `201` with
`Idempotent-Replayed: true`, and nothing is charged again. A refusal is stored too: a retry of a `404` answers `404`.

| Status | When                                                             |
| ------ | ---------------------------------------------------------------- |
| 400    | The request carries no `Idempotency-Key`                         |
| 409    | A request with the key is still running; `Retry-After` says when |
| 404    | The caller placed no order with that ID                          |
| 409    | The order is already paid, under another key, or is not `PLACED` |
| 422    | The key was first used for a different body                      |

- **Scope.** Keys are scoped by the signed-in caller's GitHub `sub`, so one caller's key never replays another's
  payment. The gate sets the caller in its `onRequest` hook, before the plugin claims the key in `onBeforeHandler`.
- **Receipt and payment commit together.** The controller completes the idempotency record with
  `HTTPIdempotencyContext.execution.complete(payment, { transaction })` inside the payment's Prisma transaction, through
  `prismaTransaction(tx)`. A process that dies after the commit leaves the receipt a retry replays; one that dies
  before it leaves neither, and the retry runs. The unique `orderId` still refuses a second payment made under another
  key.
- **Payer.** An order records the `sub` of the customer who placed it, and only that customer pays it: anyone else
  gets the `404` of an order that does not exist. A payment records its payer's `sub`, and `GET /payments/:id`
  answers `404` to anyone else.
- **Store.** Records live in the `idempotency_records` table of the same database, created by the Prisma migrations
  (it is modelled with `@@ignore`, so Migrate keeps it and the client never sees it). Nothing deletes expired records
  here: a deployment calls `PostgresIdempotencyStore.prune()` on a schedule. The tests swap in
  `MemoryIdempotencyStore` by overriding `IdempotencyStore`.
- `GET /payments/:id` needs no key: a safe method is never protected.

## Pages

The three rendered pages — the landing page, the post-sign-in dashboard and the error page — are JSX components
under each feature's `html/` folder, sharing `src/util/html/Layout.tsx`. `@kitajs/html` has no render step: a JSX
expression _is_ the markup, so a handler returns `HTML(Home({ … }))` and a layout is just a component that takes
children.

It also **escapes nothing** unless a node is marked `safe`. Every value these pages interpolate — a GitHub display
name, an avatar URL, an error message — carries it, because none of that text is this application's own.

## Local development (without Docker)

Needs a reachable PostgreSQL and `DATABASE_URL` (copy `.env.example` → `.env`).

Open **<http://localhost:9999>**, not the `http://127.0.0.1:9999` the startup log prints for a wildcard bind. The
GitHub callback URL names `localhost`, and the sign-in sets its state cookie for the host the browser is on: a
sign-in started on `127.0.0.1` comes back to `localhost` without it and fails with `missing state cookie`. The
log says so with a second line whenever the two differ.

Root `npm run build` (`tsc`) does **not** produce the `caffeine` CLI binary. Build it once (after clone, clean, or
whenever `node_modules/.bin/caffeine` is missing) before generate/build:

```sh
npm run build:cli   # bun-compile @caffeinejs/cli + link node_modules/.bin/caffeine
# or: make build:cli
```

Then:

```sh
npm run build -w @caffeinejs/example-petstore   # prisma generate + caffeine generate modules + tsc
npm run db:migrate:dev -w @caffeinejs/example-petstore   # author/apply migrations
npm run db:seed -w @caffeinejs/example-petstore
npm start -w @caffeinejs/example-petstore
```

The generated module graph (`src/**/*.mod.gen.ts`) is **committed**, so a clone builds without running the CLI.
Re-run `npm run generate -w @caffeinejs/example-petstore` after adding, moving or removing a file that declares an
injectable, and commit what changes.

The payment tests that need a real PostgreSQL are skipped unless `POSTGRES_URL` names a server. They create a database
of their own there and drop it after, and never read `DATABASE_URL`. `make test-e2e` runs them too:

```sh
make postgres-up
POSTGRES_URL=postgres://caffeine@127.0.0.1:5432/caffeine \
  npm test -w @caffeinejs/example-petstore -- payments.repository.pg
```

## Devtools

The devtools listen on a server of their own, `127.0.0.1:9090` by default, and never on the port users reach.
With the application running (`make example:petstore`), start the UI that reads them:

```sh
make example:petstore-devtools   # http://127.0.0.1:9091
```

The endpoints answer JSON on their own too: `curl http://127.0.0.1:9090/devtools/routes`. In Docker, the devtools
listen on the container's loopback, so the host does not reach them. Set `devtools.host: 0.0.0.0` in
`config/application-docker.yaml` and publish the port only on a machine you trust.

## Out of scope / Limitations

This example deliberately covers only the parts of the specification that map cleanly onto current caffeine
capabilities. The following are **not** implemented:

- **SSE chat** (`POST /chat/completions`) — not implemented in this example; `SSE()` from `@caffeinejs/http` is the helper to build it with.
- **Webhooks / callbacks** on orders (`callbackOrder`, `orderProcessed`) — no callback machinery.
- **Order payment** as the specification shapes it (`POST /orders/:id/payment`) — it relies on polymorphic
  (`oneOf`/discriminator) payment sources. `POST /payments` takes a `method` instead (see
  [Payments and idempotency](#payments-and-idempotency)).
- **OAuth 2.0 device flow** and the full authorization-code/scopes matrix — auth is simplified to a single GitHub
  OAuth scheme whose claim mapper grants the `write:pets` role.
- **RFC 9457 problem+json** error bodies — this example's error handler emits `{ code, message, errors? }` (see
  `src/util/errors/`), not `application/problem+json`.
- **Rate-limit headers** (`RateLimit-*`), `x-codeSamples`, and hierarchical `tags`/`links`/tenant (`X-Tenant-ID`)
  isolation.

Notes:

- `GET /pets/` lists pets as `GET /pets` does, and `/pets/1/` is `/pets/1`: a trailing slash never makes another
  route.
- Passwords are stored in clear text to keep the example small — **never** do this in production; hash with
  argon2/bcrypt.
- The Order model follows the specification's `#/components/schemas/Order` (id, petId, userId, status,
  totalAmount, currency, timestamps); `totalAmount`/`currency` always come from the referenced pet, never from the
  request, since a payment charges the order's amount. It also records `ownerSub`, the signed-in customer who placed
  it, which the API never shows: only that customer reads, cancels or pays it. Every order is placed `PLACED`, and
  only a payment approves it. An order placed before owners were recorded has none, and no one can read, cancel or pay
  it.
