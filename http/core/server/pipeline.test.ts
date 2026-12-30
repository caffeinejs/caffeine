import { AsyncLocalStorage } from 'node:async_hooks'

import { newNoopLogger, type Logger } from '@caffeinejs/application/logger'
import { Millisecond } from '@caffeinejs/std/duration'
import { afterEach, describe, expect, it, vi } from 'vitest'

import { createWebApplication, type WebApplication } from '../../application.js'
import type { IContext } from '../../context.js'
import { Catch } from '../../decorators/index.js'
import { ErrConfiguration } from '../error/common.js'
import type { ErrorHandler } from '../error/handler.js'
import type { RequestWrapper } from '../lifecycle/lifecycle.js'
import { Router } from '../routing/programmatic/programmatic.js'

type App = WebApplication<any, any, any>
let app: App | undefined

afterEach(async () => {
  vi.useRealTimers()
  await app?.close().catch(() => undefined)
  app = undefined
})

const tick = (): Promise<void> => new Promise(resolve => setImmediate(resolve))

async function serve(router: Router<any, any, any, any, any>, configure: (app: App) => App = a => a): Promise<App> {
  app = configure(createWebApplication().mount(router))
  await app.bootstrap()
  return app
}

// A global error handler that keeps what it caught, once `held` lets it answer.
function catching(caught: unknown[], held: Promise<void> = Promise.resolve()): new () => ErrorHandler<Error> {
  @Catch(Error)
  class Catching implements ErrorHandler<Error> {
    async handle(ctx: IContext, err: Error): Promise<string> {
      caught.push(err)
      await held
      ctx.status(418)
      return 'handled'
    }
  }
  return Catching
}

