import {
  FeatureBuilder,
  kFeatureName,
  type Feature,
  type FeatureConfigureKit,
  type FeatureConfigurer,
} from '@caffeinejs/application'
import { logToken, type Logger } from '@caffeinejs/application/logger'
import { $i, ContextStorage, Scopes } from '@caffeinejs/di'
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

import { registerTracedAspect } from './aop/aop.js'
import { FrameContextManager, kAttachStorage, probeManager } from './context_manager.js'
import { ServerOwners } from './server_owners.js'
import { Telemetry } from './telemetry.js'

const SCOPE = '@caffeinejs/o11y'

/**
 * Thrown at start-up when the OpenTelemetry API already holds a tracer provider, a meter provider or a context manager
 * of another owner: the SDK given to `O11y` could not register its own, and closing would clear the other owner's.
 */
export class ErrTelemetrySDKRegistered extends Error {
  readonly code = 'ERR_TELEMETRY_SDK_REGISTERED'

  constructor() {
    super(
      errMessage(
        'Cannot start the OpenTelemetry SDK: a tracer provider, a meter provider or a context manager is already registered with the OpenTelemetry API',
      )
        .solutions(
          'Close the application that started the other SDK before bootstrapping this one',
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
 * What the `O11y` feature starts and shuts down: an OpenTelemetry SDK, such as `NodeSDK` from
 * `@opentelemetry/sdk-node`.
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
  #tracerProvider: TracerProvider | undefined
  #meterProvider: MeterProvider | undefined

  /**
   * The context manager to build the SDK with. It carries the active context on the frame Caffeine already runs each
   * request in, which is what makes a request's span the active one inside its handler.
   */
  get contextManager(): ContextManager {
    return this.#manager
  }

  /** The SDK to start when the container initializes and to shut down when the application closes. */
  sdk(sdk: TelemetrySDK): this {
    this.#sdk = sdk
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
        // Async, so a start that fails is shut down, and its registrations cleared, before `bootstrap()` rejects.
        .toAsyncFactory(
          async (storage: ContextStorage | undefined, log: Logger) => {
            manager[kAttachStorage](storage)
            logger = log
            if (sdk !== undefined) {
              if (registered(manager)) {
                throw new ErrTelemetrySDKRegistered()
              }
              try {
                await sdk.start()
              } catch (err) {
                await stopSDK(sdk)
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
          await stopSDK(sdk)
        }),
    )
    registerTracedAspect(kit.container)
  }
}

export type O11yConfigurer<C = unknown> = FeatureConfigurer<O11yBuilder<C>, C>

/**
 * OpenTelemetry for an application: starts the SDK it is given and binds {@link Telemetry}, which hands out tracers and
 * meters and reads the active trace id.
 *
 * The SDK starts when the container initializes and is shut down when the application closes, after the server has
 * stopped; a failing shutdown is logged as a warning and does not fail `close()`. The feature registers nothing with
 * the OpenTelemetry API itself: the SDK does, and it must be built with {@link O11yBuilder.contextManager}. What the
 * SDK registered is cleared from the API once it has shut down, so an application booted after this one closed
 * exports through its own SDK; an SDK whose start fails is shut down and cleared before `bootstrap()` rejects. Without
 * an SDK, closing unregisters the feature's context manager if it was registered. What the container creates before `Telemetry` is destroyed
 * after the SDK has shut down: install `O11y` first.
 *
 * @throws ErrTelemetrySDKRegistered at start-up when an SDK is given and a tracer provider, a meter provider or another
 * owner's context manager is already registered with the OpenTelemetry API.
 *
 * @example
 * ```ts
 * .install(O11y((o, { config }) => o.sdk(new NodeSDK({ contextManager: o.contextManager, serviceName: config.app.name }))))
 * ```
 */
export function O11y<C = unknown>(configure?: O11yConfigurer<C>): Feature<C> {
  return new O11yBuilder<C>(configure as never)
}
