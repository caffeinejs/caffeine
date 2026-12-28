import type { EventEmitter } from 'node:events'

import { FeatureBuilder, kFeatureName, type FeatureConfigureKit, type FeatureConfigurer } from '@caffeinejs/application'
import { Logger, newNoopLogger } from '@caffeinejs/application/logger'
import { $i, isValidKey, Scopes, token, type InjectionsFor, type InjectionToken } from '@caffeinejs/di'
import { formatDuration, MAX_TIMER_DELAY, type Duration } from '@caffeinejs/std/duration'
import { errMessage } from '@caffeinejs/std/err'

import { requireDuration } from './_durations.js'
import type { DistLockBackend } from './backend.js'
import type { LockClock } from './clock.js'
import { CaffeineDistLock, DEFAULT_INSTANCE, DistLock, IDistLock } from './distlock.js'
import { kWithdraw } from './election.js'
import { ErrDistLockConfiguration } from './errors.js'
import type { LockEventMap } from './observability/channels.js'
import { DEFAULT_DIST_LOCK_OPTIONS, type DistLockConfig, type DistLockOptions } from './options.js'

type Listener = (...args: unknown[]) => void

/**
 * Fluent configuration for the distributed lock service.
 *
 * The backend is the one thing with no default: pick it, and the rest of the settings only tune how long a
 * lease lasts and how hard `acquire` tries. Everything set here is final — configuration reaches the feature
 * because the application's callback wired it through {@link config}, and a setter written in code beats
 * whatever the tree carries.
 */
export class DistLockBuilder<C = unknown> extends FeatureBuilder<C> {
  get [kFeatureName](): string {
    return this.#name === DEFAULT_INSTANCE ? 'distlock' : `distlock:${this.#name}`
  }

  readonly #name: string

  #backend: DistLockBackend | InjectionToken<DistLockBackend> | undefined
  #config: Partial<DistLockConfig> | undefined
  #ttl: Duration | undefined
  #wait: Duration | undefined
  #retryDelay: Duration | undefined
  #retryJitter: number | undefined
  #backendTimeout: Duration | undefined
  #clock: LockClock | undefined
  #logger: Logger | false | undefined
  // The service this feature binds, once it is created: what post-processors put in its place does not reach here.
  #service: CaffeineDistLock | undefined
  readonly #listeners: Array<[event: keyof LockEventMap, listener: Listener]> = []

  constructor(name: string = DEFAULT_INSTANCE, configure?: FeatureConfigurer<never, C>) {
    super(configure)
    this.#name = name
  }

  /**
   * The backend every lock runs on, as an instance or as a key to resolve it from the container.
   *
   * There is no default. A lock service that silently fell back to a single-process backend would hand a
   * fleet the one answer it must never give.
   */
  backend(backend: DistLockBackend | InjectionToken<DistLockBackend>): this {
    this.#backend = backend
    return this
  }

  /** How long a lease lasts when a call does not say. Also the default `once` window. */
  ttl(ttl: Duration): this {
    this.#ttl = ttl
    return this
  }

  /** How long `acquire` keeps retrying when a call does not say. */
  wait(wait: Duration): this {
    this.#wait = wait
    return this
  }

  /**
   * How long to pause before the second attempt, before jitter. The pause doubles after each attempt that finds the key
   * held, up to 1 second; a longer `retryDelay` is the pause throughout.
   */
  retryDelay(delay: Duration): this {
    this.#retryDelay = delay
    return this
  }

  /** The fraction of each pause added to it at random, between `0` and `1`. */
  retryJitter(fraction: number): this {
    this.#retryJitter = fraction
    return this
  }

  /**
   * The longest one backend call may take before it rejects with `ErrLockBackendTimeout`, the check at start-up aside.
   * Defaults to 5 seconds.
   */
  backendTimeout(timeout: Duration): this {
    this.#backendTimeout = timeout
    return this
  }

