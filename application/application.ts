import { $i, CaffeineIoC, Scopes, type Container, type Module, type ModuleFn, type Options } from '@caffeinejs/di'
import type { Duration } from '@caffeinejs/std/duration'
import { errMessage } from '@caffeinejs/std/err'

import { printBanner, type Banner } from './banner.js'
import {
  ConfigModule,
  loadConfig,
  logConfigLoaded,
  type ConfigDefinition,
  type ConfigSnapshot,
  type ConfigStore,
} from './config/index.js'
import { passthroughConfigSchema, validateConfig } from './config/schema.js'
import { kMergedTree } from './config/store.js'
import { readPath } from './config/tree.js'
import { newConfiguration } from './configuration.js'
import { ErrCaffeine } from './error.js'
import {
  ErrFeatureAlreadyInstalled,
  kFeatureBootstrap,
  kFeatureConfigure,
  kFeatureName,
  kFeatureRun,
  kFeatureStop,
  type BootstrapKit,
  type Feature,
  type FeatureConfigureKit,
} from './feature.js'
import { kAddConfigurer, type FeatureConfigurer } from './feature_builder.js'
import { ApplicationAvailability } from './health/availability.js'
import { ApplicationHealth } from './health/health.js'
import { HealthIndicator } from './health/indicator.js'
import { kHealthRegistryOptions } from './health/options.js'
import { HealthRegistry } from './health/registry.js'
import { Log, Logger, LoggerBuilder } from './logger/index.js'
import { $t } from './schema/t.js'
import { GracefulShutdown } from './shutdown/shutdown.js'
import { ShutdownBuilder } from './shutdown/shutdown_builder.js'
import { type ShutdownOptions, defaultShutdownOptions, kShutdownPolicy } from './shutdown/shutdown_options.js'

export interface ApplicationOptions<TConfig = unknown> {
  container?: Container | Options
  /**
   * Profiles to activate, merged with the container's own and with the host's: `--caffeine.profiles`, or else
   * `CAFFEINE_PROFILES`, from the environment or the base dotenv file.
   *
   * The container's come first, then these, then the host's, and a profile named twice keeps its first place. A
   * later profile's overlays win over an earlier one's.
   */
  profiles?: string[]
  /** Built with {@link newConfiguration}. Omitted, the application loads no source and keeps every key. */
  config?: ConfigDefinition<TConfig>
  /** A plain instance to use as-is, or `false` to disable the logger entirely. */
  logger?: Logger | false
}

/**
 * Post-run information {@link Application.run} resolves to. Application kinds widen it — the HTTP
 * application adds where the server bound — so a caller can `run().then(info => …)` without holding the
 * application reference.
 */
export interface RunInfo {
  /** The resolved application name from `caffeine.name`. */
  readonly name: string
  /** The active configuration profiles. */
  readonly profiles: readonly string[]
  /**
   * What features reported about what they run, through {@link RunInfoContrib}: in push order, duplicates kept.
   *
   * ```ts
   * for (const entry of info.contrib) app.log.info(entry, 'running')
   * ```
   */
  readonly contrib: readonly RunInfoEntry[]
}

/** One thing a feature reports it runs, for {@link RunInfo.contrib}. Every key but `source` is the feature's own. */
export interface RunInfoEntry {
  /** Who pushed it: a feature's name, such as `kafka` or `kafka:orders`. */
  readonly source: string
  readonly [key: string]: unknown
}

/**
 * Where features report what they run, for {@link RunInfo.contrib}. The application binds one: a feature pushes from
 * its bootstrap hook, `kit.container.get(RunInfoContrib).push(...)`, and a plugin or a service that injects
 * it pushes from wherever it learns what it reports. What is pushed once {@link Application.run} has resolved is not
 * in the info it resolved to.
 */
export class RunInfoContrib {
  readonly #entries: RunInfoEntry[] = []

  /** Adds entries as they are, in order. Nothing is deduplicated. */
  push(...entries: RunInfoEntry[]): void {
    this.#entries.push(...entries)
  }

