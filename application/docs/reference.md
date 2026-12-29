# Reference

The lifecycle of an application, the hooks of a feature, and the logger, health, schema and shutdown settings.
Configuration has [a page of its own](../config/README.md).

## Lifecycle

| Call                    | Does                                                                                 | Called again                          |
| ----------------------- | ------------------------------------------------------------------------------------ | ------------------------------------- |
| `bootstrap(configure?)` | Loads the configuration, configures the features and readies the container           | Returns the same promise              |
| `run()`                 | Calls `bootstrap()` when needed, starts the features, then the platform              | Rejects with `ErrApplicationRunning`  |
| `close()`               | Drains, stops the features and the platform, then destroys the container's instances | Waits for the first call and resolves |

`configure` receives the loaded configuration and the application, and can still install a feature or bind into the
container. After it, a method that configures the application throws `ErrApplicationStarted`. An application only readied
with `bootstrap()` starts none of the work its features take in, such as consuming a queue.

Features start one after another, in install order. When one of them or the platform fails to start, the features that ran
are stopped, for at most the shutdown budget, and `run()` rejects with the original error. An error of that stop is
logged.

### Closing

An application that runs keeps serving for the [drain delay](#shutdown) after its readiness starts to fail. One that never
ran skips the delay.

1. A closed application is not readied or run again: both reject with `ErrApplicationClosed`.
2. `close()` is safe at any point. During `bootstrap()` it waits for the boot to settle. During `run()` it lets the step
   under way finish, and starts nothing after it.
3. After a failed `bootstrap()`, `close()` tears down what came up, and logs what fails instead of throwing it, so it can
   stand in a `finally`.
4. When a step fails within the teardown budget, the first call rejects with an `AggregateError` of every failure.
5. Once the budget is spent, a warning is logged, open connections are cut and `close()` resolves. What failed, before or
   after, is logged. A hook still running goes on in the background, and ending the process at once cuts it short.
6. Neither `close()` nor the end of the budget ends the process: work a hook left open keeps it alive.

### Run information

`run()` resolves to a `RunInfo`: the `name`, the active `profiles` and `contrib`, what the features reported. A feature
reports from its bootstrap hook:

```ts
kit.container.get(RunInfoContrib).push({ source: 'kafka', topics: ['orders'] })
```

### Banner

| `.banner(...)`       | Printed by `run()`                                                                                       |
| -------------------- | -------------------------------------------------------------------------------------------------------- |
| Not called           | The Caffeine and Node.js versions, only when stdout is a terminal and no test runner drives the process  |
| `false`              | Nothing                                                                                                  |
| A string or function | The text, wherever stdout goes. A function receives the bootstrap kit, and one that fails logs a warning |

Disabling the logger does not silence the banner.

## Features

A feature extends `FeatureBuilder`, names itself under `kFeatureName` and overrides the hooks it needs:

| Hook             | Called                                                            | For                                                   |
| ---------------- | ----------------------------------------------------------------- | ----------------------------------------------------- |
| `configure(kit)` | Once the configure callback has run. Nothing can be looked up yet | Binding what the feature produces                     |
| `bootstrap(kit)` | Once the container is ready, at the same time as other features   | Looking bindings up                                   |
| `onRun(kit)`     | By `run()`, before the platform serves                            | Starting the work the feature takes in                |
| `onStop(kit)`    | By `close()`, or when `run()` fails after this feature ran        | Stopping that work, and waiting for what is in flight |

1. When `onRun` rejects, `run()` fails and `onStop` is not called for that feature: it closes what it had opened itself.
2. On `close()`, the platform has until the shutdown budget is spent to finish what it took in. `onStop` is called once
   it has finished, or at that deadline. Under HTTP that work is the requests in flight, their `waitUntil` work and the
   `onClose` hooks, and any of them can still be running when the budget runs out. The container's instances are still
   usable.
3. `kit.timeLeft` is what is left of the shutdown budget: `0` when the platform spent it all, and `Infinity` when the
   application waits indefinitely. Take the shorter of it and a limit of your own before starting a timer.
4. `kit.config` is a snapshot, which a reload never reaches. Subscribe with `kit.store.onChange(...)` to follow one. It is
   typed in the configure callback of the application, and `unknown` to the feature.

## Logger

`createApplication({ logger })` takes a logger, or `false` for none, in use from the start. `.logger(...)` takes effect
during `bootstrap()`, with the configuration at hand:

```ts
createApplication({ config: conf.config }).logger((b, { config }) => b.config(config.app.log))
```

| Method           | Key in `config(...)` | Default           |
| ---------------- | -------------------- | ----------------- |
| `use(logger)`    | None                 | A `ConsoleLogger` |
| `level(level)`   | `level`              | The logger's own  |
| `disable(flag?)` | `enabled`            | Enabled           |

Providing a logger in both places throws `ErrLoggerAlreadyConfigured`. A `ConsoleLogger` starts at `info`, and refuses a
level outside `LOG_LEVELS` with `ErrInvalidLogLevel`. A `PinoLogger` takes the levels its Pino instance defines.

A child of a `ConsoleLogger` applies the `level` of its options and ignores the rest, `redact` and `serializers` included.
Use Pino where a record can hold a secret.

`Log` is for code with no application to inject from. Set its logger before anything derives a child from it:

```ts
Log.use(newPinoLogger({ level: 'debug' }))
const log = Log.for(CatalogService) // bound with { name: 'CatalogService' }
```

## Health

`ApplicationHealth` answers `liveness()`, `readiness()` and `startup()`, in every application, as `app.health` or
injected. Under HTTP, `healthProbes()` from `@caffeinejs/http/health` serves them.

| Phase         | `live`    | `ready`     | `started` | `draining` |
| ------------- | --------- | ----------- | --------- | ---------- |
| Constructed   | `correct` | `refusing`  | `false`   | `false`    |
| After `run()` | `correct` | `accepting` | `true`    | `false`    |
| Shutting down | `correct` | `refusing`  | `true`    | `true`     |
| Closed        | `broken`  | `refusing`  | `true`    | `true`     |

An application its host serves calls `runHosted()` from `@caffeinejs/http` in place of `run()`, with the same effect.

### Indicators

A class that extends `HealthIndicator` and is bound with `@Injectable()` is discovered. Without the decorator, bind it with
`.extends(HealthIndicator)`.

1. An indicator belongs to `readiness` unless it overrides `groups`.
2. One that throws or exceeds its budget is reported `down`, and fails the probe unless `critical` is `false`. A critical
   indicator of a dependency every replica shares takes all of them out of routing at once.
3. The indicators are resolved on each evaluation, so any lifetime works, and a constructor must do no slow work.
4. When they cannot be resolved, such as a request-scoped one outside a request, readiness fails, liveness and startup do
   not, and the cause is logged.

| Budget             | Default   | Meaning                                             |
| ------------------ | --------- | --------------------------------------------------- |
| `indicatorTimeout` | 2 seconds | The longest one indicator takes                     |
| `probeDeadline`    | 3 seconds | The longest one evaluation takes                    |
| `cacheTTL`         | 1 second  | How long the outcome of a group answers later calls |

`.install(Health(...))`, from `@caffeinejs/http/health`, changes them. Calls that arrive together share one evaluation. A
call that excludes at least one indicator runs its own.

## Schemas

`$t` is TypeBox with these additions:

| Schema                     | Value                         | Accepts                                                                                                          |
| -------------------------- | ----------------------------- | ---------------------------------------------------------------------------------------------------------------- |
| `$t.UnionEnum(['A', 'B'])` | One of the literals           | The same. For `null` too, wrap it in `$t.Nullable`                                                               |
| `$t.Nullable(schema)`      | The value or `null`           | The same                                                                                                         |
| `$t.MaybeEmpty(schema)`    | The value, `null` or absent   | The same                                                                                                         |
| `$t.List(items)`           | A list                        | A list, or text split on `separator`, a comma by default. An empty text is an empty list                         |
| `$t.JSON(schema)`          | The value                     | JSON text, or a value that is not text. A string is always read as JSON, and nothing in it is converted          |
| `$t.Duration()`            | A `Duration`, in milliseconds | Text such as `'5s'` or `'1h30m'`. A number with no unit but `0`, and a negative span, are refused                |
| `$t.Bytes()`               | A `ByteSize`, in bytes        | Text such as `'512kb'` or `'2g'`, or a bare number of bytes. `'1kb'` is 1024. `'1KiB'` and `'1.5gb'` are refused |
| `$t.Secret(schema)`        | The value                     | The same. The devtools show it masked                                                                            |
| `$t.File()`, `$t.Files()`  | One or several uploaded files | See below                                                                                                        |

`$t.File()` and `$t.Files()` document an upload and validate nothing. Read the parts with `multipartBody(ctx)` or
`$multipart` from `@caffeinejs/http/multipart`.

Any [Standard Schema](https://standardschema.dev) library validates configuration and requests with its own validator. A
response and the OpenAPI document need one that also converts to JSON Schema, and `toJSONSchema()` throws
`ErrSchemaConversion` for one that does not. Such a library reads delimited text as `$t.List` does through `textList`:

```ts
z.object({ tags: z.preprocess(textList, z.array(z.string())) })
```

### Validating

|                                 | `validateSchema(schema, input)`                             | `compileValidator(schema)`                                         |
| ------------------------------- | ----------------------------------------------------------- | ------------------------------------------------------------------ |
| For                             | One value                                                   | Many values against one schema                                     |
| The input                       | Copied                                                      | Changed in place                                                   |
| Issues                          | Every one, but only the first codec failure                 | The first                                                          |
| A key a schema does not declare | Dropped, unless an `additionalProperties` schema accepts it | Dropped only under `additionalProperties: false`                   |
| Codecs, such as `$t.List`       | Decoded with `{ decode: true }`                             | Decoded, but for a value only a `patternProperties` pattern allows |

This holds for a `$t` schema; a Standard Schema follows its own library. Both fill in defaults and convert types: `'8080'`
becomes `8080` for a number, and `'a'` becomes `['a']` for an array. `compileValidator` drops nothing inside an
intersection, or a union other than one with `null`. The `code` of its issue is the JSON Schema keyword the value broke, or
`decode`.

A `$t` schema with a `format` nobody registered refuses every value: register its check with `registerFormat(name, check)`.

## Shutdown

```ts
createApplication({ config: conf.config }).shutdown((s, { config }) => s.config(config.app.shutdown))
```

| Method, and key in `config(...)` | Default                                                                                 |
| -------------------------------- | --------------------------------------------------------------------------------------- |
| `drainDelay(delay)`              | 5 seconds under Kubernetes, `0` elsewhere                                               |
| `shutdownTimeout(timeout)`       | The grace period less the drain delay and a margin of 2 seconds. `0` waits indefinitely |
| `terminationGracePeriod(period)` | 30 seconds. Set it to the pod's `terminationGracePeriodSeconds`                         |
| `signals(signals)`               | `SIGTERM` and `SIGINT`, and `false` under a test runner                                 |
| `dispatcher(dispatcher)`, no key | The one of the host runtime                                                             |

A value set with a method wins over the one in `config(...)`. The settings are read once, during `bootstrap()`, which
checks them:

1. A drain delay that leaves no more than the margin of the grace period, or a duration longer than 2,147,483,647 milliseconds, fails with
   `ErrShutdownConfiguration`.
2. A teardown budget that does not fit the grace period is lowered until it does, with a warning.
3. Under Kubernetes, a drain delay of `0` from the configuration draws a warning. `.drainDelay(0)` in code does not: use it
   for an application nothing routes to.

The first signal closes the application, and sets the exit code to `0`, or to `1` when the shutdown failed. A second one
exits at once. The warnings carry the type `CaffeineShutdownWarning`.