  /**
   * Where the lock service reads the time and schedules its timers. Defaults to the runtime's. In a test, pass a
   * `ManualClock` from `@caffeinejs/distlock/testing`, and the same one to `MemoryLockBackend`.
   */
  clock(clock: LockClock): this {
    this.#clock = clock
    return this
  }

  /**
   * The logger the lock service writes its own records to, or `false` to write none.
   *
   * Left unset, it is the application logger's child named `distlock`. The records are one per lock operation:
   * routine ones at `debug` (`trace` for an attempt that found the key held), and a `warn` for each timed-out
   * acquisition, each backend failure, each key granted after its lease ran out, each lost lease, each election callback
   * that fails and each second election for a key.
   */
  logger(logger: Logger | false): this {
    this.#logger = logger
    return this
  }

  /**
   * Adds a listener to the lock service's {@link CaffeineDistLock.events} as soon as the service exists — before
   * any lock is taken, including one taken while another binding bootstraps.
   *
   * Each call adds one more; nothing is replaced.
   */
  on<E extends keyof LockEventMap>(event: E, listener: (...args: LockEventMap[E]) => void): this {
    this.#listeners.push([event, listener as Listener])
    return this
  }

  /**
   * Reads the settings from a node of the configuration tree, e.g. `config.app.distlock`.
   *
   * The node is read once, when the feature configures. Every other method on this builder wins over what it
   * carries.
   */
  config(config: Partial<DistLockConfig>): this {
    this.#config = config
    return this
  }

