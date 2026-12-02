# Async Bindings

Use async bindings when creating an instance requires I/O — connecting to a
database, fetching remote configuration, opening a file handle, and similar
operations that return a `Promise`.

CaffeineIoC awaits all async bindings during `init()`, so by the time your code calls
`container.get()`, every async dependency is already resolved and ready.

## Constraints

Async bindings have three hard constraints enforced at `init()`:

- **Scope**: must be singleton or refresh scoped. Transient and request scopes
  are rejected.
- **Always eager**: async bindings are always instantiated during `init()`.
  Marking one lazy is rejected.
- **No property injection**: `@Inject` on fields is not supported on async
  bindings. Pass all dependencies through the factory function instead.

## Three ways to declare an async binding

### Fluent API

Use `toAsyncFactory()` on the binder when wiring dependencies in a module:

```ts
import { CaffeineIoC } from '@caffeinejs/di'

const di = new CaffeineIoC({
  modules: [
    mod => {
      mod.bind(DatabasePool, t =>
        t.toAsyncFactory(async (config: AppConfig) => createPool(config.databaseUrl), [AppConfig]),
      )
    },
  ],
})

await di.init()
const pool = di.get(DatabasePool)
```

The injection list hands the factory its dependencies, one argument per entry, and `init()` first resolves every async
binding they reach, through synchronous bindings and the aspects that weave them too. Declare dependencies there rather than looking them up in the factory body: a lookup is invisible to
that ordering.

### @UseAsyncFactory decorator

Use `@UseAsyncFactory` when you want to keep the async wiring co-located with
the class declaration:

```ts
import { Injectable, UseAsyncFactory } from '@caffeinejs/di'

@UseAsyncFactory(async (config: AppConfig) => new DatabasePool(await createPool(config.databaseUrl)), [AppConfig])
@Injectable()
class DatabasePool {
  constructor(readonly pool?: Pool) {}
}
```

Note that `@UseAsyncFactory` replaces the constructor — the class body is not
called. Its injection list replaces the constructor's, whichever side of
`@Injectable` it is written on.

### @ProvidesAsync inside @Configuration

Use `@ProvidesAsync` when grouping related factory methods in a configuration
class:

```ts
import { Configuration, ProvidesAsync } from '@caffeinejs/di'

@Configuration([AppConfig])
class InfraConfig {
  constructor(private readonly config: AppConfig) {}

  @ProvidesAsync(DatabasePool)
  async databasePool(): Promise<DatabasePool> {
    const pool = await createPool(this.config.databaseUrl)
    return new DatabasePool(pool)
  }

  @ProvidesAsync(RedisClient)
  async redisClient(): Promise<RedisClient> {
    return RedisClient.connect(this.config.redisUrl)
  }
}
```

The method's return type must be `Promise<T>`, where `T` is the type registered
for the key. `@Provides` rejects a promise-returning factory at compile time, so
the mistake cannot reach the container.

## Ordering between async bindings

If one async binding depends on another, `init()` resolves the dependency first. A
dependency counts when its declared injections reach it, directly, through synchronous
bindings, or through the aspects that weave a class they resolve. A lookup inside the
factory body is not seen, and a provider (`$i.provide`) orders nothing.

```ts
@Configuration()
class InfraConfig {
  @ProvidesAsync(DatabasePool)
  async databasePool(): Promise<DatabasePool> {
    return createPool(process.env.DATABASE_URL)
  }

  @ProvidesAsync(UserRepository, [DatabasePool])
  async userRepository(pool: DatabasePool): Promise<UserRepository> {
    // pool is already resolved — CaffeineIoC awaited databasePool() first
    return new UserRepository(pool)
  }
}
```

## Scoping async bindings

Async bindings default to singleton scope. To use refresh scope instead, add
`@Lifetime(Scopes.REFRESH)`:

```ts
import { Injectable, UseAsyncFactory, Lifetime, Scopes } from '@caffeinejs/di'

@Lifetime(Scopes.REFRESH)
@UseAsyncFactory(async (config: AppConfig) => fetchRemoteConfig(config.vaultUrl), [AppConfig])
@Injectable()
class RemoteConfig {}
```

When a refresh-scoped binding is reset — via `container.refresher.refresh()`,
`container.resetInstances()`, or `container.resetInstance(key)` — async bindings
are re-awaited automatically and the cached instance is replaced.

See [Scopes](../reference/scopes.md) for more on refresh scope.
