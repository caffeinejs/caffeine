# @caffeinejs/o11y

OpenTelemetry for CaffeineJS applications, built on the official `@opentelemetry/api`. The `O11y` feature starts the
OpenTelemetry SDK the application builds, and with `o.manage()` shuts it down; the HTTP plugin records one span and one measurement per
request; `@Traced()` puts a method in a span of its own. Nothing is instrumented unless you ask for it.

```sh
npm install -E @caffeinejs/o11y @opentelemetry/api
```

| Import from             | What                                                                                    |
| ----------------------- | --------------------------------------------------------------------------------------- |
| `@caffeinejs/o11y`      | The `O11y()` feature, `Telemetry`, the `TelemetrySDK` type, `ErrTelemetrySDKRegistered` |
| `@caffeinejs/o11y/http` | `o11y()`, `telemetry(...)`, `traceCorrelationID`, with `@caffeinejs/http` installed     |
| `@caffeinejs/o11y/aop`  | `@Traced()`                                                                             |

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
          contextManager: o.contextManager,
        }),
      )
      .manage(),
  ),
)
```

`contextManager: o.contextManager` is required. The feature's context manager carries the active OpenTelemetry context
on the frame Caffeine already runs each request in, so a request's span is the active one inside its handler without a
second `AsyncLocalStorage`. An SDK built without it registers its own manager, and `o11y()` refuses to start (see
[Start-up refusals](#start-up-refusals)).

| Builder method               | What it sets                                                                        |
| ---------------------------- | ----------------------------------------------------------------------------------- |
| `o.sdk(sdk)`                 | The SDK to start: any object with `start()` and `shutdown()`                        |
| `o.manage()`                 | Hands the SDK's shutdown, and the clearing of its registrations, to the application |
| `o.tracerProvider(provider)` | Where tracers come from. Unset, the provider registered with the OpenTelemetry API  |
| `o.meterProvider(provider)`  | Where meters come from. Unset, the provider registered with the OpenTelemetry API   |
| `o.contextManager`           | The context manager to build the SDK with (read-only)                               |

Lifecycle:

- The SDK starts when the container initializes. A `start()` that returns a promise is awaited, and `bootstrap()`
  rejects with what it throws or rejects with.
- The feature registers nothing with the OpenTelemetry API itself: the SDK does.
- Shutting the SDK down and clearing what it registered are yours, unless `o.manage()` hands them to the application:
  - Managed, the SDK is shut down when the application closes, after the server has stopped, and what it registered
    with the OpenTelemetry API is then cleared, whoever owns it by then, so an application booted in the same process
    after this one has closed exports through its own SDK. A failing shutdown is logged as a warning and does not fail
    `app.close()`. An SDK whose start fails is shut down and cleared before `bootstrap()` rejects.
  - Unmanaged, the application never shuts the SDK down or clears its registrations, a failed start included.
- Start-up fails with `ErrTelemetrySDKRegistered` when an SDK is given and the OpenTelemetry API already holds a tracer
  provider, a meter provider or another owner's context manager: the SDK could not register its own, and a managed one
  would clear the other owner's when it closes.
- Without an SDK, closing unregisters the feature's context manager when you registered it. Providers you built stay
  yours.
- Managed, what the container creates before `Telemetry` is destroyed after the SDK has shut down: install `O11y`
  first.

### Providers without an SDK

To use providers you build yourself, pass them to the builder and register the feature's context manager:

```ts
import { context } from '@opentelemetry/api'

app.install(
  O11y(o => {
    context.setGlobalContextManager(o.contextManager)
    o.tracerProvider(tracerProvider).meterProvider(meterProvider)
  }),
)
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

`o11y()` records each request of the scope it is used in. Use it first among the plugins, so the span covers the plugins
after it. On a server it also covers requests no route matched; each listener needs its own `.use(o11y())`. Of two
`o11y()` over one route, such as one on the server and one on a router, or two on one server for a request no route
matched, the first registered records it.

Do not enable an SDK instrumentation for incoming HTTP requests (such as `@opentelemetry/instrumentation-http`) beside
it: each request would be recorded twice.

### What one request records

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
interval, so the time an exporter spends on the span is in neither.

The span is the active one inside the handler, in everything it awaits, and in work the request leaves behind, a
`ctx.server.waitUntil(...)` task included. An incoming `traceparent` is continued through the propagator the SDK
registered. A context active around the server is not: a request made inside a span continues it only through its
headers.

### Switches

