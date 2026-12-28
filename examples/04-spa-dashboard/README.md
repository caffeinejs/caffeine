# 04 — SPA Dashboard (caffeine + a single-page application)

A single-page application and the API it talks to, on one origin, with one authentication scheme.
`@caffeinejs/static` serves files and nothing else, and every client route is a route the application wrote.

- **One authentication scheme for both halves** — `addCookie(...)`. Its session cookie is an encrypted JWT,
  `HttpOnly`, `SameSite=Lax`, so no token is ever in JavaScript and the browser attaches it to same-origin
  `fetch` by itself. The challenge adapts to the caller: a browser navigation is redirected, a `fetch` gets a
  status.
- **Three authorization tiers over one bundle** — public, signed in, and administrators. Each is one
  `authorize` on the application's own router.
- **Two hardcoded accounts** through the framework's credential flow: a `UserProvider`, `CredentialsService`
  and scrypt hashing, with no plaintext comparison anywhere.
- **Both route sources side by side** — `@Controller` classes for `/api/profile` and `/api/admin`, a
  programmatic `new Router()` for `/api/projects`. They compile identically.
- **CSRF protection by Fetch Metadata** — the framework's `csrf()`, which judges every unsafe request by
  `Sec-Fetch-Site` and `Origin`, so the client sends no token — and **security headers** with the framework's
  `helmet()`, written on every answer as it goes out, so they reach a 401 too.
- **A real front-end build**: esbuild, content-hashed asset names, then `buildStatic()`, which writes `br`, `gzip` and
  `zstd` variants of each file worth compressing to `.static-variants/`, and the manifest the static mount serves
  from.
- **OpenAPI** for the API, with the client routes deliberately absent from it.

## Architecture

```text
examples/04-spa-dashboard/
├── Dockerfile                one stage: build the workspace, build web/dist, run api/main.ts
├── docker-compose.yml        the whole example in a container, on :9010
├── web/                      the front end
│   ├── build.mjs             esbuild → web/dist, then gzip + brotli every file
│   ├── index.html            template; build.mjs substitutes the hashed names
│   ├── public/               favicon, robots.txt, sitemap.xml, manifest — copied verbatim
│   ├── src/main.js           History-API router, login form, fetch('/api/...')
│   └── dist/                 build output, gitignored — what the server serves
└── api/                      the server
    ├── app.ts                buildApp(container) — the testable factory
    ├── app.config.ts         the $t schema every SPA_* variable folds into
    ├── auth/                 the two accounts, and /auth/login · /logout · /me
    ├── profile/              @Controller('/api/profile')
    ├── projects/             new Router('/api/projects') — the programmatic half
    ├── admin/                @Controller('/api/admin'), behind a role
    └── spa/                  the static mount, the client routes, helmet
```

The only path that crosses the boundary is `api/spa/site.ts`, which points the mount at `web/dist`.

## The two rules that make a SPA work

**A path the application declared answers any client; a wildcard answers only a document request.** `/` and
`/index.html` are requests for the document itself, so `curl` and a load-balancer probe get the page.
`/pricing` is a fallback, so it is a page for a browser and a `404` for anything else — which is what keeps a
missing `/assets/main-ABC123.js` a real 404 instead of HTML under a JavaScript content type.

**The API owns its own misses.** One line — `new Router('/api').get('/', notFound).get('/*', notFound)` — covers a
router base and two controller bases, and every future one. Without it a browser typing `/api/typo` is handed the
application.

## Run it

One command, from the repository root:

```sh
make example:spa-dashboard
```

That builds the CLI, the workspace packages and the front-end bundle, then starts the server. Step by
step, it is:

```sh
npm install                                   # from the repository root
npm run build:cli                             # once: the module-graph generator
npm run build -w @caffeinejs/example-spa-dashboard
npm start -w @caffeinejs/example-spa-dashboard
```

Then open <http://127.0.0.1:9010> and sign in.

| Account | Password   | Roles            | Can reach               |
| ------- | ---------- | ---------------- | ----------------------- |
| `admin` | `admin123` | `admin`,`member` | everything              |
| `user`  | `user123`  | `member`         | everything but `/admin` |

## Run it (Docker)

```sh
docker compose -f examples/04-spa-dashboard/docker-compose.yml up --build
```

One service and no database: the image builds the workspace packages and the front-end bundle, then serves on
**<http://localhost:9010>** with the same two accounts. `SPA_SERVER__HOST` is `0.0.0.0` there — the schema
default `127.0.0.1` binds an interface nothing outside the container can reach.

Clones of this repository share this container unless each has a name: [CONTRIBUTING.md](../../CONTRIBUTING.md) says
how to name it and move its port.

The healthcheck polls the application's own `/readyz`, so `docker compose ps` calls the container healthy only
once it is accepting traffic, and unhealthy while it drains on `docker compose stop`.

