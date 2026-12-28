import { AsyncLocalStorage } from 'node:async_hooks'
import { createRequire } from 'node:module'
import { connect, type Socket } from 'node:net'

import { CaffeineIoC, contextKey, ContextStorage, ExecutionContext, Scopes, type Ctor } from '@caffeinejs/di'
import {
  authentication,
  Authentication,
  AuthenticateResult,
  AuthenticationTicket,
  BaseAuthenticationHandler,
  Controller,
  cors,
  createWebApplication,
  ErrConfiguration,
  ErrHTTPForbidden,
  ErrHTTPNotFound,
  Get,
  healthProbes,
  Identity,
  Keys,
  OnResponse,
  Principal,
  Router,
  type AnyRouter,
  type ContextPlatform,
  type HTTPPluginConfigurer,
  type IContext,
  type WebApplication,
} from '@caffeinejs/http'
import { node, type NodeAdapter } from '@caffeinejs/http-node'
import { Millisecond, Second } from '@caffeinejs/std/duration'
import {
  context,
  createContextKey,
  diag,
  DiagLogLevel,
  metrics,
  propagation,
  ROOT_CONTEXT,
  SpanKind,
  SpanStatusCode,
  trace,
  type ContextManager,
  type DiagLogger,
  type Tracer,
  type TracerProvider,
} from '@opentelemetry/api'
import { AsyncLocalStorageContextManager } from '@opentelemetry/context-async-hooks'
import {
  CompositePropagator,
  hrTimeToMilliseconds,
  RPCType,
  setRPCMetadata,
  W3CBaggagePropagator,
  W3CTraceContextPropagator,
} from '@opentelemetry/core'
import { HttpInstrumentation, type HttpInstrumentationConfig } from '@opentelemetry/instrumentation-http'
import { TracerProvider as SDKTracerProvider, type ReadableSpan, type SpanProcessor } from '@opentelemetry/sdk-trace'
import { afterEach, beforeAll, beforeEach, describe, expect, it, onTestFinished, vi } from 'vitest'

import { O11y, type O11yConfigurer } from '../o11y.js'
import { telemetryHarness, type TelemetryHarness } from '../otel.testkit.js'
import { Telemetry } from '../telemetry.js'
import { o11y, RouteTelemetry, traceCorrelationID, type O11yHTTPBuilder } from './http.js'

type TestApp = WebApplication<never, never, unknown, NodeAdapter>

