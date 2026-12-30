import { ErrApplicationClosed, kFeatureConfigure, kFeatureName, type Feature } from '@caffeinejs/application'
import { newNoopLogger, type Logger } from '@caffeinejs/application/logger'
import { Byte } from '@caffeinejs/std/bytes'
import { Second } from '@caffeinejs/std/duration'
import { describe, expect, it, vi } from 'vitest'

import { createWebApplication, type WebApplication } from './application.js'
import { findMyWayMatcher } from './core/matcher/find_my_way.js'
import type { RouteMatcherFactory } from './core/matcher/matcher.js'
import { Router } from './core/routing/programmatic/programmatic.js'
import { type FetchAdapter, fetchAdapter, kHosting } from './core/server/hosting.js'
import { adapter } from './platform/adapter.testkit.js'
import { type HTTPPlugin, type HTTPSetupContext } from './plugin.js'
import { ServerDefinition } from './server_definition.js'
import { ServerSet } from './servers.js'

describe('ServerSet', () => {
  // `named` feeds `app.listeners`, read once every server is built: a partial map would hand out servers that are not.
  it('hands out no named servers until every server is built', () => {
    const servers = new ServerSet([new ServerDefinition(), new ServerDefinition('admin')])

    expect(servers.names).toEqual(['admin'])
    expect(servers.own).toBeUndefined()
    expect(servers.named).toBeUndefined()
  })

  // A configurer that leaves a section out, as `undefined`, does not erase what an earlier one set for it.
  it('keeps a section an earlier .server(...) set when a later one leaves it undefined', async () => {
    const app = createWebApplication({ adapter: adapter() })
      .server(() => ({ bodyLimit: 8 * Byte }))
      .server(() => ({ bodyLimit: undefined }))
      .mount(new Router('/limited').post('/', () => ({ ok: true })))

    try {
      await app.bootstrap()

      const res = await app.request('/limited', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ longer: 'than eight bytes' }),
      })

      expect(res.status).toBe(413)
    } finally {
      await app.close()
    }
  })

  // The `on…` methods and `.use(...)` share one list: a hook runs where it was written.
  it('runs hooks and plugin hooks in the order written', async () => {
    const order: string[] = []
    const fetchApp = createWebApplication()
      .onRequest(() => void order.push('first'))
      .use(({ server: ops }) => {
        ops.onRequest(() => void order.push('plugin'))
      })
      // A feature takes no slot: it leaves the order of the hooks around it as written.
      .install(slotless)
      .onRequest(() => void order.push('last'))
      .mount(new Router('/x').get('/').handler(() => 'x'))

    try {
      await fetchApp.bootstrap()
      await fetchApp.request('/x')
    } finally {
      await fetchApp.close().catch(() => undefined)
    }

    expect(order).toEqual(['first', 'plugin', 'last'])
  })

  // Only an object section merges over the one before it: a list merged by index would keep stale entries. An
  // in-process request comes from 127.0.0.1, which only the first list trusts.
  it('replaces an array section, never merging it', async () => {
    const app = createWebApplication({ adapter: adapter() })
      .server(() => ({ trustProxy: ['10.0.0.1', '127.0.0.1'] }))
      .server(() => ({ trustProxy: ['10.0.0.2'] }))
      .mount(new Router('/h').get('/', ctx => ctx.req.host))

    try {
      await app.bootstrap()

      const res = await app.request('http://localhost/h', { headers: { 'x-forwarded-host': 'proxied.example' } })

      expect(await res.text()).toBe('localhost')
    } finally {
      await app.close()
    }
  })

  // Only `undefined` leaves an earlier section in place: `null` is a value like any other, and the setting refuses it.
  it('takes null as a section that replaces the one before it', async () => {
    const app = createWebApplication({ adapter: adapter() })
      .server(() => ({ handlerTimeout: 5 * Second }))
      .server(() => ({ handlerTimeout: null }) as never)

    try {
      await expect(app.bootstrap()).rejects.toThrow('Cannot set handlerTimeout to "null"')
    } finally {
      await app.close()
    }
  })

  // close() after a failed run() tears down what the boot brought up: an engine whose server never got built too.
  const ON_CLOSE = 'runs the onClose hooks of a server when %s, once close() is called'

  async function runsOnClose(_what: string, build: (closed: string[], boom: Error) => WebApplication): Promise<void> {
    const boom = new Error('boom')
    const closed: string[] = []
    const app = build(closed, boom)

    try {
      await expect(app.run()).rejects.toBe(boom)
    } finally {
      await app.close()
    }

    expect(closed).toEqual(['closed'])
  }

  it.each<[string, (closed: string[], boom: Error) => WebApplication]>([
    [
      'its server callback failed',
      (closed, boom) =>
        createWebApplication({ adapter: adapter() })
          .onClose(() => void closed.push('closed'))
          .serverCallback(() => {
            throw boom
          }),
    ],
    [
      'its onReady failed',
      (closed, boom) =>
        createWebApplication()
          .onReady(() => {
            throw boom
          })
          .onClose(() => void closed.push('closed')),
    ],
  ])(ON_CLOSE, runsOnClose)
})