  /** What has been pushed so far, in push order. */
  get entries(): readonly RunInfoEntry[] {
    return [...this.#entries]
  }
}

/** Where the framework's own block lives in the configuration tree. */
export const CAFFEINE_CONFIG_NAMESPACE = ['caffeine'] as const

/**
 * The framework's own configuration: read from `caffeine.*` by every application, whether or not the
 * application's schema declares it. Declaring it is what puts it in the application's own config object too.
 */
export interface CaffeineConfig {
  name: string
}

export const DEFAULT_CAFFEINE_CONFIG: CaffeineConfig = { name: '' }

export const caffeineConfigSchema = $t.Object({
  name: $t.String({ default: DEFAULT_CAFFEINE_CONFIG.name }),
})

/** Thrown when an application is configured after {@link Application.bootstrap} has started. */
export class ErrApplicationStarted extends ErrCaffeine {
  constructor() {
    super(
      errMessage('Cannot configure the application: it has already started')
        .reference('@caffeinejs/application', ErrApplicationStarted)
        .build(),
      'ERR_APPLICATION_STARTED',
    )
  }
}

/**
 * Thrown when an application is readied or run, or its server reached, once {@link Application.close} has been called.
 */
export class ErrApplicationClosed extends ErrCaffeine {
  /**
   * @param action - What was asked, as it reads after "Cannot", e.g. `reach the server`.
   */
  constructor(action = 'start the application') {
    super(
      errMessage(`Cannot ${action}: the application has been closed`)
        .solutions('An application runs once: create a new one to start again')
        .reference('@caffeinejs/application', ErrApplicationClosed)
        .build(),
      'ERR_APPLICATION_CLOSED',
    )
  }
}

/** Thrown when an application is run a second time. */
export class ErrApplicationRunning extends ErrCaffeine {
  constructor() {
    super(
      errMessage('Cannot run the application: it has already been run')
        .reference('@caffeinejs/application', ErrApplicationRunning)
        .build(),
      'ERR_APPLICATION_RUNNING',
    )
  }
}

/** Thrown when the application is asked for something it holds only while it is ready. */
export class ErrApplicationNotReady extends ErrCaffeine {
  constructor(action: string) {
    super(
      errMessage(`Cannot ${action}: the application is not ready`)
        .solutions('Call "bootstrap()" or "run()" first')
        .reference('@caffeinejs/application', ErrApplicationNotReady)
        .build(),
      'ERR_APPLICATION_NOT_READY',
    )
  }
}

/** Thrown when {@link Application.config} is read before configuration has loaded. */
export class ErrConfigNotReady extends ErrCaffeine {
  constructor() {
    super(
      errMessage('Cannot read the application configuration: the config is not ready')
        .solutions('Call "bootstrap()" or "run()" first')
        .reference('@caffeinejs/application', ErrConfigNotReady)
        .build(),
      'ERR_CONFIG_NOT_READY',
    )
  }
}

/**
 * A headless application: owns the DI container, the installed {@link Feature}s, and the lifecycle
 * (bootstrap → run → close), with no serving platform. Bootstrap and destroy hooks live on the container: a class
 * binding that implements `OnBootstrap` / `OnDestroy` runs during `container.init()` / `container.dispose()`. A
 * feature that takes in work, such as Kafka, starts it in `run()` and stops it in `close()`, around the platform.
 * The HTTP `WebApplication` extends this and fills the protected `setup`/`start`/`drain`/`stop` steps.
 *
 * Configures fluently, and is itself the running instance — there is no separate builder:
 *
 * ```ts
 * createApplication({ config: conf.config })
 *   .install(Kafka((k, { config }) => k.brokers(config.app.kafka.brokers)))
 *   .shutdown(s => s.drainDelay(5 * Second))
 * ```
 */
export class Application<TConfig = unknown> {
  readonly #container: Container
  readonly #features: Feature[] = []
  readonly #installed = new Set<string>()
  readonly #availability = new ApplicationAvailability()
  readonly #contrib = new RunInfoContrib()
  readonly #definition: ConfigDefinition<unknown>
  readonly #optionProfiles: readonly string[]

  // Registered unconditionally: the drain policy applies to every application, probes or not. Configuration
  // reaches it only through `.shutdown((s, { config }) => s.config(...))`. Held so `.shutdown()` can configure
  // it in place.
  readonly #shutdownBuilder = new ShutdownBuilder<TConfig>()

  // Registered unconditionally, like #shutdownBuilder: a `.logger(...)` call is deferred to this Feature's own
  // `configure()`, during `bootstrap()`, so it sees resolved configuration, and binds `Logger` there.
  // `#logger` is `ApplicationOptions.logger` until then, and unset without one: setup logs through the global
  // `Log` until the builder has configured.
  readonly #loggerBuilder = new LoggerBuilder<TConfig>()
  #logger: Logger | undefined

  #banner: Banner<TConfig> | undefined
  #store: ConfigStore<unknown> | undefined
  #name = ''
  #profiles: string[] = []
  #shutdownPolicy?: ShutdownOptions
  #booting = false
  #configuring = false
  #boot?: Promise<void>
  #ready = false
  #running = false
  // The features the application configured, subclass ones included, in the order they run.
  #configured: readonly Feature[] = []
  // The features whose `onRun` completed and that are not stopped yet.
  #ran: Feature[] = []
  // The stop of the features that ran before a failed start, which may outlive `run()`.
  #rollback?: Promise<void>
  #starting?: Promise<boolean>
  #shutdown?: GracefulShutdown
  #closing?: Promise<void>
  // When the teardown's budget ends, on the clock of `performance.now()`.
  #deadline = Infinity

