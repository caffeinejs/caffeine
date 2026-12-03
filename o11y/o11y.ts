import {
  FeatureBuilder,
  kFeatureName,
  type Feature,
  type FeatureConfigureKit,
  type FeatureConfigurer,
} from '@caffeinejs/application'
import { logToken, type Logger } from '@caffeinejs/application/logger'
import { $aop, $i, ContextStorage, Scopes } from '@caffeinejs/di'
import { errMessage } from '@caffeinejs/std/err'
import {
  context,
  createNoopMeter,
  logs,
  metrics,
  propagation,
  ProxyTracer,
  trace,
  type ContextManager,
  type MeterProvider,
  type TracerProvider,
} from '@opentelemetry/api'

import { Counted, CountedAspect } from './aop/counted.js'
import { InFlightCounted, InFlightCountedAspect } from './aop/in_flight_counted.js'
import { Timed, TimedAspect } from './aop/timed.js'
import { Traced, TracedAspect } from './aop/traced.js'
import { FrameContextManager, kAttachStorage, probeManager } from './context_manager.js'
import { ServerOwners } from './server_owners.js'
import { SCOPE, Telemetry } from './telemetry.js'

/**
 * Thrown at start-up when the OpenTelemetry API already holds a tracer provider, a meter provider or a context manager
 * of another owner: the SDK given to `O11y` could not register its own, and a managed one would clear the other owner's
 * when it closes.
 */
export class ErrTelemetrySDKRegistered extends Error {
  readonly code = 'ERR_TELEMETRY_SDK_REGISTERED'

  constructor() {
    super(
      errMessage(
        'Cannot start the OpenTelemetry SDK: a tracer provider, a meter provider or a context manager is already registered with the OpenTelemetry API',
      )
        .solutions(
          'Call o.manageLifecycle() on the O11y of the application that started the other SDK, and close it before bootstrapping this one',
          'Shut the other SDK down and clear the OpenTelemetry API (trace.disable(), metrics.disable(), context.disable()) before bootstrapping this one',
          'Give that SDK to O11y((o) => o.sdk(...)) instead of starting it yourself',
        )
        .reference('@caffeinejs/o11y', ErrTelemetrySDKRegistered)
        .build(),
    )
    this.name = 'ErrTelemetrySDKRegistered'
  }
}

// What an SDK registered with the OpenTelemetry API, cleared once it has shut down. Start-up refused to run beside
// another owner's tracer provider, meter provider or context manager; the propagator and the logger provider are
// cleared whoever registered them.
function release(): void {
  trace.disable()
  metrics.disable()
  logs.disable()
  propagation.disable()
  context.disable()
}

// What the API hands out while nothing is registered: a tracer of its own proxy, its no-op meter, and no context. A
// context carried by the feature's own manager is the application's registration, not another owner's.
function registered(manager: ContextManager): boolean {
  const { carried, ours } = probeManager(manager)
  return (
    !(trace.getTracer(SCOPE) instanceof ProxyTracer) ||
    metrics.getMeterProvider().getMeter(SCOPE) !== createNoopMeter() ||
    (carried && !ours)
  )
}

/**
 * What the `O11y` feature starts, and shuts down once {@link O11yBuilder.manageLifecycle} hands it the lifecycle: an
 * OpenTelemetry SDK, such as `NodeSDK` from `@opentelemetry/sdk-node`.
 */
export interface TelemetrySDK {
  /**
   * Registers the SDK's providers, propagator and context manager with the OpenTelemetry API. A returned promise is
   * awaited: start-up fails when it rejects.
   */
  start(): void | Promise<void>
  shutdown(): Promise<void>
}

export class O11yBuilder<C = unknown> extends FeatureBuilder<C> {
  readonly [kFeatureName] = 'o11y'

  readonly #manager = new FrameContextManager()
  #sdk: TelemetrySDK | undefined
  #manage = false
  #tracerProvider: TracerProvider | undefined
  #meterProvider: MeterProvider | undefined

  /**
   * The context manager to build the SDK with. It carries the active context on the frame Caffeine already runs each
   * request in, which is what makes a request's span the active one inside its handler.
   */
  get contextManager(): ContextManager {
    return this.#manager
  }

  /**
   * The SDK to start when the container initializes; {@link O11yBuilder.manageLifecycle} also has it shut down on
   * close.
   */
  sdk(sdk: TelemetrySDK): this {
    this.#sdk = sdk
    return this
  }

  /**
   * Hands the SDK's lifecycle to the application: the SDK is shut down when the application closes, and when its start
   * fails, before `bootstrap()` rejects; what it registered with the OpenTelemetry API is then cleared, whoever owns it
   * by then. Unset, the application starts the SDK and leaves shutting it down, and clearing its registrations, to the
   * caller. It changes nothing without an SDK.
   */
  manageLifecycle(): this {
    this.#manage = true
    return this
  }