/** A feature that binds nothing. */
const slotless = {
  get [kFeatureName]() {
    return 'slotless'
  },
  [kFeatureConfigure]() {},
} as Feature

describe('ServerSet teardown', () => {
  // A server plugin that registered holds what it opened until its `onClose` runs: a later plugin failing start-up
  // leaves no engine to run it, so the server's teardown does.
  it("runs the onClose of the plugins that registered when a router's plugin fails start-up", async () => {
    const closed: string[] = []
    const app = createWebApplication({ adapter: adapter() })
      .use(({ server }) => {
        server.onClose(() => void closed.push('server'))
      })
      .mount(
        new Router('/r')
          .use(() => {
            throw new Error('router plugin failed')
          })
          .get('/', () => 'r'),
      )

    const err = await app.bootstrap().catch((err: unknown) => err)
    await app.close()

    expect([(err as Error).message, closed]).toEqual(['router plugin failed', ['server']])
  })

  // A failed start-up closes a router's plugins in the order a normal close would.
  it("runs a router plugin's onClose in reverse after a failed start-up, a nested plugin's first", async () => {
    const closed: string[] = []
    const parent: HTTPPlugin = ({ server }) => {
      server.onClose(() => void closed.push('A'))
      server.use(({ server: inner }) => {
        inner.onClose(() => void closed.push('B'))
        throw new Error('boom')
      })
      server.onClose(() => void closed.push('C'))
    }
    const app = createWebApplication({ adapter: adapter() }).mount(new Router('/r').use(parent).get('/', () => 'r'))

    await expect(app.bootstrap()).rejects.toThrow('boom')
    await app.close()

    expect(closed).toEqual(['B', 'C', 'A'])
  })

  // Every plugin has registered by the time an `onRoute` hook runs, and no engine is there to close them.
  it('runs every onClose, the last one added first, when an onRoute hook fails start-up', async () => {
    const closed: string[] = []
    const boom = new Error('boom')
    const parent: HTTPPlugin = ({ server }) => {
      server.use(({ server: inner }) => {
        inner.onClose(() => void closed.push('nested'))
      })
      server.onClose(() => void closed.push('parent'))
    }
    const app = createWebApplication({ adapter: adapter() })
      .use(parent)
      .onRoute(() => {
        throw boom
      })
      .mount(
        new Router('/r')
          .use(({ server }) => {
            server.onClose(() => void closed.push('router'))
          })
          .get('/', () => 'r'),
      )

    await expect(app.bootstrap()).rejects.toBe(boom)
    await app.close()

    expect(closed).toEqual(['router', 'nested', 'parent'])
  })

  // What an earlier plugin opened may still be in use by the hook that hangs.
  it('holds back the onClose hooks added before one that hangs after a failed start-up, not those after it', async () => {
    const trace: string[] = []
    const started = Promise.withResolvers<void>()
    const held = Promise.withResolvers<void>()
    const last = Promise.withResolvers<void>()
    const boom = new Error('boom')
    const app = createWebApplication({ adapter: adapter() })
      .logger(l => l.disable())
      .shutdown(s => s.drainDelay(0).shutdownTimeout(20 * Second))
      .onClose(() => {
        trace.push('added before')
        last.resolve()
      })
      .onClose(async () => {
        started.resolve()
        await held.promise
        trace.push('hung')
      })
      .onClose(() => void trace.push('added after'))
      .use(() => {
        throw boom
      })
    await expect(app.bootstrap()).rejects.toBe(boom)

    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
    try {
      const closing = app.close()
      await started.promise
      await vi.advanceTimersByTimeAsync(20 * Second)
      await expect(closing).resolves.toBeUndefined()
      expect(trace).toEqual(['added after'])
    } finally {
      vi.useRealTimers()
      held.resolve()
    }

    await last.promise
    expect(trace).toEqual(['added after', 'hung', 'added before'])
  })

  // A plugin that registered its `onClose` before it failed holds what it opened too: its own hook runs, once.
  it('runs the onClose a plugin registered before its own registration failed, once', async () => {
    const closed: string[] = []
    const app = createWebApplication({ adapter: adapter() }).use(({ server }) => {
      server.onClose(() => void closed.push('self'))
      throw new Error('register failed')
    })

    const err = await app.bootstrap().catch((err: unknown) => err)
    await app.close()
    await app.close()

    expect([(err as Error).message, closed]).toEqual(['register failed', ['self']])
  })

  // An adapter may resolve a forced stop only once its transport is gone: the other servers do not wait for that.
  it('forces every server at the budget, even when the first forced stop never settles', async () => {
    const forced: string[] = []
    const hanging: FetchAdapter = {
      [kHosting](settings) {
        const hosting = fetchAdapter[kHosting](settings)
        return {
          ...hosting,
          async serve(engine, context, customize) {
            const server = await hosting.serve(engine, context, customize)
            server.forceTeardown = () => {
              forced.push(context.server.name ?? 'own')
              return new Promise(() => undefined)
            }
            return server
          },
        }
      },
    }
    const app = createWebApplication({ adapter: hanging })
      .logger(l => l.disable())
      .shutdown(s => s.drainDelay(0).shutdownTimeout(100))
      .listener('admin', l => l.mount(new Router('/admin').get('/', () => 'admin')))
      .onClose(() => new Promise(() => undefined))
    await app.bootstrap()

    await expect(app.close()).resolves.toBeUndefined()

    expect(forced.sort()).toEqual(['admin', 'own'])
  })

  // The first server's start outlasts the budget: the listener after it must not open on an application already closed.
  it('starts no listener once the budget is spent, and run() rejects', async () => {
    const started: string[] = []
    const starting = Promise.withResolvers<void>()
    const held = Promise.withResolvers<void>()
    const slow: FetchAdapter = {
      [kHosting](settings) {
        const hosting = fetchAdapter[kHosting](settings)
        return {
          ...hosting,
          async serve(engine, context, customize) {
            const server = await hosting.serve(engine, context, customize)
            server.run = () => {
              started.push(context.server.name ?? 'own')
              starting.resolve()
              return held.promise
            }
            return server
          },
        }
      },
    }
    const app = createWebApplication({ adapter: slow })
      .logger(l => l.disable())
      .shutdown(s => s.drainDelay(0).shutdownTimeout(100))
      .listener('admin', l => l.mount(new Router('/admin').get('/', () => 'admin')))
    const running = app.run().catch((err: unknown) => err)
    await starting.promise

    await expect(app.close()).resolves.toBeUndefined()
    held.resolve()

    expect(await running).toBeInstanceOf(ErrApplicationClosed)
    expect(started).toEqual(['own'])
  })

  // Every close that fails is reported, not the first alone: a failed start-up's close logs what its teardown hit.
  it('reports every onClose that failed after start-up failed', async () => {
    const first = new Error('first')
    const second = new Error('second')
    const failing =
      (failure: Error): HTTPPlugin =>
      ({ server }) => {
        server.onClose(() => {
          throw failure
        })
      }
    const errors = vi.fn()
    const logger: Logger = { ...newNoopLogger(), error: errors }
    const app = createWebApplication({ adapter: adapter() })
      .logger(b => b.use(logger))
      .use(failing(first))
      .use(failing(second))
      .mount(
        new Router('/r')
          .use(() => {
            throw new Error('router plugin failed')
          })
          .get('/', () => 'r'),
      )

    await app.bootstrap().catch(() => undefined)
    await app.close()

    const logged = errors.mock.calls.map(([fields]) => (fields as { err: unknown }).err)
    const aggregate = logged.find((err): err is AggregateError => err instanceof AggregateError)
    expect(aggregate?.errors).toHaveLength(2)
    expect(aggregate?.errors[0]).toBe(second)
    expect(aggregate?.errors[1]).toBe(first)
  })
})

