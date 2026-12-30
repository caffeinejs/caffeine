import { once } from 'node:events'
import type { AddressInfo, Server as NetServer } from 'node:net'

import {
  ErrApplicationClosed,
  ErrApplicationNotReady,
  ErrApplicationRunning,
  ErrApplicationStarted,
  FeatureBuilder,
  kFeatureName,
  type FeatureConfigureKit,
} from '@caffeinejs/application'
import { CaffeineIoC, type OnDestroy } from '@caffeinejs/di'
import { Second } from '@caffeinejs/std/duration'
import { afterEach, describe, expect, it, expectTypeOf, vi } from 'vitest'

import { type WebApplication, type WebRunInfo, createWebApplication } from './application.js'
import { listenersOf } from './core/listener/index.js'
import { type AnyServerAdapter, fetchAdapter, kHosting } from './core/server/hosting.js'
import { ErrConfiguration, Router } from './index.js'
import { adapter, type NodeAdapter } from './platform/adapter.testkit.js'
import { on } from './platform/runtime.testkit.js'
import type { ActionResult } from './response.js'

let app: WebApplication | undefined

afterEach(async () => {
  await app?.close()
  app = undefined
})

describe('WebApplication', () => {
  // A client handed the method alone, as a `fetch` of its own, calls it with no `this`.
  it('answers through request handed on as a bare function', async () => {
    const router = new Router('/detached')
    router.get('/').handler(() => ({ ok: true }))
    app = createWebApplication({ adapter: adapter() }).mount(router) as WebApplication
    await app.bootstrap()

    const { request } = app

    expect(await (await request(new Request('http://localhost/detached'))).json()).toEqual({ ok: true })
  })

  it('has no server to reach before bootstrap()', async () => {
    const built = createWebApplication({ adapter: adapter() }).mount(new Router('/hi').get('/').handler(() => 'hi'))

    expect(() => built.instance).toThrow(ErrApplicationNotReady)
    await expect(built.request('/hi')).rejects.toThrow(ErrApplicationNotReady)
    expect(built.address).toBeUndefined()

    // Closing what never readied is fine: there is nothing to tear down.
    await built.close()
  })

  // Like the server, the route table exists only once start-up has built it.
  it('has no route table to read before bootstrap()', async () => {
    const built = createWebApplication({ adapter: adapter() }).mount(new Router('/hi').get('/').handler(() => 'hi'))
    app = built as WebApplication

    expect(() => built.routeGroups).toThrow(ErrApplicationNotReady)

    await built.bootstrap()
    expect(built.routeGroups.some(group => group.path === '/hi')).toBe(true)
  })

  // A router a plugin mounts while its server starts is served there, its own plugins included, even on a listener.
  it("runs the plugins of a router a listener router's plugin mounts", async () => {
    let registered = 0
    const late = new Router('/late')
      .use(() => {
        registered++
      })
      .get('/', () => 'late')
    const first = new Router('/first')
      .use(({ server }) => {
        server.mount(late)
      })
      .get('/', () => 'first')
    app = createWebApplication({ adapter: adapter() }).listener('admin', l => l.mount(first)) as WebApplication

    await app.bootstrap()

    expect((await app.listeners.get('admin')!.request('/first/late')).status).toBe(200)
    expect(registered).toBe(1)
  })
})

describe('the fetch application', () => {
  it('builds from the package root and answers app.fetch', async () => {
    const app = createWebApplication().mount(new Router('/hello').get('/').handler(() => 'hi'))
    await app.bootstrap()

    try {
      expect(await (await app.fetch(new Request('http://x/hello'))).text()).toBe('hi')
    } finally {
      await app.close()
    }
  })

  it('throws ErrApplicationNotReady from app.fetch before bootstrap', () => {
    const app = createWebApplication()

    expect(() => app.fetch(new Request('http://x/'))).toThrow(ErrApplicationNotReady)
  })

  // Code expecting a listener's address does not compile against an application that opens no socket.
  it('resolves run() with no address', async () => {
    const app = createWebApplication()

    const info = await app.run()

    try {
      expect('address' in info).toBe(false)
      expectTypeOf(info).not.toHaveProperty('address')
    } finally {
      await app.close()
    }
  })

  it("keeps address on the Node application's run()", () => {
    expectTypeOf<
      Awaited<ReturnType<WebApplication<never, never, unknown, NodeAdapter>['run']>>
    >().toEqualTypeOf<WebRunInfo>()
  })

  it('hands over no server instance once ready, since no adapter built one', async () => {
    const app = createWebApplication()
    await app.bootstrap()

    try {
      expect(app.instance).toBe(undefined)
    } finally {
      await app.close()
    }
  })

  // A caller the types did not stop, since the parameter is `never` under no adapter: refused where it wrote the call.
  it('refuses serverCallback, since there is no server to hand over', () => {
    const app = createWebApplication()
    let failure: unknown

    try {
      app.serverCallback((() => undefined) as never)
    } catch (err) {
      failure = err
    }

    expect(failure).toBeInstanceOf(ErrConfiguration)
    expect((failure as ErrConfiguration).code).toBe('ERR_CONFIGURATION')
    expect((failure as Error).message.split('\n')[0]).toBe(
      'Cannot call serverCallback: the application has no adapter, so no server to hand over',
    )
  })
})

