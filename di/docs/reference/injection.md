# Injection

- [Injection type](#injection-type)
- [InjectionDescriptor](#injectiondescriptor)
- [ResolveInjection and InjectedOf](#resolveinjection-and-injectedof)
- [Helpers](#helpers)
  - [allOf](#allof)
  - [ordered](#ordered)
  - [optional](#optional)
  - [provide](#provide)
  - [mapped](#mapped)
  - [labeled](#labeled)
  - [annotated](#annotated)
  - [object](#object)
  - [defer](#defer)
  - [just](#just)
  - [config](#config)
  - [liveConfig](#liveconfig)
  - [compose](#compose)

Prefer the `$i` helpers over building an `InjectionDescriptor` manually — they are
more concise, composable, and less error-prone.

```ts
import { $i } from '@caffeinejs/di'

$i.allOf(Plugin)
$i.optional(Logger)
$i.provide(EmailSender)
```

---

## Injection type

```ts
type Injection<T = unknown> = InjectionToken<T> | InjectionDescriptor<T>
```

Every place that accepts a dependency specification accepts either a bare `InjectionToken`
or a full `InjectionDescriptor`. Helpers like `$i.optional()` and `$i.allOf()` return
`InjectionDescriptor` values that you pass in the same position.

Named keys use `token<T>(string | symbol)`. `T` is the resolved value type;
omitting it, or passing `any`, `unknown`, `object` or a class without members, is a
type error.

Constructor lists on `toClass`, `toSelf`, and `@Injectable` use `InjectionsFor<A>`:
one token or `$i` helper per parameter, in order. `$i.optional(X)` matches
`X | undefined`, not a required `X`.

```ts
@Injectable([Logger, $i.optional(Database), $i.allOf(Plugin)])
class App { ... }
```

---

## InjectionDescriptor

```ts
type InjectionDescriptor<T = unknown> = {
  key?: InjectionToken<any> // lookup token (independent of T when a helper wraps the result)
  label?: symbol // the bindings carrying this label; read only without a key
  annotation?: symbol | Annotation // the classes carrying this annotation; read only without a key or a label
  optional?: boolean // ok if missing — injects undefined instead of throwing
  resolvers?: readonly InjectionResolverRef[] // what the injection goes through, the first one outermost
}

type InjectionResolverRef = {
  name: symbol // the name given to bindResolver()
  args?: unknown // extra arguments passed to the resolver
}
```

See [Injection resolvers](./injection-resolvers.md) for how they resolve the injection, and for writing one.

`T` is the **resolved** value the consumer receives, not necessarily the lookup
key. `$i.optional(K)` encodes `U | undefined`, `$i.allOf(K)` encodes `U[]`,
`$i.provide(K)` encodes `Provider<U>`, and so on.

---

## ResolveInjection and InjectedOf

```ts
type ResolveInjection<I> = I extends InjectionToken<infer T>
  ? T
  : I extends InjectionDescriptor<infer T>
    ? T
    : never

type ObjectInjectionSpec = {
  [prop: string | symbol]: InjectionToken<any> | InjectionDescriptor<any> | ObjectInjectionSpec
}

type InjectedOf<S> = { [K in keyof S]: /* token → instance, descriptor → T, nested spec → recurse */ }
```

`InjectedOf<typeof spec>` turns an `$i.object` spec into the instance bag type.
A class is the token — do not wrap it in `token()`.

```ts
class UserService {}
class OrderService {}

const spec = {
  us: UserService,
  os: $i.optional(OrderService),
}

type Bag = InjectedOf<typeof spec>
// { us: UserService, os: OrderService | undefined }
```

---

## Helpers

A component that asks for a group it belongs to does not receive itself. This holds for `$i.allOf`,
`$i.ordered`, `$i.mapped`, `$i.labeled` and `$i.annotated`.

### allOf

```ts
$i.allOf(keyOrDescriptor)
```

Injects the bindings registered for a key as an array. This is the injection equivalent of
`di.getManyOptional()`: the array is empty when nothing is bound to the key.
`$i.allOf($i.provide(key))` gives one `Provider` of the array, not an array of providers.

```ts
abstract class Validator {
  abstract validate(value: unknown): boolean
}

@Injectable()
class RequiredValidator extends Validator { ... }

@Injectable()
class MaxLengthValidator extends Validator { ... }

@Injectable([$i.allOf(Validator)])
class Pipeline {
  constructor(readonly validators: Validator[]) {}
}
```

### ordered

```ts
$i.ordered(keyOrDescriptor)
```

Injects what `$i.allOf` does, sorted by `@Order` or `.order()`: the lowest comes first. Bindings without
an order come last.

```ts
@Order(1)
@Injectable()
class AuthHandler extends Handler { ... }

@Order(2)
@Injectable()
class LogHandler extends Handler { ... }

@Injectable([$i.ordered(Handler)])
class Pipeline {
  constructor(readonly handlers: Handler[]) {} // [AuthHandler, LogHandler]
}
```

### optional

```ts
$i.optional(keyOrDescriptor)
```

Marks a dependency as optional. If no binding is registered for the key, the
container injects `undefined` instead of throwing.

```ts
@Injectable([$i.optional(FeatureFlags)])
class UserService {
  constructor(private readonly flags?: FeatureFlags) {}
}
```

Can be combined with other helpers:

```ts
@Injectable([$i.optional($i.allOf(Plugin))])
```

### provide

```ts
$i.provide<K>(keyOrDescriptor: K): InjectionDescriptor<Provider<ResolveInjection<K>>>
```

Wraps the resolved dependency in a `Provider<T>`. The provider's `get()` method
resolves the dependency on each call, creating a fresh instance for transient
scopes. Use this to inject a shorter-lived dependency into a longer-lived one
without a scope violation.

```ts
interface Provider<T> {
  get(): T
}

@Injectable([$i.provide(TransientEmailSender)])
@Lifetime(Scopes.SINGLETON)
class NotificationService {
  constructor(private readonly sender: Provider<TransientEmailSender>) {}

  send(msg: string) {
    this.sender.get().send(msg) // new instance each call
  }
}
```

### mapped

```ts
$i.mapped<K>(key: K): InjectionDescriptor<Map<string, ResolveInjection<K>>>
```

Injects the bindings for `key` as a `Map<string, T>`, where the map key is
the binding's first name. A binding without a name is left out. Useful when you need to
look up bindings by name at runtime.

```ts
const kMovie = token<Movie>('movie')

@Injectable(kMovie)
@Named('horror')
class HorrorMovie implements Movie { ... }

@Injectable(kMovie)
@Named('comedy')
class ComedyMovie implements Movie { ... }

@Injectable([$i.mapped(kMovie)])
class MovieService {
  constructor(readonly movies: Map<string, Movie>) {}
  // movies.get('horror') → HorrorMovie instance
}
```

### labeled

```ts
$i.labeled<T = unknown>(label: symbol): InjectionDescriptor<T[]>
```

Injects the bindings carrying a label, whatever keys they are registered under. The array is sorted by
`@Order`, then by registration.

```ts
const kJob = Symbol('job')

@Label(kJob)
@Injectable()
class CleanupJob implements Job { ... }

@Label(kJob)
@Injectable()
class ReportJob implements Job { ... }

@Injectable([$i.labeled<Job>(kJob)])
class JobRunner {
  constructor(readonly jobs: Job[]) {}
}
```

- A label carries no type. Name `T` in the call: the compiler cannot check that what carries the label is one.
- Nothing carrying the label gives an empty array.
- `init()` checks the members like any other dependency: one with a shorter scope, or one that needs the
  consumer, fails it. `$i.provide($i.labeled<Job>(kJob))` gives a `Provider<Job[]>` and allows both.

### annotated

```ts
$i.annotated<T = unknown>(annotation: symbol | Annotation): InjectionDescriptor<T[]>
```

Injects the components whose class carries an [annotation](../guides/annotations.md), on the class or on
any of its members. It sorts and is checked as `$i.labeled` is.

```ts
const Cron = createAnnotation<string>()

@Injectable()
class Reports {
  @Cron('0 0 * * *')
  send(): void { ... }
}

@Injectable([$i.annotated<object>(Cron)])
class Scheduler {
  constructor(readonly components: object[]) {}
}
```

Only a binding with a class can match. One made with `toValue`, with `toFactory`, or with `@Provides` under a
token never does. The `inherit` rule of the annotation decides whether a base class counts.

### object

```ts
$i.object<const S extends ObjectInjectionSpec>(spec: S): InjectionDescriptor<InjectedOf<S>>
```

Injects multiple dependencies into a single constructor parameter as an object.
The `spec` argument maps property names to injection keys or
descriptors. Use `InjectedOf<typeof spec>` when you want the bag type without
repeating it by hand.

Each property is resolved when it is read, through its own binding. A descriptor has to
come from an `$i` helper: an object written by hand, such as `{ key: Database }`, is a
nested spec and injects `{ key: <the database> }`.

```ts
const spec = { db: Database, logger: $i.optional(Logger) }

@Injectable([$i.object(spec)])
class UserService {
  constructor(readonly deps: InjectedOf<typeof spec>) {}
}
```

### defer

```ts
$i.defer<K>(keyFn: () => K): InjectionDescriptor<ResolveInjection<K>>
```

Defers key resolution until the container constructs the instance. Use this
when a circular module import would cause the key to be `undefined` at class
declaration time.

Only the resolution is deferred: `init()` still fails when the key has no
binding, or several and none is primary. Wrap it in `$i.optional` when the
dependency may be absent.

```ts
import { $i } from '@caffeinejs/di'

@Injectable([$i.defer(() => B)])
class A {
  constructor(private readonly b: B) {}
}

@Injectable([A])
class B {
  constructor(private readonly a: A) {}
}
```

### just

```ts
$i.just<T>(value: T): InjectionDescriptor<T>
```

Injects a constant value directly, without a container binding.

```ts
@Injectable([$i.just('localhost'), $i.just(5432)])
class DatabaseClient {
  constructor(
    readonly host: string,
    readonly port: number,
  ) {}
}
```

### config

```ts
$i.config<T = unknown, R = any>(access: ((provider: T) => R) | string, defaultValue?: R): InjectionDescriptor<R>
```

Injects a value selected out of the values bound with
[`di.bindConfig()`](./container.md#bindconfig), either by a selector function or
by a dot-separated path. The values are read when the consumer is built, so a change made to
them in place reaches every consumer built afterwards.

```ts
type AppConfig = { database: { host: string; port: number } }

di.bindConfig<AppConfig>({ database: { host: 'localhost', port: 5432 } })

@Injectable([$i.config<AppConfig>(cfg => cfg.database.host), $i.config<AppConfig>('database.port', 5432)])
class DatabaseClient {
  constructor(
    readonly host: string,
    readonly port: number,
  ) {}
}
```

`defaultValue` is used when the selected value is `undefined`; `null` is a value, not an
absence. When no values were bound at all, the injection resolves to `defaultValue` if it has
one, and to `undefined` if it is wrapped in `$i.optional`. Otherwise compiling the injection
throws [`ErrNoValuesProvider`](./errors.md#errnovaluesprovider), naming the injection that
needed the values; for a component, that happens at `init()`, which reports it in the `errors` of
[`ErrUnresolvableDependencies`](./errors.md#errunresolvabledependencies).

### liveConfig

```ts
$i.liveConfig<T = unknown, R = any>(access: ((provider: T) => R) | string, defaultValue?: R): InjectionDescriptor<Provider<R>>
```

Injects a `Provider` of a value selected out of what the provider bound with
[`di.bindScopedConfig()`](./container.md#bindscopedconfig) answers, by a selector function or by a
dot-separated path. Where `$i.config` reads once, when the consumer is built, this reads on every
`get()`, so a singleton built once still reads the value as it is now. It is accepted in a
component of any scope.

```ts
di.bindScopedConfig<AppConfig>({ get: () => store.current })

@Injectable([$i.liveConfig<AppConfig>(cfg => cfg.limits.rps)])
class RateLimiter {
  constructor(readonly rps: Provider<number>) {}
}
```

`defaultValue` is what `get()` returns when the selected value is `undefined`. A provider is
always injected: when no scoped config was bound, its `get()` returns `defaultValue`, or
`undefined` if the injection is wrapped in `$i.optional`. Otherwise compiling the injection throws
[`ErrNoValuesProvider`](./errors.md#errnovaluesprovider).

### compose

```ts
$i.compose(key: InjectionToken, ...fns: Array<(key: InjectionToken) => InjectionDescriptor>): InjectionDescriptor
```

Composes multiple injection modifier functions around a single key, from left to
right. Each function wraps the ones before it, so `$i.compose(key, upperCase, $i.provide)`
gives a provider of the upper-cased value.

```ts
const injectOptionalMany = (key: InjectionToken) => $i.compose(key, $i.optional, $i.allOf)
```
