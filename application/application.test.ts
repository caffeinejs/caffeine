import { AsyncLocalStorage } from 'node:async_hooks'
import { execFile } from 'node:child_process'
import { unlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { promisify } from 'node:util'

import { CaffeineIoC, Injectable, Profile, Scopes, token } from '@caffeinejs/di'
import type { OnBootstrap, OnDestroy } from '@caffeinejs/di'
import { type Duration, Hour, Second } from '@caffeinejs/std/duration'
import { afterEach, describe, it, expect, vi } from 'vitest'

import type { DotenvLoader, InferConfig } from './config/index.js'
import { InlineConfigSource } from './config/sources/inline/index.js'
import { JSONConfigSource } from './config/sources/json/index.js'
import { ApplicationHealth, HealthIndicator, type HealthReport, up } from './health/index.js'
import {
  Application,
  ErrApplicationClosed,
  ErrApplicationNotReady,
  ErrApplicationRunning,
  ErrApplicationStarted,
  ErrConfigNotReady,
  ErrFeatureAlreadyInstalled,
  ErrFeatureNotInstalled,
  FeatureBuilder,
  RunInfoContrib,
  type BootstrapKit,
  type FeatureConfigureKit,
  type FeatureConfigurer,
  kFeatureBootstrap,
  kFeatureConfigure,
  kFeatureName,
  kFeatureStop,
  type Feature,
  type RunInfoEntry,
  createApplication,
  newConfiguration,
} from './index.js'
import { ConsoleLogger } from './logger/console/index.js'
import { Log, newNoopLogger, type Logger } from './logger/index.js'
import { $t } from './schema/t.js'
import type { ShutdownSignal, SignalDispatcher } from './shutdown/index.js'

// The framework's own block, declared as the application root so a source can be registered against it.
const caffeineSchema = $t.Object({
  caffeine: $t.Object({ name: $t.Optional($t.String()), profiles: $t.Optional($t.List($t.String())) }, { default: {} }),
})

// Builds a headless app over an isolated container (no global autowire) with only the explicit binds —
// exercises the singleton-scan discovery path deterministically.
function appWith(configure: (container: CaffeineIoC) => void) {
  const container = new CaffeineIoC({ decorators: false })
  configure(container)
  return createApplication({ container })
}

describe('Application lifecycle', () => {
  it('runs a container OnBootstrap hook during bootstrap() and an OnDestroy hook during close()', async () => {
    const order: string[] = []

    class Beacon implements OnBootstrap, OnDestroy {
      onBootstrap() {
        order.push('bootstrap')
      }

      onDestroy() {
        order.push('destroy')
      }
    }

    const app = appWith(c => c.bind(Beacon, t => t.toClass(Beacon)))

    await app.bootstrap()
    expect(order).toEqual(['bootstrap'])
    await app.run()
    await app.close()
    expect(order).toEqual(['bootstrap', 'destroy'])
  })

  it('fail-fast: a throwing onBootstrap hook aborts bootstrap()', async () => {
    class Boom implements OnBootstrap {
      onBootstrap() {
        throw new Error('boom')
      }
    }

    const app = appWith(c => c.bind(Boom, t => t.toClass(Boom)))

    await expect(app.bootstrap()).rejects.toThrow('boom')
  })

  it('shutdown: a throwing onDestroy hook aggregates, and the container is still disposed', async () => {
    const ran: string[] = []

    class Failing implements OnDestroy {
      onDestroy() {
        ran.push('a')
        throw new Error('e1')
      }
    }
    class Ok implements OnDestroy {
      onDestroy() {
        ran.push('b')
      }
    }

    const container = new CaffeineIoC({ decorators: false })
    container.bind(Failing, t => t.toClass(Failing))
    container.bind(Ok, t => t.toClass(Ok))
    const dispose = vi.spyOn(container, 'dispose')

    const app = createApplication({ container })
    await app.bootstrap()

    await expect(app.close()).rejects.toThrow(AggregateError)
    expect(ran.sort()).toEqual(['a', 'b'])
    expect(dispose).toHaveBeenCalledOnce()
  })

  // The store closes with the container, and only an initialized container has the hook that does it. A bootstrap() that
  // fails before then must close it, or the sources it loaded stay open with nobody left to close them.
  it('closes the configuration when bootstrap() fails before the container initializes', async () => {
    const close = vi.fn()
    const conf = newConfiguration(caffeineSchema)
      .source({ name: 'watched', load: () => [{ name: 'watched', data: {} }], close })
      .build().config
    const misconfigured: Feature = {
      [kFeatureName]: 'misconfigured',
      [kFeatureConfigure]() {
        throw new Error('misconfigured')
      },
    }
    const app = createApplication({ container: new CaffeineIoC({ decorators: false }), config: conf }).install(
      misconfigured,
    )

    await expect(app.bootstrap()).rejects.toThrow('misconfigured')
    expect(close).toHaveBeenCalledOnce()
  })
})

const kSentinel = token<Record<string, unknown>>(Symbol('tracker.sentinel'))

class TrackerBuilder<C = unknown> extends FeatureBuilder<C> {
  readonly #name: string

  #value: string | undefined

  constructor(name: string, configure?: FeatureConfigurer<never, C>) {
    super(configure)
    this.#name = name
  }

  get [kFeatureName](): string {
    return this.#name
  }

  capture(value: string): this {
    this.#value = value
    return this
  }

  protected override configure(kit: FeatureConfigureKit<C>): Promise<void> {
    const value = this.#value
    kit.container.bind(kSentinel, t => t.toValue({ value }))
    return Promise.resolve()
  }
}

function tracker<C = unknown>(configure?: FeatureConfigurer<TrackerBuilder<C>, C>): Feature<C> {
  return new TrackerBuilder<C>('track', configure as never)
}

/** An instanced feature: the instance folds into the name `.install` deduplicates on. */
function keyed(instance = 'default'): Feature {
  return new TrackerBuilder(instance === 'default' ? 'keyed' : `keyed:${instance}`)
}

describe('Application.log', () => {
  // The application's own logger is only known once `bootstrap()` configured it; setup logs before that, so it
  // goes where the process sent the global `Log`, even when `Log.use()` came after the application was built.
  it('logs through the global Log before bootstrap() configures a logger', () => {
    const app = new Application({ container: new CaffeineIoC({ decorators: false }) })

    Log.use(new ConsoleLogger({ level: 'debug' }))
    try {
      expect(app.log.level).toBe('debug')
      expect(app.log.bindings()).toEqual({ name: 'caffeine' })
    } finally {
      Log.use(new ConsoleLogger())
    }
  })
})

describe('Application.install', () => {
  it('installs the feature and bootstraps it', async () => {
    const app = createApplication().install(tracker(t => t.capture('recorded')))

    await app.bootstrap()

    expect(app.container.getOptional(kSentinel)).toEqual({ value: 'recorded' })
    await app.close()
  })

  it('returns the application it was called on', () => {
    const app = createApplication()

    expect(app.install(tracker())).toBe(app)
  })

  it('does not add methods to the application', () => {
    const app = createApplication().install(tracker())

    // @ts-expect-error features no longer contribute methods
    const missing: unknown = app.track
    expect(missing).toBeUndefined()
  })

  it('throws when a feature is installed twice', () => {
    expect(() => createApplication().install(tracker()).install(tracker())).toThrow(ErrFeatureAlreadyInstalled)
  })

  it('throws when a keyed instance is installed twice', () => {
    expect(() => createApplication().install(keyed()).install(keyed())).toThrow(ErrFeatureAlreadyInstalled)
    expect(() => createApplication().install(keyed('orders')).install(keyed('orders'))).toThrow(
      ErrFeatureAlreadyInstalled,
    )
  })

  it('allows distinct keyed instances', () => {
    const app = createApplication().install(keyed()).install(keyed('orders'))
    expect(app).toBeDefined()
  })

  it('answers hasFeature for installed features and for the built-ins', () => {
    const app = createApplication()

    expect(app.hasFeature('track')).toBe(false)
    app.install(tracker())
    expect(app.hasFeature('track')).toBe(true)

    // Registered by the constructor, so a plugin depending on them can ask the same way.
    expect(app.hasFeature('shutdown')).toBe(true)
    expect(app.hasFeature('logger')).toBe(true)
    expect(app.hasFeature('nope')).toBe(false)
  })

  // The built-ins hold names too: a user feature shadowing `logger` would configure twice and bind against the
  // framework's own, so it is refused like any other duplicate.
  it('throws when a feature reuses a built-in name', () => {
    expect(() => createApplication().install(new TrackerBuilder('logger'))).toThrow(ErrFeatureAlreadyInstalled)
    expect(() => createApplication().install(new TrackerBuilder('shutdown'))).toThrow(ErrFeatureAlreadyInstalled)
  })

  // What a dependent — a server plugin reading what only the feature binds — throws at start-up. Only its throw
  // site knows which install is missing, so the fix it hands over is the one the reader acts on.
  it('names the missing feature and carries the fix the dependent handed over', () => {
    const err = new ErrFeatureNotInstalled('track', 'Install it: ".install(Track())"')

    expect(err).toBeInstanceOf(Error)
    expect(err.name).toBe('ErrFeatureNotInstalled')
    expect(err.code).toBe('ERR_FEATURE_NOT_INSTALLED')
    expect(err.message).toMatch(/^Cannot use feature "track": it is not installed/)
    expect(err.message).toContain('Install it: ".install(Track())"')
  })
})

const widgetSchema = $t.Object({ widget: $t.Object({ size: $t.Number() }) })
type WidgetConfig = { widget: { size: number } }

/** A minimal feature: reads the resolved configuration, then binds what it found. */
class WidgetFeature implements Feature<WidgetConfig> {
  bound: number | undefined

  get [kFeatureName](): string {
    return 'widget'
  }

  [kFeatureConfigure](kit: FeatureConfigureKit<WidgetConfig>): Promise<void> {
    this.bound = kit.config.widget.size
    kit.container.bind(token<number | undefined>('widget.size'), t => t.toValue(this.bound))
    return Promise.resolve()
  }

  [kFeatureBootstrap](): Promise<void> {
    return Promise.resolve()
  }
}

function widgetApp(feature: Feature<never>, size: number) {
  const conf = newConfiguration(widgetSchema)
    .source(new InlineConfigSource({ widget: { size } }))
    .build().config
  return createApplication({ container: new CaffeineIoC({ decorators: false }), config: conf }).install(feature)
}

describe('feature lifecycle', () => {
  // The one ordering guarantee the mechanism rests on: configuration resolves before any feature
  // configures, and binding is still open when it does. Resolving inside `container.init()` would be too
  // late for both.
  it('resolves configuration before a feature configures, while it can still bind', async () => {
    const feature = new WidgetFeature()
    const app = widgetApp(feature as Feature<never>, 42)

    await app.bootstrap()

    expect(feature.bound).toBe(42)
    expect(app.container.get(token<number | undefined>('widget.size'))).toBe(42)
  })

  // Application code reads the same object a feature was handed. The store is kept before features configure,
  // so a feature mid-bootstrap reads `app.config` rather than only the kit.
  it('returns the live config features were handed, once it has loaded', async () => {
    let handed: FeatureConfigureKit['config'] | undefined

    const app = widgetApp(
      {
        get [kFeatureName](): string {
          return 'reader'
        },
        [kFeatureConfigure](kit: FeatureConfigureKit): void {
          handed = kit.config
          expect(app.config).toBe(kit.config)
        },
        [kFeatureBootstrap](kit: BootstrapKit): void {
          expect(kit.config).toBe(handed)
          expect(app.config).toBe(handed)
        },
      },
      42,
    )

    expect(() => app.config).toThrow(ErrConfigNotReady)

    await app.bootstrap()

    expect(app.config).toBe(handed)
    expect(app.config.widget.size).toBe(42)
  })

  it('runs a feature that reads no configuration at all', async () => {
    let configured = false

    const app = createApplication({ container: new CaffeineIoC({ decorators: false }) }).install({
      get [kFeatureName](): string {
        return 'noop'
      },
      [kFeatureConfigure](): Promise<void> {
        configured = true
        return Promise.resolve()
      },
      [kFeatureBootstrap](): Promise<void> {
        return Promise.resolve()
      },
    })

    await app.bootstrap()

    expect(configured).toBe(true)
  })

  // A tree that cannot validate is a broken application, and saying so at `bootstrap()` is earlier and more
  // legible than failing at whatever moment a feature first read it.
  it('fails start-up when the configuration cannot be validated, before anything binds', async () => {
    let configured = false

    // The tree carries a string where the schema declares a number.
    const conf = newConfiguration(widgetSchema)
      .source(new InlineConfigSource({ widget: { size: 'not-a-number' } }))
      .build().config

    const app = createApplication({ container: new CaffeineIoC({ decorators: false }), config: conf }).install({
      get [kFeatureName](): string {
        return 'strict'
      },
      [kFeatureConfigure](): Promise<void> {
        configured = true
        return Promise.resolve()
      },
      [kFeatureBootstrap](): Promise<void> {
        return Promise.resolve()
      },
    })

    await expect(app.bootstrap()).rejects.toThrow()
    expect(configured).toBe(false)
  })

  it('configures before the container initializes, and bootstraps after', async () => {
    const order: string[] = []

    const app = createApplication({ container: new CaffeineIoC({ decorators: false }) }).install({
      [kFeatureName]: 'order',
      [kFeatureConfigure](): void {
        order.push('configure')
      },
      [kFeatureBootstrap](): void {
        order.push('bootstrap')
      },
    })

    const init = app.container.init.bind(app.container)
    app.container.init = async () => {
      order.push('init')
      await init()
    }

    await app.bootstrap()

    expect(order).toEqual(['configure', 'init', 'bootstrap'])
  })
})

describe('feature bootstrap', () => {
  // Bootstrap is only for looking bindings up after `container.init()`. A feature that has nothing to look up
  // should not have to say so, which is why the hook is optional.
  it('readies a feature that declares no bootstrap hook', async () => {
    let configured = false

    const app = createApplication({ container: new CaffeineIoC({ decorators: false }) }).install({
      [kFeatureName]: 'configure-only',
      [kFeatureConfigure](): void {
        configured = true
      },
    })

    await app.bootstrap()

    expect(configured).toBe(true)
  })

  // The logger feature configures in the same phase as every other feature, so a feature cannot read the final
  // logger while configuring. By bootstrap it is settled, and the kit must carry that one, not the eager default
  // the application started with: otherwise `.logger(b => b.use(...))` would not reach feature code.
  it('hands bootstrap the logger the application configured', async () => {
    const custom: Logger = { ...newNoopLogger() }
    let seen: Logger | undefined

    const app = createApplication({ container: new CaffeineIoC({ decorators: false }) })
      .logger(b => b.use(custom))
      .install({
        [kFeatureName]: 'reads-logger',
        [kFeatureConfigure](): void {
          // Nothing to bind.
        },
        [kFeatureBootstrap](kit: BootstrapKit): void {
          seen = kit.logger
        },
      })

    await app.bootstrap()

    expect(seen).toBe(custom)
  })
})

describe('bootstrap() callback', () => {
  // The callback is the place that can still install a feature after the config exists and before the list
  // of features is read. A feature added there has to configure and bootstrap, or the call only looks like it worked.
  it('configures and bootstraps a feature installed from the callback, against the loaded config', async () => {
    const conf = newConfiguration(widgetSchema)
      .source(new InlineConfigSource({ widget: { size: 7 }, caffeine: { name: 'petstore' } }))
      .build().config
    const app = createApplication({ container: new CaffeineIoC({ decorators: false }), config: conf })

    let seenSize: number | undefined
    let bootstrapped = false

    await app.bootstrap((config, application) => {
      expect(config).toBe(application.config)
      expect(config.widget.size).toBe(7)
      expect(application.name).toBe('petstore')

      application.install({
        [kFeatureName]: 'from-callback',
        [kFeatureConfigure](kit: FeatureConfigureKit<WidgetConfig>): void {
          seenSize = kit.config.widget.size
          expect(kit.config).toBe(config)
        },
        [kFeatureBootstrap](): void {
          bootstrapped = true
        },
      })
    })

    expect(seenSize).toBe(7)
    expect(bootstrapped).toBe(true)
  })

  // Omitting `config` still loads: a passthrough definition with no sources. The getter must not treat that
  // as missing.
  it('exposes an empty config when none was declared, and refuses the read before it has loaded', async () => {
    const app = createApplication({ container: new CaffeineIoC({ decorators: false }) })

    expect(() => app.config).toThrow(ErrConfigNotReady)

    await app.bootstrap((_config, application) => {
      expect(application.config).toEqual({})
    })

    expect(app.config).toEqual({})
  })

  // `container.init()` runs OnBootstrap. The callback has to have returned before that, including when it awaits.
  it('awaits the callback before the container initializes and before features bootstrap', async () => {
    const order: string[] = []

    class Beacon implements OnBootstrap {
      onBootstrap() {
        order.push('init')
      }
    }

    const app = appWith(c => c.bind(Beacon, t => t.toClass(Beacon)))

    await app.bootstrap(async (_config, application) => {
      order.push('callback')
      application.install({
        [kFeatureName]: 'ordered',
        [kFeatureConfigure](): void {
          order.push('configure')
        },
        [kFeatureBootstrap](): void {
          order.push('bootstrap')
        },
      })
      await Promise.resolve()
      order.push('callback-done')
    })

    expect(order).toEqual(['callback', 'callback-done', 'configure', 'init', 'bootstrap'])
  })

  // A callback that throws is a boot that never initialized the container, so the store has to be closed here.
  it('closes the configuration when the callback throws, before the container initializes', async () => {
    const close = vi.fn()
    const conf = newConfiguration(caffeineSchema)
      .source({ name: 'watched', load: () => [{ name: 'watched', data: {} }], close })
      .build().config
    const app = createApplication({ container: new CaffeineIoC({ decorators: false }), config: conf })

    await expect(
      app.bootstrap(() => {
        throw new Error('callback')
      }),
    ).rejects.toThrow('callback')
    expect(close).toHaveBeenCalledOnce()
  })

  // The first call owns the boot. A callback on a later call would never run, and must not look like it did.
  it('does not run a callback passed to a later bootstrap()', async () => {
    let runs = 0
    const app = createApplication({ container: new CaffeineIoC({ decorators: false }) })
    const first = app.bootstrap(() => {
      runs++
    })
    const second = app.bootstrap(() => {
      runs++
    })

    await Promise.all([first, second])
    expect(runs).toBe(1)
  })
})

describe('configuring a started application', () => {
  // `bootstrap()` reads the feature list once. A change made after that point would be dropped without a word, so
  // it is refused instead: a misplaced call must not look like it worked.
  const late: Feature = {
    [kFeatureName]: 'late',
    [kFeatureConfigure]() {
      // Nothing to bind.
    },
    [kFeatureBootstrap]() {
      // Nothing to register.
    },
  }

  it('refuses configuration once bootstrap() has completed', async () => {
    const app = createApplication({ container: new CaffeineIoC({ decorators: false }) })
    await app.bootstrap()

    expect(() => app.install(late)).toThrow(ErrApplicationStarted)
    expect(() => app.shutdown(s => s.signals(false))).toThrow(ErrApplicationStarted)
  })

  it('refuses configuration while bootstrap() is still in flight', async () => {
    const app = createApplication({ container: new CaffeineIoC({ decorators: false }) })
    const ready = app.bootstrap()

    expect(() => app.install(late)).toThrow(ErrApplicationStarted)

    await ready
  })
})

describe('application name and profiles', () => {
  // `hostProfiles` reads the real environment, so a stub left behind would leak into the next case.
  afterEach(() => {
    vi.unstubAllEnvs()
  })

  class EuOnly {}

  @Injectable()
  @Profile('opt')
  class OptOnly {}

  it('defaults name to empty after bootstrap()', async () => {
    const app = createApplication({ container: new CaffeineIoC({ decorators: false }) })
    await app.bootstrap()

    expect(app.name).toBe('')
  })

  it('reads caffeine.name from a config source', async () => {
    const conf = newConfiguration(caffeineSchema)
      .source(new InlineConfigSource({ caffeine: { name: 'petstore' } }))
      .build().config
    const app = createApplication({ container: new CaffeineIoC({ decorators: false }), config: conf })
    await app.bootstrap()

    expect(app.name).toBe('petstore')
  })

  it('hands a feature the application name as it configures', async () => {
    const conf = newConfiguration(caffeineSchema)
      .source(new InlineConfigSource({ caffeine: { name: 'petstore' } }))
      .build().config
    let handed: string | undefined
    const app = createApplication({ container: new CaffeineIoC({ decorators: false }), config: conf }).install({
      get [kFeatureName](): string {
        return 'reader'
      },
      [kFeatureConfigure](kit: FeatureConfigureKit): void {
        handed = kit.name
      },
    })
    await app.bootstrap()

    expect(handed).toBe('petstore')
  })

  it('hands a feature an empty application name when the configuration sets none', async () => {
    let handed: string | undefined
    const app = createApplication({ container: new CaffeineIoC({ decorators: false }) }).install({
      get [kFeatureName](): string {
        return 'reader'
      },
      [kFeatureConfigure](kit: FeatureConfigureKit): void {
        handed = kit.name
      },
    })
    await app.bootstrap()

    expect(handed).toBe('')
  })

  it('applies CAFFEINE_PROFILES to the container', async () => {
    vi.stubEnv('CAFFEINE_PROFILES', 'eu')

    const app = createApplication({ container: new CaffeineIoC({ decorators: false }) })
    await app.bootstrap()

    expect(app.container.profiles.has('eu')).toBe(true)
  })

  // The container's own set is a profile source in its own right, and the up-front sources union rather than
  // replace each other: a container built for `test` still picks up what the environment names.
  it('unions the environment onto a user-supplied container', async () => {
    vi.stubEnv('CAFFEINE_PROFILES', 'eu')

    const container = new CaffeineIoC({ decorators: false, profiles: ['test'] })
    const app = createApplication({ container })
    await app.bootstrap()

    expect(container.profiles.has('test')).toBe(true)
    expect(container.profiles.has('eu')).toBe(true)
    expect(app.profiles).toEqual(['test', 'eu'])
  })

  it('does not register a profiled bean without matching config profiles', async () => {
    const container = new CaffeineIoC({ decorators: false })
    container.bind(EuOnly, t => t.toSelf().profiles('eu'))
    const app = createApplication({ container })
    await app.bootstrap()

    expect(container.has(EuOnly)).toBe(false)
  })

  it('registers a profiled bean when the active profiles include it', async () => {
    vi.stubEnv('CAFFEINE_PROFILES', 'eu')

    const container = new CaffeineIoC({ decorators: false })
    container.bind(EuOnly, t => t.toSelf().profiles('eu'))
    const app = createApplication({ container })
    await app.bootstrap()

    expect(container.has(EuOnly)).toBe(true)
  })

  // The base dotenv file loads before the profiles are read, so what it names switches beans on as the environment
  // would. The loader sets the variable whenever it reads the base file, as a real one does.
  it('activates the profiles the base dotenv file names', async () => {
    vi.stubEnv('CAFFEINE_PROFILES', undefined)
    const loader: DotenvLoader = filenames => {
      if (filenames.at(-1)?.endsWith('.env') && process.env.CAFFEINE_PROFILES === undefined) {
        vi.stubEnv('CAFFEINE_PROFILES', 'eu')
      }
    }

    const container = new CaffeineIoC({ decorators: false })
    container.bind(EuOnly, t => t.toSelf().profiles('eu'))
    const conf = newConfiguration(caffeineSchema).dotEnv({ loader, path: 'config' }).build().config
    const app = createApplication({ container, config: conf })
    await app.bootstrap()

    expect(app.profiles).toEqual(['eu'])
    expect(container.has(EuOnly)).toBe(true)
  })

  // Options rather than a container: the application builds the container from them, decorators: false included.
  it('builds its container from the options it is given', async () => {
    const app = createApplication({ container: { decorators: false, profiles: ['opt'] } })
    await app.bootstrap()

    expect(app.container.profiles.has('opt')).toBe(true)
    expect(app.container.has(OptOnly)).toBe(false)
  })

  it('activates the profiles its options name', async () => {
    const container = new CaffeineIoC({ decorators: false })
    container.bind(EuOnly, t => t.toSelf().profiles('eu'))
    const app = createApplication({ container, profiles: ['eu'] })
    await app.bootstrap()

    expect(app.profiles).toEqual(['eu'])
    expect(container.has(EuOnly)).toBe(true)
  })

  // The order is the overlay order, a later profile's files winning: the container's, the options', then the host's.
  it('merges its options with the container and the environment, naming each profile once', async () => {
    vi.stubEnv('CAFFEINE_PROFILES', 'dev,eu')

    const container = new CaffeineIoC({ decorators: false, profiles: ['test', 'eu'] })
    const app = createApplication({ container, profiles: ['eu', 'canary', 'test'] })
    await app.bootstrap()

    expect(app.profiles).toEqual(['test', 'eu', 'canary', 'dev'])
  })

  // A file source makes a file name of a profile, wherever it was named.
  it('refuses a profile in its options that is a path', async () => {
    const app = createApplication({ container: new CaffeineIoC({ decorators: false }), profiles: ['../secrets'] })

    await expect(app.bootstrap()).rejects.toMatchObject({ code: 'ERR_CONFIG_PROFILE' })
  })

  it('run() resolves to the application name and active profiles', async () => {
    vi.stubEnv('CAFFEINE_PROFILES', 'eu')

    const conf = newConfiguration(caffeineSchema)
      .source(new InlineConfigSource({ caffeine: { name: 'petstore' } }))
      .build().config
    const app = createApplication({ container: new CaffeineIoC({ decorators: false }), config: conf })

    // The point: a caller reads post-start identity straight off run(), without keeping the app handle to
    // poll app.name / app.profiles.
    const info = await app.run()
    await app.close()

    expect(info).toEqual({ name: 'petstore', profiles: ['eu'], contrib: [] })
  })

  // What a caller prints once the application starts: every entry a feature pushed, in push order. Nothing is
  // deduplicated, so a feature reporting the same thing twice shows twice.
  it('run() resolves to what features contributed, in push order and duplicates kept', async () => {
    const pushing = (name: string, ...entries: RunInfoEntry[]): Feature => ({
      [kFeatureName]: name,
      [kFeatureConfigure](): void {},
      [kFeatureBootstrap](kit: BootstrapKit): void {
        kit.container.get(RunInfoContrib).push(...entries)
      },
    })

    const app = createApplication({ container: new CaffeineIoC({ decorators: false }) })
      .install(pushing('kafka', { source: 'kafka', brokers: ['localhost:9092'] }))
      .install(
        pushing(
          'messaging',
          { source: 'messaging', destination: 'orders' },
          { source: 'messaging', destination: 'orders' },
        ),
      )

    const info = await app.run()
    await app.close()

    expect(info.contrib).toEqual([
      { source: 'kafka', brokers: ['localhost:9092'] },
      { source: 'messaging', destination: 'orders' },
      { source: 'messaging', destination: 'orders' },
    ])
  })

  it('deduplicates the active profiles before applying them', async () => {
    vi.stubEnv('CAFFEINE_PROFILES', 'eu,eu,dev')

    const app = createApplication({ container: new CaffeineIoC({ decorators: false }) })
    await app.bootstrap()

    expect(app.profiles).toEqual(['eu', 'dev'])
  })

  // A value that only exists once the tree has resolved cannot decide what that resolve reads. Taken up after the
  // load, it would switch on the beans of a profile whose overlays never loaded, so it stays an ordinary key.
  it('activates no profile a source carries', async () => {
    const container = new CaffeineIoC({ decorators: false })
    container.bind(EuOnly, t => t.toSelf().profiles('eu'))
    const conf = newConfiguration(caffeineSchema)
      .source(new InlineConfigSource({ caffeine: { profiles: ['eu'] } }))
      .build().config
    const app = createApplication({ container, config: conf })
    await app.bootstrap()

    expect(app.profiles).toEqual([])
    expect(container.profiles.has('eu')).toBe(false)
    expect(container.has(EuOnly)).toBe(false)
  })
})

describe('profile-segregated config files', () => {
  const files: string[] = []

  async function writeTmp(name: string, content: string): Promise<string> {
    const path = join(tmpdir(), name)
    await writeFile(path, content, 'utf8')
    files.push(path)
    return path
  }

  afterEach(async () => {
    for (const f of files.splice(0)) {
      await unlink(f).catch(() => undefined)
    }
  })

  // A base file naming its own profiles would pick overlays that no other source, and no bean, follows.
  it('loads no overlay a base file names for itself', async () => {
    const base = await writeTmp('app-e2e.json', JSON.stringify({ caffeine: { name: 'base', profiles: ['eu'] } }))
    await writeTmp('app-e2e-eu.json', JSON.stringify({ caffeine: { name: 'eu-app' } }))

    const conf = newConfiguration(caffeineSchema).source(new JSONConfigSource(base)).build().config
    const app = createApplication({ container: new CaffeineIoC({ decorators: false }), config: conf })
    await app.bootstrap()

    expect(app.name).toBe('base')
    expect(app.profiles).toEqual([])
  })

  it('loads the overlay named by the application options', async () => {
    const base = await writeTmp('app-opt.json', JSON.stringify({ caffeine: { name: 'base' } }))
    await writeTmp('app-opt-eu.json', JSON.stringify({ caffeine: { name: 'eu-app' } }))

    const conf = newConfiguration(caffeineSchema).source(new JSONConfigSource(base)).build().config
    const app = createApplication({
      container: new CaffeineIoC({ decorators: false }),
      config: conf,
      profiles: ['eu'],
    })
    await app.bootstrap()

    expect(app.name).toBe('eu-app')
    expect(app.profiles).toEqual(['eu'])
  })

  it('loads the overlay named by the container own profiles', async () => {
    const base = await writeTmp('app-ctr.json', JSON.stringify({ caffeine: { name: 'base' } }))
    await writeTmp('app-ctr-test.json', JSON.stringify({ caffeine: { name: 'test-app' } }))

    const conf = newConfiguration(caffeineSchema).source(new JSONConfigSource(base)).build().config
    const app = createApplication({
      container: new CaffeineIoC({ decorators: false, profiles: ['test'] }),
      config: conf,
    })
    await app.bootstrap()

    expect(app.name).toBe('test-app')
    expect(app.profiles).toEqual(['test'])
  })
})

const execFileAsync = promisify(execFile)
const sleep = (ms: number): Promise<void> => new Promise(resolve => setTimeout(resolve, ms))

/** Records signal wiring without touching the real process. */
class FakeDispatcher implements SignalDispatcher {
  readonly handlers = new Map<ShutdownSignal, () => void>()
  exitCode: number | undefined

  on(signal: ShutdownSignal, handler: () => void): void {
    this.handlers.set(signal, handler)
  }

  off(signal: ShutdownSignal): void {
    this.handlers.delete(signal)
  }

  exit(): void {}
  setExitCode(code: number): void {
    this.exitCode = code
  }

  warn(): void {}
  error(): void {}
}

// A headless application had no signal handling and no drain at all before graceful shutdown moved into
// Application — a Kafka consumer with no HTTP server was simply killed mid-message.
describe('headless application shutdown', () => {
  it('refuses traffic before the drain delay and disposes the container after it', async () => {
    let hookAt = 0

    class Recorder implements OnDestroy {
      onDestroy() {
        hookAt = Date.now()
      }
    }

    const container = new CaffeineIoC({ decorators: false })
    container.bind(Recorder, t => t.toSelf())

    const app = createApplication({ container }).shutdown(s => s.drainDelay(300))

    await app.run()

    expect(app.availability.ready).toBe('accepting')
    expect(app.availability.started).toBe(true)

    const startedAt = Date.now()
    const closing = app.close()

    // No await in between: the flip has to be immediate, not deferred until the delay elapses.
    expect(app.availability.draining).toBe(true)
    expect(app.availability.ready).toBe('refusing')
    expect(app.availability.live).toBe('correct')

    await closing

    expect(hookAt - startedAt).toBeGreaterThanOrEqual(250)
    expect(app.availability.live).toBe('broken')
  })

  it('skips the wait when no drain delay is configured', async () => {
    const app = createApplication()
    await app.run()

    const startedAt = Date.now()
    await app.close()

    expect(Date.now() - startedAt).toBeLessThan(250)
  })

  it('joins a second close instead of starting another one', async () => {
    let hooks = 0

    class Recorder implements OnDestroy {
      onDestroy() {
        hooks++
      }
    }

    const container = new CaffeineIoC({ decorators: false })
    container.bind(Recorder, t => t.toSelf())

    const app = createApplication({ container }).shutdown(s => s.drainDelay(100))
    await app.run()

    await Promise.all([app.close(), app.close()])

    expect(hooks).toBe(1)
  })

  it('installs the configured signals and drains when one arrives', async () => {
    const dispatcher = new FakeDispatcher()
    const app = createApplication().shutdown(s => s.drainDelay(50).signals(['SIGTERM']).dispatcher(dispatcher))

    await app.run()

    expect(dispatcher.handlers.has('SIGTERM')).toBe(true)

    dispatcher.handlers.get('SIGTERM')!()
    await vi.waitFor(() => expect(dispatcher.exitCode).toBe(0))

    expect(app.availability.draining).toBe(true)
    // Handlers are removed only once the shutdown has finished, so a second signal can still force an exit.
    expect(dispatcher.handlers.size).toBe(0)
  })

  it('installs nothing under a test runner by default', async () => {
    const before = process.listenerCount('SIGTERM')
    const app = createApplication()

    await app.run()

    expect(process.listenerCount('SIGTERM')).toBe(before)

    await app.close()
  })

  it('stops waiting for a destroy hook at exactly the teardown budget, warns of it, and close() resolves', async () => {
    const warnings: unknown[] = []
    const logger: Logger = { ...newNoopLogger(), warn: (fields: unknown) => void warnings.push(fields) }
    const started = Promise.withResolvers<void>()
    const held = Promise.withResolvers<void>()
    class Hanging implements OnDestroy {
      async onDestroy() {
        started.resolve()
        await held.promise
      }
    }

    const container = new CaffeineIoC({ decorators: false })
    container.bind(Hanging, t => t.toSelf())

    const app = createApplication({ container, logger }).shutdown(s => s.drainDelay(0).shutdownTimeout(20 * Second))
    await app.run()

    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
    try {
      let settled = false
      const closing = app.close().finally(() => (settled = true))
      await started.promise

      await vi.advanceTimersByTimeAsync(20 * Second - 1)
      expect(settled).toBe(false)
      expect(warnings).toEqual([])

      await vi.advanceTimersByTimeAsync(1)
      expect(settled).toBe(true)
      await expect(closing).resolves.toBeUndefined()
      expect(warnings).toEqual([{ budgetMs: 20_000 }])
      expect(app.availability.live).toBe('broken')
    } finally {
      vi.useRealTimers()
      held.resolve()
    }
  })

  it('resolves at the teardown budget when the forced stop itself never settles', async () => {
    let forced = 0
    const stopping = Promise.withResolvers<void>()
    class Stuck extends Application {
      protected override stop(): Promise<void> {
        stopping.resolve()
        return new Promise(() => undefined)
      }

      protected override forceStop(): Promise<void> {
        forced++
        return new Promise(() => undefined)
      }
    }

    const app = new Stuck().logger(l => l.disable()).shutdown(s => s.drainDelay(0).shutdownTimeout(100))
    await app.run()

    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
    try {
      let settled = false
      const closing = app.close().finally(() => (settled = true))
      await stopping.promise

      await vi.advanceTimersByTimeAsync(100)
      expect(settled).toBe(true)
      expect(forced).toBe(1)
      await expect(closing).resolves.toBeUndefined()
    } finally {
      vi.useRealTimers()
    }
  })

  // Nothing waits for the forced stop, so a failure of it reaches nobody but the log.
  it.each<[string, (failure: Error) => Promise<void>]>([
    ['rejects', failure => Promise.reject(failure)],
    [
      'throws',
      failure => {
        throw failure
      },
    ],
  ])('logs the failure of a forced stop that %s, and close() resolves', async (_name, fail) => {
    const failure = new Error('Cannot cut the connections')
    const logged: unknown[] = []
    const logger: Logger = {
      ...newNoopLogger(),
      error: (fields: unknown) => void logged.push((fields as { err: unknown }).err),
    }
    const stopping = Promise.withResolvers<void>()
    class Stuck extends Application {
      protected override stop(): Promise<void> {
        stopping.resolve()
        return new Promise(() => undefined)
      }

      protected override forceStop(): Promise<void> {
        return fail(failure)
      }
    }
    const app = new Stuck({ logger }).shutdown(s => s.drainDelay(0).shutdownTimeout(100))
    await app.run()

    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
    try {
      const closing = app.close()
      await stopping.promise

      await vi.advanceTimersByTimeAsync(100)
      await expect(closing).resolves.toBeUndefined()
      expect(logged).toHaveLength(1)
      expect(logged[0]).toBe(failure)
    } finally {
      vi.useRealTimers()
    }
  })

  // `close()` has settled by then, so the log is the only place left that can tell of it.
  it('logs a destroy hook that fails once the teardown budget is spent', async () => {
    const logged = Promise.withResolvers<{ err: unknown }>()
    const logger: Logger = {
      ...newNoopLogger(),
      error: (fields: unknown) => logged.resolve(fields as { err: unknown }),
    }
    const held = Promise.withResolvers<void>()
    const failure = new Error('Cannot flush the buffer')
    class Failing implements OnDestroy {
      async onDestroy() {
        await held.promise
        throw failure
      }
    }

    const container = new CaffeineIoC({ decorators: false })
    container.bind(Failing, t => t.toSelf())

    const app = createApplication({ container, logger }).shutdown(s => s.drainDelay(0).shutdownTimeout(100))
    await app.run()
    await expect(app.close()).resolves.toBeUndefined()

    held.resolve()

    // The container reports the hooks that failed together, as one failure of the teardown.
    const { err } = await logged.promise
    expect(err).toBeInstanceOf(AggregateError)
    expect((err as AggregateError).errors).toHaveLength(1)
    expect((err as AggregateError).errors[0]).toBe(failure)
  })

  it('resolves at the teardown budget when the platform had already failed to stop, and logs that failure', async () => {
    const failure = new Error('Cannot stop the server')
    const logged: unknown[] = []
    const logger: Logger = {
      ...newNoopLogger(),
      error: (fields: unknown) => void logged.push((fields as { err: unknown }).err),
    }
    const held = Promise.withResolvers<void>()
    class Hanging implements OnDestroy {
      onDestroy() {
        return held.promise
      }
    }
    class Failing extends Application {
      protected override stop(): Promise<void> {
        return Promise.reject(failure)
      }
    }
    const container = new CaffeineIoC({ decorators: false })
    container.bind(Hanging, t => t.toSelf())
    const app = new Failing({ container, logger }).shutdown(s => s.drainDelay(0).shutdownTimeout(100))
    await app.run()

    try {
      await expect(app.close()).resolves.toBeUndefined()
      expect(logged).toHaveLength(1)
      expect(logged[0]).toBe(failure)
    } finally {
      held.resolve()
    }
  })

  // A pending promise keeps no process alive, so only a child process shows what does. It runs the package's build, as
  // an application does.
  it.each([
    ['the drain delay', 50, 5_000, 'undefined'],
    ['the teardown budget', 0, 50, 'new Promise(() => {})'],
  ])('keeps a process with nothing else to do alive through %s', async (_name, drainDelay, budget, hook) => {
    const script = `
      import { createApplication } from '@caffeinejs/application'
      import { CaffeineIoC } from '@caffeinejs/di'

      class Hooked {
        onDestroy() {
          console.log('destroyed')
          return ${hook}
        }
      }
      const container = new CaffeineIoC({ decorators: false })
      container.bind(Hooked, t => t.toSelf())
      const app = createApplication({ container })
        .logger(l => l.disable())
        .shutdown(s => s.drainDelay(${drainDelay}).shutdownTimeout(${budget}).signals(false))
      await app.run()
      console.log('closing')
      await app.close()
      console.log('closed')
    `
    const { stdout } = await execFileAsync(process.execPath, ['--input-type=module', '--eval', script], {
      cwd: import.meta.dirname,
    })

    expect(stdout.trim().split('\n').slice(-3)).toEqual(['closing', 'destroyed', 'closed'])
  })

  // A budget of 0 is no budget: the teardown runs to its end however long it takes, and nothing is cut.
  it('waits out a slow destroy hook when shutdownTimeout is 0', async () => {
    const started = Promise.withResolvers<void>()
    const held = Promise.withResolvers<void>()

    class Slow implements OnDestroy {
      async onDestroy() {
        started.resolve()
        await held.promise
      }
    }

    const container = new CaffeineIoC({ decorators: false })
    container.bind(Slow, t => t.toSelf())

    const app = createApplication({ container }).shutdown(s => s.drainDelay(0).shutdownTimeout(0))
    await app.run()

    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
    try {
      let settled = false
      const closing = app.close().finally(() => (settled = true))
      await started.promise

      await vi.advanceTimersByTimeAsync(1 * Hour)
      expect(settled).toBe(false)

      held.resolve()
      await expect(closing).resolves.toBeUndefined()
    } finally {
      vi.useRealTimers()
    }
  })

  it('still disposes the container when a destroy hook throws', async () => {
    class Failing implements OnDestroy {
      onDestroy() {
        throw new Error('hook failed')
      }
    }

    const container = new CaffeineIoC({ decorators: false })
    container.bind(Failing, t => t.toSelf())

    const app = createApplication({ container })
    await app.run()

    await expect(app.close()).rejects.toThrow(AggregateError)
    await sleep(0)

    expect(app.availability.live).toBe('broken')
  })
})

// A platform whose start can be held open, recording what the lifecycle asked of it and in which order.
class Platform extends Application {
  readonly calls: string[] = []
  readonly listening = Promise.withResolvers<void>()

  protected override async start(): Promise<void> {
    this.calls.push('start')
    await this.listening.promise
    this.calls.push('listening')
  }

  protected override stop(): Promise<void> {
    this.calls.push('stop')
    return Promise.resolve()
  }
}

// Counts every handler installed: a second set is what a repeated run() used to leave behind.
class CountingDispatcher extends FakeDispatcher {
  installed = 0

  override on(signal: ShutdownSignal, handler: () => void): void {
    this.installed++
    super.on(signal, handler)
  }
}

// Closing is what every caller does on the way out — a signal handler, a host stopping a worker, a test's
// cleanup — so it has to be safe wherever the application is in its lifecycle, and to report a failed shutdown once.
describe('closing at any point of the lifecycle', () => {
  class Recorder implements OnDestroy {
    static destroyed = 0

    onDestroy() {
      Recorder.destroyed++
    }
  }

  afterEach(() => {
    Recorder.destroyed = 0
  })

  // Nothing was brought up, so there is nothing to tear down — but a close is final all the same, or the rule that
  // a closed application is not started again would have an exception nobody expects.
  it('closes an application that was never readied for good, tearing nothing down', async () => {
    const container = new CaffeineIoC({ decorators: false })
    const dispose = vi.spyOn(container, 'dispose')
    const app = createApplication({ container })

    await app.close()

    expect(dispose).not.toHaveBeenCalled()
    expect(app.availability.live).toBe('broken')
    await expect(app.bootstrap()).rejects.toThrow(ErrApplicationClosed)
  })

  it('waits for a bootstrap() in flight, then tears down what it brought up', async () => {
    const container = new CaffeineIoC({ decorators: false })
    container.bind(Recorder, t => t.toSelf())
    const app = createApplication({ container })

    const booting = app.bootstrap()
    const closing = app.close()

    await booting
    await closing

    expect(Recorder.destroyed).toBe(1)
  })

  // Stopping a platform while it is still starting races the start: the socket then opens after the close
  // resolved, and the process never exits.
  it('lets a start under way finish, then stops what it opened', async () => {
    const app = new Platform()

    const running = app.run()
    await vi.waitFor(() => expect(app.calls).toEqual(['start']))

    const closing = app.close()
    app.listening.resolve()

    await running
    await closing

    expect(app.calls).toEqual(['start', 'listening', 'stop'])
    expect(app.availability.ready).toBe('refusing')
  })

  it('starts nothing when the close arrives while run() is still booting', async () => {
    const dispatcher = new CountingDispatcher()
    const app = new Platform().shutdown(s => s.signals(['SIGTERM']).dispatcher(dispatcher))
    app.listening.resolve()

    const running = app.run()
    const closing = app.close()

    await expect(running).rejects.toThrow(ErrApplicationClosed)
    await closing

    expect(app.calls).toEqual(['stop'])
    expect(dispatcher.installed).toBe(0)
  })

  it('tears down after a failed bootstrap() without replacing its error, logging what the teardown hit', async () => {
    class Failing implements OnDestroy {
      onDestroy() {
        throw new Error('teardown failed')
      }
    }

    const logged: unknown[][] = []
    const logger: Logger = { ...newNoopLogger(), error: (...args: unknown[]) => void logged.push(args) }
    const failing: Feature = {
      [kFeatureName]: 'failing',
      [kFeatureConfigure]() {},
      [kFeatureBootstrap]() {
        throw new Error('boot failed')
      },
    }
    const container = new CaffeineIoC({ decorators: false })
    container.bind(Failing, t => t.toSelf())
    const app = createApplication({ container, logger }).install(failing)

    const boot = async (): Promise<void> => {
      try {
        await app.bootstrap()
      } finally {
        await app.close()
      }
    }

    await expect(boot()).rejects.toThrow('boot failed')
    expect(logged).toHaveLength(1)
    expect(app.availability.live).toBe('broken')
  })

  it('skips the drain delay for an application that never served', async () => {
    const app = createApplication().shutdown(s => s.drainDelay(5 * Second))
    await app.bootstrap()

    const startedAt = Date.now()
    await app.close()

    expect(Date.now() - startedAt).toBeLessThan(1_000)
    expect(app.availability.draining).toBe(true)
  })

  it('reports a failed shutdown to the call that started it, and to no other', async () => {
    class Failing implements OnDestroy {
      onDestroy() {
        throw new Error('hook failed')
      }
    }

    const container = new CaffeineIoC({ decorators: false })
    container.bind(Failing, t => t.toSelf())
    const app = createApplication({ container })
    await app.run()

    const first = app.close()
    const joined = app.close()

    await expect(first).rejects.toThrow(AggregateError)
    await expect(joined).resolves.toBeUndefined()
    await expect(app.close()).resolves.toBeUndefined()
  })

  it('boots once when bootstrap() is called again while booting', async () => {
    let configured = 0
    const counting: Feature = {
      [kFeatureName]: 'counting',
      [kFeatureConfigure]() {
        configured++
      },
    }
    const app = createApplication().install(counting)

    await Promise.all([app.bootstrap(), app.bootstrap()])

    expect(configured).toBe(1)
    await app.close()
  })
})

// A feature that records its bootstrap, run and stop into `calls`, and holds or fails the last two as the test says.
class RecordingFeature extends FeatureBuilder {
  readonly [kFeatureName]: string
  readonly #calls: string[]
  readonly #hooks: { run?: () => void | Promise<void>; stop?: () => void | Promise<void> }

  constructor(
    name: string,
    calls: string[],
    hooks: { run?: () => void | Promise<void>; stop?: () => void | Promise<void> } = {},
  ) {
    super()
    this[kFeatureName] = name
    this.#calls = calls
    this.#hooks = hooks
  }

  protected override bootstrap(): void {
    this.#calls.push(`bootstrap:${this[kFeatureName]}`)
  }

  protected override async onRun(): Promise<void> {
    this.#calls.push(`run:${this[kFeatureName]}`)
    await this.#hooks.run?.()
  }

  protected override async onStop(): Promise<void> {
    this.#calls.push(`stop:${this[kFeatureName]}`)
    await this.#hooks.stop?.()
  }
}

// A hook that reports it started and then waits for the test to release it.
function held(): { hook: () => Promise<void>; started: Promise<void>; release: () => void } {
  const started = Promise.withResolvers<void>()
  const release = Promise.withResolvers<void>()
  return {
    hook: async () => {
      started.resolve()
      await release.promise
    },
    started: started.promise,
    release: () => release.resolve(),
  }
}

describe('running and stopping features', () => {
  it('runs the features in install order, after every feature bootstrapped and before the platform starts', async () => {
    const app = new Platform()
    const first = held()
    app.install(new RecordingFeature('a', app.calls, { run: first.hook })).install(new RecordingFeature('b', app.calls))
    app.listening.resolve()

    const running = app.run()
    await first.started

    // `b` waits for `a`, whose run is still held.
    expect(app.calls).toEqual(['bootstrap:a', 'bootstrap:b', 'run:a'])

    first.release()
    await running

    expect(app.calls).toEqual(['bootstrap:a', 'bootstrap:b', 'run:a', 'run:b', 'start', 'listening'])

    await app.close()
  })

  it('runs no feature and stops none for an application that is only readied', async () => {
    const calls: string[] = []
    const app = createApplication().install(new RecordingFeature('a', calls))

    await app.bootstrap()
    await app.close()

    expect(calls).toEqual(['bootstrap:a'])
  })

  it('drains the platform, then stops every feature and the platform together, then destroys components', async () => {
    const calls: string[] = []
    const draining = held()
    const featureA = held()
    const featureB = held()
    const platform = held()

    class Recorder implements OnDestroy {
      onDestroy() {
        calls.push('destroy')
      }
    }
    class HeldPlatform extends Application {
      protected override drain(): Promise<void> {
        return draining.hook()
      }

      protected override async stop(): Promise<void> {
        calls.push('stop:platform')
        await platform.hook()
        calls.push('end:platform')
      }
    }

    const container = new CaffeineIoC({ decorators: false })
    container.bind(Recorder, t => t.toSelf())
    const app = new HeldPlatform({ container })
      .shutdown(s => s.drainDelay(100))
      .install(
        new RecordingFeature('a', calls, {
          stop: async () => {
            await featureA.hook()
            calls.push('end:a')
          },
        }),
      )
      .install(
        new RecordingFeature('b', calls, {
          stop: async () => {
            await featureB.hook()
            calls.push('end:b')
          },
        }),
      )
    await app.run()

    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
    let closing: Promise<void>
    try {
      closing = app.close()
      // The application works normally through the drain delay: no feature stops before it ends.
      await vi.advanceTimersByTimeAsync(99)
      expect(calls.filter(call => call.startsWith('stop:'))).toEqual([])
      await vi.advanceTimersByTimeAsync(1)
    } finally {
      vi.useRealTimers()
    }

    // What the platform took in may still need a feature, so none stops before it is finished.
    await draining.started
    await sleep(0)
    expect(calls.filter(call => call.startsWith('stop:'))).toEqual([])
    draining.release()

    // Each one began while the others are still held: none waits for another.
    await Promise.all([featureA.started, featureB.started, platform.started])
    expect(calls).not.toContain('destroy')

    featureA.release()
    featureB.release()
    platform.release()
    await closing

    expect(calls.at(-1)).toBe('destroy')
    expect(calls).toContain('end:a')
    expect(calls).toContain('end:b')
    expect(calls).toContain('end:platform')
  })

  it('stops the features that ran when a later one fails to run, and starts nothing after it', async () => {
    const boom = new Error('cannot run b')
    const app = new Platform()
    app
      .install(new RecordingFeature('a', app.calls))
      .install(
        new RecordingFeature('b', app.calls, {
          run: () => {
            throw boom
          },
        }),
      )
      .install(new RecordingFeature('c', app.calls))
    app.listening.resolve()

    await expect(app.run()).rejects.toBe(boom)

    // `b` failed to run, so it closed what it opened itself and is not stopped; `c` never ran.
    expect(app.calls).toEqual(['bootstrap:a', 'bootstrap:b', 'bootstrap:c', 'run:a', 'run:b', 'stop:a'])

    await app.close()

    // The close stops the platform only: the features were stopped already.
    expect(app.calls.filter(call => call.startsWith('stop:'))).toEqual(['stop:a'])
  })

  it('stops every feature that ran when the platform fails to start, and rejects with that failure', async () => {
    const boom = new Error('cannot start the platform')
    class FailingStart extends Application {
      readonly calls: string[] = []

      protected override start(): Promise<void> {
        return Promise.reject(boom)
      }
    }
    const app = new FailingStart()
    app.install(new RecordingFeature('a', app.calls)).install(new RecordingFeature('b', app.calls))

    await expect(app.run()).rejects.toBe(boom)

    expect(app.calls.filter(call => call.startsWith('stop:')).sort()).toEqual(['stop:a', 'stop:b'])

    await app.close()

    expect(app.calls.filter(call => call.startsWith('stop:')).sort()).toEqual(['stop:a', 'stop:b'])
  })

  it('lets a feature run under way finish when the close arrives, and starts nothing after it', async () => {
    const app = new Platform()
    const first = held()
    app.install(new RecordingFeature('a', app.calls, { run: first.hook })).install(new RecordingFeature('b', app.calls))
    app.listening.resolve()

    const running = app.run()
    await first.started
    const closing = app.close()
    first.release()

    await expect(running).rejects.toBeInstanceOf(ErrApplicationClosed)
    await expect(closing).resolves.toBeUndefined()

    expect(app.calls.filter(call => call !== 'stop')).toEqual(['bootstrap:a', 'bootstrap:b', 'run:a', 'stop:a'])
  })

  it('never starts the platform when the close arrives while the last feature runs', async () => {
    const app = new Platform()
    const last = held()
    app.install(new RecordingFeature('a', app.calls, { run: last.hook }))
    app.listening.resolve()

    const running = app.run()
    await last.started
    const closing = app.close()
    last.release()
    await expect(running).rejects.toBeInstanceOf(ErrApplicationClosed)
    await closing

    expect(app.calls).not.toContain('start')
    expect(app.calls.filter(call => call === 'stop:a')).toHaveLength(1)
    expect(app.availability.ready).toBe('refusing')
    expect(app.availability.started).toBe(false)
  })

  // A rejection nothing handles ends the process, so it must not come while components are still being destroyed.
  it('rejects a run() cut short by a close only once the shutdown has ended', async () => {
    const destroying = held()
    class Pool implements OnDestroy {
      onDestroy() {
        return destroying.hook()
      }
    }
    const container = new CaffeineIoC({ decorators: false })
    container.bind(Pool, t => t.toSelf())
    const first = held()
    const app = createApplication({ container }).install(new RecordingFeature('a', [], { run: first.hook }))

    const order: string[] = []
    const running = app.run().catch((error: unknown) => {
      order.push('run')
      return error
    })
    await first.started
    const closing = app.close().then(() => order.push('close'))
    first.release()
    await destroying.started
    expect(order).toEqual([])

    destroying.release()
    expect(await running).toBeInstanceOf(ErrApplicationClosed)
    await closing

    expect(order).toEqual(['close', 'run'])
  })

  it('rejects with the failure of a feature that fails while a close waits for it, once the shutdown has ended', async () => {
    const boom = new Error('cannot run a')
    const destroying = held()
    class Pool implements OnDestroy {
      onDestroy() {
        return destroying.hook()
      }
    }
    const container = new CaffeineIoC({ decorators: false })
    container.bind(Pool, t => t.toSelf())
    const first = held()
    const app = createApplication({ container }).install(
      new RecordingFeature('a', [], {
        run: async () => {
          await first.hook()
          throw boom
        },
      }),
    )

    const order: string[] = []
    const running = app.run().catch((error: unknown) => {
      order.push('run')
      return error
    })
    await first.started
    const closing = app.close().then(() => order.push('close'))
    first.release()
    await destroying.started
    expect(order).toEqual([])

    destroying.release()
    expect(await running).toBe(boom)
    await closing

    expect(order).toEqual(['close', 'run'])
  })

  it('runs and stops the features a subclass adds to those installed', async () => {
    const calls: string[] = []
    class WithFrameworkFeature extends Application {
      protected override configurers(): Feature[] {
        return [new RecordingFeature('framework', calls), ...super.configurers()]
      }
    }
    const app = new WithFrameworkFeature().install(new RecordingFeature('a', calls))

    await app.run()
    await app.close()

    expect(calls.filter(call => call.startsWith('run:'))).toEqual(['run:framework', 'run:a'])
    expect(calls.filter(call => call.startsWith('stop:')).sort()).toEqual(['stop:a', 'stop:framework'])
  })

  it('stops the other features and destroys the components when a feature fails to stop', async () => {
    const boom = new Error('cannot stop a')
    const calls: string[] = []
    class Recorder implements OnDestroy {
      onDestroy() {
        calls.push('destroy')
      }
    }
    const container = new CaffeineIoC({ decorators: false })
    container.bind(Recorder, t => t.toSelf())
    const app = createApplication({ container })
      .install(
        new RecordingFeature('a', calls, {
          stop: () => {
            throw boom
          },
        }),
      )
      .install(new RecordingFeature('b', calls))
    await app.run()

    const error = await app.close().catch((reason: unknown) => reason)

    expect(error).toBeInstanceOf(AggregateError)
    expect((error as AggregateError).errors).toHaveLength(1)
    expect((error as AggregateError).errors[0]).toBe(boom)
    expect(calls).toContain('stop:b')
    expect(calls).toContain('destroy')
  })

  it('rejects run() with the start failure, and logs a feature that fails to stop while it rolls back', async () => {
    const boom = new Error('cannot run b')
    const stopFailure = new Error('cannot stop a')
    const logged: unknown[] = []
    const logger: Logger = {
      ...newNoopLogger(),
      error: (fields: unknown) => void logged.push((fields as { err: unknown }).err),
    }
    const calls: string[] = []
    const app = createApplication({ logger })
      .install(
        new RecordingFeature('a', calls, {
          stop: () => {
            throw stopFailure
          },
        }),
      )
      .install(
        new RecordingFeature('b', calls, {
          run: () => {
            throw boom
          },
        }),
      )

    await expect(app.run()).rejects.toBe(boom)

    expect(logged).toHaveLength(1)
    expect(logged[0]).toBe(stopFailure)

    await app.close()
  })

  it('resolves close() at the shutdown budget when a feature never stops, and logs the one that failed', async () => {
    const boom = new Error('cannot stop b')
    const logged: unknown[] = []
    const logger: Logger = {
      ...newNoopLogger(),
      error: (fields: unknown) => void logged.push((fields as { err: unknown }).err),
    }
    const calls: string[] = []
    const stuck = held()
    const app = createApplication({ logger })
      .shutdown(s => s.drainDelay(0).shutdownTimeout(100))
      .install(new RecordingFeature('a', calls, { stop: stuck.hook }))
      .install(
        new RecordingFeature('b', calls, {
          stop: () => {
            throw boom
          },
        }),
      )
    await app.run()

    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
    try {
      let settled = false
      const closing = app.close().finally(() => (settled = true))
      await stuck.started

      await vi.advanceTimersByTimeAsync(99)
      expect(settled).toBe(false)
      await vi.advanceTimersByTimeAsync(1)
      expect(settled).toBe(true)
      await expect(closing).resolves.toBeUndefined()
      expect(logged).toHaveLength(1)
      expect(logged[0]).toBe(boom)
    } finally {
      stuck.release()
      vi.useRealTimers()
    }
  })

  it('logs a feature that fails to stop once the shutdown budget is spent, and then destroys the components', async () => {
    const boom = new Error('cannot stop a')
    const logged: unknown[] = []
    const logger: Logger = {
      ...newNoopLogger(),
      error: (fields: unknown) => void logged.push((fields as { err: unknown }).err),
    }
    const destroyed = Promise.withResolvers<void>()
    class Recorder implements OnDestroy {
      onDestroy() {
        destroyed.resolve()
      }
    }
    const container = new CaffeineIoC({ decorators: false })
    container.bind(Recorder, t => t.toSelf())
    const stuck = held()
    const app = createApplication({ container, logger })
      .shutdown(s => s.drainDelay(0).shutdownTimeout(100))
      .install(
        new RecordingFeature('a', [], {
          stop: async () => {
            await stuck.hook()
            throw boom
          },
        }),
      )
    await app.run()

    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
    try {
      const closing = app.close()
      await stuck.started
      await vi.advanceTimersByTimeAsync(100)
      await closing
      expect(logged).toEqual([])
    } finally {
      vi.useRealTimers()
    }

    stuck.release()
    await destroyed.promise

    expect(logged).toHaveLength(1)
    expect(logged[0]).toBe(boom)
  })

  it('keeps the components until a feature has stopped, when the close comes after a rollback that ran out of time', async () => {
    const boom = new Error('cannot run b')
    const calls: string[] = []
    class Recorder implements OnDestroy {
      onDestroy() {
        calls.push('destroy')
      }
    }
    const container = new CaffeineIoC({ decorators: false })
    container.bind(Recorder, t => t.toSelf())
    const stuck = held()
    const app = createApplication({ container, logger: newNoopLogger() })
      .shutdown(s => s.drainDelay(0).shutdownTimeout(100))
      .install(
        new RecordingFeature('a', calls, {
          stop: async () => {
            await stuck.hook()
            calls.push('end:a')
          },
        }),
      )
      .install(
        new RecordingFeature('b', calls, {
          run: () => {
            throw boom
          },
        }),
      )
    await app.bootstrap()

    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
    let closing: Promise<void>
    try {
      const outcome = app.run().catch((error: unknown) => error)
      await stuck.started
      await vi.advanceTimersByTimeAsync(100)
      expect(await outcome).toBe(boom)

      closing = app.close()
      await vi.advanceTimersByTimeAsync(99)
      expect(calls).not.toContain('destroy')
      stuck.release()
      await closing
    } finally {
      vi.useRealTimers()
    }

    expect(calls.slice(-2)).toEqual(['end:a', 'destroy'])
    expect(calls.filter(call => call === 'stop:a')).toHaveLength(1)
  })

  it('stops a feature that has only a stop hook', async () => {
    let stopped = 0
    const stopOnly: Feature = {
      [kFeatureName]: 'stop-only',
      [kFeatureConfigure]() {},
      [kFeatureStop]() {
        stopped++
      },
    }
    const app = createApplication().install(stopOnly)
    await app.run()

    await app.close()

    expect(stopped).toBe(1)
  })

  it('rejects run() at the shutdown budget when a feature never stops during the rollback', async () => {
    const boom = new Error('cannot run b')
    const warned: unknown[] = []
    const logger: Logger = { ...newNoopLogger(), warn: (fields: unknown) => void warned.push(fields) }
    const calls: string[] = []
    const stuck = held()
    const app = createApplication({ logger })
      .shutdown(s => s.drainDelay(0).shutdownTimeout(100))
      .install(new RecordingFeature('a', calls, { stop: stuck.hook }))
      .install(
        new RecordingFeature('b', calls, {
          run: () => {
            throw boom
          },
        }),
      )
    await app.bootstrap()

    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
    try {
      let settled = false
      const outcome = app
        .run()
        .then(
          () => undefined,
          (error: unknown) => error,
        )
        .finally(() => (settled = true))
      await stuck.started

      await vi.advanceTimersByTimeAsync(99)
      expect(settled).toBe(false)
      await vi.advanceTimersByTimeAsync(1)
      expect(settled).toBe(true)
      expect(await outcome).toBe(boom)
      expect(warned).toEqual([{ budgetMs: 100 }])
    } finally {
      stuck.release()
      vi.useRealTimers()
    }

    await app.close()
  })

  it('reports a platform that fails to drain, and stops the features all the same', async () => {
    const boom = new Error('cannot drain')
    const calls: string[] = []
    class FailingDrain extends Application {
      protected override drain(): Promise<void> {
        return Promise.reject(boom)
      }
    }
    const app = new FailingDrain().install(new RecordingFeature('a', calls))
    await app.run()

    const failure = await app.close().catch((error: unknown) => error)

    expect(failure).toBeInstanceOf(AggregateError)
    expect((failure as AggregateError).errors).toHaveLength(1)
    expect((failure as AggregateError).errors[0]).toBe(boom)
    expect(calls).toContain('stop:a')
  })
})

// One budget covers the whole teardown, so a feature has to know how much of it the platform left.
describe('the time a feature is given to stop', () => {
  afterEach(() => {
    vi.useRealTimers()
  })

  const fakeClock = () => vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'performance'] })

  function timed(name = 'timed'): { feature: Feature; timeLeft: Promise<Duration> } {
    const stopped = Promise.withResolvers<Duration>()
    return {
      feature: {
        [kFeatureName]: name,
        [kFeatureConfigure]() {},
        [kFeatureStop]({ timeLeft }) {
          stopped.resolve(timeLeft)
        },
      },
      timeLeft: stopped.promise,
    }
  }

  it('is what the platform left of the shutdown budget', async () => {
    const draining = held()
    class HeldPlatform extends Application {
      protected override drain(): Promise<void> {
        return draining.hook()
      }
    }
    const { feature, timeLeft } = timed()
    const app = new HeldPlatform().shutdown(s => s.drainDelay(0).shutdownTimeout(10 * Second)).install(feature)
    await app.run()

    fakeClock()
    const closing = app.close()
    await draining.started
    await vi.advanceTimersByTimeAsync(4 * Second)
    draining.release()

    expect(await timeLeft).toBe(6 * Second)
    await closing
  })

  // Whatever the platform is stuck in, its features hold work of their own that must be put back.
  it('is nothing once the platform spent the budget, even when it never finishes draining', async () => {
    const draining = held()
    class StuckPlatform extends Application {
      protected override drain(): Promise<void> {
        return draining.hook()
      }
    }
    const { feature, timeLeft } = timed()
    let stopped = false
    void timeLeft.then(() => (stopped = true))
    const app = new StuckPlatform()
      .logger(l => l.disable())
      .shutdown(s => s.drainDelay(0).shutdownTimeout(10 * Second))
      .install(feature)
    await app.run()

    fakeClock()
    const closing = app.close()
    await draining.started
    await vi.advanceTimersByTimeAsync(10 * Second - 1)
    expect(stopped).toBe(false)

    await vi.advanceTimersByTimeAsync(1)
    await closing
    expect(await timeLeft).toBe(0)
    draining.release()
  })

  // A timer can fire a little ahead of the clock the deadline is read from: here the clock stands still.
  it('is exactly nothing once the budget has ended, whatever the clock says', async () => {
    const draining = held()
    class StuckPlatform extends Application {
      protected override drain(): Promise<void> {
        return draining.hook()
      }
    }
    const { feature, timeLeft } = timed()
    const app = new StuckPlatform()
      .logger(l => l.disable())
      .shutdown(s => s.drainDelay(0).shutdownTimeout(10 * Second))
      .install(feature)
    await app.run()

    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
    const closing = app.close()
    await draining.started
    await vi.advanceTimersByTimeAsync(10 * Second)
    await closing

    expect(await timeLeft).toBe(0)
    draining.release()
  })

  it('leaves out what the hook of a feature before it spent', async () => {
    const { feature, timeLeft } = timed()
    const app = createApplication()
      .shutdown(s => s.drainDelay(0).shutdownTimeout(10 * Second))
      .install(new RecordingFeature('busy', [], { stop: () => void vi.advanceTimersByTime(4 * Second) }))
      .install(feature)
    await app.run()

    fakeClock()
    await app.close()

    expect(await timeLeft).toBe(6 * Second)
  })

  it('is endless when the application waits indefinitely, however long the platform takes', async () => {
    const draining = held()
    class SlowPlatform extends Application {
      protected override drain(): Promise<void> {
        return draining.hook()
      }
    }
    const { feature, timeLeft } = timed()
    const settled: string[] = []
    void timeLeft.then(() => settled.push('feature'))
    const app = new SlowPlatform().shutdown(s => s.drainDelay(0).shutdownTimeout(0)).install(feature)
    await app.run()

    fakeClock()
    const closing = app.close().finally(() => settled.push('close'))
    await draining.started
    await vi.advanceTimersByTimeAsync(1 * Hour)
    expect(settled).toEqual([])

    draining.release()
    await closing
    expect(await timeLeft).toBe(Infinity)
  })

  it('is the whole budget when a later feature fails to run', async () => {
    const boom = new Error('cannot run b')
    const { feature, timeLeft } = timed()
    const app = createApplication()
      .shutdown(s => s.drainDelay(0).shutdownTimeout(10 * Second))
      .install(feature)
      .install(new RecordingFeature('b', [], { run: () => Promise.reject(boom) }))
    await app.bootstrap()

    fakeClock()
    await expect(app.run()).rejects.toBe(boom)

    expect(await timeLeft).toBe(10 * Second)
    await app.close()
  })

  it('is what is left of a close already under way when a feature then fails to run', async () => {
    const boom = new Error('cannot run b')
    const starting = held()
    const { feature, timeLeft } = timed()
    const app = createApplication({ logger: newNoopLogger() })
      .shutdown(s => s.drainDelay(0).shutdownTimeout(10 * Second))
      .install(feature)
      .install(
        new RecordingFeature('b', [], {
          run: async () => {
            await starting.hook()
            throw boom
          },
        }),
      )
    await app.bootstrap()

    fakeClock()
    const running = app.run().catch((error: unknown) => error)
    await starting.started
    const closing = app.close()
    await vi.advanceTimersByTimeAsync(4 * Second)
    starting.release()

    expect(await running).toBe(boom)
    expect(await timeLeft).toBe(6 * Second)
    await closing
  })
})