`stop_grace_period: 30s` is load-bearing. On `SIGTERM` the application refuses readiness and then keeps
serving for its 5s drain delay before closing the socket, and Compose's own stop timeout is shorter than
that — without the line the container is `SIGKILL`ed mid-drain and exits `137`. Thirty seconds is also what
the framework assumes when nothing tells it otherwise, because a process cannot read its own grace period.

`CMD` execs `tsx` rather than running `npm start` for the same reason: npm does not forward `SIGTERM` to the
process it spawned, so the drain would never begin. `init: true` covers the other half, giving the container
a PID 1 that forwards signals and reaps orphans.

## Pages and endpoints

| Path                | Who          | What                                        |
| ------------------- | ------------ | ------------------------------------------- |
| `/`, `/about`       | anyone       | client routes, served as the shell          |
| `/login`            | anyone       | the sign-in form. Gating it would loop      |
| `/forbidden`        | anyone       | where a navigation lands on a 403           |
| `/dashboard`        | signed in    | reads `/api/profile`                        |
| `/projects`         | signed in    | reads `/api/projects`                       |
| `/admin`            | role `admin` | reads `/api/admin/users`                    |
| `/api/profile`      | signed in    | the principal                               |
| `/api/projects`     | signed in    | programmatic router, with schemas           |
| `/api/admin/users`  | role `admin` | the account directory                       |
| `/auth/login`       | anyone       | sets the session cookie                     |
| `/auth/logout`      | anyone       | clears the session cookie                   |
| `/auth/me`          | signed in    | the principal, for the client's own state   |
| `/openapi.json`     | signed in    | the document, `.secure('Cookie')`           |
| `/livez`, `/readyz` | anyone       | probes, exempt from authentication entirely |

Try the split that one scheme buys:

```sh
# a browser navigation is redirected; a fetch is told the status
curl -si -H 'sec-fetch-mode: navigate' -H 'sec-fetch-dest: document' localhost:9010/dashboard | head -1
curl -si -H 'accept: application/json' localhost:9010/api/profile | head -1

# a declared path answers any client, a wildcard does not
curl -si localhost:9010/ | head -1
curl -si localhost:9010/pricing | head -1

# the bundle is pre-compressed, and the compressed file is not a URL of its own
curl -si -H 'accept-encoding: br' localhost:9010/assets/main-*.js | grep -i content-encoding

# a form posted from another site is refused before anyone is authenticated; a client that is no browser is not
curl -si -X POST -H 'origin: https://evil.example' -H 'content-type: application/json' -d '{}' localhost:9010/auth/login | head -1
curl -si -X POST -H 'content-type: application/json' -d '{}' localhost:9010/auth/login | head -1
```

## Configuration

Every value has a default, so the example runs with nothing set. Copy `.env.example` to `.env` to override.

| Variable                   | Sets                                                           |
| -------------------------- | -------------------------------------------------------------- |
| `SPA_SERVER__HOST/PORT`    | what the server listens on                                     |
| `SPA_LOG__LEVEL`           | the log level                                                  |
| `SPA_AUTH__SESSION_SECRET` | seals the session cookie. At least 32 characters               |
| `SPA_AUTH__SECURE_COOKIE`  | `true` behind TLS. On plain http a Secure cookie never returns |

## Security notes

- **No token in JavaScript.** The session is an `HttpOnly` cookie, which is the argument for this shape over a
  bearer token in `localStorage`: a cross-site script cannot read it.
- **CSRF is layered on `SameSite=Lax`, not replaced by it.** `Lax` is scoped to the _site_ rather than the
  origin — a sibling subdomain is same-site — it exempts top-level `GET` navigations, and it does nothing in a
  client that does not enforce it. So `csrf()` judges every unsafe request by what the browser says of where it
  came from, `Sec-Fetch-Site` and `Origin`, which no page can forge: a cross-site or same-site request is refused
  with `ERR_CSRF_CROSS_ORIGIN` before its body is read, a same-origin one passes with no token, and a client that
  sends neither header is no browser and carries no victim's cookies.
- **Signing out clears the session cookie**, through the cookie scheme's `revoke`. There is no second cookie to
  clear.
- **Content-Security-Policy** is stated rather than inherited. `upgrade-insecure-requests` is off because this
  demo runs over plain http, where it would rewrite every subresource to `https:` on any host that is not
  localhost; behind TLS, drop that override. `Strict-Transport-Security` needs none: `helmet()` writes it on
  HTTPS answers only.

## Out of scope

Deliberately absent, so the example stays about serving a single-page application:

- a service worker or offline cache — a second lifecycle with nothing to do with the framework;
- server-side rendering — [`03-petstore`](../03-petstore) covers `@caffeinejs/html`;
- refresh-token rotation (`addRefreshTokens` exists, and doubles the auth surface);
- a database, i18n, and a front-end framework.

Notes:

- The icons are SVG so every file here stays text and reviewable. A real site adds a binary `favicon.ico` for
  older clients, at `/favicon.ico`; nothing about the mount changes.
