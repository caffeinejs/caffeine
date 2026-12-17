---
sidebar_label: Decorators
---

# Decorators

All decorators are exported from `@caffeinejs/di`:

```ts
import { Injectable, Lifetime, Inject } from '@caffeinejs/di'
```

They are TC39 standard (stage 3) decorators: TypeScript 5.0 or later, with no
`experimentalDecorators` flag and no `reflect-metadata`. A class wired without
decorators is bound by hand instead: see
[Decorator modes](../explanation/decorator-modes.md).

- [@Injectable](#injectable)
- [@Lifetime](#lifetime)
- [@Named](#named)
- [@Primary](#primary)
- [@Lazy](#lazy)
- [@Profile](#profile)
- [@Conditional](#conditional)
- [@Extends](#extends)
- [@Label](#label)
- [@Tag](#tag)
- [@Interceptor](#interceptor)
- [@BypassPostProcessors](#bypasspostprocessors)
- [@UseFactory](#usefactory)
- [@UseAsyncFactory](#useasyncfactory)
- [@PostConstruct](#postconstruct)
- [@OnLifecycle](#onlifecycle)
- [@Configuration](#configuration)
- [@Provides](#provides)
- [@ProvidesAsync](#providesasync)
- [Lifecycle interfaces](#lifecycle-interfaces)
- [@Inject](#inject)

---

## Decorators

### @Injectable

```ts
@Injectable()
@Injectable(key: NamedToken<T>)
@Injectable(deps: InjectionsFor<A>)
@Injectable(key: NamedToken<T>, deps: InjectionsFor<A>)
```

Marks a class as a container-managed bean and registers it in the global
decorator registry. The container will instantiate it, resolve its
dependencies, and manage its lifecycle.

**Parameters:**

- `key` — the binding key. Defaults to the class constructor reference.
- `deps` — explicit dependency list, one entry per constructor parameter, in
  order. Required when the class has constructor parameters. `$i.optional(X)`
  is only valid for a parameter typed `X | undefined` (or `x?: X`).

```ts
@Injectable()
class Cache {}

const kUserService = token<UserService>(Symbol.for('user-service'))

@Injectable(kUserService)
class UserService {}

@Injectable([Database, Logger])
class UserService {
  constructor(
    private readonly db: Database,
    private readonly logger: Logger,
  ) {}
}
```

### @Lifetime

```ts
@Lifetime(scopeID: NamedToken<Scope>)
```

Sets the lifecycle scope for the binding. `Scopes.SINGLETON` is the default
when no `@Lifetime` is specified. Accepts any built-in or custom scope identifier.

```ts
@Injectable()
@Lifetime(Scopes.SINGLETON)   // one instance per container (explicit; same as default)
class CacheService { ... }

@Injectable()
@Lifetime(Scopes.TRANSIENT)   // new instance on every resolution
class RequestLogger { ... }

@Injectable()
@Lifetime(Scopes.REFRESH)     // singleton refreshed via container.refresher.refresh()
class RemoteConfig { ... }

@Injectable()
@Lifetime(Scopes.REQUEST)     // one instance per async context (runs on the container's context storage)
class RequestContext { ... }
```

### @Named

```ts
@Named(name: Identifier, ...names: Identifier[])
```

Registers additional string or symbol keys for this binding. The binding is
accessible under the class reference and all named keys.

```ts
@Injectable()
@Named('primary-db', Symbol.for('db'))
class PostgresDatabase { ... }
```

### @Primary

```ts
@Primary()
```

Marks this binding as preferred when multiple bindings exist for the same key.
`di.get()` returns this binding instead of throwing `ErrNoUniqueInjectionForKey`.

### @Lazy

```ts
@Lazy()
```

Defers instantiation until first access instead of during `init()`.

### @Profile

```ts
@Profile(profile: string, ...profiles: string[])
```

Activates this binding only when one of the given profiles is active. The
container's active profiles are set via the `profiles` constructor option or
`addProfiles()`.

```ts
@Injectable()
@Profile('production')
class ProductionMailer implements Mailer { ... }

new CaffeineIoC({ profiles: ['production'] })
```

### @Conditional

```ts
@Conditional<C>(conditions: Conditions | ((cond: ConditionHelpers<C>) => Conditions))
```

Activates this binding only when every condition passes. Takes one condition built
with [`$cond`](./conditionals.md#cond), a list, or a callback handed `$cond` that
returns either. The callback runs once, when the decorator is applied. `C` types the
values a `config` test reads.

Several `@Conditional` decorators on one class must all pass. On a `@Provides`
method, the method's conditions are added to its `@Configuration` class's.
Anything but conditions throws `ErrInvalidDecorator`.

```ts
@Injectable()
@Conditional(c => c.present(RedisClient))
class RedisCacheService implements CacheService { ... }
```

### @Extends

```ts
@Extends(base?: Ctor | AbstractCtor)
```

Registers this class under an abstract base class. When `base` is omitted, it
is inferred from the prototype chain.

```ts
abstract class Logger { abstract log(msg: string): void }

@Injectable()
@Extends(Logger)
class ConsoleLogger extends Logger { ... }

di.get(Logger) // ConsoleLogger
```

### @Label

```ts
@Label(label: symbol, ...labels: symbol[])
```

Attaches symbol labels to the binding for grouped retrieval via
`di.getBindingsByLabel(label)`.

```ts
const kHandler = Symbol.for('handler')

@Injectable()
@Label(kHandler)
class OrderHandler { ... }

@Injectable()
@Label(kHandler)
class PaymentHandler { ... }

di.getBindingsByLabel(kHandler) // [OrderHandler binding, PaymentHandler binding]
```

### @Tag

```ts
@Tag(key: symbol, value: unknown)
```

Attaches a symbol-keyed metadata value to the binding.

### @Interceptor

```ts
@Interceptor(fn: PostResolutionInterceptor<T>)
```

Wraps every resolved instance with `fn`. The interceptor receives a
`ResolutionContext` and the resolved instance, and must return the
(possibly wrapped) instance.

```ts
type PostResolutionInterceptor<T> = (ctx: ResolutionContext, instance: T) => T
```

### @BypassPostProcessors

```ts
@BypassPostProcessors()
```

Excludes this binding from all registered `PostProcessor` hooks.

### @UseFactory

```ts
@UseFactory(factory: (ctx: FactoryContext) => T)
```

Binds the class key to a synchronous factory function instead of the class
constructor. The factory receives a `FactoryContext`, whose only member is
`key`, and resolves nothing. A class whose construction needs dependencies uses
`@Injectable([deps])` or a `toFunction` binding.

```ts
@UseFactory(() => new ConsoleLogger())
@Injectable()
class Logger {}
```

### @UseAsyncFactory

```ts
@UseAsyncFactory(factory: (ctx: FactoryContext) => Promise<T>)
@UseAsyncFactory(factory: (...deps) => Promise<T>, injections: Injection[])
```

Binds the class key to an async factory function. The container awaits the
result during `init()`, after every async binding its injections reach. With
`injections`, the factory gets one argument per entry, in order, in place of the
constructor's injections; without, it gets the `FactoryContext`, which resolves
nothing.

```ts
@UseAsyncFactory(async (cfg: AppConfig) => createPool(cfg.databaseUrl), [AppConfig])
@Injectable()
class DatabasePool {}
```

### @PostConstruct

```ts
@PostConstruct(fn?: (value: T) => void)
```

Registers a callback to run after the instance is created. When used without
arguments on a method, marks that method as the post-construct hook.

```ts
// On the class (callback form)
@Injectable()
@PostConstruct(instance => instance.connect())
class DatabasePool { ... }

// On a method
@Injectable()
class DatabasePool {
  @PostConstruct()
  connect() { ... }
}
```

### @OnLifecycle

```ts
@OnLifecycle<T>(options: { bootstrap?: (instance: T) => unknown; destroy?: (instance: T) => unknown })
```

Configures bootstrap and pre-destroy callbacks for a bean produced by a
`@Provides` or `@ProvidesAsync` method inside a `@Configuration` class. Each
callback receives the produced instance and may be asynchronous. `bootstrap`
runs during `init()` after every binding is resolved; `destroy` runs before the
container is disposed.

`T` is inferred from the method's return type. A promise is unwrapped, because
the callbacks receive the resolved instance. A type argument is optional; when
given, the method must return that type or a promise of it.

```ts
@Configuration()
class InfraConfig {
  @OnLifecycle({ bootstrap: p => p.connect(), destroy: p => p.end() })
  @Provides(Pool)
  pool(): Pool {
    return new Pool()
  }
}
```

---

### @Configuration

```ts
@Configuration(deps?: Injection[])
```

Marks a class as a factory configuration. Its methods annotated with
`@Provides` are registered as individual bindings.

```ts
@Configuration([AppConfig])
class InfraConfig {
  constructor(private readonly config: AppConfig) {}

  @Provides(Database)
  database(): Database {
    return new PostgresDatabase(this.config.databaseUrl)
  }
}
```

### @Provides

```ts
@Provides(key: InjectionToken, deps?: Injection[])
```

Registers a method's return value as a binding for `key`. Must be used inside
a `@Configuration` class.

`deps` are resolved from the container and passed as method arguments.

Can be combined with `@Lifetime`, `@Named`, `@Primary`, `@Conditional`,
`@Lazy`, and `@Interceptor`.

### @ProvidesAsync

```ts
@ProvidesAsync(key)
@ProvidesAsync(key, dependencies)
@ProvidesAsync(key, name)
@ProvidesAsync(key, name, dependencies)
```

Declares a `@Configuration` method as an asynchronous factory. The container
awaits the promise during `init()` and caches what it resolved to, so a
dependant is injected the value and never the promise.

`@Provides` accepts only a synchronous factory: a promise-returning method does
not compile there, which is what keeps an unawaited binding out of the container.

```ts
@Configuration()
class RemoteConfig {
  @ProvidesAsync(Config)
  async config(): Promise<Config> {
    return fetchFromVault()
  }
}
```

### Lifecycle interfaces

A class binding opts into the container lifecycle by implementing an interface —
no decorator. At registration the container checks the class prototype for the
method and wires it.

```ts
import type { OnBootstrap, OnDestroy } from '@caffeinejs/di'

@Injectable()
class Cache implements OnBootstrap, OnDestroy {
  onBootstrap() {
    /* runs during init(), after every binding is resolved. Singleton only. */
  }

  onDestroy() {
    /* runs before dispose(), in reverse creation order. */
  }
}
```

An explicit `.bootstrap(fn)` / `.preDestroy(fn)` on the binding spec, or an
`@OnLifecycle` callback, takes precedence over the interface method.

---

### @Inject

```ts
@Inject(key: InjectionToken<T>)
@Inject(descriptor: InjectionDescriptor)
```

Injects a dependency into a field, an auto-accessor, a setter, or a getter that
has a setter of the same name.

The container assigns the member once the constructor has returned, so it is
still unset inside the constructor: work that needs it belongs in a
[`@PostConstruct`](#postconstruct) method. A getter without a setter fails at
resolution, since there is nothing to assign through. A class on an async
binding (`@UseAsyncFactory`) takes no member injection: the container refuses
the binding with `ErrInvalidBinding`.

A descriptor from the [`$i` helpers](./injection.md#helpers) resolves the member
the way it resolves an entry in an `@Injectable` dependency list:
[`$i.optional(key)`](./injection.md#optional) leaves it `undefined` when nothing
is bound to `key`.

`@Inject` never applies to a method: that is a type error, and the decorator
throws `ErrInvalidDecorator` when it runs. Nor does it apply to a constructor
parameter, since TC39 decorators have no parameter form: constructor
dependencies go in the [`@Injectable`](#injectable) dependency list.

```ts
const kMetrics = token<Metrics>('metrics')

@Injectable([Database])
class ReportService {
  @Inject(Logger)
  private readonly logger!: Logger

  @Inject($i.optional(kMetrics))
  private readonly metrics: Metrics | undefined

  constructor(private readonly db: Database) {}
}
```
