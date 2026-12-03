import { AsyncLocalStorage } from 'node:async_hooks'

import { createApplication, type Application } from '@caffeinejs/application'
import { newNoopLogger, type Logger } from '@caffeinejs/application/logger'
import { CaffeineIoC, type ExecutionContext } from '@caffeinejs/di'
import { context, createContextKey, metrics, ROOT_CONTEXT, trace, type ContextManager } from '@opentelemetry/api'
import { AsyncLocalStorageContextManager } from '@opentelemetry/context-async-hooks'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { O11y, type O11yBuilder, type O11yConfigurer, type TelemetrySDK } from './o11y.js'
import { telemetryHarness, type TelemetryHarness } from './otel.testkit.js'
import { Telemetry } from './telemetry.js'

const ctx = ROOT_CONTEXT.setValue(createContextKey('t'), 1)

function fakeSDK(start: () => void = () => undefined): TelemetrySDK & { start: ReturnType<typeof vi.fn> } {
  return { start: vi.fn(start), shutdown: vi.fn(async () => undefined) }
}

// Registers the harness's providers, propagator and `manager` with the OpenTelemetry API, as NodeSDK does.
function register(h: TelemetryHarness, manager: ContextManager): void {
  trace.setGlobalTracerProvider(h.tracerProvider)
  metrics.setGlobalMeterProvider(h.meterProvider)
  h.register(manager)
}

// An SDK over the harness: what NodeSDK does at start, and shutting its providers down, as NodeSDK does.
function registeringSDK(
  h: TelemetryHarness,
  manager: ContextManager,
): TelemetrySDK & { shutdown: ReturnType<typeof vi.fn> } {
  return {
    start: () => register(h, manager),
    shutdown: vi.fn(async () => {
      await h.tracerProvider.shutdown()
      await h.meterProvider.shutdown()
    }),
  }
}