describe('what wrap() returns', () => {
  it('is called once around all of the request, and next settles once its last hook has run', async () => {
    const order: string[] = []
    const over = Promise.withResolvers<void>()
    const note = (what: string) => async (): Promise<void> => {
      await tick()
      order.push(what)
    }
    const served = await serve(
      new Router('/s').get('/').handler(async () => {
        await tick()
        order.push('handler')
        return 'ok'
      }),
      a =>
        a
          .onRequest(note('onRequest'))
          .onSend(note('onSend'))
          .onResponse(note('onResponse'))
          .onRequestEnd(note('onRequestEnd'))
          .wrap(() => async next => {
            order.push('in')
            await next()
            order.push('out')
            over.resolve()
          }),
    )

    expect(await (await served.request('/s')).text()).toBe('ok')
    await over.promise

    expect(order).toEqual(['in', 'onRequest', 'handler', 'onSend', 'onResponse', 'onRequestEnd', 'out'])
  })

  it('runs the rest once, however often next is called, and each call settles with it', async () => {
    const handler = vi.fn(() => 'ok')
    const over = Promise.withResolvers<void>()
    const served = await serve(new Router('/s').get('/').handler(handler), a =>
      a.wrap(() => async next => {
        await Promise.all([next(), next()])
        await next()
        over.resolve()
      }),
    )

    expect(await (await served.request('/s')).text()).toBe('ok')
    await over.promise

    expect(handler).toHaveBeenCalledTimes(1)
  })

  it('gets the same promise from every call to next, the request over or not', async () => {
    const same: boolean[] = []
    const over = Promise.withResolvers<void>()
    const served = await serve(
      new Router('/s').get('/').handler(() => 'ok'),
      a =>
        a.wrap(() => async next => {
          const first = next()
          same.push(next() === first)
          await first
          same.push(next() === first)
          over.resolve()
        }),
    )

    await served.request('/s')
    await over.promise

    expect(same).toEqual([true, true])
  })

  it.each(['its client leaves', 'a forced close cuts it'])(
    'sees next settle, and not reject, after the last hook of a request that ends as %s',
    async how => {
      const order: string[] = []
      const started = Promise.withResolvers<void>()
      const ended = Promise.withResolvers<void>()
      const client = new AbortController()
      const served = await serve(
        new Router('/s').get('/').handler(ctx => {
          started.resolve()
          return new Promise<never>((_resolve, reject) => {
            ctx.signal.addEventListener('abort', () => reject(ctx.signal.reason))
          })
        }),
        a =>
          a
            .shutdown((s: any) => s.shutdownTimeout(20 * Millisecond))
            .onRequestAborted(async () => {
              await tick()
              order.push('onRequestAborted')
            })
            .onRequestEnd(async () => {
              await tick()
              order.push('onRequestEnd')
              ended.resolve()
            })
            .wrap(
              () => next =>
                next().then(
                  () => void order.push('settled'),
                  () => void order.push('rejected'),
                ),
            ),
      )

      const pending = Promise.resolve(served.request('/s', { signal: client.signal })).catch(() => undefined)
      await started.promise
      if (how === 'its client leaves') {
        client.abort()
      } else {
        await served.close().catch(() => undefined)
      }
      await pending
      await ended.promise
      await tick()

      expect(order).toEqual(['onRequestAborted', 'onRequestEnd', 'settled'])
    },
  )

  it('nests the first added outermost, and what an onRequest hook returns inside them', async () => {
    const order: string[] = []
    const around =
      (name: string): (() => RequestWrapper) =>
      () =>
      async next => {
        order.push(`${name} in`)
        await next()
        order.push(`${name} out`)
      }
    const over = Promise.withResolvers<void>()
    const served = await serve(
      new Router('/s').get('/').handler(() => 'ok'),
      a =>
        a
          .onRequest(around('hook'))
          .wrap(() => next => next().finally(over.resolve))
          .wrap(around('first'))
          .wrap(around('second')),
    )

    await served.request('/s')
    await over.promise

    expect(order).toEqual(['first in', 'second in', 'hook in', 'hook out', 'second out', 'first out'])
  })

  it('is around a request refused before it is routed', async () => {
    const statuses: number[] = []
    const over = Promise.withResolvers<void>()
    const served = await serve(
      new Router('/s').get('/').handler(() => 'ok'),
      a =>
        a.wrap(ctx => async next => {
          await next()
          statuses.push(ctx.statusCode)
          over.resolve()
        }),
    )

    expect((await served.request('/s/%zz')).status).toBe(400)
    await over.promise

    expect(statuses).toEqual([400])
  })

  it('may answer instead of calling next: no later hook runs, nor the handler', async () => {
    const later = vi.fn()
    const served = await serve(new Router('/s').get('/').handler(later), a =>
      a.onRequest(later).wrap(ctx => async () => {
        await tick()
        ctx.status(403).body('no')
      }),
    )

    const res = await served.request('/s')

    expect([res.status, await res.text()]).toEqual([403, 'no'])
    expect(later).toHaveBeenCalledTimes(0)
  })

  it.each<[string, (ctx: IContext) => RequestWrapper]>([
    [
      'at once',
      ctx => next => {
        ctx.body('early')
        return next()
      },
    ],
    [
      'once it has waited',
      ctx => async next => {
        await tick()
        ctx.body('early')
        await next()
      },
    ],
  ])('runs nothing more when it answers %s and then returns next()', async (_when, wrap) => {
    const handler = vi.fn(() => 'ok')
    const served = await serve(new Router('/s').get('/').handler(handler), a => a.wrap(wrap))

    expect(await (await served.request('/s')).text()).toBe('early')
    expect(handler).toHaveBeenCalledTimes(0)
  })

  it('fails the request when it neither calls next nor answers, and a later call to next starts nothing', async () => {
    const caught: unknown[] = []
    const handler = vi.fn(() => 'ok')
    let late!: () => Promise<void>
    const served = await serve(new Router('/s').get('/').handler(handler), a =>
      a
        .errorHandling((e: any) => e.globalHandlers(catching(caught)))
        .wrap(() => async next => {
          late = next
        }),
    )

    const res = await served.request('/s')
    await late()

    expect([res.status, await res.text()]).toEqual([418, 'handled'])
    expect(caught).toHaveLength(1)
    expect(caught[0]).toBeInstanceOf(ErrConfiguration)
    expect(handler).toHaveBeenCalledTimes(0)
  })

  it.each(['throws', 'waits, then throws'])('fails the request when it %s before it calls next', async how => {
    const thrown = new Error('boom')
    const caught: unknown[] = []
    const served = await serve(
      new Router('/s').get('/').handler(() => 'ok'),
      a =>
        a
          .errorHandling((e: any) => e.globalHandlers(catching(caught)))
          .wrap(() => {
            const throws = (): never => {
              throw thrown
            }
            return how === 'throws' ? throws : () => tick().then(throws)
          }),
    )

    expect((await served.request('/s')).status).toBe(418)
    expect(caught).toHaveLength(1)
    expect(caught[0]).toBe(thrown)
  })

  it('may wait before it calls next: the timeout of the route covers the wait, and the handler never starts', async () => {
    const held = Promise.withResolvers<void>()
    const handler = vi.fn(() => 'ok')
    const served = await serve(
      new Router('/s')
        .get('/')
        .timeout(50 * Millisecond)
        .handler(handler),
      a =>
        a.wrap(() => async next => {
          await held.promise
          await next()
        }),
    )
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })

    const pending = served.request('/s')
    await vi.advanceTimersByTimeAsync(50)
    const res = await pending
    held.resolve()
    await tick()

    expect(res.status).toBe(503)
    expect(handler).toHaveBeenCalledTimes(0)
  })

  it('still times a route whose wrapper waited before it called next', async () => {
    const served = await serve(
      new Router('/s')
        .get('/')
        .timeout(50 * Millisecond)
        .handler(() => new Promise<never>(() => undefined)),
      a =>
        a
          .onRequest(() => tick())
          .wrap(() => async next => {
            await tick()
            await next()
          }),
    )

    expect((await served.request('/s')).status).toBe(503)
  })

  it('has its wait before next counted in the timeout of the route', async () => {
    const served = await serve(
      new Router('/s')
        .get('/')
        .timeout(50 * Millisecond)
        .handler(() => new Promise<never>(() => undefined)),
      a =>
        a.wrap(() => async next => {
          await new Promise(resolve => setTimeout(resolve, 30))
          await next()
        }),
    )
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'performance'] })
    let status: number | undefined

    void Promise.resolve(served.request('/s')).then(res => (status = res.status))
    await vi.advanceTimersByTimeAsync(49)
    expect(status).toBe(undefined)
    await vi.advanceTimersByTimeAsync(1)

    expect(status).toBe(503)
  })

  it('leaves an answer given in time alone, though it waited before next and an onSend hook outlasts the timeout', async () => {
    const wrapping = Promise.withResolvers<void>()
    const sending = Promise.withResolvers<void>()
    const held = Promise.withResolvers<void>()
    const served = await serve(
      new Router('/s')
        .get('/')
        .timeout(50 * Millisecond)
        .onSend(async () => {
          sending.resolve()
          await held.promise
        })
        .handler(() => 'ok'),
      a =>
        a.wrap(() => async next => {
          await wrapping.promise
          await next()
        }),
    )
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })

    const pending = served.request('/s')
    wrapping.resolve()
    await sending.promise
    await vi.advanceTimersByTimeAsync(50)
    held.resolve()
    const res = await pending

    expect([res.status, await res.text()]).toEqual([200, 'ok'])
  })

  it('starts nothing when it calls next after a forced close cut the request, and next still settles', async () => {
    const handler = vi.fn(() => 'ok')
    const waiting = Promise.withResolvers<void>()
    const held = Promise.withResolvers<void>()
    const settled = Promise.withResolvers<string>()
    const served = await serve(new Router('/s').get('/').handler(handler), a =>
      a
        .shutdown((s: any) => s.shutdownTimeout(20 * Millisecond))
        .wrap(() => async next => {
          waiting.resolve()
          await held.promise
          await next().then(
            () => settled.resolve('settled'),
            () => settled.resolve('rejected'),
          )
        }),
    )

    const pending = Promise.resolve(served.request('/s')).then(
      () => 'answered',
      () => 'failed',
    )
    await waiting.promise
    await served.close().catch(() => undefined)
    held.resolve()

    expect(await pending).toBe('failed')
    expect(await settled.promise).toBe('settled')
    expect(handler).toHaveBeenCalledTimes(0)
  })

  it('is logged, and asks no other error handler, when it throws while one answers', async () => {
    const failed = new Error('the handler failed')
    const thrown = new Error('boom')
    const caught: unknown[] = []
    const held = Promise.withResolvers<void>()
    const wrapped = Promise.withResolvers<void>()
    const error = vi.fn()
    const served = await serve(
      new Router('/s').get('/').handler(() => {
        throw failed
      }),
      a =>
        a
          .logger((b: any) => b.use({ ...newNoopLogger(), error }))
          .errorHandling((e: any) => e.globalHandlers(catching(caught, held.promise)))
          .wrap(() => async next => {
            void next()
            await wrapped.promise
            throw thrown
          }),
    )

    const pending = served.request('/s')
    wrapped.resolve()
    await tick()
    held.resolve()
    const res = await pending

    expect([res.status, await res.text()]).toEqual([418, 'handled'])
    expect(caught).toHaveLength(1)
    expect(caught[0]).toBe(failed)
    expect(error).toHaveBeenCalledTimes(1)
    expect((error.mock.calls[0]![0] as { err: unknown }).err).toBe(thrown)
  })

  it('keeps the answer when it throws after next once the request is answered, and logs it once', async () => {
    const thrown = new Error('boom')
    const error = vi.fn()
    const logger: Logger = { ...newNoopLogger(), error }
    const failed = Promise.withResolvers<void>()
    error.mockImplementation(() => failed.resolve())
    const served = await serve(
      new Router('/s').get('/').handler(() => 'ok'),
      a =>
        a
          .logger((b: any) => b.use(logger))
          .wrap(() => async next => {
            await next()
            throw thrown
          }),
    )

    const res = await served.request('/s')
    await failed.promise

    expect([res.status, await res.text()]).toEqual([200, 'ok'])
    expect(error).toHaveBeenCalledTimes(1)
    expect((error.mock.calls[0]![0] as { err: unknown }).err).toBe(thrown)
  })

  const store = new AsyncLocalStorage<string>()

  it.each<[string, (ctx: IContext, listen: () => void) => RequestWrapper]>([
    [
      'its hook',
      (_ctx, listen) => {
        listen()
        return next => store.run('in', next)
      },
    ],
    [
      'the function itself',
      (_ctx, listen) => next => {
        listen()
        return store.run('in', next)
      },
    ],
  ])('is around what listens for the client leaving, though %s listened first', async (_who, wrap) => {
    const started = Promise.withResolvers<void>()
    const held = Promise.withResolvers<void>()
    const told = Promise.withResolvers<void>()
    const seen: Array<[who: string, where: string | undefined]> = []
    const signals: AbortSignal[] = []
    const client = new AbortController()
    const listen = (who: string, ctx: IContext): void => {
      signals.push(ctx.signal)
      ctx.signal.addEventListener('abort', () => seen.push([who, store.getStore()]))
    }
    const served = await serve(
      new Router('/s').get('/').handler(async ctx => {
        listen('handler', ctx)
        ctx.signal.addEventListener('abort', () => told.resolve())
        started.resolve()
        await held.promise
      }),
      a => a.wrap(ctx => wrap(ctx, () => listen('wrapper', ctx))),
    )

    const pending = Promise.resolve(served.request('/s', { signal: client.signal })).catch(() => undefined)
    await started.promise
    client.abort()
    await told.promise
    held.resolve()
    await pending

    expect(seen).toEqual([
      ['wrapper', 'in'],
      ['handler', 'in'],
    ])
    expect(signals[1]).toBe(signals[0])
  })

  it('is no function another hook returns: what an onBeforeHandler hook returns is ignored', async () => {
    const returned = vi.fn()
    const served = await serve(
      new Router('/s')
        .get('/')
        .onBeforeHandler((() => returned) as never)
        .handler(() => 'ok'),
    )

    expect(await (await served.request('/s')).text()).toBe('ok')
    expect(returned).toHaveBeenCalledTimes(0)
  })
})