  /**
   * Constructs the container from the given options, or uses a caller-supplied container as-is.
   */
  constructor(options: ApplicationOptions<TConfig> = {}) {
    const c = options.container

    if (c != null && typeof (c as Container).get === 'function') {
      this.#container = c as Container
    } else {
      this.#container = new CaffeineIoC(c != null ? (c as Partial<Options>) : {})
    }

    // A copy: a caller changing its array after construction does not change what `bootstrap()` activates.
    this.#optionProfiles = [...(options.profiles ?? [])]

    // Loaded in `bootstrap()`, once the profiles are known. An application that declared nothing still loads: no
    // source, and a schema that keeps every key, so the framework's own block is read the same way.
    this.#definition =
      (options.config as ConfigDefinition<unknown> | undefined) ??
      newConfiguration(passthroughConfigSchema).build().config

    // Pushed directly, not through `install`: a subclass's private fields do not exist yet while this
    // constructor runs, so an overridable method cannot be called from here.
    this.#register(this.#shutdownBuilder)
    this.#register(this.#loggerBuilder)

    // Seeds the builder from the simple, eager path; `.logger(configure)` layers on top of this during
    // `bootstrap()`.
    if (options.logger === false) {
      this.#loggerBuilder.disable(true)
    } else if (options.logger !== undefined) {
      this.#loggerBuilder.use(options.logger)
    }
    if (options.logger !== undefined) {
      this.#logger = this.#loggerBuilder.logger
    }
  }

  get container(): Container {
    return this.#container
  }

  /** The application name from `caffeine.name`. Empty until {@link bootstrap} has run. */
  get name(): string {
    return this.#name
  }

  get profiles(): readonly string[] {
    return [...this.#profiles]
  }

  /**
   * The application's availability: whether it has started, whether it is accepting work, and whether it is
   * draining. Owned here so every application kind has one, and read — never written — by
   * {@link ApplicationHealth}.
   */
  get availability(): ApplicationAvailability {
    return this.#availability
  }

  /**
   * The application's {@link ApplicationHealth}: the instance its container binds, which injecting it or
   * `container.get(ApplicationHealth)` also returns.
   *
   * @throws ErrApplicationNotReady until {@link bootstrap} has resolved, and once {@link close} has disposed the
   *   container.
   */
  get health(): ApplicationHealth {
    // `close()` leaves `#ready` set: the container is what tells a closed application apart.
    if (!this.#ready || !this.#container.ready) {
      throw new ErrApplicationNotReady("read the application's health")
    }

    return this.#container.get(ApplicationHealth)
  }

  /**
   * The configuration as it is now: the snapshot of the current revision, which a reload replaces rather than
   * mutates. Available once configuration has loaded, which is before {@link bootstrap} resolves.
   *
   * @throws ErrConfigNotReady until configuration has loaded.
   */
  get config(): ConfigSnapshot<TConfig> {
    if (this.#store === undefined) {
      throw new ErrConfigNotReady()
    }

    // The store erases `TConfig`; this is the application's own configuration.
    return this.configSnapshot as ConfigSnapshot<TConfig>
  }

  /**
   * Records a feature without {@link install}'s dedupe refusal, and without virtual dispatch — the constructor
   * runs before a subclass's own fields exist, so an overridable method cannot be called from there. The name
   * still enters the installed set, so {@link hasFeature} answers for built-ins and a user feature colliding
   * with a built-in name is refused loudly.
   *
   * This is also the one place the application's configuration type is erased. `#features` is
   * `Feature<unknown>[]` because the store behind the kits is `ConfigStore<unknown>` by design, and a feature's
   * hooks take their kit as a method, so the parameter is bivariant and the erasure holds both ways.
   */
  #register(feature: Feature<TConfig>): void {
    this.#installed.add(feature[kFeatureName])
    this.#features.push(feature as Feature)
  }

  addModules(module: Module | ModuleFn, ...modules: Array<Module | ModuleFn>): this {
    this.assertConfigurable()
    this.#container.addModules(module, ...modules)
    return this
  }

  /**
   * Installs a feature. Callable at any point before {@link bootstrap}, and once per {@link kFeatureName} — an
   * instanced feature (`Kafka('orders')`) carries a distinct name, so it does not clash with the default
   * instance.
   *
   * A feature binds into the container; it never wires a server, so where an `.install(...)` call sits in the
   * chain does not matter. Every feature configures before the container initializes, and before any server
   * plugin runs.
   *
   * The feature's configure callback is written where the feature is constructed, and its second argument is
   * typed against the schema the `config` constructor option declared.
   *
   * ```ts
   * const conf = newConfiguration(schema).build()
   *
   * createApplication({ config: conf.config })
   *   .install(Kafka((k, { config }) => k.brokers(config.app.kafka.brokers)))
   * ```
   *
   * @throws ErrFeatureAlreadyInstalled when a feature with the same {@link kFeatureName} is already installed.
   * @throws ErrApplicationStarted when {@link bootstrap} has already started.
   */
  install(feature: Feature<TConfig>): this {
    this.assertConfigurable()

    const name = feature[kFeatureName]

    if (this.#installed.has(name)) {
      throw new ErrFeatureAlreadyInstalled(name)
    }

    this.#register(feature)
    return this
  }

  /**
   * Whether a feature carrying this {@link kFeatureName} is installed, the application's own built-ins
   * (`shutdown`, `logger`) included.
   */
  hasFeature(name: string): boolean {
    return this.#installed.has(name)
  }