describe('context.server', () => {
  /** A plugin that records what its scoped server says of the server it registers on. */
  function recorder(seen: unknown[]): HTTPPlugin {
    return ({ server }) => {
      seen.push({ basePath: server.basePath, matcher: server.matcher })
    }
  }

  /** A plugin that records the server's name and the scope's prefix. */
  function placer(seen: unknown[]): HTTPPlugin {
    return ({ server }) => {
      seen.push({ name: server.name, basePath: server.basePath, prefix: server.prefix })
    }
  }

  async function serverSeen(build: (seen: unknown[]) => { bootstrap(): Promise<unknown>; close(): Promise<void> }) {
    const seen: unknown[] = []
    const app = build(seen)

    try {
      await app.bootstrap()
    } finally {
      await app.close()
    }

    return seen
  }

  it("reports the base path on the application's own slot", async () => {
    expect(await serverSeen(seen => createWebApplication().basePath('/api').use(recorder(seen)))).toEqual([
      { basePath: '/api', matcher: findMyWayMatcher },
    ])
  })

  it.each([
    ['/api/', '/api'],
    ['/', ''],
  ])('normalizes the base path %s to %s', async (given, expected) => {
    expect(await serverSeen(seen => createWebApplication().basePath(given).use(recorder(seen)))).toEqual([
      { basePath: expected, matcher: findMyWayMatcher },
    ])
  })

  // Every adapter refuses a listen section with a host and no port: replaced rather than merged, run() rejects.
  it('merges an object section over the one before it', async () => {
    const app = createWebApplication({ adapter: adapter() })
      .server(() => ({ listen: { port: 0 } }))
      .server(() => ({ listen: { host: '127.0.0.1' } }))

    try {
      await app.run()

      expect(app.address!.host).toBe('127.0.0.1')
    } finally {
      await app.close()
    }
  })

  it('reports an empty base path when the application set none', async () => {
    expect(await serverSeen(seen => createWebApplication().use(recorder(seen)))).toEqual([
      { basePath: '', matcher: findMyWayMatcher },
    ])
  })

  // A router's plugins register on the server it is mounted on, so they know that server as the server's own do.
  it("reports the server a router's plugin registers on", async () => {
    expect(
      await serverSeen(seen =>
        createWebApplication().mount(
          new Router('/r')
            .use(recorder(seen))
            .get('/')
            .handler(() => 'ok'),
        ),
      ),
    ).toEqual([{ basePath: '', matcher: findMyWayMatcher }])
  })

  // What a plugin builds URLs from: the server it is on, and where its scope starts on that server.
  it('reports the server name and the scope prefix wherever a plugin registers', async () => {
    const seen: unknown[] = []
    const nested = new Router('/n')
      .use(placer(seen))
      .get('/')
      .handler(() => 'ok')
    const app = createWebApplication({ adapter: adapter() })
      .basePath('/api')
      .use(placer(seen))
      .mount(new Router('/r').use(placer(seen)).mount(nested))
      .listener('admin', l => l.use(placer(seen)).mount(new Router('/ops').use(placer(seen)).mount(nested)))

    try {
      await app.bootstrap()
    } finally {
      await app.close()
    }

    expect(seen).toEqual([
      { name: undefined, basePath: '/api', prefix: '' },
      { name: undefined, basePath: '/api', prefix: '/r' },
      { name: undefined, basePath: '/api', prefix: '/r/n' },
      { name: 'admin', basePath: '', prefix: '' },
      { name: 'admin', basePath: '', prefix: '/ops' },
      { name: 'admin', basePath: '', prefix: '/ops/n' },
    ])
  })

  // `.server(...)` builds the server: its context has none, and the type says so.
  it('hands .server(...) a context without a server', async () => {
    const seen: unknown[] = []
    const app = createWebApplication().server(context => {
      seen.push('server' in context)
      return {}
    })

    try {
      await app.bootstrap()
    } finally {
      await app.close()
    }

    expect(seen).toEqual([false])
  })

  it("reports the listener's server on a listener's slot", async () => {
    expect(
      await serverSeen(seen =>
        createWebApplication({ adapter: adapter() })
          .basePath('/api')
          .listener('admin', l => l.use(recorder(seen))),
      ),
    ).toEqual([{ basePath: '', matcher: findMyWayMatcher }])
  })

  // A plugin that asks how the server ranks routes, as staticFiles() does, builds its probe with the server's own
  // matcher.
  it("reports the server's own matcher", async () => {
    const matcher: RouteMatcherFactory = strategies => findMyWayMatcher(strategies)

    expect(
      await serverSeen(seen =>
        createWebApplication()
          .server(() => ({ matcher }))
          .use(recorder(seen)),
      ),
    ).toEqual([{ basePath: '', matcher }])
  })

  // Read on each access: a plugin holding its server sees where it listens once it does, and nothing before.
  it('reports where the server listens once it does', async () => {
    let held: HTTPSetupContext['server'] | undefined
    const app = createWebApplication({ adapter: adapter() })
      .server(() => ({ listen: { host: '127.0.0.1', port: 0 } }))
      .use(({ server }) => {
        held = server
      })
      .mount(new Router('/ping').get('/', () => 'pong'))

    try {
      await app.bootstrap()
      const before = held!.address
      await app.run()
      const address = held!.address!

      const res = await fetch(`http://127.0.0.1:${address.port}/ping`)
      expect([before, address.host, res.status, await res.text()]).toEqual([undefined, '127.0.0.1', 200, 'pong'])
    } finally {
      await app.close()
    }
  })
})