interface BuildOptions {
  /** The routers to mount. */
  routers: AnyRouter[]
  /** Handed to `o11y(...)`. */
  plugin?: HTTPPluginConfigurer<O11yHTTPBuilder>
  /** Replaces the `O11y` callback; `false` installs no `O11y` at all. */
  feature?: O11yConfigurer | false
  /** Applied to the application before the plugin is used: `.basePath(...)`, `.errorHandling(...)`, `.server(...)`. */
  customize?: (app: TestApp) => TestApp
  container?: CaffeineIoC
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/
const TRACEPARENT = '00-0af7651916cd43dd8448eb211c80319c-b7ad6b7169203331-01'

describe('o11y()', () => {
  let h: TelemetryHarness
  let app: TestApp | undefined

  function build(options: BuildOptions): TestApp {
    let built = createWebApplication({
      adapter: node(),
      container: options.container ?? new CaffeineIoC({ decorators: false }),
      logger: false,
    }) as TestApp
    if (options.feature !== false) {
      const defaultFeature: O11yConfigurer = o => {
        h.register()
        o.tracerProvider(h.tracerProvider).meterProvider(h.meterProvider)
      }
      built = built.install(O11y(options.feature ?? defaultFeature)) as TestApp
    }
    built = options.customize?.(built) ?? built
    built = built.use(o11y(options.plugin)).mount(...options.routers) as TestApp
    app = built
    return built
  }

  // The plugin's server-level `onResponse` runs ahead of a route's own, so a route's hook is a latch on the request
  // having been recorded.
  function leaving(): { left: PromiseWithResolvers<void>; resolve: () => void } {
    const left = Promise.withResolvers<void>()
    return { left, resolve: () => left.resolve() }
  }

  function failingMeter(err: Error): O11yConfigurer {
    return o => {
      h.register()
      o.tracerProvider(h.tracerProvider).meterProvider({
        getMeter: () => {
          throw err
        },
      })
    }
  }

  function serverSpan(spans: readonly ReadableSpan[]): ReadableSpan | undefined {
    return spans.find(span => span.kind === SpanKind.SERVER)
  }

  // The span of a hook, a guard or the handler: these tests are about the request's own, but for those of
  // `describe('the hooks, the guards and the handler')`.
  const isStep = (span: ReadableSpan): boolean =>
    span.instrumentationScope.name === '@caffeinejs/o11y' && span.attributes['url.path'] === undefined

  // The span id of the request that the hook, guard or handler with the span `id` ran for: its parent's.
  function requestOf(id: string | undefined): string | undefined {
    return h.aside.find(span => span.spanContext().spanId === id)?.parentSpanContext?.spanId
  }

  beforeEach(() => {
    h = telemetryHarness(isStep)
  })

  afterEach(async () => {
    vi.useRealTimers()
    await app?.close()
    app = undefined
    await h.close()
  })

  const pets = (): AnyRouter => new Router('/pets').get('/:id', ctx => ctx.req.param('id') ?? '')

  it('records one server span named after the method and the route template', async () => {
    const booted = build({ routers: [pets()] })
    await booted.bootstrap()

    await booted.request('/pets/7')

    const [span] = await h.spans(1)
    expect(span?.name).toBe('GET /pets/:id')
    expect(span?.kind).toBe(SpanKind.SERVER)
    expect(span?.attributes).toEqual({
      'http.request.method': 'GET',
      'http.route': '/pets/:id',
      'url.path': '/pets/7',
      'url.scheme': 'http',
      'http.response.status_code': 200,
    })
    expect(span?.status.code).toBe(SpanStatusCode.UNSET)
  })

  it('puts the base path in the route and the path', async () => {
    const booted = build({ routers: [pets()], customize: a => a.basePath('/api') as TestApp })
    await booted.bootstrap()

    await booted.request('/api/pets/7')

    const [span] = await h.spans(1)
    expect(span?.name).toBe('GET /api/pets/:id')
    expect(span?.attributes['http.route']).toBe('/api/pets/:id')
    expect(span?.attributes['url.path']).toBe('/api/pets/7')
  })

  it('continues the trace an incoming traceparent names', async () => {
    const booted = build({ routers: [pets()] })
    await booted.bootstrap()

    await booted.request('/pets/7', { headers: { traceparent: TRACEPARENT } })

    const [span] = await h.spans(1)
    expect(span?.spanContext().traceId).toBe('0af7651916cd43dd8448eb211c80319c')
    expect(span?.parentSpanContext?.spanId).toBe('b7ad6b7169203331')
  })

  // The handler's own calls pass on what its caller sent, so the baggage must come with the span.
  it('carries the incoming baggage to the handler', async () => {
    let tenant: string | undefined
    const booted = build({
      feature: o => {
        propagation.setGlobalPropagator(
          new CompositePropagator({ propagators: [new W3CTraceContextPropagator(), new W3CBaggagePropagator()] }),
        )
        h.register()
        o.tracerProvider(h.tracerProvider).meterProvider(h.meterProvider)
      },
      routers: [
        new Router('/x').get('/', async () => {
          await Promise.resolve()
          tenant = propagation.getActiveBaggage()?.getEntry('tenant')?.value
          return 'ok'
        }),
      ],
    })
    await booted.bootstrap()

    await booted.request('/x', { headers: { traceparent: TRACEPARENT, baggage: 'tenant=acme' } })

    expect(tenant).toBe('acme')
  })

  it('makes the span of the handler the active one in it, under the server span, across an await', async () => {
    const booted = build({
      routers: [
        new Router('/x').get('/', async () => {
          await Promise.resolve()
          return trace.getActiveSpan()?.spanContext().spanId ?? 'none'
        }),
      ],
    })
    await booted.bootstrap()

    const res = await booted.request('/x')

    const [span] = await h.spans(1)
    expect(requestOf(await res.text())).toBe(span?.spanContext().spanId)
  })

  it('parents a span the handler starts', async () => {
    let tracer!: Tracer
    const booted = build({
      routers: [
        new Router('/x').get('/', () => {
          tracer.startActiveSpan('inner', s => s.end())
          return 'ok'
        }),
      ],
    })
    await booted.bootstrap()
    tracer = booted.container.get(Telemetry).tracer('t')

    await booted.request('/x')

    const spans = await h.spans(2)
    const inner = spans.find(span => span.name === 'inner')
    expect(requestOf(inner?.parentSpanContext?.spanId)).toBe(serverSpan(spans)?.spanContext().spanId)
  })

  it('parents a span that a waitUntil task starts after the answer left', async () => {
    const held = Promise.withResolvers<void>()
    let tracer!: Tracer
    const task = async (): Promise<void> => {
      await held.promise
      tracer.startSpan('late').end()
    }
    const booted = build({
      routers: [
        new Router('/x').get('/', ctx => {
          ctx.server.waitUntil!(task())
          return 'ok'
        }),
      ],
    })
    await booted.bootstrap()
    tracer = booted.container.get(Telemetry).tracer('t')

    await booted.request('/x')
    const [server] = await h.spans(1)
    held.resolve()

    const spans = await h.spans(2)
    const late = spans.find(span => span.name === 'late')
    expect(requestOf(late?.parentSpanContext?.spanId)).toBe(server?.spanContext().spanId)
  })

  it('keeps work left outside waitUntil in the trace of its request once the answer has left', async () => {
    const held = Promise.withResolvers<void>()
    let tracer!: Tracer
    const booted = build({
      routers: [
        new Router('/x').get('/', () => {
          void (async () => {
            await held.promise
            tracer.startSpan('late').end()
          })()
          return 'ok'
        }),
      ],
    })
    await booted.bootstrap()
    tracer = booted.container.get(Telemetry).tracer('t')

    await booted.request('/x')
    const [server] = await h.spans(1)
    await new Promise(resolve => setImmediate(resolve))
    held.resolve()

    const spans = await h.spans(2)
    const late = spans.find(span => span.name === 'late')
    expect(requestOf(late?.parentSpanContext?.spanId)).toBe(server?.spanContext().spanId)
  })

  it('marks a 5xx answered without a throw as an error, with the status as its type', async () => {
    const booted = build({ routers: [new Router('/x').get('/', ctx => ctx.status(503).body('busy'))] })
    await booted.bootstrap()

    expect((await booted.request('/x')).status).toBe(503)

    const [span] = await h.spans(1)
    expect(span?.status.code).toBe(SpanStatusCode.ERROR)
    expect(span?.attributes['error.type']).toBe('503')
    expect(span?.events.length).toBe(0)
    const [point] = await h.points('http.server.request.duration')
    expect(point?.attributes['error.type']).toBe('503')
  })

  it('records a thrown error with no name as _OTHER', async () => {
    const booted = build({
      routers: [
        new Router('/x').get('/', () => {
          throw Object.assign(new Error('x'), { name: '' })
        }),
      ],
    })
    await booted.bootstrap()

    await booted.request('/x')

    const [span] = await h.spans(1)
    expect(span?.attributes['error.type']).toBe('_OTHER')
  })

  it.each(['tracing', 'metrics', 'hooks'])('refuses a telemetry %s that is not a boolean', async member => {
    const booted = build({
      routers: [new Router('/x').config({ telemetry: { [member]: 'yes' } as never }).get('/', () => 'ok')],
    })

    await expect(booted.bootstrap()).rejects.toBeInstanceOf(ErrConfiguration)
  })

  // A propagator may list the carrier's fields rather than ask for the ones it knows.
  it('hands a propagator every request header', async () => {
    let keys: string[] = []
    const booted = build({
      feature: o => {
        h.register()
        propagation.disable()
        propagation.setGlobalPropagator({
          inject: () => undefined,
          extract: (ctx, carrier, getter) => {
            keys = getter.keys(carrier)
            return ctx
          },
          fields: () => [],
        })
        o.tracerProvider(h.tracerProvider).meterProvider(h.meterProvider)
      },
      routers: [pets()],
    })
    await booted.bootstrap()

    await booted.request('/pets/7', { headers: { 'x-a': '1' } })

    expect(keys).toContain('x-a')
  })

  it('has no active span in a continuation no request started', async () => {
    const booted = build({ routers: [pets()] })
    await booted.bootstrap()

    const active = booted.container.get(ContextStorage).run(ExecutionContext.ROOT, () => trace.getActiveSpan())

    expect(active).toBe(undefined)
  })

  it('marks a 5xx as an error and records what was thrown', async () => {
    const booted = build({
      routers: [
        new Router('/x').get('/', () => {
          throw new TypeError('boom')
        }),
      ],
    })
    await booted.bootstrap()

    const res = await booted.request('/x')

    const [span] = await h.spans(1)
    expect(res.status).toBe(500)
    expect(span?.status.code).toBe(SpanStatusCode.ERROR)
    expect(span?.attributes['error.type']).toBe('TypeError')
    expect(span?.events.map(event => event.name)).toEqual(['exception'])
    expect(span?.attributes['http.response.status_code']).toBe(500)
  })

  it('leaves a 4xx without an error status', async () => {
    const booted = build({
      routers: [
        new Router('/x').get('/', () => {
          throw new ErrHTTPNotFound('gone')
        }),
      ],
    })
    await booted.bootstrap()

    await booted.request('/x')

    const [span] = await h.spans(1)
    expect(span?.attributes['http.response.status_code']).toBe(404)
    expect(span?.status.code).toBe(SpanStatusCode.UNSET)
    expect(span?.events).toEqual([])
    expect('error.type' in (span?.attributes ?? {})).toBe(false)
  })

  it('names a request no route matched after its method alone', async () => {
    const booted = build({ routers: [pets()] })
    await booted.bootstrap()

    await booted.request('/nope')

    const [span] = await h.spans(1)
    expect(span?.name).toBe('GET')
    expect('http.route' in (span?.attributes ?? {})).toBe(false)
    expect(span?.attributes['http.response.status_code']).toBe(404)
  })

  it('records a method it does not know as _OTHER', async () => {
    const booted = build({ routers: [pets()] })
    await booted.bootstrap()

    await booted.request('/x', { method: 'PROPFIND' })

    const [span] = await h.spans(1)
    expect(span?.attributes['http.request.method']).toBe('_OTHER')
    expect(span?.attributes['http.request.method_original']).toBe('PROPFIND')
    expect(span?.name).toBe('HTTP')
  })

  // The span name stays within the conventions' set, so a backend groups it with every other unknown method.
  it('names a route matched by a method it does not know HTTP and the route', async () => {
    const booted = build({ routers: [new Router('/dav').route('PROPFIND', '/:id', () => 'ok')] })
    await booted.bootstrap()

    await booted.request('/dav/7', { method: 'PROPFIND' })

    const [span] = await h.spans(1)
    expect(span?.attributes['http.request.method']).toBe('_OTHER')
    expect(span?.name).toBe('HTTP /dav/:id')
  })

  it('measures the request once, by method, route, scheme and status', async () => {
    const booted = build({ routers: [pets()] })
    await booted.bootstrap()

    await booted.request('/pets/7')
    await h.spans(1)

    const points = await h.points('http.server.request.duration')
    expect(points.length).toBe(1)
    expect(points[0]?.attributes).toEqual({
      'http.request.method': 'GET',
      'http.route': '/pets/:id',
      'url.scheme': 'http',
      'http.response.status_code': 200,
    })
    expect(points[0]?.value).toMatchObject({ count: 1 })
  })

  // The metrics API has no proxy: a histogram kept from before would never record.
  it('measures through a global meter provider registered after start-up', async () => {
    const before = leaving()
    const after = leaving()
    const booted = build({
      feature: () => h.register(),
      routers: [
        new Router('/a')
          .get('/')
          .onResponse(before.resolve)
          .handler(() => 'a'),
        new Router('/b')
          .get('/')
          .onResponse(after.resolve)
          .handler(() => 'b'),
      ],
    })
    await booted.bootstrap()

    await booted.request('/a')
    await before.left.promise
    metrics.setGlobalMeterProvider(h.meterProvider)
    await booted.request('/b')
    await after.left.promise

    const points = await h.points('http.server.request.duration')
    expect(points.map(point => point.attributes['http.route'])).toEqual(['/b'])
    expect(points[0]?.value).toMatchObject({ count: 1 })
  })

  it('fails start-up when the meter provider cannot give a meter', async () => {
    const err = new Error('meter down')
    const booted = build({ feature: failingMeter(err), routers: [pets()] })

    await expect(booted.bootstrap()).rejects.toBe(err)
  })

  // Created here, it would fix the default boundaries for another `o11y()` on the same meter provider.
  it('does not create the histogram at start-up with metrics off', async () => {
    const created: string[] = []
    const booted = build({
      feature: o => {
        h.register()
        o.tracerProvider(h.tracerProvider).meterProvider({
          getMeter: (...args) => {
            const meter = h.meterProvider.getMeter(...args)
            const createHistogram = meter.createHistogram.bind(meter)
            meter.createHistogram = (name, options) => {
              created.push(name)
              return createHistogram(name, options)
            }
            return meter
          },
        })
      },
      plugin: o => {
        o.metrics(false)
      },
      routers: [pets()],
    })

    await booted.bootstrap()

    expect(created).toEqual([])
  })

  it('measures only the route that turned metrics on when the plugin has them off', async () => {
    const on = leaving()
    const off = leaving()
    const booted = build({
      plugin: o => {
        o.metrics(false)
      },
      routers: [
        new Router('/on')
          .config({ telemetry: { metrics: true } })
          .get('/')
          .onResponse(on.resolve)
          .handler(() => 'on'),
        new Router('/off')
          .get('/')
          .onResponse(off.resolve)
          .handler(() => 'off'),
      ],
    })
    await booted.bootstrap()

    await booted.request('/off')
    await off.left.promise
    await booted.request('/on')
    await on.left.promise

    const points = await h.points('http.server.request.duration')
    expect(points.map(point => point.attributes['http.route'])).toEqual(['/on'])
    expect(points[0]?.value).toMatchObject({ count: 1 })
  })

  it('answers the request when the meter provider fails on a route that turned metrics on', async () => {
    const logger: DiagLogger = { error: vi.fn(), warn: vi.fn(), info: vi.fn(), debug: vi.fn(), verbose: vi.fn() }
    diag.setLogger(logger, DiagLogLevel.ERROR)
    const err = new Error('meter down')
    const { left, resolve } = leaving()

    try {
      const booted = build({
        feature: failingMeter(err),
        plugin: o => {
          o.metrics(false)
        },
        routers: [
          new Router('/on')
            .config({ telemetry: { metrics: true } })
            .get('/')
            .onResponse(resolve)
            .handler(() => 'on'),
        ],
      })
      await booted.bootstrap()

      const res = await booted.request('/on')
      await left.promise

      expect(res.status).toBe(200)
      expect(await res.text()).toBe('on')
      expect(vi.mocked(logger.error).mock.calls).toEqual([['Cannot record HTTP telemetry on "onResponse"', err]])
    } finally {
      diag.disable()
    }
  })

  it('answers the request when the tracer and the diagnostics logger both throw', async () => {
    const error = vi.fn(() => {
      throw new Error('sink down')
    })
    diag.setLogger({ error, warn: vi.fn(), info: vi.fn(), debug: vi.fn(), verbose: vi.fn() }, DiagLogLevel.ERROR)
    const broken: TracerProvider = {
      getTracer: () =>
        ({
          startSpan: () => {
            throw new Error('tracer down')
          },
        }) as never,
    }

    try {
      const booted = build({
        feature: o => {
          h.register()
          o.tracerProvider(broken).meterProvider(h.meterProvider)
        },
        routers: [new Router('/on').get('/').handler(() => 'on')],
      })
      await booted.bootstrap()

      const res = await booted.request('/on')

      expect(res.status).toBe(200)
      expect(await res.text()).toBe('on')
      expect(error).toHaveBeenCalledTimes(1)
    } finally {
      diag.disable()
    }
  })

  describe('a request aborted by its client', () => {
    /** A client that sent `GET path` to `served` over a socket of its own. */
    async function connected(served: TestApp, path: string): Promise<Socket> {
      const { address } = await served.run({ host: '127.0.0.1', port: 0 })
      const socket = connect(address.port, '127.0.0.1')
      socket.on('error', () => undefined)
      socket.write(`GET ${path} HTTP/1.1\r\nHost: x\r\n\r\n`)
      return socket
    }

    it('records one span and one duration, with no status, when nothing had answered', async () => {
      const started = Promise.withResolvers<void>()
      const ended = Promise.withResolvers<void>()
      const held = Promise.withResolvers<void>()
      const booted = build({
        routers: [
          new Router('/slow')
            .get('/')
            .onRequestEnd(() => ended.resolve())
            .handler(async () => {
              started.resolve()
              await held.promise
              return 'late'
            }),
        ],
      })

      const socket = await connected(booted, '/slow')
      await started.promise
      socket.destroy()
      const [span] = await h.spans(1)
      held.resolve()
      await ended.promise

      expect(h.ended).toHaveLength(1)
      expect(span?.attributes).toEqual({
        'http.request.method': 'GET',
        'http.route': '/slow',
        'url.path': '/slow',
        'url.scheme': 'http',
        'error.type': 'aborted',
      })
      expect(span?.status.code).toBe(SpanStatusCode.UNSET)
      const points = await h.points('http.server.request.duration')
      expect(points).toHaveLength(1)
      expect(points[0]?.value).toMatchObject({ count: 1 })
      expect(points[0]?.attributes).toEqual({
        'http.request.method': 'GET',
        'http.route': '/slow',
        'url.scheme': 'http',
        'error.type': 'aborted',
      })
    })

    it('records the status of an answer its client leaves mid-stream', async () => {
      const ended = Promise.withResolvers<void>()
      const booted = build({
        routers: [
          new Router('/endless')
            .get('/')
            .onRequestEnd(() => ended.resolve())
            .handler(
              () =>
                new ReadableStream<Uint8Array>({
                  pull(controller) {
                    controller.enqueue(new Uint8Array(16 * 1024))
                  },
                }),
            ),
        ],
      })

      const socket = await connected(booted, '/endless')
      await new Promise(resolve => socket.once('data', resolve))
      socket.destroy()
      await ended.promise

      expect(h.ended).toHaveLength(1)
      expect(h.ended[0]?.attributes).toMatchObject({ 'error.type': 'aborted', 'http.response.status_code': 200 })
      expect(h.ended[0]?.status.code).toBe(SpanStatusCode.UNSET)
      const points = await h.points('http.server.request.duration')
      expect(points).toHaveLength(1)
      expect(points[0]?.attributes).toMatchObject({ 'error.type': 'aborted', 'http.response.status_code': 200 })
    })

    it('records a route that turned telemetry on as aborted when its client leaves mid-stream, with the plugin recording nothing, once', async () => {
      const ended = Promise.withResolvers<void>()
      const booted = build({
        plugin: o => o.tracing(false).metrics(false),
        routers: [
          new Router('/endless')
            .config({ telemetry: true })
            .get('/')
            .onRequestEnd(() => ended.resolve())
            .handler(
              () =>
                new ReadableStream<Uint8Array>({
                  pull(controller) {
                    controller.enqueue(new Uint8Array(16 * 1024))
                  },
                }),
            ),
        ],
      })

      const socket = await connected(booted, '/endless')
      onTestFinished(() => void socket.destroy())
      await new Promise(resolve => socket.once('data', resolve))
      socket.destroy()
      await ended.promise

      expect(h.ended).toHaveLength(1)
      expect(h.ended[0]?.attributes).toMatchObject({ 'error.type': 'aborted', 'http.response.status_code': 200 })
      const points = await h.points('http.server.request.duration')
      expect(points).toHaveLength(1)
      expect(points[0]?.attributes).toMatchObject({ 'error.type': 'aborted', 'http.response.status_code': 200 })
    })

    // A hook ahead of the plugin answered, and the client leaving is still one abort.
    it('records a stream a hook ahead of it answered as aborted when its client leaves mid-stream, once', async () => {
      const ended = Promise.withResolvers<void>()
      const booted = build({
        customize: a =>
          a.onRequest(
            ctx =>
              void ctx.body(
                new ReadableStream<Uint8Array>({
                  pull(controller) {
                    controller.enqueue(new Uint8Array(16 * 1024))
                  },
                }),
              ),
          ) as TestApp,
        routers: [
          new Router('/early')
            .get('/')
            .onRequestEnd(() => ended.resolve())
            .handler(() => 'late'),
        ],
      })

      const socket = await connected(booted, '/early')
      onTestFinished(() => void socket.destroy())
      await new Promise(resolve => socket.once('data', resolve))
      socket.destroy()
      await ended.promise

      expect(h.ended).toHaveLength(1)
      expect(h.ended[0]?.attributes).toMatchObject({ 'error.type': 'aborted', 'http.response.status_code': 200 })
      const points = await h.points('http.server.request.duration')
      expect(points).toHaveLength(1)
      expect(points[0]?.attributes).toMatchObject({ 'error.type': 'aborted', 'http.response.status_code': 200 })
    })

    // An earlier hook still runs when the client leaves: the request is recorded whatever hooks it got to.
    it('records a request aborted while a hook ahead of the plugin runs, once', async () => {
      const started = Promise.withResolvers<void>()
      const ended = Promise.withResolvers<void>()
      const held = Promise.withResolvers<void>()
      const booted = build({
        customize: a =>
          a.onRequest(() => {
            started.resolve()
            return held.promise
          }) as TestApp,
        routers: [
          new Router('/slow')
            .get('/')
            .onRequestEnd(() => ended.resolve())
            .handler(() => 'late'),
        ],
      })

      const socket = await connected(booted, '/slow')
      onTestFinished(() => void socket.destroy())
      await started.promise
      socket.destroy()
      await h.spans(1)
      held.resolve()
      await ended.promise

      expect(h.ended).toHaveLength(1)
      expect(h.ended[0]?.attributes['error.type']).toBe('aborted')
      const points = await h.points('http.server.request.duration')
      expect(points).toHaveLength(1)
      expect(points[0]?.value).toMatchObject({ count: 1 })
    })
  })

  describe('a request answered whole', () => {
    it('records a request a hook registered before it answered', async () => {
      const ended = Promise.withResolvers<void>()
      const booted = build({
        customize: a => a.onRequest(ctx => void ctx.body('early')) as TestApp,
        routers: [
          new Router('/s')
            .get('/')
            .onRequestEnd(() => ended.resolve())
            .handler(() => 'late'),
        ],
      })
      await booted.bootstrap()

      const res = await booted.request('/s')
      expect(await res.text()).toBe('early')
      await ended.promise

      const [span] = await h.spans(1)
      expect(span?.attributes['http.response.status_code']).toBe(200)
      expect(h.ended).toHaveLength(1)
      expect(await h.points('http.server.request.duration')).toHaveLength(1)
    })

    // Its client leaving once the answer has gone whole is no abort, though a hook ahead of the plugin still runs.
    it('records a request answered whole as answered, though its client aborts afterwards', async () => {
      const held = Promise.withResolvers<void>()
      const responding = Promise.withResolvers<void>()
      const booted = build({
        customize: a =>
          a.onResponse(() => {
            responding.resolve()
            return held.promise
          }) as TestApp,
        routers: [new Router('/s').get('/').handler(() => 'ok')],
      })
      await booted.bootstrap()
      const client = new AbortController()

      const res = await booted.request('/s', { signal: client.signal })
      expect(await res.text()).toBe('ok')
      await responding.promise
      client.abort()
      held.resolve()
      const [span] = await h.spans(1)

      expect(span?.attributes['http.response.status_code']).toBe(200)
      expect(span?.attributes['error.type']).toBe(undefined)
    })

    // Recording nothing, the plugin watches no client: no more reads of the request's signal than without it.
    it('reads the request signal no more than an application without it, when it records nothing', async () => {
      async function reads(withPlugin: boolean): Promise<number> {
        let count = 0
        const request = new Request('http://localhost/s')
        const signal = request.signal
        Object.defineProperty(request, 'signal', {
          get: () => {
            count++
            return signal
          },
        })
        let built = createWebApplication({ container: new CaffeineIoC({ decorators: false }), logger: false })
        if (withPlugin) {
          built = built
            .install(
              O11y(o => {
                h.register()
                o.tracerProvider(h.tracerProvider).meterProvider(h.meterProvider)
              }),
            )
            .use(o11y(o => o.tracing(false).metrics(false)))
        }
        const served = built.mount(new Router('/s').get('/').handler(() => 'ok'))
        await served.bootstrap()
        try {
          const res = await served.fetch(request)
          expect(await res.text()).toBe('ok')
          return count
        } finally {
          await served.close()
        }
      }

      expect(await reads(true)).toBe(await reads(false))
    })
  })

  describe('a request the server ends', () => {
    // The timeout aborts the request's signal as it answers 503: an answer, not a client that left.
    it('records a timed-out request with its 503, not as aborted', async () => {
      const never = Promise.withResolvers<void>()
      const booted = build({
        routers: [
          new Router('/slow')
            .get('/')
            .timeout(1 * Second)
            .handler(async () => {
              await never.promise
              return 'late'
            }),
        ],
      })
      await booted.bootstrap()
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })

      const pending = booted.request('/slow')
      await vi.advanceTimersByTimeAsync(1 * Second)
      const res = await pending
      vi.useRealTimers()
      const [span] = await h.spans(1)
      never.resolve()

      expect(res.status).toBe(503)
      expect(span?.attributes['http.response.status_code']).toBe(503)
      expect(span?.attributes['error.type']).toBe('ErrHTTPServiceUnavailable')
    })

    it('records a request a forced close cuts while a hook ahead of it runs, once', async () => {
      const started = Promise.withResolvers<void>()
      const booted = build({
        customize: a =>
          a
            .shutdown(s => s.drainDelay(0).shutdownTimeout(200 * Millisecond))
            .onRequest(() => {
              started.resolve()
              return new Promise<void>(() => undefined)
            }) as TestApp,
        routers: [new Router('/held').get('/').handler(() => 'never')],
      })
      await booted.bootstrap()
      const pending = Promise.resolve(booted.request('/held')).catch(() => undefined)
      await started.promise
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })

      const closing = booted.close().catch(() => undefined)
      await vi.advanceTimersByTimeAsync(200 * Millisecond)
      await closing
      vi.useRealTimers()
      app = undefined
      await pending

      expect(h.ended).toHaveLength(1)
      expect(h.ended[0]?.attributes['error.type']).toBe('aborted')
      const points = await h.points('http.server.request.duration')
      expect(points).toHaveLength(1)
      expect(points[0]?.value).toMatchObject({ count: 1 })
    })