// An application runs once. A host that restarts one builds a new one — Watt a new worker, Kubernetes a new process
// — because nothing it brought up can be brought up again: the container is disposed, the configuration closed and
// the server refuses to listen again.
describe('running once', () => {
  it('refuses a second run(), even while the first is still booting, and starts once', async () => {
    const dispatcher = new CountingDispatcher()
    const app = new Platform().shutdown(s => s.signals(['SIGTERM']).dispatcher(dispatcher))
    app.listening.resolve()

    const first = app.run()

    await expect(app.run()).rejects.toThrow(ErrApplicationRunning)
    await first

    expect(app.calls).toEqual(['start', 'listening'])
    expect(dispatcher.installed).toBe(1)

    await app.close()

    expect(dispatcher.handlers.size).toBe(0)
  })

  it('refuses to run a closed application, reporting the close rather than the earlier run', async () => {
    const app = new Platform()
    app.listening.resolve()
    await app.run()
    await app.close()

    await expect(app.run()).rejects.toThrow(ErrApplicationClosed)
    expect(app.calls).toEqual(['start', 'listening', 'stop'])
  })

  it('refuses to ready a closed application, while a bootstrap() already under way keeps its outcome', async () => {
    const app = createApplication()

    const booting = app.bootstrap()
    const closing = app.close()

    await expect(booting).resolves.toBeUndefined()
    await closing
    await expect(app.bootstrap()).rejects.toThrow(ErrApplicationClosed)
  })
})

