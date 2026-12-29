---
sidebar_label: Refresher
---

# Refresher

```ts
import { Refresher } from '@caffeinejs/di'
```

---

## Refresher

```ts
interface Refresher {
  refresh(target?: symbol | Binding): Promise<void>
}
```

Accessed via `container.refresher`, or injected with `@Injectable([Refresher])`: the
interface and its injection key share one name. Controls `REFRESH`-scoped bindings —
singletons that can be discarded and recreated on demand.

After `refresh()` resolves, the next `container.get()` call for any
`REFRESH`-scoped key constructs a fresh instance. This applies to all reset
paths — `refresher.refresh()`, `container.resetInstances()`, and
`container.resetInstance(key)` — async bindings are re-awaited automatically
in all cases.

```ts
await container.refresher.refresh()
```

`target` narrows the refresh: a label refreshes the bindings carrying it, and a binding refreshes that one alone.
A binding that is not `REFRESH`-scoped is refused with `ErrNotRefreshable`.

Of the bindings a refresh reaches, an async one is torn down after those that depend on it and rebuilt after those it
depends on. A self-refreshable instance refreshes at its place in that order. A binding outside the refresh, and a
self-refreshable instance, keep what was injected into them. A refresh waits for a refresh or a `resetInstances()`
already under way. A failing hook or factory does not stop it, and the first failure is rethrown once it has
finished.

```ts
await container.refresher.refresh(kFlagsLabel)
await container.refresher.refresh(container.getBinding(RemoteConfig)!)
```

### Refreshing in place

A refresh-scoped component that implements `SelfRefreshable` keeps its instance: a refresh calls its
`[kSelfRefresh]()` method, which may be async, instead of destroying it.

```ts
import { Injectable, kSelfRefresh, Lifetime, Scopes, type SelfRefreshable } from '@caffeinejs/di'

@Injectable()
@Lifetime(Scopes.REFRESH)
class FeatureFlags implements SelfRefreshable {
  flags = loadFlags();

  [kSelfRefresh]() {
    this.flags = loadFlags()
  }
}
```

`container.resetInstances()` and `container.resetInstance(key)` destroy it like any other instance.

### Use case

`REFRESH` scope is designed for configuration or feature-flag objects that need
to be reloaded without restarting the container. A typical pattern:

```ts
@Injectable()
@Lifetime(Scopes.REFRESH)
class RemoteConfig {
  readonly flags = loadFlagsFromRemote()
}

// on a config-change event:
await container.refresher.refresh()

// next get() creates a new RemoteConfig with freshly loaded flags
const config = container.get(RemoteConfig)
```

See [Refresh scope](./scopes.md#refresh-scope) for the full scope semantics and
[`@Lifetime`](./decorators.md#lifetime) to mark a binding as refresh-scoped.