    it('records a request a forced close cuts as aborted, once', async () => {
      const started = Promise.withResolvers<void>()
      const booted = build({
        customize: a => a.shutdown(s => s.drainDelay(0).shutdownTimeout(200 * Millisecond)) as TestApp,
        routers: [
          new Router('/stalled').get('/').handler(async () => {
            started.resolve()
            await new Promise(() => undefined)
          }),
        ],
      })
      await booted.bootstrap()
      const pending = Promise.resolve(booted.request('/stalled')).catch(() => undefined)
      await started.promise
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })

      const closing = booted.close().catch(() => undefined)
      await vi.advanceTimersByTimeAsync(200 * Millisecond)
      await closing
      vi.useRealTimers()
      app = undefined
      await pending

      expect(h.ended).toHaveLength(1)
      expect(h.ended[0]?.attributes['error.type']).toBe('aborted')
      const points = await h.points('http.server.request.duration')
      expect(points).toHaveLength(1)
      expect(points[0]?.value).toMatchObject({ count: 1 })
    })
  })

  describe('durationBuckets()', () => {
    async function boundaries(plugin?: HTTPPluginConfigurer<O11yHTTPBuilder>): Promise<unknown> {
      const booted = build({ plugin, routers: [pets()] })
      await booted.bootstrap()
      await booted.request('/pets/7')
      await h.spans(1)
      const [point] = await h.points('http.server.request.duration')
      const { count, buckets } = point!.value as { count: number; buckets: { boundaries: number[] } }
      expect(count).toBe(1)
      return buckets.boundaries
    }

    it('keeps the semantic-convention boundaries, in seconds, by default', async () => {
      expect(await boundaries()).toEqual([0.005, 0.01, 0.025, 0.05, 0.075, 0.1, 0.25, 0.5, 0.75, 1, 2.5, 5, 7.5, 10])
    })

    it('takes boundaries as durations and records them in seconds', async () => {
      const recorded = await boundaries(o => {
        o.durationBuckets([10 * Millisecond, 1 * Second, 30 * Second])
      })

      expect(recorded).toEqual([0.01, 1, 30])
    })

    it('takes no boundaries', async () => {
      const recorded = await boundaries(o => {
        o.durationBuckets([])
      })

      expect(recorded).toEqual([])
    })

    it.each([
      { given: [1 * Second, 10 * Millisecond] },
      { given: [1 * Second, 1 * Second] },
      { given: [-1] },
      { given: [Number.NaN] },
      { given: [Number.POSITIVE_INFINITY] },
    ])('refuses the boundaries $given', async ({ given }) => {
      const booted = build({
        plugin: o => {
          o.durationBuckets(given)
        },
        routers: [pets()],
      })

      const failure = booted.bootstrap()

      await expect(failure).rejects.toBeInstanceOf(ErrConfiguration)
      await expect(failure).rejects.toThrow(/^Cannot record HTTP request durations:/)
    })

    it('names the boundaries it refuses', async () => {
      const booted = build({
        plugin: o => {
          o.durationBuckets([1 * Second, 10 * Millisecond])
        },
        routers: [pets()],
      })

      const refused = await booted.bootstrap().catch((err: unknown) => err)

      expect((refused as Error).message.split('\n')[0]).toBe(
        'Cannot record HTTP request durations: durationBuckets(...) takes finite, non-negative boundaries in ascending order, got [1s, 10ms]',
      )
    })
  })

  describe('beside a span processor that misbehaves', () => {
    function withProcessor(processor: SpanProcessor): O11yConfigurer {
      return o => {
        h.register()
        o.tracerProvider(new SDKTracerProvider({ spanProcessors: [processor] })).meterProvider(h.meterProvider)
      }
    }

    function processor(onEnd: (span: ReadableSpan) => void): SpanProcessor {
      return { onStart: () => undefined, onEnd, forceFlush: async () => undefined, shutdown: async () => undefined }
    }

    // Time an exporter spends on a span is not time the request took.
    it('measures the same interval as the span when the processor is slow', async () => {
      let ended: ReadableSpan | undefined
      const slow = processor(span => {
        if (span.kind === SpanKind.SERVER) {
          ended = span
        }
        const start = performance.now()
        while (performance.now() - start < 20) {
          // Spins: the processor's own time, which neither signal may count.
        }
      })
      const { left, resolve } = leaving()
      const booted = build({
        feature: withProcessor(slow),
        routers: [
          new Router('/x')
            .get('/')
            .onResponse(resolve)
            .handler(() => 'ok'),
        ],
      })
      await booted.bootstrap()

      await booted.request('/x')
      await left.promise

      const points = await h.points('http.server.request.duration')
      expect(points.length).toBe(1)
      const measuredSum = (points[0]?.value as { sum: number } | undefined)?.sum
      expect(measuredSum).toBeCloseTo(hrTimeToMilliseconds(ended!.duration) / 1000, 6)
    })

    it('measures the request once when the processor throws', async () => {
      const throwing = processor(() => {
        throw new Error('exporter down')
      })
      const { left, resolve } = leaving()

      const booted = build({
        feature: withProcessor(throwing),
        routers: [
          new Router('/x')
            .get('/')
            .onResponse(resolve)
            .handler(() => 'ok'),
        ],
      })
      await booted.bootstrap()

      const res = await booted.request('/x')
      await left.promise

      expect(res.status).toBe(200)
      const points = await h.points('http.server.request.duration')
      expect(points.length).toBe(1)
      expect(points[0]?.value).toMatchObject({ count: 1 })
    })
  })

  it('records nothing for a route that turned telemetry off', async () => {
    const { left, resolve } = leaving()
    const booted = build({
      routers: [
        new Router('/x')
          .config({ telemetry: false })
          .get('/')
          .onResponse(resolve)
          .handler(() => String(trace.getActiveSpan() === undefined)),
      ],
    })
    await booted.bootstrap()

    const res = await booted.request('/x')
    await left.promise

    expect(await res.text()).toBe('true')
    expect(res.headers.has('traceresponse')).toBe(false)
    expect(h.ended.length).toBe(0)
    expect(await h.points('http.server.request.duration')).toEqual([])
  })

  it('records a health probe as any other route when nothing turns it off', async () => {
    const booted = build({ routers: [], customize: a => a.use(healthProbes()) as TestApp })
    await booted.bootstrap()

    const res = await booted.request('/livez')

    expect(res.status).toBe(200)
    expect((await h.spans(1)).map(span => span.name)).toEqual(['GET /livez'])
    expect((await h.points('http.server.request.duration')).length).toBe(1)
  })

  it('records nothing for the health probes when their route options turn telemetry off', async () => {
    const { left, resolve } = leaving()
    const booted = build({
      routers: [],
      customize: a => a.onRequestEnd(resolve).use(healthProbes(p => p.routeOptions({ telemetry: false }))) as TestApp,
    })
    await booted.bootstrap()

    const res = await booted.request('/livez')
    await left.promise

    expect(res.status).toBe(200)
    expect(h.ended.length).toBe(0)
    expect(await h.points('http.server.request.duration')).toEqual([])
  })

  it('lets a route turn tracing off and keep its measurement', async () => {
    const { left, resolve } = leaving()
    const booted = build({
      routers: [
        new Router('/x')
          .config({ telemetry: { tracing: false } })
          .get('/')
          .onResponse(resolve)
          .handler(() => 'ok'),
      ],
    })
    await booted.bootstrap()

    await booted.request('/x')
    await left.promise

    expect(h.ended.length).toBe(0)
    expect((await h.points('http.server.request.duration')).length).toBe(1)
  })

  it('lets a route turn metrics off and keep its span', async () => {
    const booted = build({
      routers: [
        new Router('/x')
          .config({ telemetry: { metrics: false } })
          .get('/')
          .handler(() => 'ok'),
      ],
    })
    await booted.bootstrap()

    await booted.request('/x')

    expect((await h.spans(1)).length).toBe(1)
    expect(await h.points('http.server.request.duration')).toEqual([])
  })

  it('traces only the routes that ask when tracing is off application-wide', async () => {
    const { left, resolve } = leaving()
    const booted = build({
      plugin: o => {
        o.tracing(false)
      },
      routers: [
        new Router('/a')
          .get('/')
          .onResponse(resolve)
          .handler(() => 'a'),
        new Router('/b')
          .config({ telemetry: { tracing: true } })
          .get('/')
          .handler(() => 'b'),
      ],
    })
    await booted.bootstrap()

    await booted.request('/a')
    await left.promise
    await booted.request('/b')
    await h.spans(1)

    expect(h.ended.map(span => span.name)).toEqual(['GET /b'])
  })

  describe('with its own settings recording nothing', () => {
    const off: HTTPPluginConfigurer<O11yHTTPBuilder> = o => o.tracing(false).metrics(false)

    it('records a route that turned telemetry on, and answers with its trace', async () => {
      const ended = Promise.withResolvers<void>()
      const booted = build({
        plugin: off,
        routers: [
          new Router('/on')
            .config({ telemetry: true })
            .get('/')
            .onRequestEnd(() => ended.resolve())
            .handler(() => 'on'),
        ],
      })
      await booted.bootstrap()

      const res = await booted.request('/on')
      await ended.promise

      expect(res.status).toBe(200)
      const [span] = await h.spans(1)
      expect(span?.name).toBe('GET /on')
      expect(span?.attributes['http.response.status_code']).toBe(200)
      const sc = span?.spanContext()
      expect(res.headers.get('traceresponse')).toBe(`00-${sc?.traceId}-${sc?.spanId}-01`)
      const points = await h.points('http.server.request.duration')
      expect(points).toHaveLength(1)
      expect(points[0]?.attributes).toMatchObject({ 'http.route': '/on', 'http.response.status_code': 200 })
    })

    it('measures a route that turned only metrics on, with no span and no traceresponse', async () => {
      const ended = Promise.withResolvers<void>()
      const booted = build({
        plugin: off,
        routers: [
          new Router('/on')
            .config({ telemetry: { metrics: true } })
            .get('/')
            .onRequestEnd(() => ended.resolve())
            .handler(() => 'on'),
        ],
      })
      await booted.bootstrap()

      const res = await booted.request('/on')
      await ended.promise

      expect(res.headers.has('traceresponse')).toBe(false)
      expect(h.ended).toEqual([])
      const points = await h.points('http.server.request.duration')
      expect(points).toHaveLength(1)
      expect(points[0]?.attributes).toMatchObject({ 'http.route': '/on', 'http.response.status_code': 200 })
    })

    it('records nothing for a request no route matched', async () => {
      const ended = Promise.withResolvers<void>()
      const booted = build({
        plugin: off,
        customize: a => a.onRequestEnd(() => ended.resolve()) as TestApp,
        routers: [new Router('/on').config({ telemetry: true }).get('/', () => 'on')],
      })
      await booted.bootstrap()

      const res = await booted.request('/nowhere')
      await ended.promise

      expect(res.status).toBe(404)
      expect(h.ended).toEqual([])
      expect(await h.points('http.server.request.duration')).toEqual([])
    })

    // The first registration owns the route; the second, recording its own, still runs its server-wide hooks over it.
    it('records a route it owns once beside a later registration that records everything', async () => {
      const ended = Promise.withResolvers<void>()
      const booted = build({
        customize: a => a.use(o11y(off)) as TestApp,
        routers: [
          new Router('/on')
            .config({ telemetry: true })
            .get('/')
            .onRequestEnd(() => ended.resolve())
            .handler(() => 'on'),
        ],
      })
      await booted.bootstrap()

      await booted.request('/on')
      await ended.promise

      expect(h.ended.map(span => span.name)).toEqual(['GET /on'])
      const points = await h.points('http.server.request.duration')
      expect(points).toHaveLength(1)
      expect(points[0]?.value).toMatchObject({ count: 1 })
    })
  })

  describe('@RouteTelemetry', () => {
    // Binds `controller` alone, whatever else this file decorated.
    function serving(controller: Ctor): CaffeineIoC {
      const container = new CaffeineIoC({ decorators: false })
      container.bind(controller, t => t.toSelf().labels(Keys.CONTROLLER))
      return container
    }

    it("covers every method of a controller, a method's own settings replacing the controller's", async () => {
      const { left, resolve } = leaving()

      @RouteTelemetry({ tracing: false })
      @Controller('/rt-class')
      class Covered {
        @OnResponse(resolve)
        @Get('/inherited')
        inherited(): string {
          return 'inherited'
        }

        @RouteTelemetry({ metrics: false })
        @Get('/own')
        own(): string {
          return 'own'
        }
      }
      const booted = build({ container: serving(Covered), routers: [] })
      await booted.bootstrap()

      await booted.request('/rt-class/inherited')
      await left.promise
      await booted.request('/rt-class/own')
      await h.spans(1)

      const points = await h.points('http.server.request.duration')
      expect(h.ended.map(span => span.name)).toEqual(['GET /rt-class/own'])
      expect(points.map(point => point.attributes['http.route'])).toEqual(['/rt-class/inherited'])
    })

    it('records nothing for a method it turned off, and its sibling as the plugin does', async () => {
      const { left, resolve } = leaving()

      @Controller('/rt-method')
      class Mixed {
        @RouteTelemetry(false)
        @OnResponse(resolve)
        @Get('/off')
        off(): string {
          return 'off'
        }

        @Get('/on')
        on(): string {
          return 'on'
        }
      }
      const booted = build({ container: serving(Mixed), routers: [] })
      await booted.bootstrap()

      const off = await booted.request('/rt-method/off')
      await left.promise
      await booted.request('/rt-method/on')
      await h.spans(1)

      const points = await h.points('http.server.request.duration')
      expect(off.headers.has('traceresponse')).toBe(false)
      expect(h.ended.map(span => span.name)).toEqual(['GET /rt-method/on'])
      expect(points.map(point => point.attributes['http.route'])).toEqual(['/rt-method/on'])
    })
  })

  it('sends the trace id back in traceresponse', async () => {
    const booted = build({ routers: [pets()] })
    await booted.bootstrap()

    const res = await booted.request('/pets/7')

    const [span] = await h.spans(1)
    const sc = span?.spanContext()
    expect(res.headers.get('traceresponse')).toBe(`00-${sc?.traceId}-${sc?.spanId}-01`)
  })

  // With no tracer provider the span is the caller's own, wrapped: its ids are not the server's to send back.
  it('sends no traceresponse when no tracer provider made a span of its own', async () => {
    const booted = build({ feature: () => h.register(), routers: [pets()] })
    await booted.bootstrap()

    const res = await booted.request('/pets/7', { headers: { traceparent: TRACEPARENT } })

    expect(res.status).toBe(200)
    expect(res.headers.has('traceresponse')).toBe(false)
  })

  it('records one span and one measurement when a server and a router both use it', async () => {
    const { left, resolve } = leaving()
    const router = new Router('/x')
      .use(o11y())
      .get('/')
      .onResponse(resolve)
      .handler(() => 'ok')
    const booted = build({ routers: [router] })
    await booted.bootstrap()

    await booted.request('/x')
    await left.promise

    const points = await h.points('http.server.request.duration')
    expect(h.ended.length).toBe(1)
    expect(points.length).toBe(1)
    expect(points[0]?.value).toMatchObject({ count: 1 })
  })

  it('records a route it owns beside a later registration that records nothing', async () => {
    const { left, resolve } = leaving()
    // `build` uses its own `o11y()` after `customize`, so the all-off one registers last.
    const booted = build({
      customize: a => a.use(o11y()) as TestApp,
      plugin: o => {
        o.tracing(false).metrics(false)
      },
      routers: [
        new Router('/x')
          .get('/')
          .onResponse(resolve)
          .handler(() => 'ok'),
      ],
    })
    await booted.bootstrap()

    await booted.request('/x')
    await left.promise

    expect(h.ended.map(span => span.name)).toEqual(['GET /x'])
    expect(await h.points('http.server.request.duration')).toHaveLength(1)
  })

  // As over a matched route, the first registration decides, even when it records nothing.
  it('records nothing for an unmatched request when the first server registration turned both signals off', async () => {
    // `build` uses its own `o11y()` after `customize`, so the all-off one registers first.
    const booted = build({
      customize: a => a.use(o11y(o => o.tracing(false).metrics(false))) as TestApp,
      routers: [pets()],
    })
    await booted.bootstrap()

    const res = await booted.request('/nope')

    expect(res.status).toBe(404)
    expect(res.headers.has('traceresponse')).toBe(false)
    expect((await h.points('http.server.request.duration')).length).toBe(0)
  })

  it('records an unmatched request once, with one trace id, under two server registrations', async () => {
    const booted = build({
      customize: a => a.correlationID(traceCorrelationID).use(o11y()) as TestApp,
      routers: [pets()],
    })
    await booted.bootstrap()

    const res = await booted.request('/nope')
    const body = (await res.json()) as { correlation_id?: string }
    const spans = await h.spans(1)

    expect(spans.filter(span => span.kind === SpanKind.SERVER).length).toBe(1)
    const points = await h.points('http.server.request.duration')
    expect(points.map(point => (point.value as { count: number }).count)).toEqual([1])
    expect(body.correlation_id).toBe(res.headers.get('traceresponse')?.split('-')[1])
  })

  // A client and a support engineer must look up the same trace for one failure.
  it("puts the trace id in a problem's correlation_id", async () => {
    const booted = build({
      customize: a =>
        a.correlationID(traceCorrelationID).server(() => ({ requestIDHeader: 'x-request-id' })) as TestApp,
      routers: [
        new Router('/x').get('/', () => {
          throw new Error('boom')
        }),
        new Router('/off').config({ telemetry: false }).get('/', () => {
          throw new Error('boom')
        }),
      ],
    })
    await booted.bootstrap()

    const traced = (await (await booted.request('/x')).json()) as { correlation_id?: string }
    const [span] = await h.spans(1)
    const untraced = (await (await booted.request('/off', { headers: { 'x-request-id': 'r-1' } })).json()) as {
      correlation_id?: string
    }

    expect(traced.correlation_id).toBe(span?.spanContext().traceId)
    expect(untraced.correlation_id).toBe('r-1')
  })

  it("gives the trace id to a hook that reads the ID before the request's frame opens", async () => {
    let seen: string | undefined
    const booted = build({
      // `build` uses its own `o11y()` after `customize`: the hook follows this one, so the trace exists as it reads.
      customize: a =>
        a
          .correlationID(traceCorrelationID)
          .use(o11y())
          .onContext(ctx => {
            seen = ctx.req.id
          }) as TestApp,
      routers: [
        new Router('/x').get('/', () => {
          throw new Error('boom')
        }),
      ],
    })
    await booted.bootstrap()

    const problem = (await (await booted.request('/x')).json()) as { correlation_id?: string }
    const [span] = await h.spans(1)

    expect(seen).toBe(span!.spanContext().traceId)
    expect(problem.correlation_id).toBe(span!.spanContext().traceId)
  })

  it('keeps the random UUID a hook ahead of o11y() read before the trace existed', async () => {
    let seen: string | undefined
    const booted = build({
      customize: a =>
        a.correlationID(traceCorrelationID).onContext(ctx => {
          seen = ctx.req.id
        }) as TestApp,
      routers: [
        new Router('/x').get('/', () => {
          throw new Error('boom')
        }),
      ],
    })
    await booted.bootstrap()

    const res = await booted.request('/x')
    const problem = (await res.json()) as { correlation_id?: string }

    expect(res.headers.has('traceresponse')).toBe(true)
    expect(seen).toMatch(UUID)
    expect(problem.correlation_id).toBe(seen)
  })

  it('gives a request with no trace a random UUID', async () => {
    const booted = build({
      customize: a => a.correlationID(traceCorrelationID) as TestApp,
      routers: [
        new Router('/off').config({ telemetry: false }).get('/', () => {
          throw new Error('boom')
        }),
      ],
    })
    await booted.bootstrap()

    const res = await booted.request('/off')
    const problem = (await res.json()) as { correlation_id?: string }

    expect(problem.correlation_id).toMatch(UUID)
    expect(res.headers.has('traceresponse')).toBe(false)
  })

  // `o11y()` keeps a context with no span for such a request; the span the application starts is in the active one.
  it('gives the trace id of a span the handler started on a route that records nothing', async () => {
    let seen: string | undefined
    let started: string | undefined
    const booted = build({
      customize: a => a.correlationID(traceCorrelationID) as TestApp,
      routers: [
        new Router('/off').config({ telemetry: false }).get('/', ctx =>
          h.tracerProvider.getTracer('app').startActiveSpan('work', span => {
            started = span.spanContext().traceId
            seen = ctx.req.id
            span.end()
            return 'ok'
          }),
        ),
      ],
    })
    await booted.bootstrap()

    await booted.request('/off')

    expect(started).toMatch(/^[0-9a-f]{32}$/)
    expect(seen).toBe(started)
  })

  it('prefers the requestIDHeader value a traced request carries', async () => {
    const booted = build({
      customize: a =>
        a.correlationID(traceCorrelationID).server(() => ({ requestIDHeader: 'x-request-id' })) as TestApp,
      routers: [
        new Router('/x').get('/', () => {
          throw new Error('boom')
        }),
      ],
    })
    await booted.bootstrap()

    const res = await booted.request('/x', { headers: { 'x-request-id': 'r-2', traceparent: TRACEPARENT } })

    expect(res.headers.get('traceresponse')?.split('-')[1]).toBe(TRACEPARENT.split('-')[1])
    expect(((await res.json()) as { correlation_id?: string }).correlation_id).toBe('r-2')
  })

  // A service that preloads its SDK, such as with `node --import`, has its own context manager before the application boots.
  it('records through an SDK registered before the application, with nothing set on O11y', async () => {
    h.register()
    trace.setGlobalTracerProvider(h.tracerProvider)
    metrics.setGlobalMeterProvider(h.meterProvider)
    const booted = build({
      feature: () => undefined,
      routers: [
        new Router('/x').get('/', async () => {
          await Promise.resolve()
          trace.getTracer('t').startSpan('inner').end()
          return 'ok'
        }),
      ],
    })
    await booted.bootstrap()

    await booted.request('/x')

    const spans = await h.spans(2)
    const inner = spans.find(span => span.name === 'inner')
    expect(requestOf(inner?.parentSpanContext?.spanId)).toBe(serverSpan(spans)?.spanContext().spanId)
    expect(await h.points('http.server.request.duration')).toHaveLength(1)
  })

  // Without a manager, a handler's spans would start traces of their own, disconnected from the request's.
  it('refuses a tracer provider given without a context manager registered', async () => {
    const booted = build({
      feature: o => {
        o.tracerProvider(h.tracerProvider).meterProvider(h.meterProvider)
      },
      routers: [pets()],
    })

    await expect(booted.bootstrap()).rejects.toBeInstanceOf(ErrConfiguration)
  })

  // It still traces the requests no route matches.
  it('refuses a tracer provider given without a context manager registered, in an application with no routes', async () => {
    const booted = build({
      feature: o => {
        o.tracerProvider(h.tracerProvider).meterProvider(h.meterProvider)
      },
      routers: [],
    })

    await expect(booted.bootstrap()).rejects.toBeInstanceOf(ErrConfiguration)
  })

  // The plugin's own setting is off, so only the route's can ask for the manager.
  it('refuses a route that turns tracing on when no context manager is registered', async () => {
    const booted = build({
      feature: o => {
        o.tracerProvider(h.tracerProvider).meterProvider(h.meterProvider)
      },
      plugin: o => {
        o.tracing(false)
      },
      routers: [new Router('/x').config({ telemetry: { tracing: true } }).get('/', () => 'ok')],
    })

    await expect(booted.bootstrap()).rejects.toBeInstanceOf(ErrConfiguration)
  })

  // A backend groups and filters signals by scope: the spans and the measurements of one package share it.
  it("records under the package's own instrumentation scope", async () => {
    const scopes: string[] = []
    const booted = build({
      feature: o => {
        h.register()
        o.tracerProvider({
          getTracer: name => {
            scopes.push(`tracer ${name}`)
            return h.tracerProvider.getTracer(name)
          },
        }).meterProvider({
          getMeter: name => {
            scopes.push(`meter ${name}`)
            return h.meterProvider.getMeter(name)
          },
        })
      },
      routers: [pets()],
    })

    await booted.bootstrap()

    expect(new Set(scopes)).toEqual(new Set(['tracer @caffeinejs/o11y', 'meter @caffeinejs/o11y']))
  })

  it('starts with no provider and no context manager, recording nothing', async () => {
    const booted = build({ feature: () => undefined, routers: [pets()] })

    await expect(booted.bootstrap()).resolves.toBe(undefined)
    expect((await booted.request('/pets/7')).status).toBe(200)
  })

  it('refuses to register without the O11y feature', async () => {
    const booted = build({ feature: false, routers: [pets()] })

    await expect(booted.bootstrap()).rejects.toMatchObject({ code: 'ERR_FEATURE_NOT_INSTALLED' })
  })

  it('refuses a telemetry setting that is not one, naming the route', async () => {
    const invalid = build({
      routers: [new Router('/pets').config({ telemetry: 'yes' as never }).get('/:id', () => 'ok')],
    })

    const failure = invalid.bootstrap()

    await expect(failure).rejects.toBeInstanceOf(ErrConfiguration)
    await expect(failure).rejects.toThrow(/^Cannot serve "GET \/pets\/:id": its telemetry setting/)
  })

  it('refuses a telemetry setting that is an object but not a plain one', async () => {
    const invalid = build({
      routers: [new Router('/pets').config({ telemetry: new Date() as never }).get('/:id', () => 'ok')],
    })

    const failure = invalid.bootstrap()

    await expect(failure).rejects.toBeInstanceOf(ErrConfiguration)
    await expect(failure).rejects.toThrow(/^Cannot serve "GET \/pets\/:id": its telemetry setting/)
  })

  it('refuses a telemetry member it does not know, naming the route and the member', async () => {
    const unknown = build({
      routers: [new Router('/pets').config({ telemetry: { spans: true } as never }).get('/:id', () => 'ok')],
    })
    await expect(unknown.bootstrap()).rejects.toThrow(
      /^Cannot serve "GET \/pets\/:id": "spans" is not a telemetry setting/,
    )
  })

  it('answers the request and still measures it when the tracer throws', async () => {
    const logger: DiagLogger = { error: vi.fn(), warn: vi.fn(), info: vi.fn(), debug: vi.fn(), verbose: vi.fn() }
    diag.setLogger(logger, DiagLogLevel.ERROR)
    const throwing: TracerProvider = {
      getTracer: () =>
        ({
          startSpan: () => {
            throw new Error('tracer down')
          },
        }) as unknown as Tracer,
    }
    const { left, resolve } = leaving()

    try {
      const booted = build({
        feature: o => {
          h.register()
          o.tracerProvider(throwing).meterProvider(h.meterProvider)
        },
        routers: [
          new Router('/x')
            .get('/')
            .onResponse(resolve)
            .handler(() => 'body'),
        ],
      })
      await booted.bootstrap()

      const res = await booted.request('/x')
      await left.promise

      expect(res.status).toBe(200)
      expect(await res.text()).toBe('body')
      expect(logger.error).toHaveBeenCalledTimes(1)
      expect((await h.points('http.server.request.duration')).length).toBe(1)
    } finally {
      diag.disable()
    }
  })

  // Capturing what was active on arrival is instrumentation too: its failure costs the capture, never the request.
  it('answers the request and still measures it when reading the arrival context throws', async () => {
    const logger: DiagLogger = { error: vi.fn(), warn: vi.fn(), info: vi.fn(), debug: vi.fn(), verbose: vi.fn() }
    diag.setLogger(logger, DiagLogLevel.ERROR)
    const throwing: ContextManager = {
      active: () => {
        throw new Error('context down')
      },
      with: (_ctx, fn, thisArg, ...args) => fn.apply(thisArg, args),
      bind: (_ctx, target) => target,
      enable() {
        return this
      },
      disable() {
        return this
      },
    }
    const { left, resolve } = leaving()

    try {
      const booted = build({
        feature: o => {
          context.setGlobalContextManager(throwing)
          o.tracerProvider(h.tracerProvider).meterProvider(h.meterProvider)
        },
        plugin: o => {
          o.tracing(false)
        },
        routers: [
          new Router('/x')
            .get('/')
            .onResponse(resolve)
            .handler(() => 'body'),
        ],
      })
      await booted.bootstrap()

      const res = await booted.request('/x')
      await left.promise

      expect(res.status).toBe(200)
      expect(await res.text()).toBe('body')
      expect(logger.error).toHaveBeenCalledTimes(1)
      expect((await h.points('http.server.request.duration')).length).toBe(1)
    } finally {
      diag.disable()
    }
  })

  it('runs the handler under its span when reading the active context failed before', async () => {
    const manager = new AsyncLocalStorageContextManager().enable()
    context.setGlobalContextManager(manager)
    const active = manager.active.bind(manager)
    const enter = manager.with.bind(manager) as ContextManager['with']
    let down = false
    let seen: string | undefined
    const booted = build({
      feature: o => {
        o.tracerProvider(h.tracerProvider).meterProvider(h.meterProvider)
      },
      routers: [
        new Router('/x').get('/', () => {
          seen = trace.getActiveSpan()?.spanContext().spanId
          return 'ok'
        }),
      ],
    })
    await booted.bootstrap()
    manager.active = () => {
      if (down) {
        throw new Error('context down')
      }
      return active()
    }
    manager.with = (ctx, fn, thisArg, ...args) => {
      down = false
      return enter(ctx, fn, thisArg, ...args)
    }
    down = true

    const res = await booted.request('/x')
    const [server] = await h.spans(1)

    expect(res.status).toBe(200)
    expect(requestOf(seen)).toBe(server?.spanContext().spanId)
  })

  it('serves the request once when the context manager fails before it runs it, and reports the failure', async () => {
    const logger: DiagLogger = { error: vi.fn(), warn: vi.fn(), info: vi.fn(), debug: vi.fn(), verbose: vi.fn() }
    const failure = new Error('context down')
    const manager = new AsyncLocalStorageContextManager().enable()
    context.setGlobalContextManager(manager)
    const { left, resolve } = leaving()
    const handler = vi.fn(() => 'body')
    const booted = build({
      feature: o => {
        o.tracerProvider(h.tracerProvider).meterProvider(h.meterProvider)
      },
      routers: [new Router('/x').get('/').onResponse(resolve).handler(handler)],
    })
    await booted.bootstrap()
    manager.with = () => {
      throw failure
    }
    diag.setLogger(logger, DiagLogLevel.ERROR)
    onTestFinished(() => diag.disable())

    const res = await booted.request('/x')
    expect(await res.text()).toBe('body')
    await left.promise

    expect(res.status).toBe(200)
    expect(handler).toHaveBeenCalledTimes(1)
    expect(await h.points('http.server.request.duration')).toHaveLength(1)
    expect(vi.mocked(logger.error).mock.calls.flat()).toContain(failure)
  })

  // The server comes back to the request for each of these from a continuation that is not the handler's.
  it('keeps its span active in a streamed body, a trailer and the teardown of the request scope', async () => {
    class Session {}
    const torndown = Promise.withResolvers<void>()
    const active: Record<string, string | undefined> = {}
    const note = (where: string): void => {
      active[where] = trace.getActiveSpan()?.spanContext().spanId
    }
    const container = new CaffeineIoC({ decorators: false })
    container.bind(Session, t =>
      t
        .toSelf()
        .lifetime(Scopes.REQUEST)
        .preDestroy(() => {
          note('teardown')
          torndown.resolve()
        }),
    )
    const booted = build({
      container,
      routers: [
        new Router('/x')
          .get('/')
          .inject(i => ({ session: i.provide(Session) }))
          .handler(async function* (ctx, deps) {
            deps.session.get()
            ctx.trailer('x-t', () => {
              note('trailer')
              return 'v'
            })
            note('first chunk')
            yield 'a'
            await new Promise(resolve => setImmediate(resolve))
            note('second chunk')
            yield 'b'
          }),
      ],
    })
    const { address } = await booted.run({ host: '127.0.0.1', port: 0 })

    expect(await (await fetch(`http://127.0.0.1:${address.port}/x`)).text()).toBe('ab')
    await torndown.promise

    const [span] = await h.spans(1)
    const id = span?.spanContext().spanId
    expect(active).toEqual({ 'first chunk': id, 'second chunk': id, trailer: id, teardown: id })
  })

  // A bulkhead does this: it starts a queued call, in its caller's frame, from the call that frees its slot.
  it('runs work of one request resumed by another in its own trace', async () => {
    const waiting = Promise.withResolvers<void>()
    const held = Promise.withResolvers<void>()
    let storage!: ContextStorage
    let queued!: ExecutionContext
    const booted = build({
      routers: [
        new Router('/waits').get('/', async () => {
          queued = storage.getStore()!
          waiting.resolve()
          await held.promise
          return 'ok'
        }),
        new Router('/resumes').get('/', () => {
          storage.run(queued, () => trace.getTracer('t').startSpan('queued').end())
          return 'ok'
        }),
      ],
    })
    trace.setGlobalTracerProvider(h.tracerProvider)
    await booted.bootstrap()
    storage = booted.container.get(ContextStorage)

    const first = booted.request('/waits')
    await waiting.promise
    await booted.request('/resumes')
    held.resolve()
    await first

    const spans = await h.spans(3)
    const server = spans.find(span => span.attributes['http.route'] === '/waits')
    const work = spans.find(span => span.name === 'queued')
    expect(work?.parentSpanContext?.spanId).toBe(server?.spanContext().spanId)
  })

  // What a request carries, such as its baggage, must not reach the calls of another one, recorded or not.
  it.each([
    ['records nothing', 'a traced one', false, true],
    ['records nothing', 'another that records nothing', false, false],
    ['only measures', 'a traced one', { tracing: false }, true],
    ['only measures', 'one that records nothing', { tracing: false }, false],
  ])(
    'runs work of a route that %s in the context its request arrived in, resumed by %s',
    async (_, __, telemetry, resumer) => {
      const kTenant = createContextKey('tenant')
      const waiting = Promise.withResolvers<void>()
      const held = Promise.withResolvers<void>()
      let storage!: ContextStorage
      let queued!: ExecutionContext
      let seen: { tenant: unknown; span: unknown } | undefined
      const booted = build({
        routers: [
          new Router('/waits').config({ telemetry }).get('/', async () => {
            queued = storage.getStore()!
            waiting.resolve()
            await held.promise
            return 'ok'
          }),
          new Router('/resumes').config({ telemetry: resumer }).get('/', () => {
            storage.run(queued, () => {
              seen = { tenant: context.active().getValue(kTenant), span: trace.getActiveSpan() }
            })
            return 'ok'
          }),
        ],
      })
      await booted.bootstrap()
      storage = booted.container.get(ContextStorage)

      const first = context.with(ROOT_CONTEXT.setValue(kTenant, 'first'), () => booted.request('/waits'))
      await waiting.promise
      await booted.request('/resumes')
      held.resolve()
      await first

      expect(seen).toEqual({ tenant: 'first', span: undefined })
    },
  )

  // The server empties the request from its frames once it is over; work still queued then keeps them.
  it('runs work of a request that is over in its own trace, whoever resumes it', async () => {
    let storage!: ContextStorage
    let queued!: ExecutionContext
    const booted = build({
      routers: [
        new Router('/queues').get('/', () => {
          queued = storage.getStore()!
          return 'ok'
        }),
        new Router('/resumes').get('/', () => {
          storage.run(queued, () => trace.getTracer('t').startSpan('queued').end())
          return 'ok'
        }),
      ],
    })
    trace.setGlobalTracerProvider(h.tracerProvider)
    await booted.bootstrap()
    storage = booted.container.get(ContextStorage)

    await booted.request('/queues')
    const [server] = await h.spans(1)
    await new Promise(resolve => setImmediate(resolve))
    await booted.request('/resumes')

    const spans = await h.spans(3)
    const work = spans.find(span => span.name === 'queued')
    expect(work?.parentSpanContext?.spanId).toBe(server?.spanContext().spanId)
  })

  it('runs work resumed by another request once, and hands its error over, when it throws', async () => {
    const boom = new Error('boom')
    const waiting = Promise.withResolvers<void>()
    const held = Promise.withResolvers<void>()
    const work = vi.fn(() => {
      throw boom
    })
    let storage!: ContextStorage
    let queued!: ExecutionContext
    let caught: unknown
    const booted = build({
      routers: [
        new Router('/waits').get('/', async () => {
          queued = storage.getStore()!
          waiting.resolve()
          await held.promise
          return 'ok'
        }),
        new Router('/resumes').get('/', () => {
          try {
            storage.run(queued, work)
          } catch (err) {
            caught = err
          }
          return 'ok'
        }),
      ],
    })
    await booted.bootstrap()
    storage = booted.container.get(ContextStorage)

    const first = booted.request('/waits')
    await waiting.promise
    await booted.request('/resumes')
    held.resolve()
    await first

    expect(work).toHaveBeenCalledTimes(1)
    expect(caught).toBe(boom)
  })

  describe('with a storage the application bound', () => {
    function bound(): { storage: AsyncLocalStorage<ExecutionContext>; container: CaffeineIoC } {
      const storage = new AsyncLocalStorage<ExecutionContext>()
      return { storage, container: new CaffeineIoC({ decorators: false }).bindContextStorage(storage) }
    }

    it('hands the arguments of run() to its callback', async () => {
      const { storage, container } = bound()
      const booted = build({ container, routers: [pets()] })
      await booted.bootstrap()

      expect(storage.run(ExecutionContext.ROOT, (a: number, b: number) => a + b, 3, 4)).toBe(7)
    })

    it('lets exit() run its callback outside every frame', async () => {
      const { storage, container } = bound()
      const booted = build({ container, routers: [pets()] })
      await booted.bootstrap()

      const seen = storage.run(ExecutionContext.ROOT, () => storage.exit(() => [storage.getStore()]))

      expect(seen).toEqual([undefined])
    })

    // A storage may outlive the application: what `o11y()` put there would keep the application reachable.
    it.each([1, 2])('leaves its run() as it was once an application with %i o11y() has closed', async count => {
      const { storage, container } = bound()
      const before = storage.run
      const booted = build({
        container,
        customize: a => (count === 2 ? (a.use(o11y()) as TestApp) : a),
        routers: [pets()],
      })
      await booted.bootstrap()
      expect(storage.run).not.toBe(before)

      await booted.close()

      expect(storage.run).toBe(before)
    })

    it('gives back a run() of its own once the application has closed', async () => {
      const frames = new AsyncLocalStorage<ExecutionContext>()
      const storage: ContextStorage = {
        run: (frame, fn) => frames.run(frame, fn),
        getStore: () => frames.getStore(),
      }
      const before = storage.run
      const booted = build({
        container: new CaffeineIoC({ decorators: false }).bindContextStorage(storage),
        routers: [pets()],
      })
      await booted.bootstrap()

      await booted.close()

      expect(storage.run).toBe(before)
    })

    it.each([
      ['first', 0],
      ['last', 1],
    ])('keeps tracing another application that shares it once the one started %s has closed', async (_, closing) => {
      const { storage } = bound()
      const before = storage.run
      let seen: string | undefined
      const start = async (): Promise<TestApp> => {
        const booted = build({
          container: new CaffeineIoC({ decorators: false }).bindContextStorage(storage),
          routers: [
            new Router('/x').get('/', () => {
              seen = trace.getActiveSpan()?.spanContext().spanId
              return 'ok'
            }),
          ],
        })
        onTestFinished(() => booted.close())
        await booted.bootstrap()
        return booted
      }
      const apps = [await start(), await start()]

      await apps[closing]?.close()
      await apps[1 - closing]?.request('/x')
      const [server] = await h.spans(1)
      await apps[1 - closing]?.close()

      expect(requestOf(seen)).toBe(server?.spanContext().spanId)
      expect(storage.run).toBe(before)
    })
  })

  it('keeps a nested span active when a frame of the same request is entered inside it', async () => {
    let storage!: ContextStorage
    let seen: string | undefined
    let nested: string | undefined
    const booted = build({
      routers: [
        new Router('/x').get('/', () => {
          trace.getTracer('t').startActiveSpan('nested', span => {
            nested = span.spanContext().spanId
            storage.run(storage.getStore()!.with(contextKey<string>('slot'), 'v'), () => {
              seen = trace.getActiveSpan()?.spanContext().spanId
            })
            span.end()
          })
          return 'ok'
        }),
      ],
    })
    trace.setGlobalTracerProvider(h.tracerProvider)
    await booted.bootstrap()
    storage = booted.container.get(ContextStorage)

    await booted.request('/x')

    expect(nested).toMatch(/^[0-9a-f]{16}$/)
    expect(seen).toBe(nested)
  })

  it('records the status an onSend hook set, once the answer has left', async () => {
    const booted = build({
      routers: [
        new Router('/x')
          .get('/')
          .onSend(ctx => {
            ctx.status(202)
          })
          .handler(() => 'ok'),
      ],
    })
    await booted.bootstrap()

    await booted.request('/x')

    const [span] = await h.spans(1)
    expect(span?.attributes['http.response.status_code']).toBe(202)
  })

  describe('beside the SDK HTTP instrumentation', () => {
    const O11Y_SCOPE = '@caffeinejs/o11y'
    const DURATION = 'http.server.request.duration'
    // One instance for the file: `require-in-the-middle` hands `node:http` to the first instance only.
    let inst: HttpInstrumentation

    beforeAll(() => {
      inst = new HttpInstrumentation({ enabled: false })
      inst.enable()
      createRequire(import.meta.url)('node:http')
      inst.disable()
    })

    function instrument(config: HttpInstrumentationConfig = {}): void {
      inst.setConfig({ ...config, enabled: false })
      inst.setTracerProvider(h.tracerProvider)
      inst.setMeterProvider(h.meterProvider)
      inst.enable()
      onTestFinished(() => inst.disable())
    }

    // Resolves once the SDK has recorded the request: a listener added after the SDK's runs after it.
    function sdkDone(): { customize: (a: TestApp) => TestApp; done: Promise<void> } {
      const { promise, resolve } = Promise.withResolvers<void>()
      let armed = false
      const arm = (platform: ContextPlatform): void => {
        if (!armed && platform.name === 'node') {
          armed = true
          platform.outgoing.on('close', () => resolve())
        }
      }
      return {
        customize: a => a.onRequest(ctx => arm(ctx.platform)).onError(ctx => arm(ctx.platform)) as TestApp,
        done: promise,
      }
    }

    async function send(booted: TestApp, path: string, headers?: Record<string, string>): Promise<Response> {
      const { address } = await booted.run({ host: '127.0.0.1', port: 0 })
      const res = await fetch(`http://127.0.0.1:${address.port}${path}`, { headers })
      await res.text()
      return res
    }

    const ours = (spans: readonly ReadableSpan[]): ReadableSpan | undefined =>
      spans.find(span => span.instrumentationScope.name === O11Y_SCOPE)
    const theirs = (spans: readonly ReadableSpan[]): ReadableSpan | undefined =>
      spans.find(span => span.instrumentationScope.name !== O11Y_SCOPE && span.kind === SpanKind.SERVER)

    it('makes its span an INTERNAL child of the SDK server span, in one trace, named in traceresponse', async () => {
      instrument()
      const sdk = sdkDone()
      const booted = build({ routers: [pets()], customize: sdk.customize })

      const res = await send(booted, '/pets/7')

      const spans = await h.spans(2)
      expect(spans.filter(span => span.kind === SpanKind.SERVER)).toHaveLength(1)
      const server = theirs(spans)
      const own = ours(spans)
      expect(own?.kind).toBe(SpanKind.INTERNAL)
      expect(own?.parentSpanContext?.spanId).toBe(server?.spanContext().spanId)
      expect(own?.spanContext().traceId).toBe(server?.spanContext().traceId)
      expect(res.headers.get('traceresponse')).toBe(`00-${own?.spanContext().traceId}-${own?.spanContext().spanId}-01`)
    })

    it('names and routes the SDK server span', async () => {
      instrument()
      const sdk = sdkDone()
      const booted = build({ routers: [pets()], customize: sdk.customize })

      await send(booted, '/pets/7')
      await sdk.done

      const server = theirs(await h.spans(2))
      expect(server?.name).toBe('GET /pets/:id')
      expect(server?.attributes['http.route']).toBe('/pets/:id')
    })

    it("leaves the request's duration to the SDK, routed", async () => {
      instrument()
      const sdk = sdkDone()
      const booted = build({ routers: [pets()], customize: sdk.customize })

      await send(booted, '/pets/7')
      await sdk.done
      await h.spans(2)

      const points = await h.points(DURATION)
      expect(points).toHaveLength(1)
      expect(points[0]?.attributes['http.route']).toBe('/pets/:id')
      expect(points[0]?.attributes['network.protocol.version']).toBe('1.1')
    })

    it('leaves the SDK server span unrouted for a request no route matched, and still cooperates', async () => {
      instrument()
      const sdk = sdkDone()
      const booted = build({ routers: [pets()], customize: sdk.customize })

      const res = await send(booted, '/missing')
      await sdk.done

      expect(res.status).toBe(404)
      const spans = await h.spans(2)
      const server = theirs(spans)
      expect(server?.name).toBe('GET')
      expect(server?.attributes['http.route']).toBe(undefined)
      expect(ours(spans)?.kind).toBe(SpanKind.INTERNAL)
      const points = await h.points(DURATION)
      expect(points).toHaveLength(1)
      expect(points[0]?.attributes['network.protocol.version']).toBe('1.1')
    })

    it('runs the handler under its span', async () => {
      instrument()
      let tracer!: Tracer
      const booted = build({
        routers: [
          new Router('/x').get('/', () => {
            tracer.startActiveSpan('inner', s => s.end())
            return 'ok'
          }),
        ],
      })
      await booted.bootstrap()
      tracer = booted.container.get(Telemetry).tracer('t')

      await send(booted, '/x')

      const spans = await h.spans(3)
      const inner = spans.find(span => span.name === 'inner')
      expect(requestOf(inner?.parentSpanContext?.spanId)).toBe(ours(spans)?.spanContext().spanId)
    })

    it('traces nothing for a request the SDK ignores, and measures it', async () => {
      instrument({ ignoreIncomingRequestHook: () => true })
      const sdk = sdkDone()
      const ended = Promise.withResolvers<void>()
      const booted = build({
        routers: [
          new Router('/s')
            .get('/')
            .onRequestEnd(() => ended.resolve())
            .handler(() => 'ok'),
        ],
        customize: sdk.customize,
      })

      await send(booted, '/s')
      await Promise.all([sdk.done, ended.promise])

      expect([...h.ended, ...h.aside]).toHaveLength(0)
      const points = await h.points(DURATION)
      expect(points).toHaveLength(1)
      expect(points[0]?.attributes['network.protocol.version']).toBe(undefined)
    })

    it('leaves the duration to the SDK beside another context manager, with tracing off', async () => {
      context.setGlobalContextManager(new AsyncLocalStorageContextManager().enable())
      instrument()
      const sdk = sdkDone()
      const booted = build({
        feature: o => {
          o.tracerProvider(h.tracerProvider).meterProvider(h.meterProvider)
        },
        plugin: o => {
          o.tracing(false)
        },
        routers: [pets()],
        customize: sdk.customize,
      })

      await send(booted, '/pets/7')
      await sdk.done
      await h.spans(1)

      const points = await h.points(DURATION)
      expect(points).toHaveLength(1)
      expect(points[0]?.attributes['http.route']).toBe('/pets/:id')
      expect(points[0]?.attributes['network.protocol.version']).toBe('1.1')
    })

    it('keeps the SDK span active in the handler of a route that only measures', async () => {
      instrument()
      const sdk = sdkDone()
      let tracer!: Tracer
      const booted = build({
        routers: [
          new Router('/x').config({ telemetry: { tracing: false } }).get('/', () => {
            tracer.startActiveSpan('inner', s => s.end())
            return 'ok'
          }),
        ],
        customize: sdk.customize,
      })
      await booted.bootstrap()
      tracer = booted.container.get(Telemetry).tracer('t')

      await send(booted, '/x')
      await sdk.done

      const spans = await h.spans(2)
      const inner = spans.find(span => span.name === 'inner')
      expect(inner?.parentSpanContext?.spanId).toBe(theirs(spans)?.spanContext().spanId)
      const points = await h.points(DURATION)
      expect(points).toHaveLength(1)
      expect(points[0]?.attributes['network.protocol.version']).toBe('1.1')
    })

    it('keeps tracing suppressed in the handler of a route that only measures, for a request the SDK ignores', async () => {
      instrument({ ignoreIncomingRequestHook: () => true })
      const sdk = sdkDone()
      const ended = Promise.withResolvers<void>()
      let tracer!: Tracer
      const booted = build({
        routers: [
          new Router('/x')
            .config({ telemetry: { tracing: false } })
            .get('/')
            .onRequestEnd(() => ended.resolve())
            .handler(() => {
              tracer.startActiveSpan('inner', s => s.end())
              return 'ok'
            }),
        ],
        customize: sdk.customize,
      })
      await booted.bootstrap()
      tracer = booted.container.get(Telemetry).tracer('t')

      await send(booted, '/x')
      await Promise.all([sdk.done, ended.promise])

      expect(h.ended).toHaveLength(0)
      const points = await h.points(DURATION)
      expect(points).toHaveLength(1)
      expect(points[0]?.attributes['network.protocol.version']).toBe(undefined)
    })

    it('records the server span itself when the SDK requires a parent and the request brings none', async () => {
      instrument({ requireParentforIncomingSpans: true })
      const sdk = sdkDone()
      const booted = build({ routers: [pets()], customize: sdk.customize })

      await send(booted, '/pets/7')
      await sdk.done

      const [span] = await h.spans(1)
      expect(span?.instrumentationScope.name).toBe(O11Y_SCOPE)
      expect(span?.kind).toBe(SpanKind.SERVER)
      expect(span?.parentSpanContext).toBe(undefined)
      const points = await h.points(DURATION)
      expect(points).toHaveLength(1)
      expect(points[0]?.attributes['network.protocol.version']).toBe('1.1')
    })

    it('records the server span as the remote parent child when the SDK requires a parent and reuses it', async () => {
      instrument({ requireParentforIncomingSpans: true })
      const sdk = sdkDone()
      const booted = build({ routers: [pets()], customize: sdk.customize })

      await send(booted, '/pets/7', { traceparent: TRACEPARENT })
      await sdk.done

      const [span] = await h.spans(1)
      expect(span?.kind).toBe(SpanKind.SERVER)
      expect(span?.spanContext().traceId).toBe('0af7651916cd43dd8448eb211c80319c')
      expect(span?.parentSpanContext?.spanId).toBe('b7ad6b7169203331')
      const points = await h.points(DURATION)
      expect(points).toHaveLength(1)
      expect(points[0]?.attributes['network.protocol.version']).toBe('1.1')
    })

    // The hooks the server runs as the answer leaves re-enter the request's frame, whatever the SDK bound.
    it('runs an onResponse hook under its span', async () => {
      instrument()
      let active: string | undefined
      const booted = build({
        routers: [pets()],
        customize: a =>
          a.onResponse(() => {
            active = trace.getActiveSpan()?.spanContext().spanId
          }) as TestApp,
      })

      await send(booted, '/pets/7')

      const spans = await h.spans(2)
      expect(requestOf(active)).toBe(ours(spans)?.spanContext().spanId)
    })

    // The SDK binds the response's events to its own span: once a streamed answer ends, that one is active.
    it('keeps its span active in the body of a streamed answer, and runs the hooks after it under it', async () => {
      instrument()
      const ended = Promise.withResolvers<void>()
      const active: Record<string, string | undefined> = {}
      const note = (where: string): void => {
        active[where] = trace.getActiveSpan()?.spanContext().spanId
      }
      const booted = build({
        routers: [
          new Router('/x')
            .get('/')
            .onResponse(() => note('onResponse'))
            .onRequestEnd(() => {
              note('onRequestEnd')
              ended.resolve()
            })
            .handler(async function* () {
              note('first chunk')
              yield 'a'
              await new Promise(resolve => setImmediate(resolve))
              note('second chunk')
              yield 'b'
            }),
        ],
      })

      await send(booted, '/x')
      await ended.promise

      const id = ours(await h.spans(2))?.spanContext().spanId
      expect(active).toMatchObject({ 'first chunk': id, 'second chunk': id })
      expect(requestOf(active['onResponse'])).toBe(id)
      expect(requestOf(active['onRequestEnd'])).toBe(id)
    })

    // The other onContext hooks still run after one throws, so the capture an earlier hook's failure would skip is made.
    it('cooperates when an onContext hook registered before it throws', async () => {
      instrument()
      const sdk = sdkDone()
      const booted = build({
        routers: [pets()],
        customize: a =>
          sdk.customize(a).onContext(() => {
            throw new Error('x')
          }) as TestApp,
      })

      const res = await send(booted, '/pets/7')
      await sdk.done

      expect(res.status).toBe(500)
      const spans = await h.spans(2)
      expect(spans.filter(span => span.kind === SpanKind.SERVER)).toHaveLength(1)
      expect(ours(spans)?.kind).toBe(SpanKind.INTERNAL)
      expect(await h.points(DURATION)).toHaveLength(1)
    })

    it("leaves the SDK's span active in the handler of a route that records nothing", async () => {
      instrument()
      const sdk = sdkDone()
      let active: string | undefined
      const booted = build({
        routers: [
          new Router('/x').config({ telemetry: false }).get('/', () => {
            active = trace.getActiveSpan()?.spanContext().spanId
            return 'ok'
          }),
        ],
        customize: sdk.customize,
      })

      await send(booted, '/x')
      await sdk.done

      const [span] = await h.spans(1)
      expect(active).toBe(span?.spanContext().spanId)
    })

    it('leaves the SDK alone on a route that records nothing', async () => {
      instrument()
      const sdk = sdkDone()
      const booted = build({
        routers: [new Router('/x').config({ telemetry: false }).get('/', () => 'ok')],
        customize: sdk.customize,
      })

      await send(booted, '/x')
      await sdk.done
      await h.spans(1)

      expect(h.ended).toHaveLength(1)
      expect(h.ended[0]?.name).toBe('GET')
      expect(h.ended[0]?.attributes['http.route']).toBe(undefined)
      const points = await h.points(DURATION)
      expect(points).toHaveLength(1)
      expect(points[0]?.attributes['http.route']).toBe(undefined)
    })
  })

  // In-process requests never pass through the SDK: HTTP metadata around one belongs to someone else's request.
  it('neither routes nor defers to HTTP metadata active around an in-process request', async () => {
    const booted = build({ routers: [pets()] })
    await booted.bootstrap()
    const outer = h.tracerProvider.getTracer('sdk').startSpan('outer', { kind: SpanKind.SERVER })
    const meta = { type: RPCType.HTTP, span: outer } as const

    await context.with(setRPCMetadata(trace.setSpan(ROOT_CONTEXT, outer), meta), () => booted.request('/pets/7'))

    const [span] = await h.spans(1)
    expect(span?.kind).toBe(SpanKind.SERVER)
    expect(span?.parentSpanContext).toBe(undefined)
    expect((meta as { route?: string }).route).toBe(undefined)
    expect(await h.points('http.server.request.duration')).toHaveLength(1)
    outer.end()
  })

  // Only the HTTP metadata of the span active on arrival is an SDK's for that request.
  it('defers to no HTTP metadata on a native request whose span is not the active one', async () => {
    const booted = build({ routers: [pets()] })
    await booted.bootstrap()
    const sdk = h.tracerProvider.getTracer('sdk')
    const described = sdk.startSpan('described', { kind: SpanKind.SERVER })
    const active = sdk.startSpan('active')
    const meta = { type: RPCType.HTTP, span: described } as const
    let port = 0
    await context.with(trace.setSpan(setRPCMetadata(ROOT_CONTEXT, meta), active), async () => {
      port = (await booted.run({ host: '127.0.0.1', port: 0 })).address.port
    })

    await (await fetch(`http://127.0.0.1:${port}/pets/7`, { headers: { traceparent: TRACEPARENT } })).text()

    const [span] = await h.spans(1)
    expect(span?.kind).toBe(SpanKind.SERVER)
    expect(span?.parentSpanContext?.spanId).toBe('b7ad6b7169203331')
    expect((meta as { route?: string }).route).toBe(undefined)
    expect(await h.points('http.server.request.duration')).toHaveLength(1)
    described.end()
    active.end()
  })

  // A listening server's requests arrive in the continuation it started listening in.
  it('parents no request under a span the server started listening in, and continues an incoming traceparent', async () => {
    const booted = build({ routers: [pets()] })
    await booted.bootstrap()
    const tracer = booted.container.get(Telemetry).tracer('t')
    let port = 0
    await tracer.startActiveSpan('boot', async s => {
      port = (await booted.run({ host: '127.0.0.1', port: 0 })).address.port
      s.end()
    })

    await (await fetch(`http://127.0.0.1:${port}/pets/1`)).text()
    await (await fetch(`http://127.0.0.1:${port}/pets/2`, { headers: { traceparent: TRACEPARENT } })).text()

    const spans = await h.spans(3)
    const boot = spans.find(span => span.name === 'boot')
    const plain = spans.find(span => span.attributes['url.path'] === '/pets/1')
    const continued = spans.find(span => span.attributes['url.path'] === '/pets/2')
    expect(plain?.parentSpanContext).toBe(undefined)
    expect(plain?.spanContext().traceId).not.toBe(boot?.spanContext().traceId)
    expect(continued?.parentSpanContext?.spanId).toBe('b7ad6b7169203331')
  })

  describe('the hooks, the guards and the handler', () => {
    beforeEach(async () => {
      await h.close()
      h = telemetryHarness()
    })

    // Each span as `parent > name`, in the order they ended, once `count` have.
    async function recorded(count: number): Promise<string[]> {
      const spans = await h.spans(count)
      const names = new Map(spans.map(span => [span.spanContext().spanId, span.name]))
      return spans.map(({ name, parentSpanContext: parent }) =>
        parent === undefined ? name : `${names.get(parent.spanId) ?? 'unknown'} > ${name}`,
      )
    }

    // A span of the application, started after an `await` where it is called: it is recorded under what was active there.
    async function work(name: string): Promise<void> {
      await Promise.resolve()
      h.tracerProvider.getTracer('app').startSpan(name).end()
    }

    function audit(): void {
      // Runs, and does nothing.
    }

    function gate(): boolean {
      return true
    }

    class SignedIn extends BaseAuthenticationHandler<object> {
      constructor() {
        super({})
      }

      async authenticate(): Promise<AuthenticateResult> {
        const principal = new Principal(true, [new Identity('test', true, [])])
        return AuthenticateResult.success(new AuthenticationTicket(principal, 'test'))
      }
    }

    it('have a span each under the span of the request, active while they run, with nothing set', async () => {
      const booted = build({
        customize: a =>
          a
            .install(Authentication(auth => auth.addStrategy('test', new SignedIn()).default('test')))
            .use(cors(c => c.origins('*')))
            .use(authentication())
            .onRequest(async function loadTenant() {
              await work('tenant query')
            }) as TestApp,
        routers: [
          new Router('/pets')
            .guards([
              async function TenantGuard() {
                await work('role query')
                return true
              },
              gate,
            ])
            .get('/')
            .handler(async () => {
              await work('pet query')
              return 'pets'
            }),
        ],
      })
      await booted.bootstrap()

      const res = await booted.request('/pets')

      const expected = [
        'GET /pets > onRequest cors',
        'GET /pets > onRequest authentication',
        'onRequest loadTenant > tenant query',
        'GET /pets > onRequest loadTenant',
        'guard TenantGuard > role query',
        'GET /pets > guard TenantGuard',
        'GET /pets > guard gate',
        'handler > pet query',
        'GET /pets > handler',
        'GET /pets > onSend cors',
        'GET /pets',
      ]
      expect(await res.text()).toBe('pets')
      expect(await recorded(expected.length)).toEqual(expected)
    })

    // The plugin records through hooks of its own: a span around each would only measure the measuring.
    it('have none for the hooks of o11y() itself', async () => {
      const booted = build({ routers: [pets()] })
      await booted.bootstrap()

      await booted.request('/pets/7')

      expect(await recorded(2)).toEqual(['GET /pets/:id > handler', 'GET /pets/:id'])
    })

    // What each point hands its hooks beside the context, and what each hook answers, crosses the span as it is.
    it('are handed what their point hands them, and the server what they answer', async () => {
      const failure = new RangeError('broken')
      const observed: unknown[] = []
      const booted = build({
        routers: [
          new Router('/x')
            .post('/')
            .onBeforeValidation((_ctx, body) => ({ ...(body as object), read: true }))
            .onBeforeSerialization(async (_ctx, value) => ({ ...(value as object), handled: true }))
            .onSend((_ctx, payload) => `${String(payload)}!`)
            .handler(ctx => ctx.req.body()),
          new Router('/fails')
            .get('/')
            .onError((_ctx, err) => void observed.push(err))
            .handler(() => {
              throw failure
            }),
        ],
      })
      await booted.bootstrap()

      const res = await booted.request('/x', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: '{"id":1}',
      })
      await booted.request('/fails')

      expect(await res.text()).toBe('{"id":1,"read":true,"handled":true}!')
      expect(observed.length).toBe(1)
      expect(observed[0]).toBe(failure)
    })

    it('end their span once they have settled, not when they returned a promise', async () => {
      const entered = Promise.withResolvers<void>()
      const held = Promise.withResolvers<void>()
      const booted = build({
        routers: [
          new Router('/x').get('/', async () => {
            entered.resolve()
            await held.promise
            return 'ok'
          }),
        ],
      })
      await booted.bootstrap()

      const pending = booted.request('/x')
      await entered.promise
      await new Promise(resolve => setImmediate(resolve))
      const before = [...h.ended]
      held.resolve()
      await pending

      expect(before).toEqual([])
      expect(await recorded(2)).toEqual(['GET /x > handler', 'GET /x'])
    })

    // A span that held the rest of the request would end after the handler's.
    it('keep what an onRequest hook set around the request, once the span of that hook has ended', async () => {
      const kTenant = createContextKey('tenant')
      let tenant: unknown
      const booted = build({
        customize: a =>
          a.onRequest(function loadTenant() {
            return next => context.with(context.active().setValue(kTenant, 'acme'), next)
          }) as TestApp,
        routers: [
          new Router('/x').get('/', () => {
            tenant = context.active().getValue(kTenant)
            return 'ok'
          }),
        ],
      })
      await booted.bootstrap()

      await booted.request('/x')

      expect(await recorded(3)).toEqual(['GET /x > onRequest loadTenant', 'GET /x > handler', 'GET /x'])
      expect(tenant).toBe('acme')
    })

    const every = ['GET /x > onRequest audit', 'GET /x > guard gate', 'GET /x > handler', 'GET /x']
    const handlerOnly = ['GET /x > handler', 'GET /x']

    it.each<[string, HTTPPluginConfigurer<O11yHTTPBuilder> | undefined, object | boolean | undefined, string[]]>([
      ['hooks(false)', o => o.hooks(false), undefined, handlerOnly],
      ['a route with its hooks off', undefined, { hooks: false }, handlerOnly],
      ['a route with its hooks on, under hooks(false)', o => o.hooks(false), { hooks: true }, every],
      [
        'a route set to true, under a plugin that records nothing',
        o => o.tracing(false).metrics(false).hooks(false),
        true,
        every,
      ],
    ])('follow %s', async (_name, plugin, telemetry, expected) => {
      const booted = build({
        plugin,
        customize: a => a.onRequest(audit) as TestApp,
        routers: [
          new Router('/x')
            .config({ telemetry: telemetry as boolean | undefined })
            .guards([gate])
            .get('/')
            .handler(() => 'ok'),
        ],
      })
      await booted.bootstrap()

      await booted.request('/x')

      expect(await recorded(expected.length)).toEqual(expected)
    })

    it('have none on a route that is not traced', async () => {
      const { left, resolve } = leaving()
      const booted = build({
        routers: [
          new Router('/x')
            .config({ telemetry: { tracing: false } })
            .get('/')
            .onRequestEnd(resolve)
            .handler(() => 'ok'),
        ],
      })
      await booted.bootstrap()

      await booted.request('/x')
      await left.promise

      expect(h.ended).toEqual([])
    })

    // A refusal is the server working as it should: like the span of a request answered with a 4xx, it is no error.
    it.each([
      ['a refusal', false, new ErrHTTPForbidden('no'), 403, 'ErrHTTPForbidden', SpanStatusCode.UNSET, []],
      ['a refusal thrown at once', true, new ErrHTTPForbidden('no'), 403, 'ErrHTTPForbidden', SpanStatusCode.UNSET, []],
      ['a failure', false, new RangeError('broken'), 500, 'RangeError', SpanStatusCode.ERROR, ['exception']],
      [
        'a failure thrown at once',
        true,
        new RangeError('broken'),
        500,
        'RangeError',
        SpanStatusCode.ERROR,
        ['exception'],
      ],
    ])('put %s on their span', async (_what, atOnce, thrown, status, type, code, requestEvents) => {
      const booted = build({
        routers: [
          new Router('/x').get('/', () => {
            if (atOnce) {
              throw thrown
            }
            return Promise.resolve().then(() => {
              throw thrown
            })
          }),
        ],
      })
      await booted.bootstrap()

      const res = await booted.request('/x')

      const [handler, request] = await h.spans(2)
      expect(res.status).toBe(status)
      expect(handler?.name).toBe('handler')
      expect(handler?.attributes).toEqual({ 'error.type': type })
      expect(handler?.status.code).toBe(code)
      expect(handler?.events).toEqual([])
      expect(request?.events.map(event => event.name)).toEqual(requestEvents)
    })

    // Once the request has waited, answering through the context sends the answer inside the handler's own call.
    it('keep an onSend hook under the request when the handler answers through the context', async () => {
      const booted = build({
        customize: a => a.onSend(audit) as TestApp,
        routers: [
          new Router('/x').get('/', async (ctx: IContext) => {
            await Promise.resolve()
            ctx.body('answered')
          }),
        ],
      })
      await booted.bootstrap()

      const res = await booted.request('/x')

      expect(await res.text()).toBe('answered')
      expect((await recorded(3)).toSorted()).toEqual(['GET /x', 'GET /x > handler', 'GET /x > onSend audit'])
    })

    it('have a span in the trace of the request when they run once the answer has left', async () => {
      const booted = build({
        routers: [
          new Router('/x')
            .get('/')
            .onRequestEnd(audit)
            .handler(() => 'ok'),
        ],
      })
      await booted.bootstrap()

      await booted.request('/x')

      expect(await recorded(3)).toEqual(['GET /x > handler', 'GET /x', 'GET /x > onRequestEnd audit'])
    })

    it('have none for a request no route matched', async () => {
      const { left, resolve } = leaving()
      const booted = build({
        customize: a => a.onRequest(audit).onRequestEnd(resolve) as TestApp,
        routers: [pets()],
      })
      await booted.bootstrap()

      await booted.request('/nowhere')
      await left.promise

      expect(h.ended.map(span => span.name)).toEqual(['GET'])
    })

    it('have one span under two o11y() over one route', async () => {
      const booted = build({
        routers: [
          new Router('/x')
            .use(o11y())
            .guards([gate])
            .get('/')
            .handler(() => 'ok'),
        ],
      })
      await booted.bootstrap()

      await booted.request('/x')

      expect(await recorded(3)).toEqual(['GET /x > guard gate', 'GET /x > handler', 'GET /x'])
    })

    // A plugin sets baggage this way, for the calls the handler makes.
    it('run in the context a later plugin set around the handler', async () => {
      let tenant: string | undefined
      const booted = build({
        routers: [
          new Router('/x')
            .use(({ server }) => {
              server.onRoute(route => {
                const inner = route.handler
                route.handler = ctx => {
                  const baggage = propagation.createBaggage({ tenant: { value: 'acme' } })
                  return context.with(propagation.setBaggage(context.active(), baggage), () => inner(ctx))
                }
              })
            })
            .get('/')
            .handler(() => {
              tenant = propagation.getActiveBaggage()?.getEntry('tenant')?.value
              return 'ok'
            }),
        ],
      })
      await booted.bootstrap()

      await booted.request('/x')

      expect(tenant).toBe('acme')
      expect(await recorded(2)).toEqual(['GET /x > handler', 'GET /x'])
    })

    // A query builder runs when something subscribes to it, and again for each one that does.
    it('start lazy work a handler returns once, under the handler', async () => {
      const subscribed = vi.fn()
      const booted = build({
        routers: [
          new Router('/x').get('/', () => ({
            then(done: (rows: string) => void) {
              subscribed()
              h.tracerProvider.getTracer('app').startSpan('query').end()
              done('rows')
            },
          })),
        ],
      })
      await booted.bootstrap()

      const res = await booted.request('/x')

      expect(await res.text()).toBe('rows')
      expect(subscribed).toHaveBeenCalledTimes(1)
      expect(await recorded(3)).toEqual(['handler > query', 'GET /x > handler', 'GET /x'])
    })

    it('run once when the tracer fails for their span', async () => {
      const logger: DiagLogger = { error: vi.fn(), warn: vi.fn(), info: vi.fn(), debug: vi.fn(), verbose: vi.fn() }
      diag.setLogger(logger, DiagLogLevel.ERROR)
      onTestFinished(() => diag.disable())
      const failure = new Error('tracer down')
      const handler = vi.fn(() => 'body')
      const booted = build({
        feature: o => {
          h.register()
          o.meterProvider(h.meterProvider).tracerProvider({
            getTracer: scope => {
              const real = h.tracerProvider.getTracer(scope)
              const startSpan: Tracer['startSpan'] = (name, options, parent) => {
                if (name === 'handler') {
                  throw failure
                }
                return real.startSpan(name, options, parent)
              }
              return { startSpan } as Tracer
            },
          })
        },
        routers: [new Router('/x').get('/', handler)],
      })
      await booted.bootstrap()

      const res = await booted.request('/x')

      expect(await res.text()).toBe('body')
      expect(handler).toHaveBeenCalledTimes(1)
      expect(await recorded(1)).toEqual(['GET /x'])
      expect(vi.mocked(logger.error).mock.calls.flat()).toContain(failure)
    })
  })

  it("records only its router's routes when used on a router", async () => {
    const ended = Promise.withResolvers<void>()
    const booted = createWebApplication({
      adapter: node(),
      container: new CaffeineIoC({ decorators: false }),
      logger: false,
    })
      .install(
        O11y(o => {
          h.register()
          o.tracerProvider(h.tracerProvider).meterProvider(h.meterProvider)
        }),
      )
      .mount(
        new Router('/a').use(o11y()).get('/x', () => 'a'),
        new Router('/b')
          .get('/x')
          .onRequestEnd(() => ended.resolve())
          .handler(() => 'b'),
      ) as TestApp
    app = booted
    await booted.bootstrap()

    await booted.request('/a/x')
    await h.spans(1)
    await booted.request('/b/x')
    await ended.promise

    expect(h.ended).toHaveLength(1)
  })
})
