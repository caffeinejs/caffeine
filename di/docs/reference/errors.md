# Errors

CaffeineIoC errors extend `CaffeineIoCError`, which in turn extends `Error`. All errors
carry a `code` string that identifies the error type programmatically.

```ts
import { ErrNoResolutionForKey } from '@caffeinejs/di'

try {
  di.get(SomeService)
} catch (err) {
  if (err instanceof ErrNoResolutionForKey) {
    console.error(`Missing binding: ${err.message}`)
  }
}
```

The `.code` string matches the class name in `SCREAMING_SNAKE_CASE`:
`ErrFoo` → `code = 'ERR_FOO'`.

---

## Error reference

### ErrNoResolutionForKey

**Code:** `ERR_NO_RESOLUTION_FOR_KEY`

Thrown by `di.get()` and `di.getMany()` when no binding is registered for the
requested key.

**Fix:** Register the key with `di.bind()` or `@Injectable()`, or use
`di.getOptional()` if the dependency is not required.

---

### ErrUnresolvableDependencies

**Code:** `ERR_UNRESOLVABLE_DEPENDENCIES`

Thrown by `di.init()` and `di.compile()` when injections cannot be resolved, for
one as for many. It reports all of them at once:

- `issues` has one line for each, naming what is missing and the component that
  requires it. An `$i.object()` counts as one injection, reported by its first
  field that cannot be resolved.
- `errors` has what each one failed with, in the same order: an
  `ErrNoResolutionForKey` for a missing binding, an `ErrNoUniqueInjectionForKey`
  for an ambiguous one, an `ErrNoValuesProvider` for a `$i.config()` without
  values, or the error a custom resolver threw.

```ts
try {
  await di.init()
} catch (err) {
  if (err instanceof ErrUnresolvableDependencies) {
    err.issues.forEach(issue => console.error(issue))
  }
}
```

**Fix:** Bind each missing key, or wrap the injection in `$i.optional()` when the
dependency may be absent.

---

### ErrNoUniqueInjectionForKey

**Code:** `ERR_NO_UNIQUE_INJECTION_FOR_KEY`

Thrown by `di.get()` when multiple bindings exist for a key and none is marked
`@Primary`.

**Fix:** Mark one binding as `@Primary()`, or use `di.getMany()` to retrieve
all of them.

---

### ErrScopeNotRegistered

**Code:** `ERR_SCOPE_NOT_REGISTERED`

Thrown when a binding uses a scope the container does not have: when the
binding registers, during `init()`, or when its instance is destroyed. The
message reads `Cannot use scope "<scope>" for "<key>": it is not registered`,
where `<scope>` is the scope's label. For `Scopes.REQUEST` it ends with
`the container has no context storage` instead.
`.lifetime()` does not check the scope when the binding is declared.

**Fix:** For `Scopes.REQUEST`, bind a context storage before `init()` with
`container.bindContextStorage(storage)`, or register a factory before
constructing the container with `bindContextStorageFactory(factory)`. For any
other scope, register it with `bindScope()` before constructing the container.

---

### ErrNoContextStorage

**Code:** `ERR_NO_CONTEXT_STORAGE`

Thrown when a request scope opens, or code reads the storage, and the container
has no context storage. The message reads
`Cannot <action>: no context storage is bound`.

**Fix:** Bind a storage before `init()` with `container.bindContextStorage(storage)`,
or register a factory before constructing the container with
`bindContextStorageFactory(factory)`.

---

### ErrScopeAlreadyRegistered

**Code:** `ERR_SCOPE_ALREADY_REGISTERED`

Thrown by `bindScope()` when the scope identifier is already bound.

**Fix:** Check with `hasScope(id)` before calling `bindScope()`, or call
`unbindScope(id)` first. A built-in scope cannot be unbound: register yours
under a token of its own.

---

### ErrDuplicateBinding

**Code:** `ERR_DUPLICATE_BINDING`

Thrown during `compile()` / `init()` when a key ends up with a second binding,
whatever made either of them: a decorated class also bound with `bind()`, two
`@Provides` methods for one key, a module binding a key already bound, or a
conditional binding whose conditions pass while another binding holds its key.
Profiles and conditions are decided first, so bindings of one key that they
leave to a single survivor do not throw.

**Fix:** Remove the `bind()` of a class that is already decorated, or turn the
`decorators` option off. Bind each implementation under its own key, share one
with `.extends()` or `.names()`, and mark the default with `.primary()`. Give one
of the bindings a profile or a condition so that only one of them is registered.

---

### ErrCircularCondition

**Code:** `ERR_CIRCULAR_CONDITION`

Thrown during `compile()` / `init()` when bindings wait for each other to be decided:
each carries a `present()` or `missing()` condition on a key another one answers to.
Two defaults of one key that nothing else binds do, and so do two bindings that each
check the other's key. Which one should register is not decidable, so none is picked.
The message names each binding in the cycle and the key it waits on.

**Fix:** Bind the key yourself: a condition never waits for a key a registered binding
answers to. Or drop one of the conditions in the cycle.

