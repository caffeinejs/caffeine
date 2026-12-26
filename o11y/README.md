# @caffeinejs/o11y

OpenTelemetry for CaffeineJS applications, built on the official `@opentelemetry/api`. The `O11y` feature starts the
OpenTelemetry SDK the application builds, and with `o.manageLifecycle()` shuts it down; the HTTP plugin records a span per
request, one for each of its hooks and guards and for its handler, and one measurement; `@Traced()` puts a method in a span of its own, `@Counted(...)` adds to a counter each time a method
completes, `@InFlightCounted(...)` counts the calls in flight, and `@Timed(...)` records how long each call takes.
Nothing is instrumented unless you ask for it.

```sh
npm install -E @caffeinejs/o11y @opentelemetry/api
```

| Import from             | What                                                                                                                                                                                                               |
| ----------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `@caffeinejs/o11y`      | The `O11y()` feature, `Telemetry`, the `TelemetrySDK` type, `ErrTelemetrySDKRegistered`                                                                                                                            |
| `@caffeinejs/o11y/http` | `o11y()`, `@RouteTelemetry(...)`, `traceCorrelationID`, the `TelemetryRouteConfig` type, with `@caffeinejs/http` installed                                                                                         |
| `@caffeinejs/o11y/aop`  | `@Traced()`, `@Counted(...)`, `@InFlightCounted(...)`, `@Timed(...)`, the `TracedOptions`, `CountedOptions`, `InFlightCountedOptions`, `TimedOptions`, `TelemetryDecorator` and `ReusableTelemetryDecorator` types |

## The `O11y` feature

Build the SDK with your own settings in the feature's configure callback, which receives the application's
configuration, and hand it over with `o.sdk(...)`:

```ts
import { O11y } from '@caffeinejs/o11y'
import { NodeSDK } from '@opentelemetry/sdk-node'

app.install(
  O11y((o, { config }) =>
    o
      .sdk(
        new NodeSDK({
          serviceName: config.app.name,
        }),
      )
      .manageLifecycle(),
  ),
)
```

