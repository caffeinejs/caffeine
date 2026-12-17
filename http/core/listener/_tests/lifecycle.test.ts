import { connect } from 'node:http2'
import { createServer } from 'node:net'

import {
  ErrApplicationNotReady,
  type Feature,
  kFeatureConfigure,
  kFeatureName,
  kFeatureStop,
} from '@caffeinejs/application'
import { newNoopLogger, type LogFn, type Logger } from '@caffeinejs/application/logger'
import { Second } from '@caffeinejs/std/duration'
import { afterEach, describe, expect, it, vi } from 'vitest'

import { createWebApplication, type WebApplication } from '../../../application.js'
import { type HTTPPlugin, Router } from '../../../index.js'
import { adapter, type NodeAdapter } from '../../../platform/adapter.testkit.js'
import { healthProbes } from '../../health/index.js'
import { accepts } from './accepts.js'

/**
 * A listener's lifecycle follows the application's own server: it starts after it — the first listen to
 * complete is the one Watt takes over — and closes after it, so probes and metrics answer while the application
 * drains.
 */

const listener = { host: '127.0.0.1', port: 0 }

const jobs = () => new Router('/jobs').get('/', () => ({ jobs: true }))

/** The application logger, pushing into `listened` the `address` of each line that reports a server listening. */
function recordListening(listened: string[]): Logger {
  const info = ((obj: unknown) => {
    if (typeof obj === 'object' && obj !== null && 'address' in obj) {
      listened.push(String(obj.address))
    }
  }) as LogFn
  const logger: Logger = { ...newNoopLogger(), info, child: () => logger }
  return logger
}