---

### ErrRepeatedInjectableConfiguration

**Code:** `ERR_REPEATED_INJECTABLE`

Thrown when decorators give one binding the same name twice.

**Fix:** Remove the repeated name.

---

### ErrInvalidBinding

**Code:** `ERR_INVALID_BINDING`

Thrown when the `BindingSpec` fluent API is used incorrectly — an injection
count that does not match the constructor, a scope that was never registered, or
a component listed among its own dependencies.

**Fix:** Read the error message for the specific constraint that was violated.

---

### ErrInvalidContainerState

**Code:** `ERR_INVALID_CONTAINER_STATE`

Thrown when an operation is called in the wrong phase — for example, calling
`di.get()` before `await di.init()`, `bind()` after the container has registered
its bindings (`compile()` or `init()` has run), or `addProfiles()`, `addModules()`, `restore()` or `overrides()` once it has
started compiling. `bind()` and `bindConfig()` are refused too while the
container decides conditions, as from a `config()` test.

**Fix:** Declare everything before `init()`, and resolve only after it.
`init()` itself can be called more than once: later calls do nothing.

---

### ErrOrphanedBindingConfig

**Code:** `ERR_ORPHANED_BINDING_CONFIG`

Thrown when a binding decorator (e.g. `@Lifetime`, `@Named`) is used on a
class that is not annotated with `@Injectable` or `@Configuration`.

**Fix:** Add `@Injectable()` or `@Configuration()` to the class.

---

### ErrMultiplePrimary

**Code:** `ERR_MULTIPLE_PRIMARY`

Thrown during `init()` when more than one binding for the same key is marked
`@Primary`.

**Fix:** Only one binding per key may be primary. Remove the extra `@Primary`
annotation.

---

### ErrMissingInjectionKey

**Code:** `ERR_MISSING_INJECTION_KEY`

Thrown by injection helpers (`allOf`, `provide`, etc.) when the key passed to
them is `null` or `undefined`. Often caused by a circular module import where
the class reference is `undefined` at declaration time.

**Fix:** Use `defer(() => ClassName)` or `DeferredCtor` to break the circular
import.

---

### ErrNoValuesProvider

**Code:** `ERR_NO_VALUES_PROVIDER`

Thrown when the values are read but `di.bindConfig()` was never called: by the
container's `values` getter, and when a `$i.config()` injection that is neither optional nor
has a default is compiled — by `resolver()` and `builder()`, or by `init()` for a component, which
reports it in the `errors` of [`ErrUnresolvableDependencies`](#errunresolvabledependencies).
The second names the injection that needed the values. The same holds for `di.bindScopedConfig()`:
the `scopedConfig` getter, and a `$i.liveConfig()` injection, throw it when no provider was bound,
and the message names `bindScopedConfig()`.

**Fix:** Before `init()`, call `di.bindConfig(values)` for `$i.config()` and `di.values`, or
`di.bindScopedConfig(provider)` for `$i.liveConfig()` and `di.scopedConfig`. Otherwise give the
injection a default (`$i.config('database.port', 5432)`), or check `di.hasValues` before reading
`di.values`, and `di.hasScopedConfig` before reading `di.scopedConfig`.

---

### ErrInvalidDecorator

**Code:** `ERR_INVALID_DECORATOR`

Thrown when a decorator is applied in an unsupported location — for example,
`@Provides` outside a `@Configuration` class.

**Fix:** Check the [Decorators reference](./decorators.md) for valid usage.

---

### ErrResolverAlreadyRegistered

**Code:** `ERR_RESOLVER_ALREADY_REGISTERED`

Thrown by `bindResolver()` when the resolver symbol is already bound.

**Fix:** Check with `hasResolver(symbol)` before calling `bindResolver()`.

---

### ErrUnknownResolver

**Code:** `ERR_UNKNOWN_RESOLVER`

Thrown during injection compilation when an `InjectionDescriptor` references a
resolver symbol that is not registered. `init()` reports it in the `errors` of
[`ErrUnresolvableDependencies`](#errunresolvabledependencies).

**Fix:** Call `bindResolver(symbol, factory)` before `di.init()`.

---

### ErrConflictingResolvers

**Code:** `ERR_CONFLICTING_RESOLVERS`

Thrown during injection compilation when an injection names two terminal resolvers, each of which decides
what it resolves to: an array and a map, for example. `init()` reports it in the `errors` of
[`ErrUnresolvableDependencies`](#errunresolvabledependencies).

**Fix:** Keep only one of them. Resolvers that choose or wrap, such as those of `$i.ordered()` and
`$i.provide()`, compose with any of them.

---

### ErrScopeMismatchInConfiguration

**Code:** `ERR_SCOPE_MISMATCH_IN_CONFIGURATION`

Thrown when a `@Configuration` class and one of its `@Provides` methods have
conflicting scope declarations.

**Fix:** Ensure the scopes are consistent, or separate the conflicting factory
methods into different configuration classes.