describe('createWebApplication({ adapter })', () => {
  // A JavaScript caller, or one past a cast, is refused at once rather than served by no adapter at all.
  it('refuses an adapter that is not one', () => {
    let failure: unknown

    try {
      createWebApplication({ adapter: {} as never })
    } catch (err) {
      failure = err
    }

    expect(failure).toBeInstanceOf(ErrConfiguration)
    expect((failure as ErrConfiguration).code).toBe('ERR_CONFIGURATION')
    expect((failure as Error).message.split('\n')[0]).toBe(
      'Cannot create the application: "adapter" is not a server adapter',
    )
  })

  // An adapter built against another copy of this package carries that copy's hosting key, which this one cannot read.
  it('tells the reader to install one copy of @caffeinejs/http when the adapter comes from another', () => {
    const fromAnotherCopy = { [Symbol('@caffeinejs/http:hosting')]: () => ({}) }

    expect(() => createWebApplication({ adapter: fromAnotherCopy as never })).toThrow(
      'Install @caffeinejs/http and @caffeinejs/http-node or @caffeinejs/http-bun at the same exact version, so both load one copy of @caffeinejs/http',
    )
  })
})

describe('WebApplication on… methods', () => {
  // A hook added once the server is built would never be installed: refused so the caller finds out.
  it('refuses a hook once bootstrap has started', async () => {
    const fetchApp = createWebApplication()
    await fetchApp.bootstrap()

    try {
      expect(() => fetchApp.onRequest(() => undefined)).toThrow(ErrApplicationStarted)
    } finally {
      await fetchApp.close()
    }
  })

  it.each<[string, (a: WebApplication<any, any, any>) => unknown]>([
    ['bodyParser', a => a.bodyParser('a/b', () => undefined)],
    ['removeBodyParser', a => a.removeBodyParser('a/b')],
    ['removeAllBodyParsers', a => a.removeAllBodyParsers()],
  ])('refuses %s once bootstrap has started', async (_name, call) => {
    const fetchApp = createWebApplication()
    await fetchApp.bootstrap()

    try {
      expect(() => call(fetchApp)).toThrow(ErrApplicationStarted)
    } finally {
      await fetchApp.close()
    }
  })

  // Every request hook but `onBeforeValidation`, `onBeforeSerialization`, `onSend` and `onError` has one function type: a
  // method wired to another point would still compile. Each hook pushes its method's name, and they are added in
  // reverse, so a wrong point changes the trace. The first request fails, the second is answered with an object, and the
  // third ends aborted: its caller cancels the body.
  it('runs each hook at the point its method names', async () => {
    const trace: string[] = []
    let ended = Promise.withResolvers<void>()
    let calls = 0
    const failing = new Router().get('/fail', (): ActionResult => {
      if (++calls === 1) {
        throw new Error('boom')
      }
      if (calls === 2) {
        return { a: 1 }
      }
      // Never ends: the caller cancels it.
      return new ReadableStream<Uint8Array>({ start: c => c.enqueue(new Uint8Array(1)) })
    })
    const fetchApp = createWebApplication({ adapter: adapter() })
      .onClose(() => void trace.push('onClose'))
      .onBeforeClose(() => void trace.push('onBeforeClose'))
      .onReady(() => void trace.push('onReady'))
      .onRoute(() => void trace.push('onRoute'))
      .onRequestEnd(() => {
        trace.push('onRequestEnd')
        ended.resolve()
      })
      .onRequestAborted(() => void trace.push('onRequestAborted'))
      .onResponse(() => void trace.push('onResponse'))
      .onSend(() => void trace.push('onSend'))
      .onError(() => void trace.push('onError'))
      .onBeforeSerialization(() => void trace.push('onBeforeSerialization'))
      .onBeforeHandler(() => void trace.push('onBeforeHandler'))
      .onBeforeValidation(() => void trace.push('onBeforeValidation'))
      .onRequest(() => void trace.push('onRequest'))
      .mount(failing)

    try {
      await fetchApp.bootstrap()

      expect((await fetchApp.request('/fail')).status).toBe(500)
      await ended.promise

      ended = Promise.withResolvers<void>()
      expect(await (await fetchApp.request('/fail')).json()).toEqual({ a: 1 })
      await ended.promise

      ended = Promise.withResolvers<void>()
      await (await fetchApp.request('/fail')).body!.cancel()
      await ended.promise
    } finally {
      await fetchApp.close()
    }

    expect(trace).toEqual([
      'onRoute',
      'onReady',
      'onRequest',
      'onBeforeValidation',
      'onBeforeHandler',
      'onError',
      'onSend',
      'onResponse',
      'onRequestEnd',
      'onRequest',
      'onBeforeValidation',
      'onBeforeHandler',
      'onBeforeSerialization',
      'onSend',
      'onResponse',
      'onRequestEnd',
      'onRequest',
      'onBeforeValidation',
      'onBeforeHandler',
      'onSend',
      'onRequestAborted',
      'onRequestEnd',
      'onBeforeClose',
      'onClose',
    ])
  })
})

