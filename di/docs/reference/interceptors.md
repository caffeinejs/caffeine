# Interceptors

- [PostResolutionInterceptor](#postresolutioninterceptor)
- [PostProcessor](#postprocessor)
- [Aspects](#aspects)

---

## PostResolutionInterceptor

```ts
type PostResolutionInterceptor<T> = (ctx: ResolutionContext, instance: T) => T
```

A function that wraps a resolved instance. Runs after the instance is
constructed and `@PostConstruct` hooks have fired. Must return the (possibly
modified or replaced) instance.

Applied per-binding via `@Interceptor` or `.intercept()`:

```ts
// Decorator
@Injectable()
@Interceptor((ctx, instance) => new LoggingProxy(instance))
class PaymentService { ... }

// Fluent API
di.bind(PaymentService, t => t
  .toSelf()
  .intercept((ctx, instance) => new LoggingProxy(instance)))
```

Multiple interceptors on the same binding are chained — each receives the
output of the previous one.

---

## PostProcessor

```ts
interface PostProcessor {
  beforeInit(ctx: ResolutionContext, instance: unknown): unknown
  afterInit(ctx: ResolutionContext, instance: unknown): unknown
}
```

A global hook that runs on every non-bypassed instance in the container.
Unlike `PostResolutionInterceptor`, a `PostProcessor` is not bound to a specific
binding.

Register a post-processor on the container's `postProcessors` set before
calling `init()`:

```ts
class MetricsPostProcessor implements PostProcessor {
  beforeInit(ctx: ResolutionContext, instance: unknown): unknown {
    return instance
  }

  afterInit(ctx: ResolutionContext, instance: unknown): unknown {
    if (instance instanceof Observable) {
      instance.trackMetrics()
    }
    return instance
  }
}

const di = new CaffeineIoC({ modules: [appModule] })
di.postProcessors.add(new MetricsPostProcessor())
await di.init()
```

Both `beforeInit` and `afterInit` must return the instance (or a replacement).
Bindings decorated with `@BypassPostProcessors` or configured with
`.byPassPostProcessors()` are excluded from all post-processors.

---

## Aspects

An aspect runs its hooks around the methods its pointcuts select. Declare one with
`@Aspect(pointcuts, deps?)`, which needs no `@Injectable`:

```ts
import { $aop, Aspect, type JoinPoint, type MethodAspect } from '@caffeinejs/di'

@Aspect([$aop.forClass(UserService, 'findUser')], [Logger])
class LoggingAspect implements MethodAspect<UserService> {
  constructor(private readonly logger: Logger) {}

  before(joinPoint: JoinPoint<UserService>) {
    this.logger.info(`calling ${String(joinPoint.methodName)}`)
  }
}
```

A class without the decorator is registered with `container.aspect()`:

```ts
di.aspect(LoggingAspect, t => t.toSelf([Logger]).pointcuts($aop.forClass(UserService, 'findUser')))
```

| Hook                       | What it does                                                                                                                     |
| -------------------------- | -------------------------------------------------------------------------------------------------------------------------------- |
| `before(jp)`               | Runs before the method. It may change `jp.args`.                                                                                 |
| `around(jp)`               | Replaces the call. `jp.proceed()` runs the method, and may be called again, as a retry does.                                     |
| `afterReturn(jp, result)`  | Receives the result, resolved when the method is async. What it returns becomes the result, so return `result` to keep it.       |
| `afterThrow(jp, error)`    | Receives the error. Returning swallows it, and the call gives `undefined`: throw `error` again to keep the failure.              |
| `after(jp, result, error)` | Receives the result, or the error. It is not called when `afterThrow` throws synchronously. A promise it returns is not awaited. |

- An aspect is a singleton. Inject a shorter-lived dependency with `$i.provide`.
- Of several aspects on one method, the one with the lowest `@Order` is the outermost.
- An aspect runs once per call, however many of its pointcuts select the method.
- Only methods are intercepted, not getters or functions a getter returns.
- An instance that takes no new property, such as a frozen one, is wrapped in a proxy, on which a method that uses a
  private member (`#field`) fails.
- A selected method that an instance defines itself as neither writable nor configurable cannot be intercepted: resolving
  the instance fails with `ErrInvalidAspect`.
- Give each container its own object. One that two containers resolve can run the aspects of the other container, or
  none once that one is disposed.
- An aspect that is reset serves the instances built afterwards. An instance the container built before keeps
  the old one.
