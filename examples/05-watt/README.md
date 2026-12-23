# Caffeine under Watt

Three Caffeine applications in one [Platformatic Watt](https://docs.platformatic.dev) runtime. Each is started
the way that suits it, and all of them answer Watt's health probes from their `ApplicationHealth`.

| Application | Kind            | Start mode                                                                                         |
| ----------- | --------------- | -------------------------------------------------------------------------------------------------- |
| `web`       | HTTP entrypoint | script — `main.ts` calls `run()`, and Watt takes over its `listen()`                               |
| `orders`    | HTTP, internal  | factory — `create()` returns the node:http server, and Watt serves it through its request listener |
| `worker`    | headless        | script, with `node.hasServer: false` in its `watt.json`                                            |

[`watt.ts`](watt.ts) is the part to copy: `registerWattChecks(app)` answers Watt's readiness and
liveness checks from the application's `ApplicationHealth`. `orders` also hands Watt its OpenAPI document with
`setOpenapiSchema`, for a Watt gateway to compose.

## Run

From the repository root:

```sh
make example:watt
```

That builds the framework packages and this example, then starts Watt on the compiled output: TypeScript sources do
not survive Node's type stripping, since their `.js` import specifiers point at files that do not exist. Stop it with
Ctrl+C, and every application closes in turn, the entrypoint first.

The target runs `wattpm` itself. `npm start` runs it too, and is what a container should run, where only npm receives
the signal. From a terminal, npm forwards Ctrl+C to Watt a second time, and Watt exits on a second signal without
closing its applications.

Then:

- `http://127.0.0.1:3042/shop/` is `web`, served under the base path its `watt.json` names, and `/shop/orders` goes
  through the runtime to the `orders` application.
- `http://127.0.0.1:9090/ready` and `/status` are Watt's probes, fed by every application's checks.
- `http://127.0.0.1:3042/shop/livez` is `web`'s own liveness, which ignores readiness.

`wattpm` runs the runtime and `@platformatic/node` each application. `@platformatic/globals` is Watt's typed API
for the rest: `watt.ts` registers the checks through it, and `web` reads its base path with it.

## Writing your own

### Choosing how it starts

- **Script mode for the entrypoint.** The entry calls `run()`, so the same file starts under Watt and under plain Node.
- **Factory mode for an internal application.** The entry exports `create()`, which calls `runHosted()`. It gets no
  port: Watt hands it requests in process. `runHosted()` opens no `.listener(...)` either, so an application that needs
  one uses script mode.
- **Script mode with `hasServer: false` for a worker** that has no HTTP server.

Give the entry module no default export. Watt looks for `build`, `create` and `close` on it when there is one, and
misses the named exports.

### Health probes

Watt starts its probe server only when the root `watt.json` has a `healthProbes` object or a `metrics` block.

- **Readiness:** point it at Watt's `/ready`, which passes once every application is ready.
- **Liveness:** Watt's `/status` also fails whenever `/ready` does, so one dependency that is down can restart the pod.
  Point it at the entrypoint's `/livez` instead, or mark the indicators of shared dependencies `critical: false`.
- **Startup:** Watt has no such probe. Use the entrypoint's `/startupz`, or `/ready` with a generous `failureThreshold`.

Watt waits 5 seconds for a check (`metrics.healthChecksTimeouts`). Keep the application's `probeDeadline`, 3 seconds by
default, below it.

### Shutting down

- **Export `close()` from every entry.** Watt sends a worker no signal. Without `close()`, nothing drains, no feature
  stops and no `OnDestroy` hook runs.
- **Fit in Watt's limit.** Watt gives each application 10 seconds to stop (`gracefulShutdown.application`), which
  Caffeine cannot see. Tell it with `.shutdown(s => s.terminationGracePeriod(10 * Second))`, and the shutdown timeout is
  derived from that. `Second` comes from `@caffeinejs/std/duration`.
- **Drain only the entrypoint.** Under Kubernetes the drain delay is 5 seconds by default. Nothing outside routes to an
  internal application or a worker, so set `.shutdown(s => s.drainDelay(0))` on those.

### Logging

Watt records Caffeine's console output as `info`, or as `error` when it goes to stderr, so a warning shows up as an
error. To keep the levels, pass Watt's logger, `getLogger()` from `@platformatic/globals`, as
`createWebApplication({ logger })`. Outside Watt, `getLogger()` throws unless it is given `{ throwOnMissing: false }`.