describe('WebApplication.close()', () => {
  it('lets onBeforeClose end a streamed answer over a real socket, so close() need not wait for the budget', async () => {
    const streams = new Set<ReadableStreamDefaultController<Uint8Array>>()
    const web = createWebApplication({ adapter: adapter() })
      .logger(l => l.disable())
      .server(() => ({ listen: { host: '127.0.0.1', port: 0 } }))
      .shutdown(s =>
        s
          .drainDelay(0)
          .shutdownTimeout(60 * Second)
          .terminationGracePeriod(70 * Second),
      )
      .onBeforeClose(() => {
        for (const stream of streams) {
          stream.close()
        }
      })
      .mount(
        new Router('/s').get(
          '/',
          () =>
            new ReadableStream<Uint8Array>({
              start: c => {
                streams.add(c)
                c.enqueue(new TextEncoder().encode('a'))
              },
            }),
        ),
      )
    // The suite's `afterEach` closes it when an assertion fails.
    app = web as unknown as WebApplication
    await web.run()
    // A keep-alive connection left idle would hold the adapter's close until the budget, hook or not.
    const res = await fetch(`http://127.0.0.1:${web.address!.port}/s`, { headers: { connection: 'close' } })
    const closing = web.close()
    expect(await res.text()).toBe('a')
    await expect(closing).resolves.toBeUndefined()
  })

  it('resolves at the shutdown budget while an onBeforeClose hook hangs, and runs onClose once it ends', async () => {
    const trace: string[] = []
    const started = Promise.withResolvers<void>()
    const held = Promise.withResolvers<void>()
    const last = Promise.withResolvers<void>()
    const hanging = createWebApplication({ adapter: adapter() })
      .logger(l => l.disable())
      .shutdown(s => s.drainDelay(0).shutdownTimeout(20 * Second))
      .onBeforeClose(async () => {
        started.resolve()
        await held.promise
      })
      .onClose(() => {
        trace.push('closed')
        last.resolve()
      })
    await hanging.bootstrap()

    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
    try {
      let settled = false
      const closing = hanging.close().finally(() => (settled = true))
      await started.promise

      await vi.advanceTimersByTimeAsync(20 * Second - 1)
      expect(settled).toBe(false)

      await vi.advanceTimersByTimeAsync(1)
      expect(settled).toBe(true)
      await expect(closing).resolves.toBeUndefined()
      expect(trace).toEqual([])
    } finally {
      vi.useRealTimers()
      held.resolve()
    }

    await last.promise
    expect(trace).toEqual(['closed'])
  })

  // The hooks after it still get their turn: whatever it was waiting for may come once the budget is spent.
  it('resolves at the shutdown budget while an onClose hook hangs, and runs the next one once it ends', async () => {
    const trace: string[] = []
    const started = Promise.withResolvers<void>()
    const held = Promise.withResolvers<void>()
    const last = Promise.withResolvers<void>()
    const hanging = createWebApplication({ adapter: adapter() })
      .logger(l => l.disable())
      .shutdown(s => s.drainDelay(0).shutdownTimeout(20 * Second))
      .onClose(() => {
        trace.push('second')
        last.resolve()
      })
      .onClose(async () => {
        started.resolve()
        await held.promise
        trace.push('first')
      })
    await hanging.bootstrap()

    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
    try {
      let settled = false
      const closing = hanging.close().finally(() => (settled = true))
      await started.promise

      await vi.advanceTimersByTimeAsync(20 * Second - 1)
      expect(settled).toBe(false)

      await vi.advanceTimersByTimeAsync(1)
      expect(settled).toBe(true)
      await expect(closing).resolves.toBeUndefined()
      expect(trace).toEqual([])
    } finally {
      vi.useRealTimers()
      held.resolve()
    }

    await last.promise
    expect(trace).toEqual(['first', 'second'])
  })

  it('gives the onClose and the destroy hooks one shared budget, not one each', async () => {
    const started = Promise.withResolvers<void>()
    const held = Promise.withResolvers<void>()
    const destroying = Promise.withResolvers<void>()
    class Pool implements OnDestroy {
      async onDestroy() {
        destroying.resolve()
        await held.promise
      }
    }
    const container = new CaffeineIoC({ decorators: false })
    container.bind(Pool, t => t.toSelf())
    const slow = createWebApplication({ adapter: adapter(), container })
      .logger(l => l.disable())
      .shutdown(s => s.drainDelay(0).shutdownTimeout(20 * Second))
      .onClose(async () => {
        const waited = new Promise(resolve => setTimeout(resolve, 15 * Second))
        started.resolve()
        await waited
      })
    await slow.bootstrap()

    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
    try {
      let settled = false
      const closing = slow.close().finally(() => (settled = true))
      await started.promise

      await vi.advanceTimersByTimeAsync(15 * Second)
      await destroying.promise
      await vi.advanceTimersByTimeAsync(5 * Second - 1)
      expect(settled).toBe(false)

      await vi.advanceTimersByTimeAsync(1)
      expect(settled).toBe(true)
      await closing
    } finally {
      vi.useRealTimers()
      held.resolve()
    }
  })
})