// Health belongs to every application, not to an HTTP server: a headless worker answers the same probes, from the
// same indicators, to whatever polls it — Watt, a custom endpoint, a test.
describe('application health', () => {
  class Database extends HealthIndicator {
    get name(): string {
      return 'database'
    }

    check(): HealthReport {
      return up()
    }
  }

  it('follows the lifecycle, evaluating the indicators bound in the container', async () => {
    const app = appWith(container => container.bind(Database, t => t.toSelf().extends(HealthIndicator)))
    await app.bootstrap()

    const health = app.container.get(ApplicationHealth)

    expect((await health.readiness()).ok).toBe(false)

    await app.run()
    const running = await health.readiness()

    expect(running.ok).toBe(true)
    expect(running.outcomes.map(outcome => outcome.name)).toEqual(['database'])

    const closing = app.close()

    expect((await health.readiness()).ok).toBe(false)

    await closing
  })

  it('gives a transient indicator a new instance on every evaluation', async () => {
    let built = 0

    class Counted extends Database {
      constructor() {
        super()
        built++
      }
    }

    const app = appWith(container =>
      container.bind(Counted, t => t.toSelf().lifetime(Scopes.TRANSIENT).extends(HealthIndicator)),
    )
    await app.run()

    try {
      // An excluding call is never cached, so each runs its own evaluation.
      expect((await app.health.readiness({ exclude: ['other'] })).ok).toBe(true)
      expect((await app.health.readiness({ exclude: ['other'] })).ok).toBe(true)
      expect(built).toBe(2)
    } finally {
      await app.close()
    }
  })

  it('evaluates the current instance of a refresh-scoped indicator', async () => {
    let built = 0

    class Versioned extends Database {
      readonly #version = ++built

      override get name(): string {
        return `v${this.#version}`
      }
    }

    const app = appWith(container =>
      container.bind(Versioned, t => t.toSelf().lifetime(Scopes.REFRESH).extends(HealthIndicator)),
    )
    await app.run()

    const names = async (): Promise<string[]> =>
      (await app.health.readiness({ exclude: ['other'] })).outcomes.map(outcome => outcome.name)

    try {
      expect(await names()).toEqual(['v1'])

      await app.container.refresher.refresh()

      expect(await names()).toEqual(['v2'])
    } finally {
      await app.close()
    }
  })

  // Liveness must hold: failing it would restart the process over a lifetime.
  it('fails readiness alone when a request-scoped indicator is evaluated outside a request', async () => {
    const app = appWith(container =>
      container
        .bindContextStorage(new AsyncLocalStorage())
        .bind(Database, t => t.toSelf().lifetime(Scopes.REQUEST).extends(HealthIndicator)),
    )
    await app.run()

    try {
      const readiness = await app.health.readiness()

      expect(readiness.ok).toBe(false)
      expect(readiness.outcomes).toMatchObject([{ name: 'indicators', status: 'down', critical: true }])
      expect((await app.health.liveness()).ok).toBe(true)
      expect((await app.health.startup()).ok).toBe(true)
    } finally {
      await app.close()
    }
  })

  // One instance however it is reached: a second would split the cache and the coalescing every caller shares.
  it('reads the instance the container binds', async () => {
    const app = appWith(container => container.bind(Database, t => t.toSelf().extends(HealthIndicator)))
    await app.bootstrap()

    try {
      expect(app.health).toBe(app.container.get(ApplicationHealth))
    } finally {
      await app.close()
    }
  })

  it('fails until bootstrap() has resolved', async () => {
    let bootstrapped = false

    const app = createApplication({ container: new CaffeineIoC({ decorators: false }) })
    app.install({
      [kFeatureName]: 'reader',
      [kFeatureConfigure](): void {
        // Binds nothing: the bootstrap hook is what reads.
      },
      // Runs once the container has initialized, before bootstrap() resolves.
      [kFeatureBootstrap](): void {
        expect(() => app.health).toThrow(ErrApplicationNotReady)
        bootstrapped = true
      },
    })

    expect(() => app.health).toThrow(ErrApplicationNotReady)

    await app.bootstrap()

    try {
      expect(bootstrapped).toBe(true)
      expect(app.health).toBeInstanceOf(ApplicationHealth)
    } finally {
      await app.close()
    }
  })

  // A check polled during the drain gets an answer, not an error. Once the container is disposed, there is nothing
  // left to read.
  it('answers while the application closes, and fails once it has', async () => {
    const app = appWith(container => container.bind(Database, t => t.toSelf().extends(HealthIndicator)))
    await app.run()

    const closing = app.close()

    expect((await app.health.readiness()).ok).toBe(false)

    await closing

    expect(() => app.health).toThrow(ErrApplicationNotReady)
  })
})

describe('ErrApplicationClosed', () => {
  // Thrown for whatever a closed application was asked: the first line says which, for a reader holding only it.
  it('names what the caller asked for, starting the application by default', () => {
    expect(new ErrApplicationClosed('reach the server').message.split('\n')[0]).toBe(
      'Cannot reach the server: the application has been closed',
    )
    expect(new ErrApplicationClosed().message.split('\n')[0]).toBe(
      'Cannot start the application: the application has been closed',
    )
  })
})