describe('a request', () => {
  it('goes out with the first answer once its timeout fired, though its error handler still works', async () => {
    const late = Promise.withResolvers<void>()
    const wrote = Promise.withResolvers<void>()
    const held = Promise.withResolvers<void>()
    const served = await serve(
      new Router('/s')
        .get('/')
        .timeout(50 * Millisecond)
        .handler(async ctx => {
          await late.promise
          ctx.status(200).body('late')
          wrote.resolve()
        }),
      a => a.errorHandling((e: any) => e.globalHandlers(catching([], held.promise))),
    )
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })

    const pending = served.request('/s')
    await vi.advanceTimersByTimeAsync(50)
    late.resolve()
    await wrote.promise
    held.resolve()
    const res = await pending

    expect(await res.text()).toBe('late')
  })

  it.each([
    ['answers with text', 200],
    ['answers with no body', 200],
    ['throws', 500],
    ['is cut by a forced close', undefined],
  ])('lets go once of each stream its onSend hooks replaced when the last of them %s', async (what, status) => {
    const cancelled: string[] = []
    const stream = (name: string): ReadableStream<Uint8Array> =>
      new ReadableStream({
        start: controller => controller.enqueue(new Uint8Array([1])),
        cancel: () => void cancelled.push(name),
      })
    const last = Promise.withResolvers<void>()
    let answers = 0
    const served = await serve(
      new Router('/s')
        .get('/')
        .onSend(() => (++answers === 1 ? stream('hook') : undefined))
        .onSend(async () => {
          if (answers > 1) {
            return
          }
          switch (what) {
            case 'answers with text':
              return 'text'
            case 'answers with no body':
              return null
            case 'throws':
              throw new Error('boom')
            default:
              last.resolve()
              return new Promise<never>(() => undefined)
          }
        })
        .handler(() => stream('handler')),
      a => a.shutdown((s: any) => s.shutdownTimeout(20 * Millisecond)),
    )

    const pending = Promise.resolve(served.request('/s')).then(
      res => res.status,
      () => undefined,
    )
    if (status === undefined) {
      await last.promise
      await served.close().catch(() => undefined)
    }

    expect(await pending).toBe(status)
    expect(cancelled.toSorted()).toEqual(['handler', 'hook'])
  })

  // RFC 9110 §8.6: a 304 names the length of the body its 200 would have, or none. Nothing tells that of a stream.
  it('goes out without the Content-Length its handler set on a 304 that drops a stream', async () => {
    const served = await serve(
      new Router('/s').get('/').handler(ctx => {
        ctx.status(304).header('content-length', '5')
        return new ReadableStream<Uint8Array>({ start: controller => controller.enqueue(new Uint8Array([1])) })
      }),
    )

    const res = await served.request('/s')

    expect(res.status).toBe(304)
    expect(res.headers.get('content-length')).toBe(null)
  })

  // The platform reads and cancels a stream from wherever it is.
  it('reads its generator, and lets go of it, in its own async context, whoever reads the answer', async () => {
    const store = new AsyncLocalStorage<string>()
    const seen: unknown[] = []
    const cleaned = Promise.withResolvers<void>()
    const served = await serve(
      new Router('/s').get('/').handler(async function* () {
        try {
          seen.push(store.getStore())
          yield 'a'
          seen.push(store.getStore())
          yield 'b'
        } finally {
          seen.push(store.getStore())
          cleaned.resolve()
        }
      }),
      a => a.wrap(() => next => store.run('own', next)),
    )

    const res = await served.request('/s')
    await store.run('another', async () => {
      const reader = res.body!.getReader()
      await reader.read()
      await reader.read()
      await reader.cancel()
    })
    await cleaned.promise

    expect(seen).toEqual(['own', 'own', 'own'])
  })
})