  // What the messages call this instance: the unnamed one's text is unchanged.
  get #subject(): string {
    return this.#name === DEFAULT_INSTANCE ? 'distributed locking' : `distributed locking "${this.#name}"`
  }

  protected override configure(kit: FeatureConfigureKit<C>): void {
    const subject = this.#subject
    const backend = this.#backend
    if (backend === undefined) {
      throw new ErrDistLockConfiguration(
        errMessage(`Cannot install ${subject} without a backend`)
          .solutions(
            'Pass one explicitly, for example .backend(new MemoryLockBackend()) from @caffeinejs/distlock/backend/memory',
            'Or bind your own and pass its key, for example .backend(DistLockBackend)',
          )
          .reference('@caffeinejs/distlock', ErrDistLockConfiguration)
          .build(),
      )
    }

    const options: DistLockOptions = {
      ttl: this.#ttl ?? this.#config?.ttl ?? DEFAULT_DIST_LOCK_OPTIONS.ttl,
      wait: this.#wait ?? this.#config?.wait ?? DEFAULT_DIST_LOCK_OPTIONS.wait,
      retryDelay: this.#retryDelay ?? this.#config?.retryDelay ?? DEFAULT_DIST_LOCK_OPTIONS.retryDelay,
      retryJitter: this.#retryJitter ?? this.#config?.retryJitter ?? DEFAULT_DIST_LOCK_OPTIONS.retryJitter,
      backendTimeout: this.#backendTimeout ?? this.#config?.backendTimeout ?? DEFAULT_DIST_LOCK_OPTIONS.backendTimeout,
      clock: this.#clock,
    }

    // The schema bounds what the tree may carry; the fluent setter has nothing in front of it.
    if (!(options.retryJitter >= 0 && options.retryJitter <= 1)) {
      throw new ErrDistLockConfiguration(
        errMessage(`Cannot install ${subject}: retry jitter "${options.retryJitter}" is outside 0..1`)
          .solutions('Pass a fraction of each pause, for example .retryJitter(0.5)')
          .reference('@caffeinejs/distlock', ErrDistLockConfiguration)
          .build(),
      )
    }

    if (options.retryDelay > MAX_TIMER_DELAY) {
      throw new ErrDistLockConfiguration(
        errMessage(
          `Cannot install ${subject}: retry delay "${formatDuration(options.retryDelay)}" is longer than a timer can wait ("${formatDuration(MAX_TIMER_DELAY)}")`,
        )
          .solutions('Pass a shorter delay, for example .retryDelay(100 * Millisecond)')
          .reference('@caffeinejs/distlock', ErrDistLockConfiguration)
          .build(),
      )
    }

    const refused = `Cannot install ${subject}`
    requireDuration('ttl', options.ttl, refused, '.ttl(30 * Second)')
    requireDuration('wait', options.wait, refused, '.wait(5 * Second)')
    requireDuration('retryDelay', options.retryDelay, refused, '.retryDelay(100 * Millisecond)')

    if (!(options.backendTimeout > 0 && options.backendTimeout <= MAX_TIMER_DELAY)) {
      throw new ErrDistLockConfiguration(
        errMessage(
          `Cannot install ${subject}: backend timeout "${formatDuration(options.backendTimeout)}" is not greater than 0 and at most what a timer can wait ("${formatDuration(MAX_TIMER_DELAY)}")`,
        )
          .solutions('Pass a positive duration, for example .backendTimeout(5 * Second)')
          .reference('@caffeinejs/distlock', ErrDistLockConfiguration)
          .build(),
      )
    }

    const logger = this.#logger
    const listeners = [...this.#listeners]
    // Resolved at `init()`, not here: the logger is the one `.logger(...)` on the application settled on during
    // `bootstrap()`.
    const loggerKey = token<Logger>(Symbol(`@caffeinejs/distlock:logger:${this.#name}`))
    kit.container.bind(loggerKey, t =>
      t
        .toFunction(appLogger => resolveLogger(logger, appLogger), [Logger])
        .lifetime(Scopes.SINGLETON)
        .byPassPostProcessors()
        .internal(),
    )

    // A key is resolved at `init()`, so a backend bound after this feature configures is found.
    const injections: InjectionsFor<ConstructorParameters<typeof CaffeineDistLock>> = [
      isValidKey<DistLockBackend>(backend) ? backend : $i.just(backend),
      $i.just(options),
      loggerKey,
    ]

    // Before post-processors see the service, so none receives it without its listeners.
    const attach = <T extends DistLock>(_ctx: unknown, service: T): T => {
      if (service instanceof CaffeineDistLock) {
        this.#service = service
      }

      for (const [event, listener] of listeners) {
        ;(service.events as EventEmitter).on(event, listener)
      }

      return service
    }

    // Asks the service this feature created, as `onStop` does.
    const check = (): Promise<void> | undefined => this.#service?.backend.checkOnStart?.()

    // A class binding lets the container read `onDestroy` off CaffeineDistLock, so disposal releases the locks.
    if (this.#name === DEFAULT_INSTANCE) {
      // Keyed by the class and named by the token, since `DistLock` is an interface.
      kit.container.bind(CaffeineDistLock, t =>
        t
          .toClass(CaffeineDistLock, injections)
          .names(DistLock)
          .lifetime(Scopes.SINGLETON)
          .intercept(attach)
          .bootstrap(check)
          .internal(),
      )
    } else {
      // Under its key alone: under CaffeineDistLock too, a second instance would collide. Not internal: the key is
      // the public IDistLock(name).
      kit.container.bind(IDistLock(this.#name), t =>
        t.toClass(CaffeineDistLock, injections).lifetime(Scopes.SINGLETON).intercept(attach).bootstrap(check),
      )
    }
  }

  // Before any component is destroyed: a follower must not become the leader for a component that is already gone.
  protected override onStop(): void {
    this.#service?.[kWithdraw]()
  }
}

// Called by the binding's function, at `init()`, so it is handed the logger `.logger(...)` on the application settled
// on during `bootstrap()` rather than the one it started with.
function resolveLogger(logger: Logger | false | undefined, appLogger: Logger): Logger {
  if (logger === false) {
    return newNoopLogger()
  }

  return logger ?? appLogger.child({ name: 'distlock' })
}
