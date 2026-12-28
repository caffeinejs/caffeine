# Benchmarks

Private workspace. Nothing here is published.

## Running

```sh
make bench:<name>   # builds the framework and the fixtures, then runs
```

`make bench` lists the names. `npm run bench:<name> -w @caffeinejs/benchmarks` runs without building: it uses
whatever is in `dist/`, so after editing a fixture or a framework package, build first or the old code is what
gets measured.

`bench:request` and `bench:request:bun` also build the Go and Rust servers, on both commands, and print the version of
each toolchain. They need `go` and `cargo` on the `PATH`. Without one of them, that server is skipped and named under the
results table.

Close everything else on the machine before a timing run, and do not run two benchmarks at once.

## What each one isolates

| Name                           | Measures                                                                            |
| ------------------------------ | ----------------------------------------------------------------------------------- |
| `helloworld`                   | Routing and serialization floor: one `GET` returning a small object                 |
| `request`                      | A validated `POST`: params, query, body, headers, a hook; also in Go and Rust       |
| `request:bun`                  | `request` on Bun, on a framework's Bun server where it has one; also in Go and Rust |
| `mixedscopes`                  | `request` with a response schema, plus one request-scoped dependency                |
| `authn`                        | JWT bearer verification and a role check                                            |
| `caching`                      | A 16 KB JSON `GET` served from each framework's response cache, and uncached        |
| `fastify`                      | The server alone against its fetch-style routing plugin                             |
| `fetchy`                       | One JSON `POST` through fetchy and through other HTTP clients                       |
| `fetchy:overhead`              | fetchy's own cost per call, over a transport that answers from memory               |
| `fetchy:bun`                   | `fetchy` with the clients on Bun                                                    |
| `startup`                      | Process start to listening, and bootstrap alone, for one six-module app             |
| `memory`                       | Heap held by that app once built, over an empty process                             |
| `testing`                      | Building an app, serving one request in-process, and closing it                     |
| `di`, `di-compile`             | Container resolution and binding; `compile()` and boot at 200–2000 bindings         |
| `di-compare`, `di-perf`        | Resolution against other containers                                                 |
| `aspect`                       | A woven method call against a plain one                                             |
| `resilience`                   | Strategy overhead around a no-op operation                                          |
| `config-read`, `config-reload` | One configuration read on a request path; one reload of a 448-leaf tree             |
| `static`, `static:startup`     | Files from a built manifest against `@fastify/static`; `bootstrap()` at 5,000 files |

## Load benchmarks

`helloworld`, `request`, `request:bun`, `mixedscopes`, `authn`, `caching`, `fastify` and `static` share `load-harness.ts`.

- Every server runs in its own process, with `NODE_ENV=production`: under the Node binary running the harness, under Bun
  in `request:bun`, and as a compiled binary for the Go and Rust servers of both.
- Rounds are interleaved and rotated: each round runs every server once and starts one server later than the
  round before. The table reports the median round, with the minimum and maximum beside it. If two rows'
  ranges overlap, the run does not separate them.
- The load generator runs in worker threads, not on the harness thread.
- A run with any response outside its expected status class (2xx, or 3xx for a revalidation), or with none in
  it, fails the benchmark. Connection errors and timeouts fail it once they
  pass `BENCH_MAX_FAILURES`; below that they are reported under the table.
- A port already in use fails the benchmark. The harness does not kill the process holding it.

| Variable             | Default            | Meaning                                                |
| -------------------- | ------------------ | ------------------------------------------------------ |
| `BENCH_SMOKE`        | `0`                | `1` for a smoke run: defaults of 1 round, 0s, 1s       |
| `BENCH_SERVERS`      | all                | Servers to run, by table name, separated by `;`        |
| `BENCH_ROUNDS`       | `3`                | Rounds per server                                      |
| `BENCH_WARMUP`       | `5`                | Seconds of unmeasured load                             |
| `BENCH_DURATION`     | `10`               | Seconds of measured load                               |
| `BENCH_CONNECTIONS`  | cores × 8, min 8   | Open connections                                       |
| `BENCH_PIPELINING`   | `8`                | Pipelined requests per socket                          |
| `BENCH_WORKERS`      | cores − 2, max 4   | Load generator threads                                 |
| `BENCH_TIMEOUT`      | `10`               | Seconds a connection may go without a response         |
| `BENCH_MAX_FAILURES` | `BENCH_PIPELINING` | Failed requests a run may report and still be accepted |

A smoke run, `BENCH_SMOKE=1 make bench:request`, checks in seconds that every server starts and answers, within
the `BENCH_MAX_FAILURES` budget. An explicit `BENCH_ROUNDS`, `BENCH_WARMUP` or `BENCH_DURATION` still wins over it. Its numbers compare
nothing.

`BENCH_CONNECTIONS` × `BENCH_PIPELINING` is the window of outstanding requests, and it follows the cores
because the load generator, the harness and a single-threaded server share the machine. A window wide enough
to queue measures the queue: on an 8-core machine at 1,000 outstanding requests the slowest fixture here
served 16% fewer requests per second than at 512, and its worst response was 3.9s rather than 846ms.
Autocannon gives up on a whole connection at once, costing one request per pipelining slot, which is why one
starved connection is the default failure budget.

CI pins `BENCH_CONNECTIONS=32`, `BENCH_PIPELINING=8` and `BENCH_TIMEOUT=30`, so two runs stay comparable when
GitHub changes the runner. Numbers from a shared runner compare within a run, not across machines.

