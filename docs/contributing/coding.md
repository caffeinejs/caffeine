# Coding

Read the section your change falls under before you write the code.

## Imports and modules

- One import statement per module (`import/no-duplicates`). Every relative import ends in `.js`, TypeScript sources included.
- A type from another module comes in through a top-level `import type`, never an inline `import('…')` type.
- A file prefixed with `_` (`_noop.ts`) is private to its directory: never import it from another one (`no-restricted-imports`).
- Do not re-export a symbol (type or value) from another module or package just to keep a surface stable or shorten an import path. Import it from its source at every use site. A package's `index.ts`, or a barrel its `exports` map publishes, aggregating the package's **own** modules is not a passthrough and is fine.

```ts
// correct
import { Binder, BindTo } from './Binder.js'
import type { Readable } from 'node:stream'
import { noop } from './_noop.js'
import { kFeatureConfigure, type FeatureConfigureKit } from '@caffeinejs/application'

// wrong
import { Binder } from './Binder.js'
import { BindTo } from './Binder.js'
import { CaffeineIoC } from './container'
import { noop } from '../_noop.js'
export { kFeatureConfigure, type FeatureConfigureKit } from '@caffeinejs/application'
async upload(stream: import('node:stream').Readable) { ... }
```

### Module layout

A module is a directory of source files in a library package (not `benchmarks/`, `examples/` or `devtools-ui/`).

- It has a main file named after it (`logger/logger.ts`, `circuitbreaker/circuitbreaker.ts`) and an `index.ts` barrel that only re-exports.
- A directory of independent files with no main one (`decorators/`, `internal/`, `provider/`) has the barrel alone.
- A barrel publishes what the package offers. A helper only the package's own code uses stays out of it and is imported by its path.
- One capability's code and public types live in one module, and other modules call into it rather than hold parts of it, so the capability is found and changed in one place. A package that splits a capability across layers keeps each layer's half whole.
- Exempt: a package root, whose `index.ts` is the entry (`std/` has none); a directory holding only subdirectories; `_`-prefixed directories (`_tests/`, `_testdata/`, `_spectypes/`, `_spec/`).
- A new or moved module follows these rules. An existing one keeps its layout until a change asks to move it.

### Renames

Until 1.0.0 every release may break callers ([`docs/versioning.md`](../versioning.md)). A rename updates every caller in the same change and leaves no alias, re-export or deprecation shim behind.

## Durations and byte sizes

A span of time in a public API (an option, a builder method, an SPI parameter, a decorator argument, an event or error field) is a `Duration` from `@caffeinejs/std/duration`: a number of milliseconds, as Go's `time.Duration` is a number of nanoseconds. A size in bytes is a `ByteSize` from `@caffeinejs/std/bytes`: a count of bytes. Both follow the same rules:

- **Named without a unit**: `timeout`, `ttl`, `waited`, `maxSize`, `bodyLimit`; never `timeoutMs`, `ttlSeconds`, `maxSizeBytes` or `limitKb`. The identifier follows the acronym rules (`sessionCookieTTL`), the configuration key the environment folding (`sessionCookieTtl`).
- **Code writes it with the constants**: `5 * Second`, `100 * Millisecond`, `30 * Day`, `512 * KiB`, `10 * MiB`. A default is written the same way, never as a bare count (`1048576`, `1024 * 1024`). A test's payload length (`'x'.repeat(n)`, `Buffer.alloc(n)`) is data, not a size an API takes, and this rule does not reach it.
- **Text is read in two places only**: `$t.Duration()` or `$t.Bytes()` in a configuration schema, and `parseDuration` / `duration(...)` or `parseBytes` / `bytes(...)` in code. No option takes `Duration | string` or `ByteSize | string`.
- **A message prints it with `formatDuration(d)` or `formatBytes(n)`**, or as `${d}ms` or `${n} bytes`; a solution names code: `such as 30 * Second`, `such as 1 * MiB`. A log line keeps its key and the unit the key names (`ttlMs`, `ageSeconds`, `bytes`), with the value converted.
- **A library's own option shape keeps the library's type and unit** (Node's `node:net`, `node:http`, `node:https` and `node:http2` options, jose, undici, `lru-cache`). An application fills it with the constants, or with `duration('7d')` or `bytes('10mb')` for text.
- `kafka/` and `messaging/` still take bare-number durations (`nackDelay`, `idleTimeout`). Do not copy them.

### Durations

- The grammar is Go's plus `d` for a day (`'90s'`, `'1h30m'`, `'7d'`); configuration refuses a sign and a bare number.
- **Seconds exist only on the wire**, converted where they are written: `Math.floor(d / Second)` for `Max-Age`, `Cache-Control`, a token's `exp` and OIDC `max_age`, and `d / Second` for an OpenTelemetry histogram in seconds. A value read off the wire in seconds, such as `expires_in`, becomes a `Duration` at once.
- **A lifetime written in whole seconds is at least one**: a scheme truncates its own (`truncate(ttl, Second)`), and refuses one under a second when it is built, where it would go out as `Max-Age=0` or an `exp` already past. `ctx.cookie(...)` refuses a `maxAge` that is not whole seconds. A tolerance on time claims is floored, `Math.floor(d / Second)`, everywhere it is checked.
- **A sink that takes whole milliseconds gets `Math.ceil(d)`**: `AbortSignal.timeout`, Redis `PX`, undici's headers and body timeouts.

### Byte sizes

- **Every unit is binary**, the constants and the text alike: `'1kb'` is `1 * KiB`. There is no decimal `KB`, which would make `1 * KB` and `bytes('1kb')` disagree.
- The grammar is Docker Compose's: an integer and an optional `b`, `k`/`kb`, `m`/`mb`, `g`/`gb`, `t`/`tb` or `p`/`pb`, in any case (`'512kb'`, `'1Gb'`). A bare amount is bytes, in configuration too; a sign, a fraction and the Kubernetes spellings (`'1Ki'`, `'1MiB'`) are refused.
- **A limit a specification states keeps the specification's number**: a cookie's 4096 octets, not `4 * KiB`.

## Decorators

TC39 ECMAScript decorators only. Root `tsconfig.json` sets `"lib": ["Decorators", "esnext.decorators"]`. Never add `experimentalDecorators` or `emitDecoratorMetadata` to main-package tsconfigs, and never use `reflect-metadata` or Nest's `@Module` / `forRoot`. The NestJS benchmark configs use the legacy flags for comparison only — do not copy them.

An **application** that must use a library shipping only legacy decorators (TypeORM, class-validator) reaches for the library's decorator-free API, or compiles those files as a separate TypeScript project and consumes only its output — [`ai/docs/mixing-decorators.md`](../../ai/docs/mixing-decorators.md).

## Features and plugins

The types say how a feature and a plugin are built and when each runs: read them, and the nearest feature, before writing one. These rules are what the types do not say.

- **Names.** A feature factory is PascalCase and a plugin factory camelCase. A capability that binds and also wires the server ships both under one name, cased apart: `Authentication()` and `authentication()`.
- **Where a value goes depends on who reads it.** A setting a user tunes from the environment or a file goes in the application's configuration tree. A value the feature runs on is a field on its builder. What other code reads or injects is a container binding, made in `configure`. A plugin's own options stay in the closure the plugin is built in.
- **No side channel.** A feature registers no configuration slice, publishes no key and adds no field to the resolved configuration. A plugin's options never go through a container key it reads back.
- **Route options hold data.** A `RouteOptions` member, public or under a private symbol, holds settings or what a plugin resolved from them, never a function, service or object the framework calls on a request. Work on a request is a helper that takes the context and reads the route's data from `ctx.options`, such as `multipartBody(ctx)`, called by the handler or by a hook the plugin adds in `onRoute`. A function the user writes as a setting, such as `compressible`, is a setting.
- **A fluent method is the last word.** A setter beats the block `config(...)` handed over, and configuration reaches a feature only because the application's configure callback handed it over. The existing features where `config(...)` overlays the setters are exceptions the maintainer made: a new feature is not one.
- **A plugin that needs a feature** asks `context.hasFeature(name)` and throws `ErrFeatureNotInstalled` at start-up.
- A start-up callback added to an application, a feature or a plugin takes the kit of the phase it runs in. It defines no context type of its own.
- Output that only decorates start-up, such as a banner or a report, never fails it: what goes wrong is a warning on the application's logger.
- **A feature's configuration schema** lives in `_spectypes/` at the package root, one per file, named `<Feature>ConfigSchema`. It declares no default, because the feature owns its defaults, and it asserts `SchemaSatisfies` against the feature's options at compile time. `make spec` regenerates its JSON Schema.

## Third-party libraries

Take the shape of a third-party API (a signature, an option, a type) from the installed package: its type definitions under `node_modules`, at the version the lockfile pins. That is the code this repository compiles against.

Before relying on what the types do not show, read the library's documentation for that version.

## Global State

- Global state must be avoided. In a scenario where a global state might be the best option, ask for confirmation before proceeding.