describe('O11y', () => {
  let h: TelemetryHarness
  let app: Application | undefined

  function build(configure: O11yConfigurer, options: { container?: CaffeineIoC; logger?: Logger } = {}): Application {
    app = createApplication({
      container: options.container ?? new CaffeineIoC({ decorators: false }),
      logger: options.logger ?? false,
    }).install(O11y(configure))
    return app
  }

  beforeEach(() => {
    h = telemetryHarness()
  })

  afterEach(async () => {
    await app?.close()
    app = undefined
    await h.close()
  })

  it('starts the SDK once while the application boots, with the container storage already attached', async () => {
    let manager: ContextManager | undefined
    let carried = false
    const sdk = fakeSDK(() => {
      carried = manager?.with(ctx, () => manager?.active()) === ctx
    })

    await build(o => {
      manager = o.contextManager
      o.sdk(sdk)
    }).bootstrap()

    expect(sdk.start).toHaveBeenCalledTimes(1)
    expect(carried).toBe(true)
  })

  it('binds Telemetry on the providers it was given', async () => {
    const booted = build(o => {
      o.tracerProvider(h.tracerProvider)
    })
    await booted.bootstrap()

    booted.container.get(Telemetry).tracer('t').startSpan('s').end()

    expect((await h.spans(1)).map(span => span.name)).toEqual(['s'])
  })

  it('carries a context across an await once booted', async () => {
    let manager!: ContextManager
    await build(o => {
      manager = o.contextManager
    }).bootstrap()

    const seen = await manager.with(ctx, async () => {
      await Promise.resolve()
      return manager.active()
    })

    expect(seen).toBe(ctx)
  })

  it('shuts the SDK down once when the application closes', async () => {
    const sdk = fakeSDK()
    const booted = build(o => {
      o.manageLifecycle()
      o.sdk(sdk)
    })

    await booted.bootstrap()
    expect(sdk.shutdown).toHaveBeenCalledTimes(0)

    await booted.close()
    expect(sdk.shutdown).toHaveBeenCalledTimes(1)
  })

  it('starts and stops the SDK on a lazy container too', async () => {
    const sdk = fakeSDK()
    const booted = build(
      o => {
        o.manageLifecycle()
        o.sdk(sdk)
      },
      { container: new CaffeineIoC({ lazy: true, decorators: false }) },
    )

    await booted.bootstrap()
    expect(sdk.start).toHaveBeenCalledTimes(1)

    await booted.close()
    expect(sdk.shutdown).toHaveBeenCalledTimes(1)
  })

  it('logs a failing SDK shutdown and still closes', async () => {
    const warn = vi.fn()
    const logger: Logger = { ...newNoopLogger(), warn }
    const err = new Error('exporter down')
    const sdk: TelemetrySDK = { start: () => undefined, shutdown: vi.fn(async () => Promise.reject(err)) }
    const booted = build(
      o => {
        o.manageLifecycle()
        o.sdk(sdk)
      },
      { logger },
    )
    await booted.bootstrap()

    await expect(booted.close()).resolves.toBe(undefined)

    expect(warn).toHaveBeenCalledWith({ err }, 'Cannot shut down the OpenTelemetry SDK')
    expect(warn).toHaveBeenCalledTimes(1)
  })

  // A test run, or a process that restarts its application, boots a second one after the first has closed.
  it("exports through the second application's own providers once the first has closed", async () => {
    await build(o => {
      o.manageLifecycle()
      o.sdk(registeringSDK(h, o.contextManager))
    }).bootstrap()
    await app?.close()
    const h2 = telemetryHarness()

    try {
      await build(o => {
        o.manageLifecycle()
        o.sdk(registeringSDK(h2, o.contextManager))
      }).bootstrap()
      const telemetry = app!.container.get(Telemetry)
      telemetry.tracer('t').startSpan('s').end()
      telemetry.meter('t').createCounter('restarts').add(1)

      expect(h2.ended.length).toBe(1)
      expect(h.ended.length).toBe(0)
      expect((await h2.points('restarts'))[0]?.value).toBe(1)
    } finally {
      await app?.close()
      await h2.close()
    }
  })

  it('refuses to start beside a tracer provider already registered', async () => {
    trace.setGlobalTracerProvider(h.tracerProvider)
    const sdk = fakeSDK()

    await expect(
      build(o => {
        o.sdk(sdk)
      }).bootstrap(),
    ).rejects.toMatchObject({ code: 'ERR_TELEMETRY_SDK_REGISTERED' })
    expect(sdk.start).toHaveBeenCalledTimes(0)
  })

  it('refuses to start beside a meter provider already registered', async () => {
    metrics.setGlobalMeterProvider(h.meterProvider)
    const sdk = fakeSDK()

    await expect(
      build(o => {
        o.sdk(sdk)
      }).bootstrap(),
    ).rejects.toMatchObject({ code: 'ERR_TELEMETRY_SDK_REGISTERED' })
    expect(sdk.start).toHaveBeenCalledTimes(0)
  })

  // A failed start must not leave what it acquired held once `bootstrap()` has given up.
  it("rejects bootstrap only once a failed start's shutdown has finished", async () => {
    const startErr = new Error('exporter misconfigured')
    const entered = Promise.withResolvers<void>()
    const held = Promise.withResolvers<void>()
    let released = false
    const booted = build(o => {
      o.manageLifecycle()
      o.sdk({
        start: () => {
          throw startErr
        },
        shutdown: async () => {
          entered.resolve()
          await held.promise
          released = true
        },
      })
    })

    const failure = booted.bootstrap().catch((err: unknown) => err)
    let settled = false
    void failure.then(() => {
      settled = true
    })
    await entered.promise
    await new Promise(resolve => setImmediate(resolve))
    expect(settled).toBe(false)

    held.resolve()
    expect(await failure).toBe(startErr)
    expect(released).toBe(true)
  })

  // Something the SDK emits while it shuts down, such as a final span, still reaches its own providers.
  it('clears the OpenTelemetry registrations only once the SDK has shut down', async () => {
    let tracedDuringShutdown = false
    const booted = build(o => {
      const sdk = registeringSDK(h, o.contextManager)
      o.manageLifecycle()
      o.sdk({
        start: sdk.start,
        shutdown: async () => {
          trace.getTracer('t').startSpan('last').end()
          tracedDuringShutdown = h.ended.length === 1
          await sdk.shutdown()
        },
      })
    })
    await booted.bootstrap()

    await booted.close()

    expect(tracedDuringShutdown).toBe(true)
  })

  it('shuts down an SDK whose start failed, once, and reports the start failure', async () => {
    const startErr = new Error('exporter misconfigured')
    const sdk = fakeSDK(() => {
      throw startErr
    })
    const booted = build(o => {
      o.manageLifecycle()
      o.sdk(sdk)
    })

    await expect(booted.bootstrap()).rejects.toBe(startErr)
    expect(sdk.start).toHaveBeenCalledTimes(1)
    expect(sdk.shutdown).toHaveBeenCalledTimes(1)

    await booted.close()
    expect(sdk.shutdown).toHaveBeenCalledTimes(1)
  })

  // An SDK whose start is async fails start-up when that start rejects, shut down first, as a throwing start does.
  it('waits on an async SDK start, and shuts the SDK down before bootstrap rejects when that start fails', async () => {
    const startErr = new Error('exporter unreachable')
    const held = Promise.withResolvers<void>()
    const shutting = Promise.withResolvers<void>()
    const sdk = {
      start: vi.fn(async () => {
        await held.promise
        throw startErr
      }),
      shutdown: vi.fn(async () => {
        await shutting.promise
      }),
    }
    const booted = build(o => {
      o.manageLifecycle()
      o.sdk(sdk)
    })
    let settled = false

    const booting = booted.bootstrap().finally(() => {
      settled = true
    })
    booting.catch(() => undefined)
    await new Promise(resolve => setImmediate(resolve))
    expect(settled).toBe(false)
    held.resolve()
    await new Promise(resolve => setImmediate(resolve))
    expect(sdk.shutdown).toHaveBeenCalledTimes(1)
    expect(settled).toBe(false)
    shutting.resolve()

    await expect(booting).rejects.toBe(startErr)
  })

  it("exports through a second application's providers after the first one's start failed", async () => {
    const failed = build(o => {
      o.manageLifecycle()
      o.sdk({
        start: () => {
          register(h, o.contextManager)
          throw new Error('exporter misconfigured')
        },
        shutdown: async () => undefined,
      })
    })
    await expect(failed.bootstrap()).rejects.toThrow('exporter misconfigured')
    await failed.close()
    const h2 = telemetryHarness()

    try {
      await build(o => {
        o.manageLifecycle()
        o.sdk(registeringSDK(h2, o.contextManager))
      }).bootstrap()
      app!.container.get(Telemetry).tracer('t').startSpan('s').end()

      expect(h2.ended.length).toBe(1)
      expect(h.ended.length).toBe(0)
    } finally {
      await app?.close()
      await h2.close()
    }
  })

  // Clearing it on close would take another owner's manager away; starting beside it would export disconnected traces.
  it('refuses to start beside a context manager another owner registered, and leaves it in place', async () => {
    context.setGlobalContextManager(new AsyncLocalStorageContextManager().enable())
    const sdk = fakeSDK()
    const booted = build(o => {
      o.sdk(sdk)
    })

    await expect(booted.bootstrap()).rejects.toMatchObject({ code: 'ERR_TELEMETRY_SDK_REGISTERED' })
    await booted.close()

    expect(sdk.start).toHaveBeenCalledTimes(0)
    expect(context.with(ctx, () => context.active())).toBe(ctx)
  })

  // An SDK built without the feature's manager registers its own; the next application must still be able to start.
  it('clears the context manager its SDK registered, whichever it is', async () => {
    const booted = build(o => {
      o.manageLifecycle()
      o.sdk({
        start: () => {
          trace.setGlobalTracerProvider(h.tracerProvider)
          context.setGlobalContextManager(new AsyncLocalStorageContextManager().enable())
        },
        shutdown: async () => undefined,
      })
    })
    await booted.bootstrap()

    await booted.close()

    expect(context.with(ctx, () => context.active())).toBe(ROOT_CONTEXT)
  })

  it('unregisters its own context manager on close when it has no SDK', async () => {
    const booted = build(o => {
      h.register(o.contextManager)
      o.tracerProvider(h.tracerProvider)
    })
    await booted.bootstrap()

    await booted.close()

    expect(context.with(ctx, () => context.active())).toBe(ROOT_CONTEXT)
  })

  // Two applications on one storage: closing the one whose manager is not registered leaves the other's in place.
  it('keeps the context of an application sharing its storage when another without an SDK closes', async () => {
    const storage = new AsyncLocalStorage<ExecutionContext>()
    const first = new CaffeineIoC({ decorators: false })
    first.bindContextStorage(storage)
    const second = new CaffeineIoC({ decorators: false })
    second.bindContextStorage(storage)
    await build(
      o => {
        h.register(o.contextManager)
        o.tracerProvider(h.tracerProvider)
      },
      { container: first },
    ).bootstrap()
    const other = createApplication({ container: second, logger: false }).install(O11y())
    await other.bootstrap()

    await other.close()

    expect(context.with(ctx, () => context.active())).toBe(ctx)
  })

  it('boots and closes with no SDK, managed or not', async () => {
    for (const configure of [(): void => undefined, (o: O11yBuilder): void => void o.manageLifecycle()]) {
      const booted = build(configure)

      await expect(booted.bootstrap()).resolves.toBe(undefined)
      expect(booted.container.get(Telemetry)).toBeInstanceOf(Telemetry)
      await expect(booted.close()).resolves.toBe(undefined)
    }
  })

  // Shutting the SDK down and clearing what it registered are the caller's, unless the application is handed them.
  it('leaves the SDK running and its registrations in place on close when it does not manage it', async () => {
    const shutdown = vi.fn(async () => undefined)
    const booted = build(o => {
      o.sdk({ start: () => register(h, o.contextManager), shutdown })
    })
    await booted.bootstrap()

    await booted.close()
    trace.getTracer('t').startSpan('s').end()

    expect(shutdown).toHaveBeenCalledTimes(0)
    expect(h.ended.length).toBe(1)
  })

  // A reset rebuilds `Telemetry`: an SDK the application does not manage is still running, and is not started again.
  it('keeps an unmanaged SDK running when Telemetry is rebuilt', async () => {
    const start = vi.fn(() => undefined)
    const booted = build(o => {
      o.sdk({
        start: () => {
          start()
          register(h, o.contextManager)
        },
        shutdown: vi.fn(async () => undefined),
      })
    })
    await booted.bootstrap()

    await booted.container.resetInstance(Telemetry)

    expect(start).toHaveBeenCalledTimes(1)
  })

  it('shuts a managed SDK down and starts it again when Telemetry is rebuilt', async () => {
    const start = vi.fn(() => undefined)
    const shutdown = vi.fn(async () => undefined)
    const booted = build(o => {
      o.manageLifecycle()
      o.sdk({
        start: () => {
          start()
          register(h, o.contextManager)
        },
        shutdown,
      })
    })
    await booted.bootstrap()

    await booted.container.resetInstance(Telemetry)

    expect(shutdown).toHaveBeenCalledTimes(1)
    expect(start).toHaveBeenCalledTimes(2)
  })

  it('leaves a failed start to the application when it does not manage the SDK', async () => {
    const startErr = new Error('exporter misconfigured')
    const shutdown = vi.fn(async () => undefined)
    const booted = build(o => {
      o.sdk({
        start: () => {
          register(h, o.contextManager)
          throw startErr
        },
        shutdown,
      })
    })

    await expect(booted.bootstrap()).rejects.toBe(startErr)
    trace.getTracer('t').startSpan('s').end()

    expect(shutdown).toHaveBeenCalledTimes(0)
    expect(h.ended.length).toBe(1)
  })
})
