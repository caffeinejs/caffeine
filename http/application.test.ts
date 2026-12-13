import { ErrApplicationNotReady, ErrApplicationStarted } from '@caffeinejs/application'
import { CaffeineIoC, type OnDestroy } from '@caffeinejs/di'
import { Second } from '@caffeinejs/std/duration'
import { afterEach, describe, expect, it, expectTypeOf, vi } from 'vitest'

import { type WebApplication, type WebRunInfo, createWebApplication } from './application.js'
import { ErrConfiguration, Router } from './index.js'
import { adapter, type NodeAdapter } from './platform/adapter.testkit.js'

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

  // Every request hook but `onSend` and `onError` has one function type: a method wired to another point would still
  // compile. Each hook pushes its method's name, and they are added in reverse, so a wrong point changes the trace. The
  // second request ends aborted: its caller cancels the body.
  it('runs each hook at the point its method names', async () => {
    const trace: string[] = []
    let ended = Promise.withResolvers<void>()
    let calls = 0
    const failing = new Router().get('/fail', (): ReadableStream<Uint8Array> => {
      if (++calls === 1) {
        throw new Error('boom')
      }
      // Never ends: the caller cancels it.
      return new ReadableStream<Uint8Array>({ start: c => c.enqueue(new Uint8Array(1)) })
    })
    const fetchApp = createWebApplication({ adapter: adapter() })
      .onClose(() => void trace.push('onClose'))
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
      .onBeforeHandler(() => void trace.push('onBeforeHandler'))
      .onRequest(() => void trace.push('onRequest'))
      .mount(failing)

    try {
      await fetchApp.bootstrap()

      expect((await fetchApp.request('/fail')).status).toBe(500)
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
      'onBeforeHandler',
      'onError',
      'onSend',
      'onResponse',
      'onRequestEnd',
      'onRequest',
      'onBeforeHandler',
      'onSend',
      'onRequestAborted',
      'onRequestEnd',
      'onClose',
    ])
  })
})

describe('WebApplication.close()', () => {
  // The hooks after it still get their turn: whatever it was waiting for may come once the budget is spent.
  it('resolves at the shutdown budget while an onClose hook hangs, and runs the next one once it ends', async () => {
    const trace: string[] = []
    const started = Promise.withResolvers<void>()
    const held = Promise.withResolvers<void>()
    const last = Promise.withResolvers<void>()
    const hanging = createWebApplication({ adapter: adapter() })
      .logger(l => l.disable())
      .shutdown(s => s.drainDelay(0).shutdownTimeout(20 * Second))
      .onClose(async () => {
        started.resolve()
        await held.promise
        trace.push('first')
      })
      .onClose(() => {
        trace.push('second')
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