If your process already starts an SDK, see [An SDK you already start](#an-sdk-you-already-start).

| Builder method               | What it sets                                                                        |
| ---------------------------- | ----------------------------------------------------------------------------------- |
| `o.sdk(sdk)`                 | The SDK to start: any object with `start()` and `shutdown()`                        |
| `o.manageLifecycle()`        | Hands the SDK's shutdown, and the clearing of its registrations, to the application |
| `o.tracerProvider(provider)` | Where tracers come from. Unset, the provider registered with the OpenTelemetry API  |
| `o.meterProvider(provider)`  | Where meters come from. Unset, the provider registered with the OpenTelemetry API   |

Lifecycle:

- The SDK starts when the container initializes. A `start()` that returns a promise is awaited, and `bootstrap()`
  rejects with what it throws or rejects with.
- The feature registers nothing with the OpenTelemetry API itself: the SDK does.
- Shutting the SDK down and clearing what it registered are yours, unless `o.manageLifecycle()` hands them to the application:
  - Managed, the SDK is shut down when the application closes, after the server has stopped, and what it registered
    with the OpenTelemetry API is then cleared, whoever owns it by then, so an application booted in the same process
    after this one has closed exports through its own SDK. A failing shutdown is logged as a warning and does not fail
    `app.close()`. An SDK whose start fails is shut down and cleared before `bootstrap()` rejects.
  - Unmanaged, the application never shuts the SDK down or clears its registrations, a failed start included.
- Start-up fails with `ErrTelemetrySDKRegistered` when an SDK is given and the OpenTelemetry API already holds a tracer
  provider, a meter provider or another owner's context manager: the SDK could not register its own, and a managed one
  would clear the other owner's when it closes.
- Without an SDK, closing leaves everything registered with the OpenTelemetry API in place.
- Managed, what the container creates before `Telemetry` is destroyed after the SDK has shut down: install `O11y`
  first.

### An SDK you already start

When the SDK starts before the application, such as from a file loaded with `node --import ./instrumentation.mjs`, install
the feature without `o.sdk(...)`:

```ts
app.install(O11y()).use(o11y())
```

It records through the providers and the context manager that SDK registered. The SDK stays yours to shut down.

### Context manager

A request's span is made active through the context manager registered with the OpenTelemetry API, whichever it is.
`NodeSDK` registers one by default. To use your own:

- with `o.sdk(...)`, pass it to the SDK: `new NodeSDK({ contextManager })`;
- without, register it before the application starts: `context.setGlobalContextManager(contextManager)`.

OpenTelemetry holds one per process, so applications in the same process share it.

### Providers without an SDK

To use providers you build yourself, pass them to the builder and register a context manager, here the one of
`@opentelemetry/context-async-hooks`:

```ts
import { context } from '@opentelemetry/api'
import { AsyncLocalStorageContextManager } from '@opentelemetry/context-async-hooks'

context.setGlobalContextManager(new AsyncLocalStorageContextManager().enable())

app.install(O11y(o => o.tracerProvider(tracerProvider).meterProvider(meterProvider)))
```

## `Telemetry`

The feature binds `Telemetry`. Inject it to record your own signals:

| Member         | What it returns                                                                   |
| -------------- | --------------------------------------------------------------------------------- |
| `tracer(name)` | A tracer from the feature's tracer provider, else the one registered with the API |
| `meter(name)`  | A meter from the feature's meter provider, else the one registered with the API   |
| `traceID()`    | The trace id of the span active in the current continuation; `undefined` for none |

A provider registered with the API is read on each call, so one the SDK registers after the binding is created is used.

## HTTP: `@caffeinejs/o11y/http`

```ts
import { o11y } from '@caffeinejs/o11y/http'

app.install(O11y(o => o.sdk(sdk))).use(o11y())
```

`o11y()` records each request of the scope it is used in. Its span covers the request from `onRequest` on, the hooks of
plugins registered before it included. On a server it also covers requests no route matched; each listener needs its own `.use(o11y())`. Of two
`o11y()` over one route, such as one on the server and one on a router, or two on one server for a request no route
matched, the first registered records it.

Beside an SDK instrumentation of incoming HTTP requests (`@opentelemetry/instrumentation-http`), the SDK's span takes
the route. Under it, the span of `o11y()` is an `INTERNAL` child, or a `SERVER` span when the SDK hands an invalid or
remote one (`requireParentforIncomingSpans`). The SDK records the duration through the meter provider its
instrumentation is given, so `durationBuckets(...)` and the `aborted` error type do not apply there. A request the SDK
ignores is traced by neither, and measured by `o11y()` when the route's metrics are on.

Cooperation assumes the HTTP RPC metadata active on a native request is that request's: a native server started inside
an instrumented request is not supported.

### What one request records

Beside `@opentelemetry/instrumentation-http`, the server span and the duration are the SDK's, and the span below is its
child.

One `SERVER` span:

| Field                          | Value                                                                                                                 |
| ------------------------------ | --------------------------------------------------------------------------------------------------------------------- |
| Name                           | `METHOD /route/template`, or the method alone when no route matched; `HTTP` in place of a method recorded as `_OTHER` |
| `http.request.method`          | The method, or `_OTHER` for one outside the known set                                                                 |
| `http.request.method_original` | The method sent, only when it was recorded as `_OTHER`                                                                |
| `http.route`                   | The route template with the base path, when a route matched                                                           |
| `url.path`                     | The path with the base path, without the query string                                                                 |
| `url.scheme`                   | `http` or `https`                                                                                                     |
| `http.response.status_code`    | The status the answer went out with                                                                                   |
| `error.type`                   | On a 5xx: the error's `name`, or the status when nothing was thrown                                                   |
| Status and events              | On a 5xx: status `ERROR` and the error recorded as an exception                                                       |

A 4xx leaves the status unset and records no exception. The query string, headers and bodies are never recorded. A
streamed body whose source fails after the head has gone out is recorded with the status that went out: the failure
adds no status and no `error.type` of its own.

One `http.server.request.duration` measurement, a histogram in seconds, with `http.request.method`, `http.route`,
`url.scheme`, `http.response.status_code` and, on a 5xx, `error.type`. The span and the measurement cover the same
interval when both are this plugin's, so the time an exporter spends on that span is in neither. Without
`o.meterProvider(...)`, a meter provider registered with the OpenTelemetry API after start-up is picked up by the next
measured request.

Under the span of the request, one span for each hook, each guard and the handler:

```text
GET /pets/:id
  onRequest cors
  onRequest authentication
  guard TenantGuard
  handler
    PetsRepository.get
  onSend cors
```

| Field        | Value                                                                                                                                               |
| ------------ | --------------------------------------------------------------------------------------------------------------------------------------------------- |
| Name         | `handler`, `guard <name>`, or the point of the hook and its name: that of the function, the controller's method, or the class or token of the guard |
| `error.type` | When it threw: the error's `name`                                                                                                                   |
| Status       | `ERROR` when it threw, unless it threw an `ErrHTTP` below 500, such as a 403. The exception is on the span of the request                           |

A function with no name is recorded as `anonymous`: pass `function loadTenant(ctx) {}` rather than an arrow function to
find it in a trace. Not recorded: the body and its validation, a `.vars(...)` function, and the hooks of a request no
route matched. They show as time between two spans. A plugin that replaces a route's handler after `o11y()` drops the
handler's span.

A hook, a guard and the handler run with their own span as the active one: an attribute set on the active span goes on
it, and a span started there is its child, in work left running after the answer has gone too. The span of the request is
the active one everywhere else: while a generator the handler returned is read, in trailers and in the teardown of the
request scope. Which span is active in the `pull` of a `ReadableStream` is not fixed. A handler that answers through the
context instead, such as with `ctx.body(value)`, may send the answer under its own span.

An incoming `traceparent` is continued through the propagator the SDK registered. A context active where the server was
called, such as around `app.request()` or where it started listening, is not: only an SDK instrumentation's
server span is. A route that is not traced runs in whatever context was active there.

### Switches

Application-wide, on the plugin. All are on by default:

| Method        | What it turns off with `false`                                             |
| ------------- | -------------------------------------------------------------------------- |
| `o.tracing()` | Every span                                                                 |
| `o.metrics()` | The duration                                                               |
| `o.hooks()`   | The spans of the hooks and guards. The request and its handler keep theirs |

```ts
app.use(o11y(o => o.hooks(false)))
```

Per route, with the `telemetry` route option, or `@RouteTelemetry(...)` on a controller or a method, over the plugin's
settings member by member. `false` records nothing for the route, `true` everything. A method's own replaces its
controller's whole:

```ts
import { Controller, Get, Router } from '@caffeinejs/http'
import { RouteTelemetry } from '@caffeinejs/o11y/http'

new Router('/health').config({ telemetry: false }).get('/', () => 'ok')
new Router('/orders').config({ telemetry: { metrics: false } }).get('/', () => [])

@Controller('/')
class HomeController {
  @Get('/')
  @RouteTelemetry(false)
  home() {}
}
```

With tracing off application-wide, `{ telemetry: { tracing: true } }` traces only the routes that ask.

The health probes of `healthProbes()` are routes too. Leave them out with their route options:

```ts
app.use(healthProbes(p => p.routeOptions({ telemetry: false })))
```

### Duration buckets

`o.durationBuckets(...)` sets the bucket boundaries of `http.server.request.duration`, in ascending order. Unset, they are
those of the HTTP semantic conventions, 5 ms to 10 s:

```ts
import { Millisecond, Second } from '@caffeinejs/std/duration'

app.use(o11y(o => o.durationBuckets([10 * Millisecond, 100 * Millisecond, 1 * Second, 30 * Second])))
```

- Give every `o11y()` on one meter provider the same boundaries: they share one histogram, and only one set is used.
- A View that sets an aggregation, or a metric reader's own when no View matches, wins over them.

### `traceresponse`

A traced answer carries a W3C `traceresponse` header, `00-<trace id>-<span id>-<flags>`, so a client can find the trace
of its request. An answer whose span the server did not make, such as the caller's own carried through with no tracer
provider registered, carries none.

### Trace id as the correlation ID

`traceCorrelationID` makes the trace id of a traced request its correlation ID: `ctx.req.id`, the `reqId` of the
framework's log lines and the `correlation_id` of a problem. A server's `requestIDHeader` wins when the request carries
a non-empty one. A request with no trace when its ID is first read gets a random UUID.

```ts
import { traceCorrelationID } from '@caffeinejs/o11y/http'

app.correlationID(traceCorrelationID)
```

## AOP: `@caffeinejs/o11y/aop`

The decorators reach methods of classes the container builds, with the `O11y` feature installed. On a static or a
private method, which is never woven, each throws `ErrInvalidDecorator` when the class is defined.

### `@Traced()`

`@Traced()` runs a method in a span that is a child of the span active when it is called, named
`ClassName.methodName`, or the method's name alone when the class has none that can be read, or the name given. What the
method throws, or rejects with, is recorded with status `ERROR` and reaches the caller unchanged. What it returns
reaches the caller as follows:

| The method returns   | The caller gets                                                   | The span ends                                                                                                 |
| -------------------- | ----------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------- |
| A value              | The value                                                         | When the method returns                                                                                       |
| A `Promise`          | A promise of the same outcome                                     | When it settles                                                                                               |
| A `Promise` subclass | The very same object, its own methods included                    | When it settles. Observing it calls its `then`, which starts a lazy one, and counts as handling its rejection |
| Any other thenable   | The same object, never subscribed to, so lazy work does not start | When the method returns                                                                                       |

A failure to record the span, such as a span processor that throws, goes to the OpenTelemetry diagnostics logger, in a
line that names the class and the method, such as `of "Orders.place"`, and never reaches the caller.

```ts
import { Traced } from '@caffeinejs/o11y/aop'

class PetsRepository {
  @Traced()
  async list(): Promise<Pet[]> {
    // ...
  }

  @Traced({ name: 'pets.count' })
  async count(): Promise<number> {
    // ...
  }
}
```

| Option       | Default                | What it sets                                                                                       |
| ------------ | ---------------------- | -------------------------------------------------------------------------------------------------- |
| `name`       | `ClassName.methodName` | The span's name                                                                                    |
| `kind`       | `SpanKind.INTERNAL`    | The span's kind                                                                                    |
| `attributes` | None                   | Attributes the span starts with: an object, or a function of the call's arguments that returns one |

Each span carries these attributes. An attribute of either name in the options is dropped:

| Attribute            | Value                                                                                       |
| -------------------- | ------------------------------------------------------------------------------------------- |
| `code.function.name` | `ClassName.methodName`, or the method's name alone when the class has none that can be read |
| `error.type`         | On a failure: the error's `name`, or `_OTHER` when it has none                              |

- `attributes` is called before the method runs, with the arguments of the call, and for a span that is then not sampled
  too, so a sampler sees them. When it throws, the span starts without them, and the failure goes to the OpenTelemetry
  diagnostics logger and never reaches the caller.
- To reuse one, keep it in a constant: `const traced = Traced({ name: 'shop.call' })`, then `@traced` on each method. Each
  span has its own `code.function.name`. A callback kept this way names its parameters, such as
  `(order: Order) => ({ 'shop.order.channel': order.channel })`, and the decorator goes on methods whose arguments it can
  take.

### `@Counted(options)`

`@Counted(...)` adds to an OpenTelemetry counter each time a call of the method completes: when it returns or throws, or,
for a promise, when it settles. A failed call is counted too, and its error reaches the caller unchanged.

```ts
import { Counted } from '@caffeinejs/o11y/aop'

class Shop {
  @Counted({
    name: 'shop.orders',
    unit: '{order}',
    attributes: order => ({ 'shop.order.channel': order.channel }),
  })
  async place(order: Order): Promise<void> {
    // ...
  }

  @Counted({ name: 'shop.items', unit: '{item}', value: items => items.length })
  restock(items: Item[]): void {
    // ...
  }
}
```

| Option        | Default  | What it sets                                                                                            |
| ------------- | -------- | ------------------------------------------------------------------------------------------------------- |
| `name`        | Required | The counter's name                                                                                      |
| `description` | None     | The counter's description                                                                               |
| `unit`        | None     | What is counted, such as `{order}`                                                                      |
| `errorsOnly`  | `false`  | Counts only the calls that throw or reject                                                              |
| `attributes`  | None     | Attributes added to each measurement: an object, or a function of the call's arguments that returns one |
| `value`       | 1        | How much one call adds: a function of the call's arguments that returns a finite number of 0 or more    |

Each measurement carries these attributes. An attribute of either name in the options is dropped:

| Attribute            | Value                                                                                       |
| -------------------- | ------------------------------------------------------------------------------------------- |
| `code.function.name` | `ClassName.methodName`, or the method's name alone when the class has none that can be read |
| `error.type`         | On a failure: the error's `name`, or `_OTHER` when it has none                              |

- `attributes` and `value` are called when the call completes, with its arguments as the method left them, and only for a
  call that is counted.
- When `attributes` throws, the call is counted without them. When `value` throws, or gives a negative or non-finite
  number, nothing is added. These failures, and any other failure to record, go to the OpenTelemetry diagnostics logger,
  in a line that names the class and the method, such as `of "Orders.place"`, and never reach the caller.
- Methods that share a `name` add to one counter. Give them the same `unit` and `description`: with another unit the SDK
  exports two metrics of one name.
- To reuse one, keep it in a constant: `const counted = Counted({ name: 'shop.orders' })`, then `@counted` on each method.
  A callback kept this way names its parameters, such as `(order: Order) => order.items.length`, and the decorator goes on
  methods whose arguments every callback can take.
- Each distinct set of attribute values is a series of its own. Leave out values with no bound, such as a user id.
- A returned `Promise` subclass or other thenable is handled as in the table of `@Traced()`. A thenable that is not a
  `Promise` counts as a success when the method returns it.
- With `@Traced()` on the same method, the call is counted inside the span.
- With a decorator of `@caffeinejs/resilience` on the same method, each attempt is counted: a retried call adds once per
  attempt, a call a circuit breaker refuses adds nothing, and one a fallback recovers counts as a failure.

### `@InFlightCounted(options)`

`@InFlightCounted(...)` counts the calls of the method in flight, in an OpenTelemetry up-down counter: it adds 1 when the
method is called, and takes it away when the call returns or throws, or, for a promise, when it settles. The call's error
reaches the caller unchanged.

```ts
import { InFlightCounted } from '@caffeinejs/o11y/aop'

class Shop {
  @InFlightCounted({
    name: 'shop.active_orders',
    unit: '{order}',
    attributes: order => ({ 'shop.order.channel': order.channel }),
  })
  async place(order: Order): Promise<void> {
    // ...
  }
}
```

| Option        | Default  | What it sets                                                                                            |
| ------------- | -------- | ------------------------------------------------------------------------------------------------------- |
| `name`        | Required | The counter's name                                                                                      |
| `description` | None     | The counter's description                                                                               |
| `unit`        | None     | What is counted, such as `{order}`                                                                      |
| `attributes`  | None     | Attributes added to each measurement: an object, or a function of the call's arguments that returns one |

Each measurement carries this attribute. An attribute of that name, or of `error.type`, in the options is dropped:

| Attribute            | Value                                                                                       |
| -------------------- | ------------------------------------------------------------------------------------------- |
| `code.function.name` | `ClassName.methodName`, or the method's name alone when the class has none that can be read |

- `attributes` is called before the method runs, with the arguments of the call. The call ends under the attributes it
  started with, whatever the method changes in them.
- When `attributes` throws, or holds a value `structuredClone` cannot copy, such as a function, the call is counted
  without them. This failure, and any other failure to record, goes to the OpenTelemetry diagnostics logger, in a line
  that names the class and the method, such as `of "Orders.place"`, and never reaches the caller.
- Methods that share a `name` add to one counter. Give them the same `unit` and `description`: with another unit the SDK
  exports two metrics of one name.
- Give `@InFlightCounted` a `name` other than that of `@Counted` or `@Timed`: with one name the SDK exports two metrics of
  one name.
- A promise that never settles stays counted.
- A generator or a stream is in flight until the method returns it, and is not counted while it produces.
- Each distinct set of attribute values is a series of its own. Leave out values with no bound, such as a user id. Past the
  SDK's cardinality limit, a call may be added to one series and taken away from another, which leaves both wrong.
- An override without `@InFlightCounted` is counted with the options of the method it overrides. It needs an
  `@InFlightCounted` of its own when it accepts arguments the inherited `attributes` callback cannot take.
- To reuse one, keep it in a constant: `const inFlight = InFlightCounted({ name: 'shop.active_orders' })`, then
  `@inFlight` on each method. A callback kept this way names its parameters, such as
  `(order: Order) => ({ 'shop.order.channel': order.channel })`, and the decorator goes on methods whose arguments it can
  take.
- A returned `Promise` subclass or other thenable is handled as in the table of `@Traced()`. A thenable that is not a
  `Promise` is in flight until the method returns it.
- With `@Traced()` on the same method, `attributes` is called inside the span. With `@Timed(...)`, it is called outside the
  time `@Timed(...)` measures.
- With a decorator of `@caffeinejs/resilience` on the same method, each attempt is counted, not each call: a call is not in
  flight while it waits for a retry or in the queue of a bulkhead. An attempt a time limiter gave up on is in flight until
  the method settles.

### `@Timed(options)`

`@Timed(...)` records how long each call of the method takes, in seconds, in an OpenTelemetry histogram: until it returns
or throws, or, for a promise, until it settles. A failed call is measured too, and its error reaches the caller
unchanged.

```ts
import { Timed } from '@caffeinejs/o11y/aop'
import { Millisecond, Second } from '@caffeinejs/std/duration'

class Shop {
  @Timed({
    name: 'shop.order.duration',
    attributes: order => ({ 'shop.order.channel': order.channel }),
    durationBuckets: [10 * Millisecond, 100 * Millisecond, 1 * Second],
  })
  async place(order: Order): Promise<void> {
    // ...
  }
}
```

| Option            | Default      | What it sets                                                                                            |
| ----------------- | ------------ | ------------------------------------------------------------------------------------------------------- |
| `name`            | Required     | The histogram's name                                                                                    |
| `description`     | None         | The histogram's description                                                                             |
| `attributes`      | None         | Attributes added to each measurement: an object, or a function of the call's arguments that returns one |
| `durationBuckets` | 5 ms to 10 s | The histogram's bucket boundaries, in ascending order                                                   |

Each measurement carries these attributes. An attribute of either name in the options is dropped:

| Attribute            | Value                                                                                       |
| -------------------- | ------------------------------------------------------------------------------------------- |
| `code.function.name` | `ClassName.methodName`, or the method's name alone when the class has none that can be read |
| `error.type`         | On a failure: the error's `name`, or `_OTHER` when it has none                              |

- `attributes` is called when the call completes, with its arguments as the method left them, and the time it takes is not
  measured.
- When `attributes` throws, the call is measured without them. This failure, and any other failure to record, goes to the
  OpenTelemetry diagnostics logger, in a line that names the class and the method, such as `of "Orders.place"`, and never
  reaches the caller.
- Methods that share a `name` record in one histogram. Give them the same `description` and `durationBuckets`: only one
  set of boundaries is used.
- A View that sets an aggregation, or a metric reader's own when no View matches, wins over `durationBuckets`.
- Give `@Timed`, `@Counted` and `@InFlightCounted` different names: with one name the SDK exports a metric of that name for
  each of them.
- An override without `@Timed` is measured with the options of the method it overrides. It needs a `@Timed` of its own
  when it accepts arguments the inherited `attributes` callback cannot take.
- To reuse one, keep it in a constant: `const timed = Timed({ name: 'shop.order.duration' })`, then `@timed` on each
  method. A callback kept this way names its parameters, such as `(order: Order) => ({ 'shop.order.channel': order.channel })`,
  and the decorator goes on methods whose arguments it can take.
- Each distinct set of attribute values is a series of its own. Leave out values with no bound, such as a user id.
- A returned `Promise` subclass or other thenable is handled as in the table of `@Traced()`. A thenable that is not a
  `Promise` is measured when the method returns it, so the measurement covers the call alone.
- With `@Traced()`, `@Counted(...)` and `@InFlightCounted(...)` on the same method, the call is measured inside the span,
  and the measurement leaves out the time the callbacks of `@Counted(...)` and the `attributes` callback of
  `@InFlightCounted(...)` take.
- With a decorator of `@caffeinejs/resilience` on the same method, each attempt is measured: a retried call records once
  per attempt, without the waits between them, and a call a circuit breaker refuses records nothing.

## Start-up refusals

| Error                                                                                                                                                 | Fix                                                                                                                                                                                                                                                                                               |
| ----------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `ErrFeatureNotInstalled`: `Cannot use feature "o11y": it is not installed`                                                                            | Install `O11y(...)` on the application before using `o11y()`                                                                                                                                                                                                                                      |
| `ErrConfiguration`: `Cannot trace HTTP requests: no OpenTelemetry context manager is registered, ...`                                                 | Register one before the application starts (see [Context manager](#context-manager)); or turn tracing off with `o11y(o => o.tracing(false))`                                                                                                                                                      |
| `ErrTelemetrySDKRegistered`: `Cannot start the OpenTelemetry SDK: a tracer provider, a meter provider or a context manager is already registered ...` | Leave out `o.sdk(...)` to record through the SDK already registered; or call `o.manageLifecycle()` on the `O11y` of the application that started the other SDK, and close it first; or shut that SDK down and clear the OpenTelemetry API yourself; or give that SDK to `O11y((o) => o.sdk(...))` |
| `ErrConfiguration`: `Cannot serve "GET /x": "spans" is not a telemetry setting`                                                                       | Use `tracing`, `metrics` or `hooks`                                                                                                                                                                                                                                                               |
| `ErrConfiguration`: `Cannot serve "GET /x": its telemetry setting must be a boolean or an object of ...`                                              | Write `.config({ telemetry: false })`, or `@RouteTelemetry(false)` on a controller or a method                                                                                                                                                                                                    |
| `ErrConfiguration`: `Cannot record HTTP request durations: durationBuckets(...) takes finite, non-negative boundaries ...`                            | Pass finite, non-negative durations in ascending order                                                                                                                                                                                                                                            |
| `ErrInvalidDecorator`: `Cannot trace "m": @Traced is on a static method, which is never woven`                                                        | Move `@Traced()` to a public instance method                                                                                                                                                                                                                                                      |
| `ErrInvalidDecorator`: `Cannot trace "m": it already carries @Traced`                                                                                 | Keep one `@Traced()` on the method                                                                                                                                                                                                                                                                |
| `ErrInvalidDecorator`: `Cannot trace "m": its span name is empty`                                                                                     | Pass a name that is not empty, or leave it out                                                                                                                                                                                                                                                    |
| `ErrInvalidDecorator`: `Cannot count "m": @Counted is on a static method, which is never woven`                                                       | Move `@Counted(...)` to a public instance method                                                                                                                                                                                                                                                  |
| `ErrInvalidDecorator`: `Cannot count "m": "1st" is not a counter name`                                                                                | Start the name with a letter; use letters, digits, `_`, `.`, `-` and `/`, up to 255 characters                                                                                                                                                                                                    |
| `ErrInvalidDecorator`: `Cannot count "m": it already carries @Counted`                                                                                | Keep one `@Counted(...)` on the method                                                                                                                                                                                                                                                            |
| `ErrInvalidDecorator`: `Cannot count the in-flight calls of "m": @InFlightCounted is on a static method, which is never woven`                        | Move `@InFlightCounted(...)` to a public instance method                                                                                                                                                                                                                                          |
| `ErrInvalidDecorator`: `Cannot count the in-flight calls of "m": "1st" is not a counter name`                                                         | Start the name with a letter; use letters, digits, `_`, `.`, `-` and `/`, up to 255 characters                                                                                                                                                                                                    |
| `ErrInvalidDecorator`: `Cannot count the in-flight calls of "m": it already carries @InFlightCounted`                                                 | Keep one `@InFlightCounted(...)` on the method                                                                                                                                                                                                                                                    |
| `ErrInvalidDecorator`: `Cannot time "m": @Timed is on a static method, which is never woven`                                                          | Move `@Timed(...)` to a public instance method                                                                                                                                                                                                                                                    |
| `ErrInvalidDecorator`: `Cannot time "m": "1st" is not a histogram name`                                                                               | Start the name with a letter; use letters, digits, `_`, `.`, `-` and `/`, up to 255 characters                                                                                                                                                                                                    |
| `ErrInvalidDecorator`: `Cannot time "m": durationBuckets takes finite, non-negative boundaries ...`                                                   | Pass finite, non-negative durations in ascending order                                                                                                                                                                                                                                            |
| `ErrInvalidDecorator`: `Cannot time "m": it already carries @Timed`                                                                                   | Keep one `@Timed(...)` on the method                                                                                                                                                                                                                                                              |
