# Configuring the Container

`CaffeineIoC` accepts an optional options object as its first constructor argument.
All fields are optional — omitting them gives you the defaults shown below.

```ts
import { CaffeineIoC } from '@caffeinejs/di'

const di = new CaffeineIoC({
  // options described in this guide
})
```

---

## `defaultScopeID`

**Default:** `Scopes.SINGLETON`

The scope applied to any binding that does not declare one explicitly.

```ts
import { Scopes } from '@caffeinejs/di'

const di = new CaffeineIoC({ defaultScopeID: Scopes.TRANSIENT })
```

Every binding in this container is transient unless it explicitly sets
`@Lifetime(Scopes.SINGLETON)` or calls `.lifetime(Scopes.SINGLETON)` on the binding.
An aspect registered with `container.aspect()` is always a singleton.

Built-in scopes: `Scopes.SINGLETON`, `Scopes.TRANSIENT`, `Scopes.REFRESH`, `Scopes.REQUEST`. See the [Scopes reference](../reference/scopes.md).

---

## `lazy`

**Default:** `false`

Makes all bindings lazy by default — construction is deferred to the first
`get()` call instead of happening during `init()`.

```ts
const di = new CaffeineIoC({ lazy: true })
await di.init()
// nothing constructed yet

di.get(HeavyService) // constructed here
```

Individual bindings can opt out with `@Lazy(false)` or `.lazy(false)` on the binder.

Priority chain (highest first):

1. Binding-level `@Lazy()` / `.lazy()`
2. Container `lazy` option
3. Scope default

See the [Lazy guide](./lazy-bindings.md) for the full breakdown.

---

## `profiles`

**Default:** `[]`

Activates the named profiles. Bindings annotated with `@Profile('name')` or
configured with `.profiles('name')` are only registered when the matching
profile is active. Call `addProfiles()` to append more before `compile()`.

```ts
const di = new CaffeineIoC({ profiles: ['production'] })
```

```ts
@Profile('production')
@Injectable()
class S3Storage implements Storage { ... }

@Profile('test')
@Injectable()
class InMemoryStorage implements Storage { ... }
```

See the [Profiles guide](./profiles.md).

---

## `checks`

**Default:** `{ scopes: 'compatible-scopes-only', circularReferences: true }`

### `checks.scopes`

Controls scope validation at init time. Three modes:

| Mode                       | Behaviour                                                                                                           |
| -------------------------- | ------------------------------------------------------------------------------------------------------------------- |
| `'compatible-scopes-only'` | Durable scopes (singleton, refresh) cannot depend on shorter-lived scopes (transient, request). Reverse is allowed. |
| `'no-mix'`                 | Every dependency must share the exact scope as its consumer.                                                        |
| `'off'`                    | Validation disabled.                                                                                                |

```ts
const di = new CaffeineIoC({
  checks: { scopes: 'off' },
})
```

`'compatible-scopes-only'` is the practical default — it catches the common
mistake of a singleton holding a transient reference while still allowing
singletons to depend on other singletons.

### `checks.circularReferences`

When `true`, the container detects circular dependencies at init time and throws
before any instance is created.

```ts
const di = new CaffeineIoC({
  checks: { circularReferences: false },
})
```

Disable only if you are intentionally breaking cycles with `@Lazy()`. Keeping
it enabled surfaces new cycles introduced by future edits.

---

## `decorators`

**Default:** `true`

When `true`, the container registers the `@Injectable` and `@Configuration`
classes found in the global decorator registry when it compiles, during
`compile()` / `init()`. A decorated class only has to be imported before then.

Set to `false` for fully manual containers. Decorators are then ignored
entirely: a decorated class bound with `bind()` gets only what its binding
declares, so declare its injections on the binding:

```ts
const di = new CaffeineIoC({ decorators: false })

di.bind(Logger, t => t.toSelf())
di.bind(UserService, t => t.toClass(UserService, [Logger]))

await di.init()
```

---

## All options at a glance

| Option                      | Type                                            | Default                    |
| --------------------------- | ----------------------------------------------- | -------------------------- |
| `defaultScopeID`            | `NamedToken<Scope>`                             | `Scopes.SINGLETON`         |
| `lazy`                      | `boolean`                                       | `false`                    |
| `profiles`                  | `string[]`                                      | `[]`                       |
| `checks.scopes`             | `'compatible-scopes-only' \| 'no-mix' \| 'off'` | `'compatible-scopes-only'` |
| `checks.circularReferences` | `boolean`                                       | `true`                     |
| `decorators`                | `boolean`                                       | `true`                     |