A fixture added to a load benchmark does the same work as its neighbours: the same validation, the same
response schema, the same hooks. `npm run test:fixtures -w @caffeinejs/benchmarks` checks that each one answers
correctly; CI runs it before any benchmark.

In `request` and `request:bun`, an `(AsyncLocalStorage)` row does the work of its plain row and also keeps the request
id in AsyncLocalStorage, where the handler reads it back. Caffeine has no such row because every request it serves
already runs in AsyncLocalStorage. NestJS has a `request scoped` row instead: it builds the controller and one
dependency on every request, and uses no AsyncLocalStorage of its own.

In `request` and `request:bun`, `go (net/http)` and `rust (axum)` do the work of the other rows, and each uses every
core, as it does when deployed with its default settings. A Node or Bun row is one process running JavaScript on one
thread, so these two rows compare deployments, not the cost of one request. They also share the cores with the load
generator: read their numbers as a floor. When the two are close, the machine may be the limit rather than either server.

In `caching`, the three caches are not the same work by design: NestJS's interceptor stores the handler's return
value and serializes it again on every hit, with no `Cache-Control`, `ETag` or `Age`; Caffeine stores the
serialized bytes and replays them with those headers; Hono's middleware stores the whole response in the Web
Cache API and replays it with the `Cache-Control` it set, and no `ETag` or `Age`. That difference is what each
framework ships.

Node has no Web Cache API, and without one Hono's middleware caches nothing. Both Hono fixtures install
undici's in-memory `caches` and, because it accepts only undici's own `Response`, undici's fetch globals too.

## Microbenchmarks

These use mitata and run with `--expose-gc`.

- Consume every result with `do_not_optimize`, or V8 can drop the call. mitata marks a case it suspects was
  eliminated with `!`.
- Keep state out of the timed region and bounded across iterations: a container or counter that grows per
  iteration makes every later case depend on the ones before it.
- Compare within a `summary()` group only. Cases in different groups measure different things.

## HTTP clients

`fetchy` sends one call through fetchy on its default `fetch` transport and on undici, and through `fetch`, `undici`,
`axios`, `got`, `ky`, `ofetch` and the client Orval generates. The server runs in its own process. The clients share
one process and run through mitata, `CONCURRENCY` requests at a time.

The call is `POST /accounts/{accountId}/items/{id}?filter=...&limit=...` with an `x-request-id` header and a JSON
body. Each call gets its own signal, which aborts it after 10 seconds. Each client runs one request hook of its
library that sets `authorization`: an interceptor, a hook, or Orval's `fetchy/custom_fetch.ts` mutator. `fetch` has
no hooks, so a wrapper sets it there. fetchy's and ky's own 10 second timeouts stay on, as they ship.

The server answers 400 to any other request and prints why on its stderr. Before warm-up, every client sends one
call, and the run stops unless the client returned the body the server sends.

`fetchy:bun` runs the same clients under Bun, with the server still on Node, so only the client runtime differs.
fetchy runs on its default transport, which on Bun is Bun's native `fetch`. `undici` and `fetchy (undici)` are left
out, because Bun replaces the `undici` package with a built-in module of its own.

| Variable      | Default | Meaning                                                |
| ------------- | ------- | ------------------------------------------------------ |
| `PORT`        | `3100`  | Port of the benchmark server                           |
| `CONCURRENCY` | `64`    | Requests in flight per iteration                       |
| `WARMUP`      | `200`   | Unmeasured rounds of `CONCURRENCY` requests per client |

Bun's `fetch` keeps at most 64 idle connections, shared by every host, and no setting raises it. Above 64, every
round on Bun opens new connections, so the `fetch`-based rows measure connection setup and the run uses up the local
ports. Both runs default to 64 so their rows stay comparable.

A port already in use fails the benchmark: the run would otherwise measure whatever holds it.

A fresh process keeps getting faster for roughly its first 15,000 requests, whichever client sends them, so every
client is warmed before any is measured. Without it, the client that runs first reads several milliseconds slower
than it is.

To add a client, write `fetchy/clients/<name>.ts` exporting a `BenchClient` whose `request(signal)` sends that call
through the library's own request hook and resolves with the parsed response body, and add it to
`fetchy/clients/index.ts`.

`fetchy:overhead` sends the same call through a transport that answers one prepared response from memory, so no
socket and no server take part. Only its `fetchy (method + interceptor)` row runs the interceptor. `control` awaits
that transport and parses the body without fetchy. Every row makes the caller's signal, so each fetchy row minus
`control` is what fetchy itself costs per call, which the network hides in `fetchy`. Its `dispatch` groups
measure only how a call reaches a client's invoker, against the own property `create()` defined before symbol
dispatch; they read fetchy's internal keys off a client, which application code must not do.

The Orval client is generated from `fetchy/openapi.yaml` and committed. After changing the spec, regenerate it with
`npm run bench:fetchy:generate -w @caffeinejs/benchmarks`. Orval runs in `fetch` mode through
`fetchy/custom_fetch.ts`, so it reaches the same server as the other clients.

## CI

`.github/workflows/bench.yml` runs one benchmark on demand. Runners are shared: compare rows within a run, not
numbers across runs. Different benchmarks run side by side, each on its own runner; starting the same one again on
the same branch cancels the run in progress.

On CI, `request` fails when Go or Rust is missing instead of skipping its server.

A load benchmark takes about 50 seconds per server. To run fewer, set the `servers` input, which sets
`BENCH_SERVERS`, such as `caffeine; fastify; nestjs (node)`. Name every server you want to compare in one run.