  /**
   * Configures graceful shutdown: the drain delay, the teardown budget, the signals that trigger it, and the
   * dispatcher that delivers them. The feature is registered either way, so this only overrides the defaults.
   * A fluent method is the last word; `SHUTDOWN__DRAIN_DELAY` reaches the feature only through
   * `.shutdown((s, { config }) => s.config(config.shutdown))`.
   *
   * @throws ErrApplicationStarted when {@link bootstrap} has already started.
   */
  shutdown(configure: FeatureConfigurer<ShutdownBuilder<TConfig>, TConfig>): this {
    this.assertConfigurable()
    this.#shutdownBuilder[kAddConfigurer](configure)
    return this
  }

  /**
   * The application's logger. Always answers: before `bootstrap()` has configured it, the `ApplicationOptions.logger`
   * given, else a child of the global {@link Log} named `caffeine`.
   */
  get log(): Logger {
    return this.#logger ?? Log.for('caffeine')
  }

  /**
   * Configures the application's logger, with access to the resolved configuration — `.logger((b, { config })
   * => b.disable(config.app.logEnabled))`. The feature is registered either way, so this only overrides the
   * default.
   * Deferred to `bootstrap()`, like every other feature: {@link log} and the injected `Logger` reflect it once
   * `bootstrap()` has run, not as soon as this returns.
   *
   * @throws ErrApplicationStarted when {@link bootstrap} has already started.
   */
  logger(configure: FeatureConfigurer<LoggerBuilder<TConfig>, TConfig>): this {
    this.assertConfigurable()
    this.#loggerBuilder[kAddConfigurer](configure)
    return this
  }

  /**
   * Sets the {@link Banner} {@link run} prints as the application starts.
   *
   * @throws ErrApplicationStarted when {@link bootstrap} has already started.
   */
  banner(banner: Banner<TConfig>): this {
    this.assertConfigurable()
    this.#banner = banner
    return this
  }

  /**
   * Refuses configuration once {@link bootstrap} has started: the feature list is read once, so a later change
   * would be dropped rather than applied. The {@link bootstrap} callback is the exception, and it runs before
   * that list is read.
   */
  protected assertConfigurable(): void {
    if (this.#booting && !this.#configuring) {
      throw new ErrApplicationStarted()
    }
  }

  /**
   * Brings the application up to the point where it can serve.
   *
   * 1. the active profiles are decided;
   * 2. configuration **loads**, once, already profile-aware;
   * 3. `caffeine.name` is read, and the active profiles are applied to the container;
   * 4. `configure`, when passed, runs — configuration is still open, and {@link config} already answers;
   * 5. the application's {@link ApplicationAvailability} is bound;
   * 6. every feature **configures** — running the application's configure callback against its builder, then
   *    binding into the container;
   * 7. the load is reported, through the logger the features settled on;
   * 8. the container initializes;
   * 9. every feature **bootstraps** — looking up bindings;
   * 10. the platform is set up, and the configuration's live sources start being watched.
   *
   * `configure` is awaited before `container.init()`. It is not an `OnBootstrap` hook.
   *
   * Configuration loads before any feature configures and while binding is still open, which is what lets a
   * feature be configured from a setting it then consumes at binding time. Loading inside `container.init()`
   * would be too late for both.
   *
   * Runs once: a later call — while booting or after — answers with the same promise and does not run its own
   * callback, so a failed boot is not retried.
   *
   * @param configure - Called after configuration has loaded, before features configure and before the container
   *   initializes.
   * @throws ErrApplicationClosed once {@link close} has been called: a closed application is not started again.
   */
  bootstrap(): Promise<void>
  bootstrap(configure: (config: ConfigSnapshot<TConfig>, app: this) => void | Promise<void>): Promise<void>
  bootstrap(configure?: (config: ConfigSnapshot<TConfig>, app: this) => void | Promise<void>): Promise<void> {
    if (this.#closing !== undefined) {
      return Promise.reject(new ErrApplicationClosed())
    }

    this.#boot ??= this.#bootstrapOnce(configure)
    return this.#boot
  }

