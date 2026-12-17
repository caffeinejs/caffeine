# Factories

- [FactoryContext](#factorycontext)
- [Factory](#factory)
- [AsyncFactory](#asyncfactory)
- [ResolutionContext](#resolutioncontext)

---

## FactoryContext

```ts
interface FactoryContext {
  readonly key: InjectionToken<unknown>
}
```

What a factory given without an injection list is handed: the function of
`toFactory()`, `@UseFactory`, `toAsyncFactory()` and `@UseAsyncFactory`. It
resolves nothing. A factory that needs dependencies declares them, with
`toFunction(fn, [deps])`, or with the injection list of `toAsyncFactory()` and
`@UseAsyncFactory`.

| Property | Description                              |
| -------- | ---------------------------------------- |
| `key`    | The key the binding is registered under. |

```ts
di.bind(Logger, t => t.toFactory(({ key }) => new ConsoleLogger(String(key))))
```

```ts
@Injectable()
@UseFactory(() => new ConsoleLogger('app'))
class Logger { ... }
```

---

## Factory

```ts
type Factory<T> = (ctx: ResolutionContext) => T
```

A synchronous factory as the container compiles it: what a `Scope` is handed
and calls with the `ResolutionContext`. `toFactory()` and `@UseFactory` take a
function of `FactoryContext` instead.

---

## AsyncFactory

```ts
type AsyncFactory<T> = (ctx: ResolutionContext) => Promise<T>
```

An async factory as the container compiles it. `toAsyncFactory()` and
`@UseAsyncFactory` take a function of `FactoryContext` instead, or, given an
injection list, a function of those dependencies, one argument per entry, and
`init()` resolves the async bindings they reach first. `@ProvidesAsync` inside
`@Configuration` classes declares an async factory too.

CaffeineIoC awaits the promise during `init()` — by the time `container.get()` is
called, the instance is already resolved.

**Constraints:**

- Scope must be singleton or refresh. Transient and request scopes are not allowed.
- Always eager — instantiated during `init()` regardless of lazy configuration.
- Property injection (`@Inject` on fields) is not supported.

```ts
// Fluent API
di.bind(DatabasePool, t => t.toAsyncFactory(async (cfg: AppConfig) => createPool(cfg.databaseUrl), [AppConfig]))
```

```ts
// Class decorator
@UseAsyncFactory(async (cfg: AppConfig) => fetchConfig(cfg.vaultUrl), [AppConfig])
@Injectable()
class RemoteConfig {}
```

```ts
// @Configuration method
@Configuration([AppConfig])
class InfraConfig {
  constructor(private readonly config: AppConfig) {}

  @ProvidesAsync(DatabasePool)
  async databasePool(): Promise<DatabasePool> {
    return createPool(this.config.databaseUrl)
  }
}
```

For a task-oriented walkthrough, see the [Async Bindings guide](../guides/async-bindings.md).

---

## ResolutionContext

Passed to every interceptor and post-processor, and to a `Scope` with the `Factory` it provides from. Gives access to the container and the binding being resolved. A factory bound with `toFactory()`, `@UseFactory`, `toAsyncFactory()` or `@UseAsyncFactory` receives a `FactoryContext` instead, or its dependencies when given an injection list.

| Property    | Description                                               |
| ----------- | --------------------------------------------------------- |
| `container` | The container.                                            |
| `key`       | The key being resolved.                                   |
| `binding`   | The full `Binding` descriptor for the current resolution. |

```ts
di.bind(Greeter, t =>
  t.toSelf().intercept((ctx, instance) => {
    console.log(`Resolved ${String(ctx.key)} in scope ${String(ctx.binding.scopeID)}`)
    return instance
  }),
)
```
