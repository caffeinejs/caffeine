# Rules

Caffeine is not NestJS, Express, or Spring Boot. Do not copy `@Module`, `forRoot`, `experimentalDecorators`, `reflect-metadata`, `@MessagePattern`, or `SomethingError` from training data.

## Decorators

TC39 (Stage 3) only. `tsconfig` must include `"lib": ["Decorators", "esnext.decorators"]`. Never set `experimentalDecorators` or `emitDecoratorMetadata`. Never add `reflect-metadata`.

A library that ships only legacy decorators (TypeORM, class-validator) needs its decorator-free API, or its own TypeScript project — see [mixing-decorators.md](mixing-decorators.md). Never relax the flags for the application.

## Imports

Use the `.js` extension on TypeScript source imports. Group symbols from one module in a single import. Cross-package: import `@caffeinejs/http`, not a relative path into another package. Do not add passthrough re-exports to “stabilize” a path.

## Errors

Name classes `ErrFoo`. `.name` is `'ErrFoo'`. `code` is `'ERR_FOO'`. Message: sentence case, no trailing period, no contractions, active voice (`Cannot X: reason`). Double-quote user values. The first line says what failed and why; say what to do next when there is a fix.

Throw `ErrHTTPNotFound` (and other `ErrHTTP*` types) from handlers. Do not invent Nest-style `HttpException`.

A framework error lists `Possible Solutions`: apply one instead of catching the error. See [messages/](messages/README.md).

## Identity

`IoC` stays stylized (`CaffeineIoC`). Acronyms stay one case: `HTTPClient`, `clientID`, `parseJSON` — not `HttpClient` / `clientId` / `parseJson`. Configuration keys are the exception: they are spelled the way an environment variable folds, so `CLIENT_ID` sets `clientId`, which `clientID(...)` is called with.

## Composition

Plugins and builders, not Nest modules:

```ts
createWebApplication({ container })
  .use(staticFiles(s => s.serve(dir, { prefix: '/static' })))
  .install(Kafka(k => k.brokers('localhost:9092').groupId('svc')))
```

`.install(Feature(configure))` takes features — PascalCase factories, container binders, deduplicated and
order-free. `.use(...)` takes middleware and server plugins, HTTP only, all run in the order written; a package's
plugin comes from a camelCase function, `.use(authentication())`. A router takes `.use(...)` too, for its own
routes; route settings go through `.config(...)` on a router or a route, and `.extend(...)` takes the other
extensions, such as `operation(...)` from openapi. A function given to `.use(...)` is always a middleware; a plugin is
an object whose `register(context)`, written against Caffeine alone, mounts routers and adds middleware and hooks where
it was used with `context.server`, the server scoped to that place.
The authentication gate is a plugin: `.install(Authentication(a => …))` binds the schemes, `.use(authentication())`
gates requests where it is written.

`createApplication()` is headless. HTTP is `createWebApplication`. Side-effect-import controller / `@KafkaHandler` modules before `bootstrap()` so they register: the container reads the decorators when it compiles.

## Config

Application config goes through `@caffeinejs/application/config` (schema + providers), not `process.env` as the public API.

## Durations

Every span of time Caffeine takes is a `Duration` from `@caffeinejs/std/duration`: a number of milliseconds. Write it with the constants, never as a bare count or as text:

```ts
import { duration, Minute, Second, seconds } from '@caffeinejs/std/duration'

app.shutdown(s => s.drainDelay(5 * Second))
auth.addJWTBearer(b => b.secret(secret).expiresIn(15 * Minute))

// An option Caffeine does not type keeps its library's unit: milliseconds for lru-cache, seconds for jose.
new LRUCache({ max: 500, ttl: duration('7d') })
jwtVerify(token, key, { clockTolerance: seconds(duration('30s')) })
```

A bare number is milliseconds: `expiresIn(900)` is 900 ms, not 15 minutes. Options that took seconds before (`expiresIn`, a cookie's `maxAge`, `sessionCookieTTL`, the `ttl` an HTTP cache store is handed) take milliseconds like every other.

`@caffeinejs/kafka` and `@caffeinejs/messaging` still type their spans (`nackDelay`, `idleTimeout`) as a bare number of milliseconds; the constants work there as well.

In a configuration schema, declare the field `$t.Duration()`: it reads duration text such as `'30s'`, `'1h30m'` or `'7d'`, and refuses a bare number.

## Byte sizes

Every size Caffeine takes is a `ByteSize` from `@caffeinejs/std/bytes`: a count of bytes. Write it with the constants, never as `1024 * 1024` or as text:

```ts
import { KiB, MiB } from '@caffeinejs/std/bytes'

@BodyLimit(10 * MiB)
@Controller('/uploads')
class UploadsController {}

app.use(HTTPCaching(b => b.store(new MemoryHTTPCacheStore({ maxSize: 64 * MiB })).maxEntrySize(512 * KiB)))
```

Every unit is binary: `'1kb'` and `1 * KiB` are both 1024. There is no `KB` constant. Options that took text before (`@BodyLimit('10mb')`, `maxEntrySize('1MB')`, `maxSize: '64MB'`) take a count; wrap text that must stay text in `bytes(...)`.

In a configuration schema, declare the field `$t.Bytes()`: it reads byte text such as `'512kb'`, `'10MB'` or `'1Gb'`, and a bare amount as bytes. It refuses `'1MiB'`, `'1.5gb'` and a sign.
