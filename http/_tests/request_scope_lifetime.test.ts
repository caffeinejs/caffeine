import { Readable } from 'node:stream'

import { newNoopLogger } from '@caffeinejs/application/logger'
import { CaffeineIoC, type ContextKey, ContextStorage, type ExecutionContext, Scopes } from '@caffeinejs/di'
import { describe, expect, it, vi } from 'vitest'

import { createWebApplication } from '../application.js'
import { type IContext, Router } from '../index.js'
import { adapter } from '../platform/adapter.testkit.js'

/**
 * The request scope has to live as long as the response, not as long as the handler's promise. Everything here
 * resolves a request-scoped binding *after* the handler settled — through an await, through a stream still
 * being piped — which is exactly what a scope torn down with the handler cannot serve.
 */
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

    /** Resolves on the next teardown. Call it before the request that should trigger one. */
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

  // The request scope's destroy hooks still belong to the request: it stays in its frame until they are done, and goes
  // then, whether they fail, and whether the line that reports the failure can be logged.
  it.each([
    ['succeeds', false, false],
    ['throws', true, false],
    ['throws, with a logger that throws too', true, true],
  ])(
    'keeps the request in its frame until an async destroy hook that %s has finished, then lets it go',
    async (_case, fails, loggerFails) => {
      const held = Promise.withResolvers<void>()
      const finished = Promise.withResolvers<void>()
      const slot = {} as { key: ContextKey<IContext>; store: ContextStorage }
      let served: unknown
      let during: unknown
      let frame: ExecutionContext | undefined

      class Session {
        readonly id = 1
      }
      const container = new CaffeineIoC()
      container.bind(Session, t =>
        t
          .toSelf()
          .lifetime(Scopes.REQUEST)
          .preDestroy(async () => {
            try {
              await held.promise
              during = slot.store.getStore()?.get(slot.key)
              frame = slot.store.getStore()
              if (fails) {
                throw new Error('cannot close the session')
              }
            } finally {
              finished.resolve()
            }
          }),
      )
      const error = vi.fn(() => {
        if (loggerFails) {
          throw new Error('log transport failed')
        }
      })

      const router = new Router('/scope-teardown-waits')
      router
        .get('/')
        .inject(i => ({ session: i.provide(Session) }))
        .handler((ctx, deps) => {
          served = ctx
          return { id: deps.session.get().id }
        })

      const app = createWebApplication({ adapter: adapter(), container })
        .logger(b => b.use({ ...newNoopLogger(), error }))
        .use({
          register({ server, container: kit }) {
            slot.key = server.contextKey
            slot.store = kit.get(ContextStorage)
          },
        })
        .mount(router)
      await app.bootstrap()

      try {
        expect((await app.request('/scope-teardown-waits')).status).toBe(200)
        held.resolve()
        await finished.promise
        await new Promise(resolve => setImmediate(resolve))

        expect(during).toBe(served)
        expect(frame!.get(slot.key)).toBe(undefined)
      } finally {
        held.resolve()
        await app.close()
      }
    },
  )
})
