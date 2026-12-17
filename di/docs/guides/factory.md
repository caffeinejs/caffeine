---
sidebar_label: Factory
---

# Factory

`toFactory(fn)` binds a key to a function that builds the value without any dependency
from the container. The function is handed a `FactoryContext`, whose only member is
`key`: the key the binding is registered under.

```ts
import type { FactoryContext } from '@caffeinejs/di'
```

A factory resolves nothing. Dependencies a value is built from are declared, so start-up
can order them and check them: the container orders construction by them, and checks
their scopes and cycles. A function that needs dependencies is bound with
[`toFunction(fn, [deps])`](./functions.md), which takes them as a list.

---

## Construction without dependencies

```ts
import { CaffeineIoC } from '@caffeinejs/di'

class Clock {
  now(): number {
    return Date.now()
  }
}

const di = new CaffeineIoC()

di.bind(Clock, t => t.toFactory(() => new Clock()))

await di.init()

const clock = di.get(Clock)
```

The factory is called once per scope cycle, the same as `toClass()` or `toFunction()`.

---

## Using the key

A factory that takes the `FactoryContext` reads the key it was bound under. One function
can then build values for several keys.

```ts
import { CaffeineIoC, token, type FactoryContext } from '@caffeinejs/di'

class Logger {
  constructor(readonly name: string) {}
}

const kAuditLog = token<Logger>(Symbol('app:audit-log'))
const kAccessLog = token<Logger>(Symbol('app:access-log'))

const di = new CaffeineIoC()

const loggerFor = ({ key }: FactoryContext) => new Logger(String(key))

di.bind(kAuditLog, t => t.toFactory(loggerFor))
di.bind(kAccessLog, t => t.toFactory(loggerFor))

await di.init()

di.get(kAuditLog).name // 'Symbol(app:audit-log)'
```

---

## Dependencies

Dependencies are declared with `toFunction(fn, [deps])`. The function receives one
argument per entry, in order.

```ts
import { token } from '@caffeinejs/di'

class DatabaseService {
  /* ... */
}
class CacheService {
  /* ... */
}

const kRepository = token<{ db: DatabaseService; cache: CacheService }>(Symbol('app:repository'))

di.bind(DatabaseService, t => t.toSelf())
di.bind(CacheService, t => t.toSelf())

di.bind(kRepository, t => t.toFunction((db, cache) => ({ db, cache }), [DatabaseService, CacheService]))
```

### Optional dependencies

`$i.optional(X)` delivers `undefined` when `X` is not registered.

```ts
import { $i, token } from '@caffeinejs/di'

class MetricsService {
  record(event: string): void {
    /* ... */
  }
}

const kHandler = token<{ handle(event: string): void }>(Symbol('app:handler'))

di.bind(kHandler, t =>
  t.toFunction(
    metrics => ({
      handle(event: string) {
        metrics?.record(event)
        // ...
      },
    }),
    [$i.optional(MetricsService)],
  ),
)
```

### Collecting multiple bindings

`$i.allOf(X)` delivers every binding registered under `X`.

```ts
import { $i, token } from '@caffeinejs/di'

abstract class Plugin {
  abstract run(): void
}

const kRunner = token<{ runAll(): void }>(Symbol('app:runner'))

di.bind(kRunner, t =>
  t.toFunction(
    plugins => ({
      runAll() {
        for (const plugin of plugins) plugin.run()
      },
    }),
    [$i.allOf(Plugin)],
  ),
)
```

---

## Decorator-based: `@UseFactory`

`@UseFactory(factory)` is the decorator equivalent of `toFactory()`. Apply it to a
class alongside `@Injectable()` to replace the default constructor-based instantiation
with a custom factory function. The factory receives the same `FactoryContext`.

`@UseFactory` has no injection list. A class whose construction needs dependencies uses
`@Injectable([deps])`, which injects them into the constructor, or a `toFunction`
binding.

### Customising construction

Use `@UseFactory` when you need to configure a class in a way that constructor
injection alone cannot express: fixed options, or wrapping the class before returning.

```ts
import { Injectable, UseFactory } from '@caffeinejs/di'

@UseFactory(() => new HttpClient({ timeout: Number(process.env.TIMEOUT ?? 5000), retries: 3 }))
@Injectable()
class HttpClient {
  constructor(private readonly opts?: { timeout: number; retries: number }) {}
}
```

A class that builds from other bindings declares them:

```ts
@Injectable()
class AppConfig {
  readonly timeout = Number(process.env.TIMEOUT ?? 5000)
}

@Injectable([AppConfig])
class ApiClient {
  constructor(private readonly config: AppConfig) {}
}
```

### Returning a different type

The factory is not required to return an instance of the decorated class. This lets
you bind the class key to a plain object, a Proxy, or any other value while keeping
the class as the resolution key.

```ts
interface Repo<T> {
  findById(id: number): T | undefined
  save(entity: T): T
}

function inMemoryRepo<T>(): Repo<T> {
  const store = new Map<number, T>()
  let seq = 1
  return {
    findById: id => store.get(id),
    save: entity => {
      store.set(seq++, entity)
      return entity
    },
  }
}

@UseFactory(() => inMemoryRepo<User>())
@Injectable()
class UserRepository {}

// di.get(UserRepository) returns a Repo<User>, not a UserRepository instance
```

### Reading the key

`FactoryContext` exposes the key the binding is registered under. This is useful for
generic factory functions reused across multiple classes.

```ts
import type { FactoryContext } from '@caffeinejs/di'

function tracingFactory<T>(inner: () => T) {
  return (ctx: FactoryContext): T => {
    const instance = inner()
    console.log(`Resolved ${String(ctx.key)}`)
    return instance
  }
}

@UseFactory(tracingFactory(() => new OrderService()))
@Injectable()
class OrderService {}
```

---

## When to use `toFactory()` vs `toFunction()`

| Need                                    | Use                                |
| --------------------------------------- | ---------------------------------- |
| No dependency                           | `toFactory(() => ...)`             |
| The key the binding is registered under | `toFactory(({ key }) => ...)`      |
| Fixed set of deps                       | `toFunction(fn, [deps])`           |
| A dependency that may be missing        | `toFunction(fn, [$i.optional(X)])` |
| Collecting all bindings for a key       | `toFunction(fn, [$i.allOf(X)])`    |

Declared dependencies are what start-up orders and checks: the container constructs
them first, and refuses a scope or a cycle the declaration makes wrong.

---

## Async factories

For factories that perform I/O during construction, see [Async Bindings](./async-bindings.md).