  /** Where tracers come from. Unset, the provider registered with the OpenTelemetry API. */
  tracerProvider(provider: TracerProvider): this {
    this.#tracerProvider = provider
    return this
  }

  /** Where meters come from. Unset, the provider registered with the OpenTelemetry API. */
  meterProvider(provider: MeterProvider): this {
    this.#meterProvider = provider
    return this
  }

  protected override configure(kit: FeatureConfigureKit<C>): void {
    const manager = this.#manager
    const sdk = this.#sdk
    const manage = this.#manage
    // Whether the SDK is running: a rebuild of `Telemetry` starts it only when it is not.
    let running = false
    const telemetry = new Telemetry(this.#tracerProvider, this.#meterProvider)
    let logger: Logger | undefined

    // Shut down first, so what the SDK emits while it flushes reaches its own providers; then its registrations go.
    const stopSDK = async (started: TelemetrySDK): Promise<void> => {
      try {
        await started.shutdown()
      } catch (err) {
        logger?.warn({ err }, 'Cannot shut down the OpenTelemetry SDK')
      } finally {
        release()
      }
    }

    kit.container.bind(FrameContextManager, t => t.toValue(manager).internal())
    kit.container.bind(ServerOwners, t => t.toValue(new ServerOwners()).internal())
    kit.container.bind(Telemetry, t =>
      t
        // Async, so start-up waits on the SDK's start, and a managed one that fails is shut down before it rejects.
        .toAsyncFactory(
          async (storage: ContextStorage | undefined, log: Logger) => {
            manager[kAttachStorage](storage)
            logger = log
            if (sdk !== undefined && !running) {
              if (registered(manager)) {
                throw new ErrTelemetrySDKRegistered()
              }
              try {
                await sdk.start()
                running = true
              } catch (err) {
                if (manage) {
                  await stopSDK(sdk)
                }
                throw err
              }
            }
            return telemetry
          },
          [$i.optional(ContextStorage), logToken()],
        )
        .lifetime(Scopes.SINGLETON)
        .preDestroy(async () => {
          if (sdk === undefined) {
            // Providers built without an SDK are the application's; a context manager is the feature's own.
            if (probeManager(manager).ours) {
              context.disable()
            }
            return
          }
          if (manage) {
            running = false
            await stopSDK(sdk)
          }
        }),
    )

    kit.container.aspect(TracedAspect, s => s.toClass(TracedAspect, [Telemetry]).pointcuts($aop.annotatedWith(Traced)))
    kit.container.aspect(CountedAspect, s =>
      s.toClass(CountedAspect, [Telemetry]).pointcuts($aop.annotatedWith(Counted)),
    )
    kit.container.aspect(InFlightCountedAspect, s =>
      s.toClass(InFlightCountedAspect, [Telemetry]).pointcuts($aop.annotatedWith(InFlightCounted)),
    )
    kit.container.aspect(TimedAspect, s => s.toClass(TimedAspect, [Telemetry]).pointcuts($aop.annotatedWith(Timed)))
  }
}

export type O11yConfigurer<C = unknown> = FeatureConfigurer<O11yBuilder<C>, C>

/**
 * OpenTelemetry for an application: starts the SDK it is given and binds {@link Telemetry}, which hands out tracers and
 * meters and reads the active trace id.
 *
 * The SDK starts when the container initializes. The feature registers nothing with the OpenTelemetry API itself: the
 * SDK does, and it must be built with {@link O11yBuilder.contextManager}. Shutting the SDK down and clearing what it
 * registered are the caller's, unless {@link O11yBuilder.manageLifecycle} hands them to the application:
 * - managed, the SDK is shut down when the application closes, after the server has stopped, and what it registered
 *   is cleared from the API, so an application booted after this one closed exports through its own SDK. A failing
 *   shutdown is logged as a warning and does not fail `close()`. An SDK whose start fails is shut down and cleared
 *   before `bootstrap()` rejects. What the container creates before `Telemetry` is destroyed after the SDK has shut
 *   down: install `O11y` first;
 * - unmanaged, the application never shuts the SDK down or clears its registrations, a failed start included.
 *
 * Without an SDK, closing unregisters the feature's context manager if it was registered.
 *
 * @throws ErrTelemetrySDKRegistered at start-up when an SDK is given and a tracer provider, a meter provider or another
 * owner's context manager is already registered with the OpenTelemetry API.
 *
 * @example
 * ```ts
 * .install(O11y((o, { config }) => o.sdk(new NodeSDK({ contextManager: o.contextManager, serviceName: config.app.name })).manageLifecycle()))
 * ```
 */
export function O11y<C = unknown>(configure?: O11yConfigurer<C>): Feature<C> {
  return new O11yBuilder<C>(configure as never)
}