  async #bootstrapOnce(
    configure?: (config: ConfigSnapshot<TConfig>, app: this) => void | Promise<void>,
  ): Promise<void> {
    this.#booting = true

    // The configuration settles the profiles as it loads, before any source: the ones named in code, then the host's,
    // which the base dotenv file may name. The container's own set counts: `new CaffeineIoC({ profiles: ['test'] })`
    // names a profile as surely as an argument does.
    //
    // Not started yet: every feature configures against one revision, and the triggers arm once this is done.
    const store = await loadConfig(this.#definition, {
      profiles: [...this.#container.profiles, ...this.#optionProfiles],
      logger: () => this.log,
      start: false,
    })
    const profiles = store.profiles
    this.#store = store
    this.#container.addModules(ConfigModule(store))

    // The store closes with the container, through a hook the module installs when the container initializes. A
    // failure before then would leave the sources it loaded open, with nothing left to close them.
    //
    // Assigned once the callback has returned: a feature it installs has to be on the list that configures and
    // bootstraps. The same list throughout, after that.
    let features: Feature[]
    try {
      // The framework's own block, read from the merged tree: it is there whether or not the application's schema
      // declares it.
      const caffeine = validateConfig(
        caffeineConfigSchema,
        readPath(store[kMergedTree], CAFFEINE_CONFIG_NAMESPACE) ?? {},
      ) as CaffeineConfig

      if (profiles.length > 0) {
        this.#container.addProfiles(profiles[0], ...profiles.slice(1))
      }

      this.#name = caffeine.name
      this.#profiles = [...profiles]

      // Before the feature list is read, and before `container.init()`. Configuration methods still pass.
      this.#configuring = true
      try {
        if (configure !== undefined) {
          await configure(this.configSnapshot as ConfigSnapshot<TConfig>, this)
        }
        this.beforeConfigure()
      } finally {
        this.#configuring = false
      }

      features = this.configurers()
      this.#configured = features

      // The application's own instance, bound before any feature configures so health (and anything else) can
      // inject it rather than closing over a kit field. The lifecycle writes to this object.
      this.#container.bind(ApplicationAvailability, t =>
        t.toValue(this.#availability).lifetime(Scopes.SINGLETON).internal(),
      )
      // Likewise the one `run()` reads its contributions from, so whatever a feature pushes reaches it.
      this.#container.bind(RunInfoContrib, t => t.toValue(this.#contrib).internal())

      // Every application has one probe service, whether or not anything exposes it: `healthProbes()` serves the
      // HTTP probes from it, and anything else injects the same instance, so every caller shares one evaluation.
      // Singletons even on a container whose default scope is not, for that reason. The budgets are what `Health()`
      // bound, if it was installed.
      this.#container.bind(HealthRegistry, t =>
        t
          .toSelf([$i.provide($i.optional($i.allOf(HealthIndicator))), $i.optional(kHealthRegistryOptions), Logger])
          .lifetime(Scopes.SINGLETON)
          .internal(),
      )
      this.#container.bind(ApplicationHealth, t =>
        t.toSelf([ApplicationAvailability, HealthRegistry]).lifetime(Scopes.SINGLETON).internal(),
      )

      // Called in order and awaited together: every feature's configure callback — which the builder runs at the
      // top of its hook — has therefore run before the first feature does asynchronous work.
      const configurePending: Promise<void>[] = []

      for (const feature of features) {
        const result = feature[kFeatureConfigure](this.configureKit())
        if (result) {
          configurePending.push(result)
        }
      }

      if (configurePending.length > 0) {
        await Promise.all(configurePending)
      }

      // LoggerBuilder's own `configure()` already bound `Logger`; `#logger` is set here too so `.log` reflects
      // a `.logger(configure)` call without going through the container, which is not initialized yet.
      const logger = this.#loggerBuilder.logger
      this.#logger = logger

      // The logger is configured from configuration, so the load could not be reported until now.
      logConfigLoaded(logger, store)