describe('WebApplication.use()', () => {
  // Refused from the moment bootstrap begins, as the `on…` methods are, not only once the server is built.
  it('refuses use() once bootstrap has started', async () => {
    const fetchApp = createWebApplication()
    const booting = fetchApp.bootstrap()

    try {
      expect(() => fetchApp.use(() => undefined)).toThrow(ErrApplicationStarted)
    } finally {
      await booting
      await fetchApp.close()
    }
  })
})

// Runs `run` and `stop` in the hooks of the same name.
class WorkFeature extends FeatureBuilder {
  readonly [kFeatureName] = 'work'
  readonly #hooks: { run?: () => void | Promise<void>; stop?: () => void | Promise<void> }

  constructor(hooks: { run?: () => void | Promise<void>; stop?: () => void | Promise<void> }) {
    super()
    this.#hooks = hooks
  }

  protected override onRun(): void | Promise<void> {
    return this.#hooks.run?.()
  }

  protected override onStop(): void | Promise<void> {
    return this.#hooks.stop?.()
  }
}

describe('features beside the server', () => {
  const listen = { host: '127.0.0.1', port: 0 }

  it('listens only once every feature has run', async () => {
    let addressWhileRunning: unknown = 'not run'
    const web = createWebApplication({ adapter: adapter() })
      .server(() => ({ listen }))
      .install(new WorkFeature({ run: () => void (addressWhileRunning = web.address) }))
    app = web as unknown as WebApplication

    await web.run()

    expect(addressWhileRunning).toBeUndefined()
    expect(web.address!.port).toBeGreaterThan(0)
  })

  it('never listens when a feature fails to run', async () => {
    const boom = new Error('cannot run')
    const web = createWebApplication({ adapter: adapter() })
      .server(() => ({ listen }))
      .install(
        new WorkFeature({
          run: () => {
            throw boom
          },
        }),
      )
    app = web as unknown as WebApplication

    await expect(web.run()).rejects.toBe(boom)

    expect(web.address).toBeUndefined()
  })

  it('never listens, and gives no result without an address, when the close arrives while a feature runs', async () => {
    const started = Promise.withResolvers<void>()
    const release = Promise.withResolvers<void>()
    const web = createWebApplication({ adapter: adapter() })
      .server(() => ({ listen }))
      .install(
        new WorkFeature({
          run: () => {
            started.resolve()
            return release.promise
          },
        }),
      )
    app = web as unknown as WebApplication

    const running = web.run()
    await started.promise
    const closing = web.close()
    release.resolve()

    await expect(running).rejects.toBeInstanceOf(ErrApplicationClosed)
    await closing
    expect(web.address).toBeUndefined()
  })

  // A request may wait for work a feature does, such as a job its worker runs.
  it('stops the features only once the requests in flight are answered', async () => {
    const events: string[] = []
    const handling = Promise.withResolvers<void>()
    const release = Promise.withResolvers<void>()
    const router = new Router('/')
    router.get('/held').handler(async () => {
      handling.resolve()
      await release.promise
      events.push('answered')
      return { ok: true }
    })
    router.get('/other').handler(() => ({ ok: true }))
    const web = createWebApplication({ adapter: adapter() })
      .server(() => ({ listen }))
      .install(new WorkFeature({ stop: () => void events.push('stopped') }))
      .mount(router)
    app = web as unknown as WebApplication
    await web.run()

    // With no socket: a connection kept alive would hold the close after its answer, until the budget ends.
    const answer = web.request('/held')
    await handling.promise
    const closing = web.close()
    try {
      await vi.waitFor(async () => expect((await web.request('/other')).status).toBe(503))
      expect(events).toEqual([])
    } finally {
      release.resolve()
    }

    expect((await answer).status).toBe(200)
    await closing
    expect(events).toEqual(['answered', 'stopped'])
  })

  // The work a feature holds must be put back whatever the server is stuck in.
  it('stops the features at the shutdown budget, not before, when an onClose hook never ends', async () => {
    const hook = Promise.withResolvers<void>()
    const held = Promise.withResolvers<void>()
    let stopped = false
    const web = createWebApplication({ adapter: adapter() })
      .logger(l => l.disable())
      .shutdown(s => s.drainDelay(0).shutdownTimeout(20 * Second))
      .install(new WorkFeature({ stop: () => void (stopped = true) }))
      .onClose(() => {
        hook.resolve()
        return held.promise
      })
    await web.run()

    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
    try {
      const closing = web.close()
      await hook.promise
      await vi.advanceTimersByTimeAsync(20 * Second - 1)
      expect(stopped).toBe(false)

      await vi.advanceTimersByTimeAsync(1)
      await closing
      await new Promise(resolve => setImmediate(resolve))
      expect(stopped).toBe(true)
    } finally {
      vi.useRealTimers()
      held.resolve()
    }
  })
})

