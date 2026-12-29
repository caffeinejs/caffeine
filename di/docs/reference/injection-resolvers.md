---
sidebar_label: Injection Resolvers
---

# Injection Resolvers

- [How an injection resolves](#how-an-injection-resolves)
- [Writing a resolver](#writing-a-resolver)
  - [Choosing a binding](#choosing-a-binding)
  - [Changing the value](#changing-the-value)
  - [Deciding the value](#deciding-the-value)
  - [Using several components](#using-several-components)
  - [Collecting by label](#collecting-by-label)
- [What a resolver can reach](#what-a-resolver-can-reach)
- [Reference](#reference)
  - [InjectionResolver](#injectionresolver)
  - [InjectionResolverFactory](#injectionresolverfactory)
  - [InjectionResolverFactoryContext](#injectionresolverfactorycontext)
  - [BuiltInResolvers](#builtinresolvers)
  - [bindResolver](#bindresolver)
  - [unbindResolver](#unbindresolver)
  - [hasResolver](#hasresolver)

All types and functions are exported from the main package:

```ts
import {
  BuiltInResolvers,
  bindResolver,
  defineInjection,
  hasResolver,
  unbindResolver,
  type InjectionResolver,
  type InjectionResolverFactory,
  type InjectionResolverFactoryContext,
  type InjectionResolverRef,
  type ResolverBinding,
  type ResolverOps,
} from '@caffeinejs/di'
```

---

## How an injection resolves

An `InjectionDescriptor` names the **resolvers** it goes through. When an injection is compiled, the container
folds them into a single function and calls that on every resolution; the resolvers are not walked again.

The bindings selected for the injection travel down the chain, so a resolver can rearrange them before
anything is built. Each one acts in one of three ways:

| Acts by  | Doing                                               | Used by                                       |
| -------- | --------------------------------------------------- | --------------------------------------------- |
| choosing | changing `ctx.bindings`, then returning `next(...)` | `ordered`                                     |
| wrapping | wrapping the function `next` returns                | `provide`                                     |
| deciding | ignoring `next` and producing the value itself      | `allOf`, `mapped`, `just`, `config`, `object` |

The third kind is **terminal**. An injection accepts exactly one, and a second fails with
[`ErrConflictingResolvers`](./errors.md#errconflictingresolvers) naming both: `defineInjection` with
`MANY` and `MAP` asks for an array and a map at once.

An injection with no terminal resolver resolves to the one binding of its key, or to an array of
everything carrying its label or annotation.

Resolvers keep the order they were written in, the first one outermost, except that the terminal always
runs last. That is why nesting order does not matter:

```ts
$i.ordered($i.provide(kPlugin)) // Provider<Plugin[]>
$i.provide($i.ordered(kPlugin)) // the same injection, the same result
```

A resolver that cannot resolve its injection throws while the chain is folded. `init()` and `compile()`
gather what every resolver threw, and report it in one
[`ErrUnresolvableDependencies`](./errors.md#errunresolvabledependencies) before any instance is built.

---

## Writing a resolver

Bind a factory to a symbol with `bindResolver`, and name that symbol in a descriptor. `defineInjection`
marks the descriptor, so the result is accepted wherever the `$i` helpers are.

### Choosing a binding

Pass other bindings to `next`. This one takes the binding named in the configuration:

```ts
const kConfigured = Symbol('my-app:resolver.configured')

bindResolver(kConfigured, (ctx, next) => {
  const { storage } = ctx.container.values as { storage: string }

  return next({ ...ctx, bindings: ctx.bindings.filter(binding => binding.names.includes(storage)) })
})

function configured<T>(key: InjectionToken<T>): InjectionResult<T> {
  return defineInjection({ key, resolvers: [{ name: kConfigured }] })
}

@Injectable([configured(Storage)])
class Uploads {
  constructor(readonly storage: Storage) {}
}
```

A name that matches nothing fails `init()` with an `ErrNoResolutionForKey`, as a key nothing is bound to does.

Read `values` while the factory runs, as above, not inside the function it returns. `init()` then reports
missing configuration, naming the component that needs it.

The start-up checks do not know which binding a resolver chooses. The scope check looks at every binding
of the key; the cycle check and the start-up order of async bindings follow the primary, or every
binding when there is none. So a binding the resolver leaves out can still fail `init()`, and an async
consumer may start before the async binding the resolver chose for it.

### Changing the value

Wrap the function `next` returns:

```ts
const kUpperCase = Symbol('my-app:resolver.upper-case')

bindResolver(kUpperCase, (ctx, next) => {
  const inner = next(ctx) as () => string

  return () => inner().toUpperCase()
})

const upperCase = (key: InjectionToken<string>): InjectionResult<string> =>
  defineInjection({ key, resolvers: [{ name: kUpperCase }] })

$i.provide(upperCase(kRegion)) // Provider<string>, upper-cased on every get()
```

The factory runs when the injection is compiled; the function it returns runs on every resolution. Create
what the resolver needs in the factory.

### Deciding the value

A resolver that ignores `next` decides what the injection resolves to. Bind it with `{ terminal: true }`:

```ts
const kCount = Symbol('my-app:resolver.count')

bindResolver(kCount, ctx => () => ctx.bindings.length, { terminal: true })
```

Without `terminal`, such a resolver silently wins over a function that decides the value too, such as
`$i.allOf`. With it, combining the two is an error. `$i.provide` wraps it either way.

`ctx.container.wrapBinding` gives a provider of one of the bindings. Call its `get()` only inside the
function the factory returns: nothing is built yet while the factory runs.

```ts
const kRepository = Symbol('my-app:resolver.repository')

bindResolver(
  kRepository,
  (ctx, _next, entity) => {
    const database = ctx.container.wrapBinding<Database>(ctx.bindings[0])

    return () => database.get().repositoryOf(entity as Entity)
  },
  { terminal: true },
)
```

### Using several components

A resolver reaches only the injection it resolves. When it needs several components, put it around an
`$i.object`: the container then knows every one of them, checks them at `init()` and shows them in the
graph. This one takes the first component that is bound:

```ts
const kFirstOf = Symbol('my-app:resolver.first-of')

bindResolver(kFirstOf, (ctx, next) => {
  const fields = next(ctx) as () => Record<string, unknown>

  return () => Object.values(fields()).find(value => value !== undefined)
})

function firstOf<T>(first: InjectionToken<T>, second: InjectionToken<T>): InjectionResult<T | undefined> {
  const { resolvers = [] } = $i.object({ first: $i.optional(first), second: $i.optional(second) })

  return defineInjection({ resolvers: [{ name: kFirstOf }, ...resolvers] })
}
```

### Collecting by label

Name a `label` or an `annotation` in place of the key. `ctx.bindings` then holds everything that carries
it, the consumer left out, and the result is an array:

```ts
const kEnabled = Symbol('my-app:resolver.enabled')

bindResolver(kEnabled, (ctx, next) =>
  next({ ...ctx, bindings: ctx.bindings.filter(binding => binding.tags.get(kDisabled) !== true) }),
)

const enabledJobs = (): InjectionResult<Job[]> => defineInjection({ label: kJob, resolvers: [{ name: kEnabled }] })
```

---

## What a resolver can reach

The limits keep what a component depends on visible to the container, so a missing binding, a cycle or a
scope mismatch is reported at `init()`.

| A resolver cannot                                     | Do this instead                                                                |
| ----------------------------------------------------- | ------------------------------------------------------------------------------ |
| look up another component                             | go [around an `$i.object`](#using-several-components)                          |
| collect by label or annotation through the container  | name the `label` or the `annotation` [in the descriptor](#collecting-by-label) |
| collect by tag, or by any other test of a binding     | give the bindings a label, and filter `ctx.bindings`                           |
| read the live configuration                           | use [`$i.liveConfig`](./injection.md#liveconfig)                               |
| read the key, the factory or the context of a binding | use its names, labels, tags and type                                           |

---

## Reference

### InjectionResolver

```ts
type InjectionResolver<T = any> = () => T
```

A zero-argument function that returns the resolved value. The container calls it once per resolution —
for singleton scopes that is effectively once; for transient scopes it is once per `get()` call.

### InjectionResolverFactory

```ts
type InjectionResolverFactory<T = unknown> = (
  ctx: InjectionResolverFactoryContext<T>,
  next: (ctx: InjectionResolverFactoryContext<T>) => InjectionResolver<T>,
  args?: unknown,
) => InjectionResolver<T>
```

`args` is whatever the descriptor stored alongside the resolver's name.

### InjectionResolverFactoryContext

```ts
interface InjectionResolverFactoryContext<T = unknown> {
  readonly container: ResolverOps
  readonly bindings: readonly ResolverBinding[]
  readonly descriptor: InjectionDescriptor<T>
  readonly key?: InjectionToken<T>
  readonly kind: 'constructor' | 'property'
  readonly member: Identifier
  readonly index: number
}
```

| Property     | Description                                                                                                                    |
| ------------ | ------------------------------------------------------------------------------------------------------------------------------ |
| `container`  | `values`, `hasValues` and `wrapBinding(binding)`.                                                                              |
| `bindings`   | The bindings selected so far. Empty for an injection that asks for nothing, such as a constant.                                |
| `descriptor` | The full `InjectionDescriptor` of this injection.                                                                              |
| `key`        | The key of the **component** that declares this injection (i.e. the class that has the dependency, not the dependency itself). |
| `kind`       | Where the injection appears: constructor parameter or class property.                                                          |
| `member`     | The member name for property injections. Empty string for constructor injections.                                              |
| `index`      | Parameter position for constructor injections. `-1` when position is not tracked.                                              |

Each binding is read-only and has its `id`, `type`, `names`, `labels`, `tags`, `primary`, `order` and
`scopeID`. Pass on the objects you were given: a copy of one is not supported.

### BuiltInResolvers

The resolvers every container starts with, named by the helpers in the [Injection reference](./injection.md):

| Symbol        | Terminal | Named by                                              |
| ------------- | -------- | ----------------------------------------------------- |
| `SORT`        | no       | `ordered()`, `labeled()` and `annotated()`            |
| `PROVIDER`    | no       | `provide()`                                           |
| `MANY`        | yes      | `allOf()`, `ordered()`, `labeled()` and `annotated()` |
| `MAP`         | yes      | `mapped()`                                            |
| `OBJECT`      | yes      | `object()`                                            |
| `VALUE`       | yes      | `just()`                                              |
| `CONFIG`      | yes      | `config()`                                            |
| `LIVE_CONFIG` | yes      | `liveConfig()`                                        |

`optional` is a flag rather than a resolver, because only the terminal knows what an empty selection means:
`undefined` for `mapped`, an empty array for `allOf`. `defer()` names no resolver either: it makes the key a
`DeferredCtor`, which is unwrapped when the bindings are selected.

### bindResolver

```ts
bindResolver(name: symbol, factory: InjectionResolverFactory<any>, options?: { terminal?: boolean }): void
```

Binds a resolver to a name a descriptor can reference. Throws
[`ErrResolverAlreadyRegistered`](./errors.md#errresolveralreadyregistered) if the name is taken.

### unbindResolver

```ts
unbindResolver(name: symbol): void
```

Removes the resolver bound to `name`. No-op if there is none.

### hasResolver

```ts
hasResolver(name: symbol): boolean
```

Returns `true` if a resolver is bound to `name`.