describe('ServerSet onListen', () => {
  const listen = { host: '127.0.0.1', port: 0 }

  /** Resolves once the event loop has turned: whatever a settled promise queued has run. */
  const turned = () => new Promise<void>(resolve => setImmediate(resolve))

  it('runs onListen once every server listens, each with its own address', async () => {
    const seen: Record<string, unknown> = {}
    const done = { own: Promise.withResolvers<void>(), admin: Promise.withResolvers<void>() }
    const app = createWebApplication({ adapter: adapter() })
      .server(() => ({ listen }))
      .onListen(({ server }) => {
        seen.own = server.address
        seen.adminFromOwn = app.listeners.get('admin')!.address
        done.own.resolve()
      })
      .listener('admin', l =>
        l
          .server(() => ({ listen }))
          .onListen(({ server }) => {
            seen.admin = server.address
            done.admin.resolve()
          }),
      )

    try {
      await app.run()
      await Promise.all([done.own.promise, done.admin.promise])

      expect(seen.own).toEqual(app.address)
      expect(seen.admin).toEqual(app.listeners.get('admin')!.address)
      expect(seen.adminFromOwn).toEqual(app.listeners.get('admin')!.address)
      expect(app.address).not.toBeUndefined()
      expect(app.address!.port).not.toBe(app.listeners.get('admin')!.address!.port)
    } finally {
      await app.close()
    }
  })

  it('does not hold run() back for an onListen that has not finished', async () => {
    const started = Promise.withResolvers<void>()
    const held = Promise.withResolvers<void>()
    const app = createWebApplication({ adapter: adapter() })
      .server(() => ({ listen }))
      .onListen(async () => {
        started.resolve()
        await held.promise
      })
      .mount(new Router('/ping').get('/', () => 'pong'))

    try {
      await app.run()
      await started.promise

      const res = await fetch(`${app.address!.origin}/ping`)

      expect(res.status).toBe(200)
    } finally {
      held.resolve()
      await app.close()
    }
  })

  it("runs the onListen of one router's plugin after another's has finished", async () => {
    const trace: string[] = []
    const started = Promise.withResolvers<void>()
    const held = Promise.withResolvers<void>()
    const second = Promise.withResolvers<void>()
    const first: HTTPPlugin = ({ server }) => {
      server.onListen(async () => {
        trace.push('first')
        started.resolve()
        await held.promise
        trace.push('first done')
      })
    }
    const next: HTTPPlugin = ({ server }) => {
      server.onListen(() => {
        trace.push('second')
        second.resolve()
      })
    }
    const app = createWebApplication({ adapter: adapter() })
      .server(() => ({ listen }))
      .mount(new Router('/a').use(first).get('/', () => 'a'))
      .mount(new Router('/b').use(next).get('/', () => 'b'))

    try {
      await app.run()
      await started.promise
      await turned()

      expect(trace).toEqual(['first'])

      held.resolve()
      await second.promise

      expect(trace).toEqual(['first', 'first done', 'second'])
    } finally {
      held.resolve()
      await app.close()
    }
  })

  it('runs the next onListen when one fails', async () => {
    const boom = new Error('boom')
    const second = Promise.withResolvers<void>()
    const errors = vi.fn()
    const logger: Logger = { ...newNoopLogger(), error: errors }
    const app = createWebApplication({ adapter: adapter() })
      .logger(b => b.use(logger))
      .server(() => ({ listen }))
      .onListen(() => {
        throw boom
      })
      .onListen(() => second.resolve())

    try {
      await app.run()
      await second.promise

      expect(errors).toHaveBeenCalledTimes(1)
      expect((errors.mock.calls[0]![0] as { err: unknown }).err).toBe(boom)
    } finally {
      await app.close()
    }
  })

  it('starts no further onListen once the server closes', async () => {
    const started = Promise.withResolvers<void>()
    const held = Promise.withResolvers<void>()
    const finished = Promise.withResolvers<void>()
    const second = vi.fn()
    const app = createWebApplication({ adapter: adapter() })
      .server(() => ({ listen }))
      .onListen(async () => {
        started.resolve()
        await held.promise
        finished.resolve()
      })
      .onListen(second)

    await app.run()
    await started.promise
    await app.close()
    held.resolve()
    await finished.promise
    await turned()

    expect(second).not.toHaveBeenCalled()
  })

  it('runs no onListen after bootstrap() alone', async () => {
    const hook = vi.fn()
    const app = createWebApplication({ adapter: adapter() })
      .onListen(hook)
      .mount(new Router('/ping').get('/', () => 'pong'))

    try {
      await app.bootstrap()
      await app.request('/ping')
      await turned()

      expect(hook).not.toHaveBeenCalled()
    } finally {
      await app.close()
    }
  })

  it('runs no onListen under no adapter', async () => {
    const hook = vi.fn()
    const app = createWebApplication().onListen(hook)

    try {
      await app.run()
      await turned()

      expect(hook).not.toHaveBeenCalled()
    } finally {
      await app.close()
    }
  })
})
