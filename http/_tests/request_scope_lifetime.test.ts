import { Readable } from 'node:stream'

import { newNoopLogger } from '@caffeinejs/application/logger'
import { CaffeineIoC, ContextStorage, Scopes } from '@caffeinejs/di'
import { describe, expect, it, vi } from 'vitest'

import { createWebApplication } from '../application.js'
import { Router } from '../index.js'
import { adapter } from '../platform/adapter.testkit.js'

/** The request scope lives as long as the response, not as long as the handler's promise. */
describe('request scope lifetime', () => {
  /** A fresh class per test, so ids and teardowns are never shared between them. */
  function fixture() {
    let created = 0
    const teardowns: number[] = []
    let notify: () => void = () => {}

    class Session {
      readonly id = ++created
      destroyed = false
    }

    function newApp() {
      const container = new CaffeineIoC()
      container.bind(Session, t =>
        t
          .toSelf()
          .lifetime(Scopes.REQUEST)
          .preDestroy(session => {
            session.destroyed = true
            teardowns.push(session.id)
            notify()
          }),
      )
      return createWebApplication({ adapter: adapter(), container })
    }

    /** Resolves on the next teardown: call it before the request that should trigger one. */
    function nextTeardown() {
      return new Promise<void>(resolve => {
        notify = resolve
      })
    }

    return { Session, teardowns, newApp, nextTeardown }
  }

  it('keeps the request scope alive across an await in the handler', async () => {
    const { Session, newApp } = fixture()

    const router = new Router('/scope-await')
    router
      .get('/')
      .inject(i => ({ session: i.provide(Session) }))
      .handler(async (_ctx, deps) => {
        const first = deps.session.get()
        await new Promise(resolve => setTimeout(resolve, 10))
        const second = deps.session.get()

        return { same: first === second, destroyed: first.destroyed }
      })

    const app = newApp().mount(router)
    await app.bootstrap()

    const res = await app.request('/scope-await')

    expect(res.status).toBe(200)
    expect(await res.json()).toEqual({ same: true, destroyed: false })

    await app.close()
  })

  it('ends the request, and settles next, though the context storage fails as the scope ends', async () => {
    const { Session, newApp } = fixture()
    const thrown = new Error('no frame')
    const error = vi.fn()
    const over = Promise.withResolvers<void>()
    const router = new Router('/scope-fails')
    router
      .get('/')
      .inject(i => ({ session: i.provide(Session) }))
      .handler((_ctx, deps) => String(deps.session.get().id))
    const app = newApp()
      .logger(b => b.use({ ...newNoopLogger(), error }))
      .onRequestEnd(() => {
        vi.spyOn(app.container.get(ContextStorage), 'run').mockImplementationOnce(() => {
          throw thrown
        })
      })
      .wrap(() => async next => {
        await next()
        over.resolve()
      })
      .mount(router)
    await app.bootstrap()

    const res = await app.request('/scope-fails')
    const text = await res.text()
    await over.promise
    await app.close()

    expect([res.status, text]).toEqual([200, '1'])
    expect(error).toHaveBeenCalledTimes(1)
    expect((error.mock.calls[0]![0] as { err: unknown }).err).toBe(thrown)
  })

  it('keeps the request scope alive while the response streams', async () => {
    const { Session, teardowns, newApp, nextTeardown } = fixture()

    const router = new Router('/scope-stream')
    router
      .get('/')
      .inject(i => ({ session: i.provide(Session) }))
      .handler((_ctx, deps) => {
        const handlerSession = deps.session.get()
        let pushed = 0

        // Every chunk is produced from a timer, so all of them are written long after the handler returned
        // this stream to the adapter. Each one re-resolves, so a scope that was torn down in between shows up
        // as a different instance.
        return new Readable({
          read() {
            if (pushed === 3) {
              this.push(null)
              return
            }

            pushed++
            setTimeout(() => {
              const session = deps.session.get()
              this.push(`${session.id}:${session.destroyed}:${session === handlerSession}\n`)
            }, 5)
          },
        })
      })

    const app = newApp().mount(router)
    await app.bootstrap()

    const teardown = nextTeardown()
    const res = await app.request('/scope-stream')

    expect(res.status).toBe(200)
    expect(await res.text()).toBe('1:false:true\n1:false:true\n1:false:true\n')

    // And the instance the stream used is destroyed once the response is over — not left behind because the
    // scope had already ended when it was created.
    await teardown

    expect(teardowns).toEqual([1])

    await app.close()
  })

  it('destroys the request scope once, after the response, and gives the next request a new one', async () => {
    const { Session, teardowns, newApp, nextTeardown } = fixture()

    const router = new Router('/scope-once')
    router
      .get('/')
      .inject(i => ({ session: i.provide(Session) }))
      .handler((_ctx, deps) => ({ id: deps.session.get().id }))

    const app = newApp().mount(router)
    await app.bootstrap()

    let teardown = nextTeardown()
    expect(await (await app.request('/scope-once')).json()).toEqual({ id: 1 })
    await teardown
    expect(teardowns).toEqual([1])

    teardown = nextTeardown()
    expect(await (await app.request('/scope-once')).json()).toEqual({ id: 2 })
    await teardown
    expect(teardowns).toEqual([1, 2])

    await app.close()
  })

  it('runs onResponse and destroys the request scope while registered work is pending', async () => {
    const { Session, teardowns, newApp, nextTeardown } = fixture()
    const gate = Promise.withResolvers<void>()
    const events: string[] = []
    const work = gate.promise.then(() => void events.push('background settled'))
    const router = new Router('/scope-background')
    router
      .get('/')
      .inject(i => ({ session: i.provide(Session) }))
      .handler((ctx, deps) => {
        const waitUntil = ctx.server.waitUntil!
        waitUntil(work)
        return { id: deps.session.get().id }
      })

    const app = newApp()
      .onResponse(() => void events.push('response'))
      .onClose(() => void events.push('closed'))
      .mount(router)
    await app.bootstrap()

    try {
      const teardown = nextTeardown()
      const res = await app.request('/scope-background')

      expect(res.status).toBe(200)
      expect(await res.json()).toEqual({ id: 1 })
      await teardown
      expect(teardowns).toEqual([1])
      expect(events).toEqual(['response'])
    } finally {
      gate.resolve()
      await app.close()
    }

    expect(events).toEqual(['response', 'background settled', 'closed'])
    expect(teardowns).toEqual([1])
  })

  it('destroys the request scope when the handler throws', async () => {
    const { Session, teardowns, newApp, nextTeardown } = fixture()

    const router = new Router('/scope-throws')
    router
      .get('/')
      .inject(i => ({ session: i.provide(Session) }))
      .handler((_ctx, deps) => {
        deps.session.get()
        throw new Error('handler failed')
      })

    const app = newApp().mount(router)
    await app.bootstrap()

    const teardown = nextTeardown()
    const res = await app.request('/scope-throws')

    expect(res.status).toBe(500)

    await teardown

    expect(teardowns).toEqual([1])

    await app.close()
  })

  // The scope ends once the response is out, so a teardown that fails can no longer touch it: it is logged as an
  // error, with every failure in it, and the client still has its answer.
  it('logs a request scope that cannot be torn down, and still answers', async () => {
    const error = vi.fn()

    class Session {
      readonly id = 1
    }
    const container = new CaffeineIoC()
    container.bind(Session, t =>
      t
        .toSelf()
        .lifetime(Scopes.REQUEST)
        .preDestroy(() => {
          throw new Error('cannot close the session')
        }),
    )

    const router = new Router('/scope-teardown-fails')
    router
      .get('/')
      .inject(i => ({ session: i.provide(Session) }))
      .handler((_ctx, deps) => ({ id: deps.session.get().id }))

    const app = createWebApplication({ adapter: adapter(), container })
      .logger(b => b.use({ ...newNoopLogger(), error }))
      .mount(router)
    await app.bootstrap()

    const res = await app.request('/scope-teardown-fails')

    expect(res.status).toBe(200)
    expect(await res.json()).toEqual({ id: 1 })
    await vi.waitFor(() =>
      expect(error).toHaveBeenCalledWith(
        expect.objectContaining({ err: expect.any(AggregateError) }),
        'Cannot tear down the request scope',
      ),
    )

    await app.close()
  })
})