      await this.#container.init()
    } catch (error) {
      await store.close()
      throw error
    }

    // Concurrent: a bootstrap hook only looks bindings up, so no feature's hook depends on another's.
    const kit = this.bootstrapKit()
    const bootstrapPending: Promise<void>[] = []

    for (const feature of features) {
      const result = feature[kFeatureBootstrap]?.(kit)
      if (result) {
        bootstrapPending.push(result)
      }
    }

    if (bootstrapPending.length > 0) {
      await Promise.all(bootstrapPending)
    }

    // The drain policy comes from whatever feature owns it, so it is read here rather than named by the
    // application: a shutdown starting before the platform finished setting up still uses the real budget.
    this.#shutdownPolicy = this.#container.getOptional(kShutdownPolicy)

    await this.setup()

    store.start()
    this.#ready = true
  }

  /**
   * Readies the application if needed, runs every feature, starts the platform, and resolves to its {@link RunInfo}.
   *
   * Features run one after another in install order, before the platform starts serving. A feature or platform that
   * fails to start stops the features that ran, waiting at most the shutdown budget, and `run()` rejects with the
   * original error: an error of that stop is logged.
   *
   * Runs once. A second call is refused, where one to {@link bootstrap} or {@link close} joins the first: a subclass's
   * `run()` takes start options — the HTTP application's listen options — and joining would drop a second call's
   * without a word.
   *
   * @throws ErrApplicationRunning when `run()` has already been called, whatever became of that call.
   * @throws ErrApplicationClosed once {@link close} has been called, including while `run()` was still booting. When the
   *   close arrives while features run, `run()` rejects once {@link close} has settled, with the failure of the feature
   *   under way when it had one. One that arrives while the platform starts lets it finish, and `run()` resolves.
   */
  async run(): Promise<RunInfo> {
    // Ahead of the first await, so a second call is refused even while the first is still booting.
    if (this.#closing !== undefined) {
      throw new ErrApplicationClosed()
    }
    if (this.#running) {
      throw new ErrApplicationRunning()
    }
    this.#running = true

    if (!this.#ready) {
      await this.bootstrap()
    }

    // A close that arrived during the boot wins: starting now would open what nothing is left to close.
    if (this.#closing !== undefined) {
      throw new ErrApplicationClosed()
    }

    printBanner(this.#banner, this.bootstrapKit() as BootstrapKit<TConfig>)

    const options = this.shutdownOptions()

    this.#shutdown = new GracefulShutdown(() => this.close(), options.dispatcher)
    this.#shutdown.install(options.signals)

    // Held so that a close arriving mid-start lets the step under way finish, and then stops what it opened.
    this.#starting = this.#startAll()
    try {
      if (!(await this.#starting)) {
        throw new ErrApplicationClosed()
      }
    } catch (error) {
      // Joins a shutdown under way: a rejection nothing handles would end the process in the middle of it.
      if (this.#closing !== undefined) {
        await this.close()
      }
      throw error
    }

    return this.runInfo()
  }

  /**
   * Runs every feature, one after another, then starts the platform. A failure stops the features that ran. Once a close
   * has begun it starts nothing more, leaves what ran for the teardown to stop, and resolves to `false`.
   */
  async #startAll(): Promise<boolean> {
    try {
      const kit = this.bootstrapKit()
      for (const feature of this.#configured) {
        if (this.#closing !== undefined) {
          return false
        }
        await feature[kFeatureRun]?.(kit)
        this.#ran.push(feature)
      }
      if (this.#closing !== undefined) {
        return false
      }
      await this.start()
      this.#availability.markStarted().acceptTraffic()
      return true
    } catch (error) {
      // The start failure is the cause: an error stopping must not replace it, nor a stop that hangs hide it.
      const budget = this.shutdownOptions().shutdownTimeout
      // A close already under way has spent part of its own budget: the features get no more than what it has left.
      const deadline = Math.min(this.#deadline, deadlineIn(budget))
      this.#rollback = this.#stopFeatures(deadline, failure => {
        this.log.error({ err: failure }, 'Cannot stop a feature after a failed start')
      })
      if (!(await settledWithin(this.#rollback, budget))) {
        this.log.warn({ budgetMs: budget }, 'Cannot stop every feature within the shutdown budget after a failed start')
      }
      throw error
    }
  }

  /** Stops every feature that ran, all at once, and hands each failure to `failed` as it happens. Never rejects. */
  async #stopFeatures(deadline: number, failed: (error: unknown) => void): Promise<void> {
    const ran = this.#ran.splice(0)
    if (ran.length === 0) {
      return
    }
    const kit = this.bootstrapKit()
    await Promise.all(
      ran.map(async feature => {
        try {
          // Read for each hook: the one before it may have run for a while before it first waited.
          const timeLeft = Math.max(0, deadline - performance.now())
          await feature[kFeatureStop]?.({ ...kit, timeLeft })
        } catch (error) {
          failed(error)
        }
      }),
    )
  }

  /**
   * Shuts down in the order an orchestrator needs, which is not the order a teardown alone would give.
   *
   * 1. availability starts refusing, so a readiness probe reports 503 on its very next poll — liveness stays
   *    correct, because a draining process must be left to finish, not restarted;
   * 2. the drain delay elapses while the application keeps working **normally**. The routing table has not caught
   *    up yet and real traffic is still arriving; rejecting it here is the bug this window exists to avoid;
   * 3. only then teardown runs — {@link drain}, then every feature's stop hook and {@link stop} together, then
   *    `container.dispose()` (which runs every `OnDestroy` hook).
   *
   * Step 2 has to precede teardown, which is why it is here and not an `OnDestroy` hook: the container disposes
   * its instances in parallel-safe reverse order with no place to hold a fixed delay ahead of them.
   *
   * Safe at any point of the lifecycle, and final: a closed application is not readied or run again. Before
   * {@link bootstrap} it tears nothing down, since nothing was brought up, and the application is closed all the same;
   * during it, it waits for the boot to settle first. An application that never served — readied but never run —
   * skips step 2, having no routing table to wait for. One still starting when the close arrives finishes the step
   * under way and starts nothing after it, so that what it opened is then closed. After a failed {@link bootstrap}, it
   * tears down what the boot brought up and logs, rather than throws, what that teardown hits: `bootstrap()` already
   * reported the failure, and in a `finally` a second error would replace it.
   *
   * Never waits for the teardown past its budget. Once the budget is spent, a warning is logged, whatever the platform
   * still waits on, such as an open connection, is cut, and the call resolves: what failed, before the budget ran out
   * or after, is logged, not thrown. A feature's stop hook or a shutdown hook still running cannot be stopped: it goes
   * on in the background, and the hooks after it run once it ends. When {@link drain} spends the whole budget, every
   * feature's stop hook begins only then, in the background too: end the process at once and they are cut short. Reaching
   * the budget does not end the process: work a hook left open keeps it alive.
   *
   * @throws AggregateError when teardown fails within its budget, to the call that started the shutdown only. Every
   * other call waits for the same shutdown and resolves.
   */
  close(): Promise<void> {
    // An orchestrator re-sends SIGTERM, and a host may close what it already closed: a later call joins the
    // shutdown under way rather than starting another, and leaves reporting its outcome to the call that started it.
    if (this.#closing !== undefined) {
      return this.#closing.then(
        () => undefined,
        () => undefined,
      )
    }

    // Nothing was brought up, so nothing is torn down; it still ends where every other close does.
    if (this.#boot === undefined) {
      this.#availability.beginDrain()
      this.#availability.markBroken('closed')
      this.#closing = Promise.resolve()
      return this.#closing
    }

    // Synchronous when booted, so availability refuses before `close()` even returns.
    this.#closing = this.#ready ? this.#drainAndClose() : this.#closeAfterBoot(this.#boot)
    return this.#closing
  }

  /** A close that arrived before {@link bootstrap} finished: waits for the boot, then closes what it left. */
  async #closeAfterBoot(boot: Promise<void>): Promise<void> {
    const booted = await boot.then(
      () => true,
      () => false,
    )

    if (booted) {
      return this.#drainAndClose()
    }

    this.#availability.beginDrain()

    for (const error of await this.#teardown(this.shutdownOptions().shutdownTimeout)) {
      this.log.error({ err: error }, 'cannot tear down what a failed bootstrap() brought up')
    }

    this.#availability.markBroken('closed')
    this.#shutdown?.uninstall()
  }

  async #drainAndClose(): Promise<void> {
    const options = this.shutdownOptions()
    // Read before the drain begins: only an application that served has a routing table to wait for.
    const served = this.#availability.started

    this.#availability.beginDrain()
    await this.beforeDrain()

    if (served && options.drainDelay > 0) {
      await delay(options.drainDelay)
    }

    const errors = await this.#teardown(options.shutdownTimeout)

    this.#availability.markBroken('closed')
    // Removed last, not first: until the shutdown actually finishes, a second signal must still reach the handler
    // that turns it into an immediate exit. Uninstalling up front hands that job back to the runtime's default
    // disposition, which kills the process mid-drain.
    this.#shutdown?.uninstall()

    if (errors.length > 0) {
      throw new AggregateError(errors, 'Errors during application shutdown')
    }
  }

  /**
   * The drain policy: what the shutdown feature published under {@link kShutdownPolicy}, else
   * {@link defaultShutdownOptions} — the latter only when a shutdown starts before the container has
   * initialized, since the feature is registered unconditionally and binds the key at configure.
   *
   * `.shutdown(s => s.drainDelay(10 * Second))` is how an application states its drain; the feature folds that with
   * the configuration tree and publishes the resolved policy here.
   */
  protected shutdownOptions(): ShutdownOptions {
    return this.#shutdownPolicy ?? defaultShutdownOptions()
  }

  /**
   * Drains the platform, stops it and every feature that ran together, then disposes the container, inside one shared
   * budget, and hands back whatever any step threw.
   *
   * One budget rather than one each: what the boot-time check validated against the termination grace period is
   * `drainDelay + shutdownTimeout`, so a full budget for disposal on top of one for the stop would put
   * `SIGKILL` inside the window that check promised. A budget of `0` waits indefinitely.
   *
   * On expiry the overrun and every failure are logged, not thrown, and {@link forceStop} cuts whatever the platform is
   * still waiting on. What is left of the teardown is not awaited: it goes on in the background, and logs what it hits.
   */
  async #teardown(budget: Duration): Promise<unknown[]> {
    this.#deadline = deadlineIn(budget)
    const spent = Promise.withResolvers<void>()
    const errors: unknown[] = []
    let overran = false

    const failed = (error: unknown): void => {
      if (overran) {
        this.log.error({ err: error }, 'Cannot finish a shutdown step')
      } else {
        errors.push(error)
      }
    }

    // Never rejects: every phase is caught, so the race below needs no rejection handler and disposal still
    // runs when a stop throws.
    const finished = (async (): Promise<void> => {
      // A start that `run()` has under way finishes first. Stopped mid-start, a platform can open what the stop
      // already closed.
      await this.#starting?.catch(() => undefined)

      // A drain that never ends must not keep the features from stopping: the end of the budget lets them go. The
      // platform's own stop still waits for it, since it cannot finish closing what it has not begun to close.
      const draining = (async () => this.drain())().catch(failed)
      await Promise.race([draining, spent.promise])
      // A rollback that ran out of time may still be stopping features: the components outlive it.
      await Promise.all([
        this.#rollback,
        this.#stopFeatures(this.#deadline, failed),
        draining.then(() => this.stop()).catch(failed),
      ])

      try {
        await this.#container.dispose()
      } catch (error) {
        failed(error)
      }
    })()

    if (await settledWithin(finished, budget)) {
      return errors
    }

    overran = true
    // Started, never waited for.
    void (async () => this.forceStop())().catch(failed)
    // The timer can fire a little before the clock reaches the deadline, and nothing is left all the same.
    this.#deadline = 0
    spent.resolve()
    this.log.warn({ budgetMs: budget }, 'Cannot finish the graceful shutdown within its budget: forcing it')
    errors.forEach(failed)

    return []
  }

  /** Ran once availability has started refusing, before the drain delay. */
  protected beforeDrain(): void | Promise<void> {
    // Nothing to do in a bare application.
  }

  /**
   * Abandons whatever {@link drain} or {@link stop} is still waiting on, once the teardown budget is spent. Called only
   * then, at which point the orchestrator's `SIGKILL` is the alternative. {@link close} does not wait for it, and a
   * failure of it is logged.
   */
  protected forceStop(): void | Promise<void> {
    // Nothing in flight in a bare application.
  }

  /** Assembles the {@link RunInfo} that {@link run} resolves to. Subclasses override to widen it. */
  protected runInfo(): RunInfo {
    return { name: this.name, profiles: this.profiles, contrib: this.#contrib.entries }
  }

  /** The snapshot of the current revision. Readable from {@link setup} onward. */
  protected get configSnapshot(): ConfigSnapshot<unknown> {
    return this.configStore.current
  }

  /**
   * The loaded configuration. Readable from {@link setup} onward; before configuration has loaded there is nothing
   * to hand back.
   */
  protected get configStore(): ConfigStore<unknown> {
    if (this.#store === undefined) {
      throw new Error('Configuration has not been loaded yet')
    }

    return this.#store
  }

  /** Whether `bootstrap()` has completed. */
  protected get started(): boolean {
    return this.#ready
  }

  /** The features installed on the application. */
  protected get features(): readonly Feature[] {
    return this.#features
  }

  /**
   * The kit passed to {@link kFeatureConfigure}. Binding is still open.
   */
  protected configureKit(): FeatureConfigureKit {
    return {
      container: this.#container,
      config: this.configSnapshot,
      store: this.configStore,
      name: this.#name,
    }
  }

  /**
   * The kit passed to {@link kFeatureBootstrap} and {@link kFeatureRun}, and to {@link kFeatureStop} with the time it
   * has. Binding is closed; the container exposes lookup only.
   */
  protected bootstrapKit(): BootstrapKit {
    return {
      container: this.#container,
      config: this.configSnapshot,
      store: this.configStore,
      // Refreshed once every feature configured, so this is the logger `.logger(...)` asked for.
      logger: this.log,
    }
  }

  /** The features configured, bootstrapped, then run and stopped. Subclasses may prepend framework ones. */
  protected configurers(): Feature[] {
    return [...this.#features]
  }

  /**
   * Ran during {@link bootstrap}, after the callback and before the feature list is read. Subclasses install
   * features that depend on what that callback configured. Configuration is still open. The container has not
   * initialized.
   */
  protected beforeConfigure(): void {
    // Nothing in a headless application.
  }

  /** Ran during `bootstrap()`, after `container.init()`. Subclasses wire their platform here, without serving. */
  protected setup(): Promise<void> {
    return Promise.resolve()
  }

  /** Ran during `run()`, after every feature has run. Subclasses start serving here. */
  protected start(): Promise<void> {
    return Promise.resolve()
  }

  /**
   * Ran during `close()`, before any feature stops. Subclasses stop taking in work here, and resolve once what they took
   * in is finished: a request may wait for work a feature does. Features stop without it once the shutdown budget is
   * spent.
   */
  protected drain(): Promise<void> {
    return Promise.resolve()
  }

  /**
   * Ran during `close()`, once {@link drain} has settled and before `container.dispose()`, at the same time as every
   * feature's stop hook. Subclasses tear down their platform here.
   */
  protected stop(): Promise<void> {
    return Promise.resolve()
  }
}

/**
 * Creates a headless {@link Application}. Mirrors the HTTP `createWebApplication`.
 *
 * Install features with `.install(Feature(configure))` — can be called at any point in the chain before
 * `bootstrap()`. Configuration is built separately with `newConfiguration` and passed in as `{ config }`.
 */
export function createApplication<TConfig = unknown>(options?: ApplicationOptions<TConfig>): Application<TConfig> {
  return new Application(options)
}

/** Waits for `work`, which never rejects, up to `budget`; `0` waits indefinitely. Resolves to whether it ended in time. */
async function settledWithin(work: Promise<void>, budget: Duration): Promise<boolean> {
  if (budget <= 0) {
    await work
    return true
  }

  let timer: ReturnType<typeof setTimeout> | undefined
  const expired = new Promise<'expired'>(resolve => {
    // Keeps the process alive: a teardown waiting on a promise alone would let it exit with the hooks still to run.
    timer = setTimeout(() => resolve('expired'), budget)
  })

  try {
    return (await Promise.race([work.then(() => 'done' as const), expired])) === 'done'
  } finally {
    clearTimeout(timer)
  }
}

/** When `budget` ends, on the clock of `performance.now()`. Never, for the `0` that waits indefinitely. */
function deadlineIn(budget: Duration): number {
  return budget > 0 ? performance.now() + budget : Infinity
}

function delay(span: Duration): Promise<void> {
  return new Promise(resolve => {
    // Keeps the process alive: with nothing else to do it would exit here, before the teardown runs.
    setTimeout(resolve, span)
  })
}
