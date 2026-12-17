# BindingSpec

- [Factory methods](#factory-methods)
  - [toClass](#toclass)
  - [toSelf](#toself)
  - [toValue](#tovalue)
  - [toFactory](#tofactory)
  - [toAsyncFactory](#toasyncfactory)
  - [toFunction](#tofunction)
  - [aliasOf](#aliasof)
- [Modifiers](#modifiers)
  - [lifetime](#lifetime)
  - [names](#names)
  - [lazy](#lazy)
  - [primary](#primary)
  - [byPassPostProcessors](#bypasspostprocessors)
  - [injectProperty](#injectproperty)
  - [labels](#labels)
  - [tags](#tags)
  - [postConstruct](#postconstruct)
  - [preDestroy](#predestroy)
  - [intercept](#intercept)
  - [conditional](#conditional)
  - [profiles](#profiles)
  - [extends](#extends)
  - [internal](#internal)

---

## Factory methods

`BindingSpec<TValue, TKey>` is the object handed to the callback of `di.bind(key, …)` and
`di.rebind(key, …)`. These methods select _how_ the key is resolved.

Every method returns the same instance, so one chain describes the whole binding. The
container registers it once, when the callback returns — which is why `di.bind()` itself
returns the container and can be chained:

```ts
di.bind(Repository, t => t.toSelf()).bind(kPort, t => t.toValue(8080))
```

`injections` is checked against the target: one entry per constructor (or function)
parameter, in declaration order, each resolving to that parameter's type. A list of the
wrong length or with a dependency in the wrong position does not compile.

### toClass

```ts
toClass(constructor, injections?)
```

Resolves the key by instantiating `constructor`. Dependencies in `injections`
are resolved from the container and passed to the constructor in order.

```ts
di.bind(UserService, t => t.toClass(UserService, [Logger, Database]))
```

When `injections` is omitted the container injects nothing. Use decorator
metadata or an explicit injection array.

A component cannot be its own dependency. Listing the constructor being bound —
or the key it is bound under — throws `ErrInvalidBinding` from the `bind()` call:

```ts
di.bind(UserService, t => t.toClass(UserService, [UserService]))
// ErrInvalidBinding: Cannot bind "UserService": a component cannot be its own dependency

di.bind(UserService, t => t.toClass(UserService, [$i.defer(() => UserService)]))
// fine — the deferred key resolves after construction
```

### toSelf

```ts
toSelf(injections?)
```

Shorthand for `toClass(key, injections)` when the key is a class reference. The
same self-dependency rule applies. Calling it on a key that is not a class — a
named token, an abstract class — is a compile error.

```ts
di.bind(UserService, t => t.toSelf([Logger]))
```

### toValue

```ts
toValue(value)
```

Binds the key to a constant value. The value is returned as-is on every
resolution.

```ts
const kAppVersion = token<string>('app.version')
di.bind(kAppVersion, t => t.toValue('1.0.0'))
di.bind(AppConfig, t => t.toValue(config))
```

### toFactory

```ts
toFactory(factory)
```

Binds the key to a synchronous factory function. The factory receives a
`FactoryContext`, whose only member is `key`, and must return the instance
synchronously. It resolves nothing: a function that needs dependencies is bound
with `toFunction`.

```ts
di.bind(Logger, t => t.toFactory(() => new ConsoleLogger('app')))
di.bind(kAuditLog, t => t.toFactory(({ key }) => new ConsoleLogger(String(key))))
```

### toAsyncFactory

```ts
toAsyncFactory(factory: (ctx: FactoryContext) => Promise<T>)
toAsyncFactory(factory, injections)
```

Binds the key to an async factory function that returns a `Promise`. The
container awaits the promise during `init()`, after every async binding its
injections reach. With `injections`, the factory gets one argument per entry, in
order; without, it gets the `FactoryContext`, which resolves nothing.

```ts
di.bind(DatabasePool, t => t.toAsyncFactory(async (cfg: AppConfig) => connectToDatabase(cfg.databaseUrl), [AppConfig]))
```

### toFunction

```ts
toFunction(fn, injections?)
```

Binds the key to the _result_ of calling `fn` with resolved dependencies.
The function receives the resolved dependency values directly, one argument per
entry of `injections`, in order. It is how a synchronous factory that needs
dependencies declares them; `toFactory` takes none.

```ts
di.bind(Greeter, t => t.toFunction((name: string) => `Hello, ${name}!`, ['app.name']))
```

### aliasOf

```ts
aliasOf(key)
```

Registers the key as an alias for another key. Resolving the key is identical
to resolving the target.

```ts
di.bind(IUserService, t => t.aliasOf(UserServiceImpl))
```

---

## Modifiers

These methods configure the binding's metadata. They are chainable in any order, before or
after a factory method, and all return the same `BindingSpec`.

### lifetime

```ts
lifetime(scopeID)
```

Sets the lifecycle scope for the binding. See [Scopes](./scopes.md) for
available scope identifiers. The container checks the scope when it
initializes: a binding whose scope the container does not have is refused with
`ErrScopeNotRegistered`.

```ts
di.bind(CacheService, t => t.toSelf().lifetime(Scopes.SINGLETON))
di.bind(RequestLogger, t => t.toSelf().lifetime(Scopes.REQUEST))
```

### names

```ts
names(name, ...names)
```

Registers additional string or symbol keys for the binding. The binding is
accessible under the primary key and all named keys.

```ts
di.bind(Logger, t => t.toClass(ConsoleLogger).names('default-logger', Symbol.for('logger')))
```

### lazy

```ts
lazy(boolean?)
```

When `true`, defers instantiation until first resolution instead of during
`init()`. Default: `false`.

```ts
di.bind(HeavyService, t => t.toSelf().lazy())
```

### primary

```ts
primary(boolean?)
```

Marks this binding as the preferred one when multiple bindings exist for the
same key. `di.get()` returns this binding instead of throwing
`ErrNoUniqueInjectionForKey`.

```ts
di.bind(Logger, t => t.toClass(FileLogger).primary())
```

### byPassPostProcessors

```ts
byPassPostProcessors()
```

Excludes this binding from all `PostProcessor` hooks.

### injectProperty

```ts
injectProperty(property, injection)
```

Injects a dependency into a property of the resolved instance after
construction.

```ts
di.bind(Service, t => t.toSelf().injectProperty('logger', Logger))
```

### labels

```ts
labels(symbol, ...symbols)
```

Attaches symbol labels to the binding. Labels enable grouped retrieval via
`di.getBindingsByLabel(label)`.

```ts
const kPlugin = Symbol.for('plugin')
di.bind(AuthPlugin, t => t.toSelf().labels(kPlugin))
```

### tags

```ts
tags(symbol, value)
tags(map)
```

Attaches symbol-keyed metadata to the binding. Useful for runtime introspection.

```ts
di.bind(UserController, t => t.toSelf().tags(Symbol.for('route'), '/api/users'))
```

### postConstruct

```ts
postConstruct(fn)
```

Runs `fn` immediately after the instance is created. Must be synchronous; the container does not await a returned promise.

```ts
di.bind(DatabasePool, t => t.toSelf().postConstruct(pool => pool.connect()))
```

### preDestroy

```ts
preDestroy(fn)
```

Runs `fn` before the instance is destroyed during `dispose()`.

```ts
di.bind(DatabasePool, t => t.toSelf().preDestroy(pool => pool.end()))
```

### intercept

```ts
intercept(interceptor)
```

Wraps every resolved instance with `interceptor`. The interceptor receives the
`ResolutionContext` and the instance and must return the (possibly wrapped)
instance.

```ts
di.bind(PaymentService, t => t.toSelf().intercept((ctx, instance) => withMetrics(instance)))
```

### conditional

```ts
conditional<C>(conditions: Conditions | ((cond: ConditionHelpers<C>) => Conditions))
```

Activates the binding only when every condition passes. Takes one condition built
with [`$cond`](./conditionals.md#cond), a list, or a callback handed `$cond` that
returns either. Several calls chain: every condition of every call must pass.
Anything but conditions throws `ErrInvalidBinding`.

```ts
di.bind(RedisCacheService, t => t.toSelf().conditional(c => c.present(RedisClient)))
```

A binding with conditions is decided during `compile()`, once every binding
without conditions is registered, whether it was decorated, bound by hand or bound
by a module. A `present()` or `missing()` condition waits for every other binding
that could answer to its key. Its conditions never see the binding itself. That is
what lets a default check for its own key:

```ts
di.bind(Cache, t => t.toClass(InMemoryCache).conditional(c => c.missing(Cache)))
```

See [Defaults](../guides/conditional-bindings.md#defaults).

### profiles

```ts
profiles(profile, ...profiles)
```

Restricts this binding to the given profiles. The binding is only active when
one of them is enabled on the container.

```ts
di.bind(MockEmailService, t => t.toSelf().profiles('test', 'development'))
```

### extends

```ts
extends(constructor?)
```

Registers the binding under an abstract base class in addition to its primary
key. When no `constructor` is given, the base is inferred from the class's
prototype chain.

```ts
di.bind(ConsoleLogger, t => t.toSelf().extends(Logger))
di.get(Logger) // ConsoleLogger
```

### internal

```ts
internal()
```

Marks the binding as internal, for tools to read. Nothing else reads it: an
internal binding is registered, resolved, snapshotted and overridden like any
other.