Application-wide, on the plugin. Both are on by default:

```ts
app.use(o11y(o => o.tracing(true).metrics(false)))
```

Per route, with `telemetry(...)`, over the plugin's settings member by member. `false` records nothing for the route,
`true` everything:

```ts
import { RouteOptions } from '@caffeinejs/http'
import { telemetry } from '@caffeinejs/o11y/http'

new Router('/health').config(telemetry(false)).get('/', () => 'ok')
new Router('/orders').config(telemetry({ metrics: false })).get('/', () => [])

class HomeController {
  @Get('/')
  @RouteOptions(telemetry(false))
  home() {}
}
```

With tracing off application-wide, `telemetry({ tracing: true })` traces only the routes that ask.

### `traceresponse`

A traced answer carries a W3C `traceresponse` header, `00-<trace id>-<span id>-<flags>`, so a client can find the trace
of its request. An answer whose span the server did not make, such as the caller's own carried through with no tracer
provider registered, carries none.

### Trace id in problem responses

`traceCorrelationID` puts the active trace id in a problem's `correlation_id`, and the request ID where the request is
not traced:

```ts
import { traceCorrelationID } from '@caffeinejs/o11y/http'

app.errorHandling(e => e.correlationID(traceCorrelationID))
```

## AOP: `@caffeinejs/o11y/aop`

`@Traced()` runs a method in a span that is a child of the span active when it is called, named
`ClassName.methodName`, or the name given. What the method throws, or rejects with, is recorded with status `ERROR`
and reaches the caller unchanged. What it returns reaches the caller as follows:

| The method returns   | The caller gets                                                   | The span ends                                                                                                 |
| -------------------- | ----------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------- |
| A value              | The value                                                         | When the method returns                                                                                       |
| A `Promise`          | A promise of the same outcome                                     | When it settles                                                                                               |
| A `Promise` subclass | The very same object, its own methods included                    | When it settles. Observing it calls its `then`, which starts a lazy one, and counts as handling its rejection |
| Any other thenable   | The same object, never subscribed to, so lazy work does not start | When the method returns                                                                                       |

A failure to record the span, such as a span processor that throws, goes to the OpenTelemetry diagnostics logger and
never reaches the caller.

```ts
import { Traced } from '@caffeinejs/o11y/aop'

class PetsRepository {
  @Traced()
  async list(): Promise<Pet[]> {
    // ...
  }

  @Traced('pets.count')
  async count(): Promise<number> {
    // ...
  }
}
```

It reaches methods of classes the container builds, with the `O11y` feature installed. On a static or a private method,
which is never woven, it throws `ErrInvalidDecorator` when the class is defined.

## Start-up refusals

| Error                                                                                                                                                 | Fix                                                                                                                                                                                                              |
| ----------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `ErrFeatureNotInstalled`: `Cannot use feature "o11y": it is not installed`                                                                            | Install `O11y(...)` on the application before using `o11y()`                                                                                                                                                     |
| `ErrConfiguration`: `Cannot trace HTTP requests: the OpenTelemetry context manager in use is not the O11y feature's`                                  | Build the SDK with `contextManager: o.contextManager`; or turn tracing off with `o11y(o => o.tracing(false))`                                                                                                    |
| `ErrConfiguration`: `Cannot trace HTTP requests: no OpenTelemetry context manager is registered, ...`                                                 | Build the SDK with `contextManager: o.contextManager`; with providers you built, call `context.setGlobalContextManager(o.contextManager)`; or turn tracing off with `o11y(o => o.tracing(false))`                |
| `ErrTelemetrySDKRegistered`: `Cannot start the OpenTelemetry SDK: a tracer provider, a meter provider or a context manager is already registered ...` | Call `o.manage()` on the `O11y` of the application that started the other SDK, and close it first; or shut that SDK down and clear the OpenTelemetry API yourself; or give that SDK to `O11y((o) => o.sdk(...))` |
| `ErrConfiguration`: `Cannot serve "GET /x": "spans" is not a telemetry setting`                                                                       | Use `tracing` or `metrics`                                                                                                                                                                                       |
| `ErrConfiguration`: `Cannot serve "GET /x": its telemetry setting must be a boolean or an object of ...`                                              | Write `telemetry({ tracing: false })` or `telemetry(false)`                                                                                                                                                      |
| `ErrInvalidDecorator`: `Cannot trace "m": @Traced is on a static method, which is never woven`                                                        | Move `@Traced()` to a public instance method                                                                                                                                                                     |