describe('runHosted()', () => {
  const listen = { host: '127.0.0.1', port: 0 }
  const hi = () => new Router('/hi').get('/', () => ({ ok: true }))

  it.runIf(on('node'))(
    "runs the features and marks the application started, and opens no port, a listener's included",
    async () => {
      const run = vi.fn()
      const web = createWebApplication({ adapter: adapter() })
        .server(() => ({ listen }))
        .listener('admin', l => l.server(() => ({ listen })))
        .install(new WorkFeature({ run }))
        .mount(hi())
      app = web as unknown as WebApplication

      const info = await web.runHosted()

      expect(run).toHaveBeenCalledTimes(1)
      expect(web.address).toBeUndefined()
      expect(web.listeners.get('admin')!.address).toBeUndefined()
      expect('address' in info).toBe(false)
      expect(web.availability.started).toBe(true)
      expect(web.availability.ready).toBe('accepting')
      expect((await web.request('/hi')).status).toBe(200)
    },
  )

  it.runIf(on('node'))('opens no port for a listener a feature adds', async () => {
    class AdminFeature extends FeatureBuilder {
      readonly [kFeatureName] = 'admin-listener'

      protected override configure(kit: FeatureConfigureKit): void {
        listenersOf(kit).add('admin', l => l.server(() => ({ listen }) as never))
      }
    }
    const web = createWebApplication({ adapter: adapter() }).install(new AdminFeature())
    app = web as unknown as WebApplication

    await web.runHosted()

    expect(web.listeners.get('admin')!.address).toBeUndefined()
  })

  it('prints the banner and installs the signal handlers, as run() does', async () => {
    const banner = vi.fn(() => '')
    const handled: string[] = []
    const web = createWebApplication()
      .banner(banner)
      .shutdown(s =>
        s.signals(['SIGTERM']).dispatcher({
          on: signal => void handled.push(signal),
          off: () => undefined,
          exit: () => undefined,
          setExitCode: () => undefined,
          warn: () => undefined,
          error: () => undefined,
        }),
      )
    app = web as unknown as WebApplication

    await web.runHosted()

    expect(banner).toHaveBeenCalledTimes(1)
    expect(handled).toEqual(['SIGTERM'])
  })

  it.runIf(on('node'))('leaves the Node server to its host, and closes it with the application', async () => {
    const stop = vi.fn()
    const web = createWebApplication({ adapter: adapter() })
      .server(() => ({ listen }))
      .install(new WorkFeature({ stop }))
      .mount(hi())
    app = web as unknown as WebApplication
    await web.runHosted()

    const server = web.instance as NetServer
    server.listen(0, '127.0.0.1')
    await once(server, 'listening')
    const answer = await fetch(`http://127.0.0.1:${(server.address() as AddressInfo).port}/hi`)
    expect(answer.status).toBe(200)
    await answer.body?.cancel()

    await web.close()

    expect(stop).toHaveBeenCalledTimes(1)
    expect(server.listening).toBe(false)
  })

  it.runIf(on('node'))('keeps the port closed when run() is refused after it', async () => {
    const release = Promise.withResolvers<void>()
    const web = createWebApplication({ adapter: adapter() })
      .server(() => ({ listen }))
      .install(new WorkFeature({ run: () => release.promise }))
    app = web as unknown as WebApplication

    const hosted = web.runHosted()
    await expect(web.run(listen)).rejects.toBeInstanceOf(ErrApplicationRunning)
    release.resolve()
    await hosted

    expect(web.address).toBeUndefined()
  })

  it('is refused after run(), which still listens', async () => {
    const release = Promise.withResolvers<void>()
    const web = createWebApplication({ adapter: adapter() })
      .server(() => ({ listen }))
      .install(new WorkFeature({ run: () => release.promise }))
    app = web as unknown as WebApplication

    const running = web.run()
    await expect(web.runHosted()).rejects.toBeInstanceOf(ErrApplicationRunning)
    release.resolve()
    await running

    expect(web.address!.port).toBeGreaterThan(0)
  })

  it('runs under no adapter, answering through fetch', async () => {
    const run = vi.fn()
    const web = createWebApplication().install(new WorkFeature({ run })).mount(hi())
    app = web as unknown as WebApplication

    await web.runHosted()

    expect(run).toHaveBeenCalledTimes(1)
    expect((await web.fetch(new Request('http://localhost/hi'))).status).toBe(200)
  })

  // A host would have nothing to serve, and find out from its first client.
  it.each([undefined, null])('refuses an adapter whose server is %s before it listens', async instance => {
    const calls: string[] = []
    const listening: AnyServerAdapter = {
      [kHosting](settings) {
        const hosting = fetchAdapter[kHosting](settings)
        return {
          ...hosting,
          async serve(engine, context, customize) {
            return Object.defineProperty(await hosting.serve(engine, context, customize), 'instance', {
              value: instance,
            })
          },
        }
      },
    }
    const web = createWebApplication({ adapter: listening }).install(
      new WorkFeature({ run: () => void calls.push('run'), stop: () => void calls.push('stop') }),
    )
    app = web as unknown as WebApplication

    await expect(web.runHosted()).rejects.toBeInstanceOf(ErrConfiguration)

    expect(calls).toEqual(['run', 'stop'])
    expect(web.availability.started).toBe(false)
  })

  it.runIf(on('bun'))('refuses bun(), whose server exists only once it listens', async () => {
    const calls: string[] = []
    const web = createWebApplication({ adapter: adapter() }).install(
      new WorkFeature({ run: () => void calls.push('run'), stop: () => void calls.push('stop') }),
    )
    app = web as unknown as WebApplication

    await expect(web.runHosted()).rejects.toBeInstanceOf(ErrConfiguration)

    expect(calls).toEqual(['run', 'stop'])
    expect(web.availability.started).toBe(false)
  })
})