describe('the lifecycle of a listener', () => {
  let app: WebApplication<never, never, unknown, NodeAdapter> | undefined

  afterEach(async () => {
    // A test that failed mid-drain left the drain timer fake and pending: run it, or the close below joins a
    // shutdown that never ends.
    if (vi.isFakeTimers()) {
      await vi.runOnlyPendingTimersAsync()
    }
    vi.useRealTimers()

    await app?.close().catch(() => undefined)
    app = undefined
  })

  it("listens after the application's own server, and closes after it", async () => {
    const events: string[] = []
    const listened: string[] = []
    app = createWebApplication({ adapter: adapter() })
      .logger(b => b.use(recordListening(listened)))
      .listener('admin', l =>
        l
          .server(() => ({ listen: listener }))
          .onClose(() => void events.push('admin closed'))
          .mount(jobs()),
      )
      .server(() => ({ listen: listener }))
      .onClose(() => void events.push('main closed')) as WebApplication<never, never, unknown, NodeAdapter>

    await app.run()
    const origins = [app.address!.origin, app.listeners.get('admin')!.address!.origin]
    await app.close()
    app = undefined

    expect(listened).toEqual(origins)
    expect(events).toEqual(['main closed', 'admin closed'])
  })

  it('drains background work on its owning listener before each close hook', async () => {
    const mainWork = Promise.withResolvers<void>()
    const adminWork = Promise.withResolvers<void>()
    const events: string[] = []

    app = createWebApplication({ adapter: adapter() })
      .listener('admin', l =>
        l
          .server(() => ({ listen: listener }))
          .onClose(() => void events.push('admin closed'))
          .mount(
            jobs(),
            new Router('/background').get('/').handler(ctx => {
              ctx.server.waitUntil!(adminWork.promise)
              return 'admin'
            }),
          ),
      )
      .server(() => ({ listen: listener }))
      .shutdown(s => s.drainDelay(0).shutdownTimeout(5 * Second))
      .onClose(() => void events.push('main closed'))
      .mount(
        new Router('/background').get('/').handler(ctx => {
          ctx.server.waitUntil!(mainWork.promise)
          return 'main'
        }),
      ) as WebApplication<never, never, unknown, NodeAdapter>

    await app.run()
    const admin = app.listeners.get('admin')!
    const mainOrigin = app.address!.origin
    const adminOrigin = admin.address!.origin
    let closing: Promise<void> | undefined

    try {
      expect(await (await app.request('/background')).text()).toBe('main')
      expect(await (await admin.request('/background')).text()).toBe('admin')
      closing = app.close()

      await vi.waitFor(async () => expect(await accepts(mainOrigin)).toBe(false))
      expect(events).toEqual([])
      expect(await accepts(adminOrigin)).toBe(true)
      expect(await (await admin.request('/jobs')).json()).toEqual({ jobs: true })

      mainWork.resolve()
      await vi.waitFor(async () => expect(await accepts(adminOrigin)).toBe(false))
      expect(events).toEqual(['main closed'])
    } finally {
      mainWork.resolve()
      adminWork.resolve()
      await (closing ?? app.close())
    }

    expect(events).toEqual(['main closed', 'admin closed'])
    app = undefined
  })

  it("keeps a listener answering while the application's own server drains, its readiness turning 503", async () => {
    app = createWebApplication({ adapter: adapter() })
      .listener('admin', l => l.server(() => ({ listen: listener })).use(healthProbes()))
      .shutdown(s => s.drainDelay(300)) as WebApplication<never, never, unknown, NodeAdapter>

    await app.run()
    const admin = app.listeners.get('admin')!
    const origin = admin.address!.origin

    expect((await fetch(`${origin}/readyz`)).status).toBe(200)

    // Only the drain timer is faked, so the delay cannot end before the checks below have run. The fetch above
    // built undici's clock on real timers.
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
    const closing = app.close()

    // No await in between: the flip has to be visible on the very next poll, over the listener's own port.
    expect((await fetch(`${origin}/readyz`)).status).toBe(503)
    expect((await fetch(`${origin}/livez`)).status).toBe(200)
    // The fetches above may ride a kept-alive connection: a new one shows the listener still accepts.
    expect(await accepts(origin)).toBe(true)

    await vi.advanceTimersByTimeAsync(300)
    vi.useRealTimers()
    await closing
    expect(await accepts(origin)).toBe(false)
    app = undefined
  })

  it('stops the features only once the requests in flight on a listener are answered', async () => {
    const events: string[] = []
    const handling = Promise.withResolvers<void>()
    const release = Promise.withResolvers<void>()
    const work: Feature = {
      [kFeatureName]: 'work',
      [kFeatureConfigure]() {},
      [kFeatureStop]() {
        events.push('stopped')
      },
    }

    app = createWebApplication({ adapter: adapter() })
      .listener('admin', l =>
        l
          .server(() => ({ listen: listener }))
          .mount(
            jobs(),
            new Router('/held').get('/', async () => {
              handling.resolve()
              await release.promise
              events.push('answered')
              return { ok: true }
            }),
          ),
      )
      .server(() => ({ listen: listener }))
      .install(work) as WebApplication<never, never, unknown, NodeAdapter>

    await app.run()
    const admin = app.listeners.get('admin')!
    const answer = admin.request('/held')
    await handling.promise
    const closing = app.close()
    try {
      await vi.waitFor(async () => expect((await admin.request('/jobs')).status).toBe(503))
      expect(events).toEqual([])
    } finally {
      release.resolve()
    }

    expect((await answer).status).toBe(200)
    await closing
    expect(events).toEqual(['answered', 'stopped'])
    app = undefined
  })

  // A server's teardown hears every server's HTTP/1 responses finish, and acts on its own alone: an HTTP/2 server has
  // no `closeIdleConnections()` to call for a listener's.
  it("keeps an HTTP/1 listener answering while the application's own HTTP/2 server closes", async () => {
    let started!: () => void
    const inFlight = new Promise<void>(resolve => (started = resolve))
    let release!: () => void
    const held = new Promise<void>(resolve => (release = resolve))

    app = createWebApplication({ adapter: adapter() })
      .listener('admin', l => l.server(() => ({ listen: listener })).mount(jobs()))
      .server(() => ({ http2: true, listen: listener }))
      .shutdown(s => s.drainDelay(0).shutdownTimeout(5 * Second))
      .mount(
        new Router('/slow').get('/', async () => {
          started()
          await held
          return { ok: true }
        }),
      ) as WebApplication<never, never, unknown, NodeAdapter>

    await app.run()
    const session = connect(app.address!.origin)
    session.on('error', () => undefined)
    const goaway = new Promise(resolve => session.once('goaway', resolve))
    const stream = session.request({ ':path': '/slow' })
    const status = new Promise(resolve => stream.once('response', headers => resolve(headers[':status'])))
    stream.resume()
    stream.end()
    await inFlight

    const closed = app.close()
    // The session closing is the own server's teardown under way.
    await goaway
    const jobsResponse = await fetch(`${app.listeners.get('admin')!.address!.origin}/jobs`)
    release()

    expect(jobsResponse.status).toBe(200)
    expect(await status).toBe(200)
    await expect(closed).resolves.toBeUndefined()
    session.close()
    app = undefined
  })

  it('cuts an overrunning request on a listener once the shutdown budget runs out', async () => {
    let started!: () => void
    const inFlight = new Promise<void>(resolve => (started = resolve))
    let release!: () => void
    const held = new Promise<void>(resolve => (release = resolve))

    app = createWebApplication({ adapter: adapter() })
      .listener('admin', l =>
        l
          .server(() => ({ listen: listener }))
          .mount(
            new Router('/slow').get('/', async () => {
              started()
              await held
              return { ok: true }
            }),
          ),
      )
      .shutdown(s => s.drainDelay(0).shutdownTimeout(200)) as WebApplication<never, never, unknown, NodeAdapter>

    await app.run()
    const origin = app.listeners.get('admin')!.address!.origin
    const request = fetch(`${origin}/slow`).catch((error: unknown) => error)
    await inFlight

    const error = await app.close().catch((error: unknown) => error)

    expect(error).toBeUndefined()
    expect(await accepts(origin)).toBe(false)
    expect(await request).toBeInstanceOf(Error)

    release()
    app = undefined
  })

  it("runs a listener's onClose once when the application's own server spent the whole shutdown budget", async () => {
    const events: string[] = []
    const started = Promise.withResolvers<void>()
    const held = Promise.withResolvers<void>()
    const adminClosed = Promise.withResolvers<void>()

    app = createWebApplication({ adapter: adapter() })
      .listener('admin', l =>
        l
          .server(() => ({ listen: listener }))
          .onClose(() => {
            events.push('admin closed')
            adminClosed.resolve()
          }),
      )
      .server(() => ({ listen: listener }))
      .shutdown(s => s.drainDelay(0).shutdownTimeout(200))
      .onClose(() => void events.push('main closed'))
      .mount(
        new Router('/slow').get('/', async () => {
          started.resolve()
          await held.promise
          return { ok: true }
        }),
      ) as WebApplication<never, never, unknown, NodeAdapter>

    await app.run()
    const request = fetch(`${app.address!.origin}/slow`).catch(() => undefined)
    await started.promise

    await expect(app.close()).resolves.toBeUndefined()
    await adminClosed.promise

    expect(events).toEqual(['main closed', 'admin closed'])
    held.resolve()
    await request
    app = undefined
  })

  // A server that cannot close is reported, and the rest are closed all the same.
  describe('a server that cannot close', () => {
    /** A plugin whose server fails to close with `failure`, once it has stopped listening. */
    const failingToClose =
      (failure: Error): HTTPPlugin =>
      ({ server }) => {
        server.onClose(() => {
          throw failure
        })
      }

    it('reports a listener that cannot close, the others closed all the same', async () => {
      const failure = new Error('admin cannot close')

      app = createWebApplication({ adapter: adapter() })
        .listener('admin', l =>
          l
            .server(() => ({ listen: listener }))
            .use(failingToClose(failure))
            .mount(jobs()),
        )
        .server(() => ({ listen: listener })) as WebApplication<never, never, unknown, NodeAdapter>

      await app.run()
      const origins = [app.address!.origin, app.listeners.get('admin')!.address!.origin]

      const error = await app.close().catch((error: unknown) => error)

      expect(error).toBeInstanceOf(AggregateError)
      expect((error as AggregateError).errors).toHaveLength(1)
      expect((error as AggregateError).errors[0]).toBe(failure)
      expect(await Promise.all(origins.map(accepts))).toEqual([false, false])
      app = undefined
    })

    it("reports every server that cannot close together, the application's own first", async () => {
      const ownFailure = new Error('own cannot close')
      const adminFailure = new Error('admin cannot close')

      app = createWebApplication({ adapter: adapter() })
        .listener('admin', l =>
          l
            .server(() => ({ listen: listener }))
            .use(failingToClose(adminFailure))
            .mount(jobs()),
        )
        .server(() => ({ listen: listener }))
        .use(failingToClose(ownFailure)) as WebApplication<never, never, unknown, NodeAdapter>

      await app.run()

      const error = await app.close().catch((error: unknown) => error)
      const closing = (error as AggregateError).errors[0] as AggregateError

      expect(closing).toBeInstanceOf(AggregateError)
      expect(closing.message).toBe('Cannot close every server')
      expect(closing.errors).toHaveLength(2)
      expect(closing.errors[0]).toBe(ownFailure)
      expect(closing.errors[1]).toBe(adminFailure)
      app = undefined
    })
  })

  it('has no listeners to reach before bootstrap, and none when none was installed', async () => {
    app = createWebApplication({ adapter: adapter() })

    expect(() => app!.listeners).toThrow(ErrApplicationNotReady)

    await app.bootstrap()

    expect(app.listeners.size).toBe(0)
  })

  it('starts each listener on its own settings, whatever run() is given', async () => {
    const free = await new Promise<number>(resolve => {
      const probe = createServer().listen(0, '127.0.0.1', () => {
        const { port } = probe.address() as { port: number }
        probe.close(() => resolve(port))
      })
    })

    app = createWebApplication({ adapter: adapter() }).listener('admin', l =>
      l.server(() => ({ listen: listener })).mount(jobs()),
    ) as WebApplication<never, never, unknown, NodeAdapter>

    // Handed to the listener as well, the port would be taken twice and run() would reject.
    await app.run({ host: '127.0.0.1', port: free })

    expect(app.address!.port).toBe(free)
    expect(app.listeners.get('admin')!.address!.port).not.toBe(free)
  })

  it('answers an injected request on a listener, with nothing listening', async () => {
    app = createWebApplication({ adapter: adapter() }).listener('admin', l =>
      l.server(() => ({ listen: listener })).mount(jobs()),
    ) as WebApplication<never, never, unknown, NodeAdapter>

    await app.bootstrap()
    const admin = app.listeners.get('admin')!

    expect(admin.address).toBeUndefined()
    expect(await (await admin.request('/jobs')).json()).toEqual({ jobs: true })
    expect((await app.request('/jobs')).status).toBe(404)
  })
})
