import { $t } from '@caffeinejs/application/schema'
import { CaffeineIoC, Injectable } from '@caffeinejs/di'
import { Byte, KiB } from '@caffeinejs/std/bytes'
import { Millisecond, Second } from '@caffeinejs/std/duration'
import { afterEach, describe, expect, it, vi } from 'vitest'

import { createWebApplication, type WebApplication } from '../application.js'
import { ErrRouteConflict } from '../core/matcher/matcher.js'
import type { AnyRouter } from '../core/routing/programmatic/programmatic.js'
import {
  type ActionResult,
  Catch,
  Controller,
  ErrAuthenticationRequired,
  ErrConfiguration,
  ErrHTTPNotFound,
  type ErrorHandler,
  Get,
  type Guard,
  type HTTPPlugin,
  type IContext,
  Keys,
  kVersionHeader,
  Responder,
  type Route,
  type RouteDefinition,
  Router,
  UseGuards,
  type SendPayload,
  version,
} from '../index.js'
import { adapter, type NodeAdapter } from '../platform/adapter.testkit.js'
import type { RouteScopeServer } from '../plugin.js'

// The lifecycle as every application runs it: this file is in the Node and fetch projects alike.

const trace: string[] = []

@Injectable()
class TracingGuard implements Guard {
  guard(): boolean {
    trace.push('guard')
    return true
  }
}

@Injectable()
class DenyGuard implements Guard {
  guard(): boolean {
    return false
  }
}

@Catch(Error)
class RecordingHandler implements ErrorHandler<Error> {
  handle(ctx: IContext, error: Error): ActionResult {
    trace.push(`handler:${error.message}`)
    return ctx.status(418).body({ handled: error.message })
  }
}

/** Answers with a plain object, under whatever status the answer has. */
@Catch(Error)
class PlainHandler implements ErrorHandler<Error> {
  handle(_ctx: IContext, error: Error): ActionResult {
    return { handled: error.message }
  }
}

@Catch(Error)
class SigningHandler implements ErrorHandler<Error> {
  handle(ctx: IContext): ActionResult {
    ctx.cookie('s', 'v', { signed: true })
    return ctx.status(418).body('signed')
  }
}

/** Answers through the context, and settles later. */
class LateResponder extends Responder {
  async respond(ctx: IContext): Promise<void> {
    ctx.body('late')
    await Promise.resolve()
  }
}

class SyncResponder extends Responder {
  respond(ctx: IContext): ActionResult {
    return ctx.body('late')
  }
}

/** An `onSend` hook that throws on its first run, counting every run. */
function failsOnce(): { hook: () => void; runs: () => number } {
  let runs = 0
  return {
    hook: () => {
      if (++runs === 1) {
        throw new Error('send')
      }
    },
    runs: () => runs,
  }
}

/** An `onError` hook held until `release`, and what tells it has started. */
function heldObserver(): { hook: () => Promise<void>; started: Promise<void>; release: () => void } {
  const started = Promise.withResolvers<void>()
  const held = Promise.withResolvers<void>()
  return {
    hook: () => {
      started.resolve()
      return held.promise
    },
    started: started.promise,
    release: held.resolve,
  }
}

const tick = (): Promise<void> => new Promise(resolve => setImmediate(resolve))

type App = WebApplication<never, never, unknown, NodeAdapter>
let app: App | undefined

afterEach(async () => {
  await app?.close()
  app = undefined
  trace.length = 0
})

async function boot(build: (app: App) => unknown): Promise<App> {
  app = createWebApplication({ adapter: adapter() })
  build(app)
  await app.bootstrap()
  return app
}

declare module '../core/routing/options.js' {
  interface RouteOptions {
    testFlag?: string
    testCompanion?: boolean
  }
}

describe('lifecycle hooks', () => {
  // The program's fixed order: the application's own hooks, then a router plugin's, then the router's, then the route's,
  // then what onRoute added. The guards wait for the body, so they run after every one of them.
  it('runs onRequest hooks in the fixed order', async () => {
    const pets = new Router('/pets')
      .use(({ server: ops }) => {
        ops.onRequest(() => void trace.push('router plugin'))
      })
      .guards([TracingGuard])
      .onRequest(() => void trace.push('router'))
      .get('/')
      .onRequest(() => void trace.push('route'))
      .handler(() => 'ok')

    const a = await boot(a =>
      a
        .onRequest(() => void trace.push('app'))
        .use(({ server: ops }) => {
          ops.onRoute(route => route.onRequest(() => void trace.push('onRoute')))
        })
        .mount(pets),
    )

    const res = await a.request('/pets')

    expect(await res.text()).toBe('ok')
    expect(trace).toEqual(['app', 'router plugin', 'router', 'route', 'onRoute', 'guard'])
  })

  // What a server does to every body, such as decrypting it, is done by the time a guard reads it. What a router does
  // to its own waits until the guards let the request through.
  it("runs the guards between the server's onBeforeValidation hooks and the router's", async () => {
    const pets = new Router('/pets')
      .use(({ server: ops }) => {
        ops.onBeforeValidation(() => void trace.push('router plugin'))
      })
      .guards([TracingGuard])
      .onBeforeValidation(() => void trace.push('router'))
      .get('/')
      .onBeforeValidation(() => void trace.push('route'))
      .handler(() => 'ok')

    const a = await boot(a =>
      a
        .onBeforeValidation(() => void trace.push('app'))
        .use(({ server: ops }) => {
          ops.onRoute(route => route.onBeforeValidation(() => void trace.push('onRoute')))
        })
        .mount(pets),
    )

    await a.request('/pets')

    expect(trace).toEqual(['app', 'router plugin', 'guard', 'router', 'route', 'onRoute'])
  })

  // What a CORS or cache header needs: the answer is shaped, and the head can still change.
  it('lets onSend set a header that goes out', async () => {
    const a = await boot(a =>
      a
        .onSend(ctx => {
          ctx.header('x-sent', 'yes')
        })
        .mount(new Router('/x').get('/').handler(() => 'x')),
    )

    const res = await a.request('/x')

    expect(res.headers.get('x-sent')).toBe('yes')
    expect(await res.text()).toBe('x')
  })

  it('lets onSend replace the payload, and the length follows it', async () => {
    const a = await boot(a =>
      a
        .onSend((_ctx, payload) => (typeof payload === 'string' ? payload.toUpperCase() + '!' : payload))
        .mount(new Router('/x').get('/').handler(() => 'hello')),
    )

    const res = await a.request('/x')

    expect(await res.text()).toBe('HELLO!')
    expect(res.headers.get('content-length')).toBe('6')
  })

  // A hook that copies a stream, such as a cache's, leaves its bytes and their number as they were.
  describe.each([
    ['at once', <T>(value: T): T | Promise<T> => value],
    ['later', <T>(value: T): T | Promise<T> => Promise.resolve(value)],
  ])('the length of a stream onSend answers with %s', (_name, settle) => {
    const FILE = new Blob(['0123456789'])
    const piped = (payload: SendPayload) => (payload as ReadableStream<Uint8Array>).pipeThrough(new TransformStream())
    const file = () => new Router('/file').get('/').handler(() => FILE)

    it('goes out when the hook writes it', async () => {
      const a = await boot(a =>
        a
          .onSend((ctx, payload) => {
            ctx.header('content-length', '10')
            return settle(piped(payload))
          })
          .mount(file()),
      )

      const res = await a.request('/file')

      expect(res.headers.get('content-length')).toBe('10')
      expect(await res.text()).toBe('0123456789')
    })

    it('goes out when the hook appends it, as one that forwards every header does, and none was there', async () => {
      const a = await boot(a =>
        a
          .onSend((ctx, payload) => {
            ctx.header('content-length', '10', { append: true })
            return settle(payload === 'text' ? new Blob(['0123456789']).stream() : undefined)
          })
          .mount(new Router('/file').get('/').handler(() => 'text')),
      )

      const res = await a.request('/file')

      expect(res.headers.get('content-length')).toBe('10')
      expect(await res.text()).toBe('0123456789')
    })

    // Two lengths on one answer are refused by a client, and by Node.
    it('is left out when the hook appends it to the one that was there', async () => {
      const a = await boot(a =>
        a
          .onSend((ctx, payload) => {
            ctx.header('content-length', '10', { append: true })
            return settle(piped(payload))
          })
          .mount(file()),
      )

      const res = await a.request('/file')

      expect(res.headers.get('content-length')).toBeNull()
      expect(await res.text()).toBe('0123456789')
    })

    it('is left out when the hook does not write it', async () => {
      const a = await boot(a => a.onSend((_ctx, payload) => settle(piped(payload))).mount(file()))

      const res = await a.request('/file')

      expect(res.headers.get('content-length')).toBeNull()
      expect(await res.text()).toBe('0123456789')
    })

    it('is left out when a later hook answers with another stream and does not write it', async () => {
      const a = await boot(a =>
        a
          .onSend((ctx, payload) => {
            ctx.header('content-length', '10')
            return settle(piped(payload))
          })
          .onSend((_ctx, payload) => settle(piped(payload)))
          .mount(file()),
      )

      const res = await a.request('/file')

      expect(res.headers.get('content-length')).toBeNull()
      expect(await res.text()).toBe('0123456789')
    })

    it('is gone for the hooks after one that did not write it', async () => {
      const seen: unknown[] = []
      const a = await boot(a =>
        a
          .onSend((ctx, payload) => {
            seen.push(ctx.getHeader('content-length'))
            return settle(piped(payload))
          })
          .onSend(ctx => {
            seen.push(ctx.getHeader('content-length'))
          })
          .mount(file()),
      )

      await (await a.request('/file')).text()

      expect(seen).toEqual(['10', undefined])
    })

    // The length was written for the payload the hook kept, not for the one that came after.
    it('is left out when the hook that wrote it kept the payload and a later one replaced it', async () => {
      const a = await boot(a =>
        a
          .onSend(ctx => {
            ctx.header('content-length', '10')
            return settle(undefined)
          })
          .onSend((_ctx, payload) => settle(piped(payload)))
          .mount(file()),
      )

      const res = await a.request('/file')

      expect(res.headers.get('content-length')).toBeNull()
      expect(await res.text()).toBe('0123456789')
    })
  })

  it('measures the text onSend answers with, whatever length the hook wrote', async () => {
    const a = await boot(a =>
      a
        .onSend(ctx => {
          ctx.header('content-length', '99')
          return 'text'
        })
        .mount(new Router('/x').get('/').handler(() => 'hello')),
    )

    const res = await a.request('/x')

    expect(await res.text()).toBe('text')
    expect(res.headers.get('content-length')).toBe('4')
  })

  // The error's answer goes through the hooks again: what the failed pass wrote says nothing about it.
  it('forgets the length a hook wrote before it threw when the hooks run over the error answer', async () => {
    @Catch(Error)
    class FileHandler implements ErrorHandler<Error> {
      handle(ctx: IContext): ActionResult {
        return ctx.status(500).body(new Blob(['failed']))
      }
    }

    let pass = 0
    const a = await boot(a =>
      a
        .errorHandling(e => e.globalHandlers(FileHandler))
        .onSend((ctx, payload) => {
          if (++pass === 1) {
            ctx.header('content-length', '99')
            throw new Error('send')
          }
          return (payload as ReadableStream<Uint8Array>).pipeThrough(new TransformStream())
        })
        .mount(new Router('/x').get('/').handler(() => 'hello')),
    )

    const res = await a.request('/x')

    expect(res.status).toBe(500)
    expect(await res.text()).toBe('failed')
    expect(res.headers.get('content-length')).toBeNull()
  })

  it('sends no body when onSend returns null', async () => {
    const a = await boot(a => a.onSend(() => null).mount(new Router('/x').get('/').handler(() => 'hello')))

    const res = await a.request('/x')

    expect(await res.text()).toBe('')
  })

  // A cached answer served from onRequest still passes the cache's own onSend.
  it('skips the handler after an onRequest hook answered, and still runs onSend', async () => {
    const a = await boot(a =>
      a
        .onRequest(ctx => {
          ctx.body('cached')
        })
        .onSend(() => void trace.push('onSend'))
        .mount(
          new Router('/x').get('/').handler(() => {
            trace.push('handler')
            return 'fresh'
          }),
        ),
    )

    const res = await a.request('/x')

    expect(await res.text()).toBe('cached')
    expect(trace).toEqual(['onSend'])
  })

  it('runs onError before the error handler, which still answers', async () => {
    const a = await boot(a =>
      a
        .errorHandling(e => e.globalHandlers(RecordingHandler))
        .onError((_ctx, err) => void trace.push(`onError:${err.message}`))
        .mount(
          new Router('/x').get('/').handler(() => {
            throw new Error('boom')
          }),
        ),
    )

    const res = await a.request('/x')

    expect(res.status).toBe(418)
    expect(trace).toEqual(['onError:boom', 'handler:boom'])
  })

  // An observer that fails must not replace the application's own answer to the error.
  it('leaves the error handler answer when an onError hook throws', async () => {
    const a = await boot(a =>
      a
        .errorHandling(e => e.globalHandlers(RecordingHandler))
        .onError(() => {
          throw new Error('observer')
        })
        .mount(
          new Router('/x').get('/').handler(() => {
            throw new Error('boom')
          }),
        ),
    )

    const res = await a.request('/x')

    expect(res.status).toBe(418)
    expect(await res.json()).toEqual({ handled: 'boom' })
  })

  it('answers 500 after onError ran when an onSend hook throws', async () => {
    const a = await boot(a =>
      a
        .onError((_ctx, err) => void trace.push(`onError:${err.message}`))
        .onSend(() => {
          throw new Error('send')
        })
        .mount(new Router('/x').get('/').handler(() => 'x')),
    )

    const res = await a.request('/x')

    expect(res.status).toBe(500)
    expect(((await res.json()) as { code: string }).code).toBe('ERR_INTERNAL')
    expect(trace).toEqual(['onError:send'])
  })

  it('answers a failed onSend with the error handlers, and runs onSend once over their answer', async () => {
    const send = failsOnce()
    const a = await boot(a =>
      a
        .errorHandling(e => e.globalHandlers(RecordingHandler))
        .onError((_ctx, err) => void trace.push(`onError:${err.message}`))
        .onSend(send.hook)
        .mount(new Router('/x').get('/').handler(() => 'x')),
    )

    const res = await a.request('/x')

    expect(res.status).toBe(418)
    expect(await res.json()).toEqual({ handled: 'send' })
    expect(trace).toEqual(['onError:send', 'handler:send'])
    expect(send.runs()).toBe(2)
  })

  // The refusal is taken back while the error handler answers: what made it must not let the request through.
  it('never runs the later hooks or the handler of a request a hook refused before its onSend failed', async () => {
    const send = failsOnce()
    const observer = heldObserver()
    const gate = Promise.withResolvers<void>()
    const reached = (name: string) => () => void trace.push(name)
    const a = await boot(a =>
      a
        .errorHandling(e => e.globalHandlers(RecordingHandler))
        .onSend(send.hook)
        .onError(observer.hook)
        .onRequest(async ctx => {
          ctx.status(401).body('no')
          await gate.promise
        })
        .onRequest(reached('onRequest'))
        .onRequest(() => {
          trace.push('second onRequest')
        })
        .onBeforeHandler(reached('onBeforeHandler'))
        .mount(new Router('/x').get('/').handler(reached('handler'))),
    )

    const answering = a.request('/x')
    await observer.started
    gate.resolve()
    await tick()
    observer.release()
    const res = await answering

    expect(res.status).toBe(418)
    expect(trace).toEqual(['handler:send'])
  })

  // Each is refused at the last step before the handler, where nothing but the step's own check stops the request.
  it.each(['onRequest', 'onBeforeHandler'] as const)(
    'never runs the handler of a request the last %s hook refused before its onSend failed',
    async point => {
      const send = failsOnce()
      const observer = heldObserver()
      const gate = Promise.withResolvers<void>()
      const refuse = async (ctx: IContext): Promise<void> => {
        ctx.status(401).body('no')
        await gate.promise
      }
      const a = await boot(a =>
        a
          .errorHandling(e => e.globalHandlers(RecordingHandler))
          .onSend(send.hook)
          .onError(observer.hook)
          [point](refuse)
          .mount(new Router('/x').get('/').handler(() => void trace.push('handler'))),
      )

      const answering = a.request('/x')
      await observer.started
      gate.resolve()
      await tick()
      observer.release()
      const res = await answering

      expect(res.status).toBe(418)
      expect(trace).toEqual(['handler:send'])
    },
  )

  it.each<{ name: string; asyncHook?: boolean; handler: (ctx: IContext) => unknown }>([
    { name: 'an async handler that answered', handler: async ctx => void ctx.body('late') },
    { name: 'a sync handler behind an async hook', asyncHook: true, handler: ctx => ctx.body('late') },
    { name: 'a sync handler with an async Responder', handler: () => new LateResponder() },
    { name: 'an async handler with an async Responder', handler: async () => new LateResponder() },
    { name: 'an async handler with a sync Responder', handler: async () => new SyncResponder() },
  ])('drops what $name settles with, once its answer was taken back', async ({ asyncHook, handler }) => {
    const send = failsOnce()
    const observer = heldObserver()
    const a = await boot(a => {
      a.errorHandling(e => e.globalHandlers(RecordingHandler))
        .onSend(send.hook)
        .onError(observer.hook)
      if (asyncHook === true) {
        a.onRequest(() => Promise.resolve())
      }
      a.mount(new Router('/x').get('/').handler(handler as () => string))
    })

    const answering = a.request('/x')
    await observer.started
    await tick()
    observer.release()
    const res = await answering

    expect(res.status).toBe(418)
    expect(await res.json()).toEqual({ handled: 'send' })
  })

  // A 204 sends no body, and a client follows a redirect: kept, either would hide the error.
  it.each<{ name: string; handler: (ctx: IContext) => unknown }>([
    { name: 'a 204', handler: () => new Response(null, { status: 204 }) },
    { name: 'a redirect', handler: ctx => ctx.redirect('/elsewhere') },
  ])("answers a failed onSend under the error's own status over $name, which would hide it", async ({ handler }) => {
    const send = failsOnce()
    const a = await boot(a =>
      a
        .errorHandling(e => e.globalHandlers(PlainHandler))
        .onSend(send.hook)
        .mount(new Router('/x').get('/').handler(handler as () => string)),
    )

    const res = await a.request('/x')

    expect(res.status).toBe(500)
    expect(await res.json()).toEqual({ handled: 'send' })
  })

  it("answers a failed onSend under the status of the hook's own error over a 204", async () => {
    let failed = false
    const a = await boot(a =>
      a
        .errorHandling(e => e.globalHandlers(PlainHandler))
        .onSend(() => {
          if (!failed) {
            failed = true
            throw new ErrHTTPNotFound('gone')
          }
        })
        .mount(new Router('/x').get('/').handler(() => new Response(null, { status: 204 }))),
    )

    const res = await a.request('/x')

    expect(res.status).toBe(404)
    expect(await res.json()).toEqual({ handled: 'gone' })
  })

  // The route's status is written right before its handler runs: an answer made before that never had it.
  it('answers under 200 when the onSend that failed was over an answer made before the handler', async () => {
    const send = failsOnce()
    const a = await boot(a =>
      a
        .errorHandling(e => e.globalHandlers(PlainHandler))
        .onSend(send.hook)
        .onRequest(ctx => void ctx.body('early'))
        .mount(
          new Router('/x')
            .get('/')
            .status(204)
            .handler(() => null),
        ),
    )

    const res = await a.request('/x')

    expect(res.status).toBe(200)
    expect(await res.json()).toEqual({ handled: 'send' })
  })

  it("answers a failed onSend under the route's own status once its handler ran", async () => {
    const send = failsOnce()
    const a = await boot(a =>
      a
        .errorHandling(e => e.globalHandlers(PlainHandler))
        .onSend(send.hook)
        .mount(
          new Router('/x')
            .get('/')
            .status(201)
            .handler(() => 'made'),
        ),
    )

    const res = await a.request('/x')

    expect(res.status).toBe(201)
    expect(await res.json()).toEqual({ handled: 'send' })
  })

  it('keeps the status the handler set when its onSend fails and the error handler sets none', async () => {
    const send = failsOnce()
    const a = await boot(a =>
      a
        .errorHandling(e => e.globalHandlers(PlainHandler))
        .onSend(send.hook)
        .mount(
          new Router('/x').get('/').handler(ctx => {
            ctx.status(201)
            return 'made'
          }),
        ),
    )

    const res = await a.request('/x')

    expect(res.status).toBe(201)
    expect(await res.json()).toEqual({ handled: 'send' })
  })

  it('answers the plain 500 when onSend fails over the error answer too', async () => {
    let runs = 0
    const a = await boot(a =>
      a
        .errorHandling(e => e.globalHandlers(RecordingHandler))
        .onError((_ctx, err) => void trace.push(`onError:${err.message}`))
        .onSend(() => {
          runs++
          throw new Error('send')
        })
        .mount(new Router('/x').get('/').handler(() => 'x')),
    )

    const res = await a.request('/x')

    expect(res.status).toBe(500)
    expect(((await res.json()) as { code: string }).code).toBe('ERR_INTERNAL')
    expect(trace).toEqual(['onError:send', 'handler:send'])
    expect(runs).toBe(2)
  })

  it('keeps the cookies of the answer taken back, and lets the error handler sign one', async () => {
    const send = failsOnce()
    const a = await boot(a =>
      a
        .cookie(k => k.secret('s'.repeat(32)))
        .errorHandling(e => e.globalHandlers(SigningHandler))
        .onSend(send.hook)
        .mount(
          new Router('/x')
            .get('/', ctx => {
              ctx.cookie('a', '1')
              return 'x'
            })
            .get('/read', async ctx => ({ signed: await ctx.req.signedCookie('s') })),
        ),
    )

    const res = await a.request('/x')

    expect(res.status).toBe(418)
    const [kept, signed] = res.headers.getSetCookie().map(line => line.slice(0, line.indexOf(';')))
    expect(kept).toBe('a=1')
    // Read back by the server that signed it: an unsigned or forged value does not verify.
    const read = await a.request('/x/read', { headers: { cookie: signed! } })
    expect(await read.json()).toEqual({ signed: 'v' })
  })

  // An earlier onSend hook piped the handler's stream: the 500 cancels the pipe, so the stream's source is released.
  it('releases the handler stream an earlier onSend hook piped when a later one throws', async () => {
    const released = Promise.withResolvers<void>()
    const a = await boot(a =>
      a
        .onSend((_ctx, payload) => (payload as ReadableStream).pipeThrough(new TransformStream()))
        .onSend(() => {
          throw new Error('send')
        })
        .mount(
          new Router('/x').get('/').handler(
            () =>
              new ReadableStream<Uint8Array>({
                start: controller => controller.enqueue(new Uint8Array(1)),
                cancel: () => released.resolve(),
              }),
          ),
        ),
    )

    const res = await a.request('/x')

    expect(res.status).toBe(500)
    await released.promise
  })

  // The 500 is a problem of its own: what described the answer it replaces must not describe it.
  it('drops the representation headers of the answer a failed onSend replaced', async () => {
    const a = await boot(a =>
      a
        .onSend(ctx => {
          ctx.header('content-encoding', 'gzip').header('content-disposition', 'attachment').header('etag', '"v1"')
          ctx
            .header('content-digest', 'sha-256=:AAAA:')
            .header('repr-digest', 'sha-256=:BBBB:')
            .header('content-md5', 'CCCC')
          throw new Error('send')
        })
        .mount(new Router('/x').get('/').handler(() => 'x')),
    )

    const res = await a.request('/x')

    expect(res.status).toBe(500)
    expect([
      res.headers.get('content-encoding'),
      res.headers.get('content-disposition'),
      res.headers.get('etag'),
      res.headers.get('content-digest'),
      res.headers.get('repr-digest'),
      res.headers.get('content-md5'),
    ]).toEqual([null, null, null, null, null, null])
  })

  it('skips every later onSend hook once one threw', async () => {
    const a = await boot(a =>
      a
        .use(({ server: ops }) => {
          ops.onSend(() => {
            throw new Error('send')
          })
        })
        .use(({ server: ops }) => {
          ops.onSend(ctx => void ctx.header('x-later', 'ran'))
        })
        .mount(new Router('/x').get('/').handler(() => 'x')),
    )

    const res = await a.request('/x')

    expect(res.status).toBe(500)
    expect(res.headers.get('x-later')).toBe(null)
  })

  it('runs onResponse once the answer has left, the next one even after one threw', async () => {
    let answered!: () => void
    const done = new Promise<void>(resolve => (answered = resolve))

    const a = await boot(a =>
      a
        .use(({ server: ops }) => {
          ops.onResponse(() => {
            throw new Error('observer')
          })
        })
        .use(({ server: ops }) => {
          ops.onResponse(ctx => {
            trace.push(`onResponse:${ctx.statusCode}`)
            answered()
          })
        })
        .mount(new Router('/x').get('/').handler(() => 'x')),
    )

    const res = await a.request('/x')
    await res.text()
    await done

    expect(trace).toEqual(['onResponse:200'])
  })

  it('runs onReady before the first request', async () => {
    const a = await boot(a =>
      a
        .onReady(() => void trace.push('ready'))
        .mount(
          new Router('/x').get('/').handler(() => {
            trace.push('request')
            return 'x'
          }),
        ),
    )

    expect(trace).toEqual(['ready'])
    await a.request('/x')
    expect(trace).toEqual(['ready', 'request'])
  })

  it('hands a hook the route the request matched, and none on a miss', async () => {
    const seen: Array<Route | undefined> = []

    const a = await boot(a =>
      a
        .onRequest(ctx => void seen.push(ctx.route))
        .mount(
          new Router('/pets')
            .get('/:id')
            .config({ testFlag: 'on' })
            .handler(() => 'pet'),
        ),
    )

    await a.request('/pets/1')
    await a.request('/nowhere')

    expect(seen).toHaveLength(2)
    expect(seen[0]?.url).toBe('/pets/:id')
    expect(seen[0]?.methods).toEqual(['GET'])
    expect(seen[0]?.options.testFlag).toBe('on')
    expect(seen[1]).toBe(undefined)
  })
})

/** A plugin whose `onRoute` hook runs `write` on every route it covers. */
function rewriting(write: (route: RouteDefinition) => void): HTTPPlugin {
  return ({ server }) => {
    server.onRoute(route => void write(route))
  }
}

describe('an onRoute hook that writes its route', () => {
  it('enforces a body limit a hook writes', async () => {
    const a = await boot(a =>
      a
        .use(
          rewriting(route => {
            route.bodyLimit = 10 * Byte
          }),
        )
        .mount(new Router('/b').post('/').handler(() => 'ok')),
    )
    const post = (body: string) => a.request('/b', { method: 'POST', body, headers: { 'content-type': 'text/plain' } })

    expect((await post('x'.repeat(11))).status).toBe(413)
    expect((await post('x'.repeat(10))).status).toBe(200)
  })

  it('expires a request at a timeout a hook writes', async () => {
    const observer = heldObserver()
    const a = await boot(a =>
      a
        .use(
          rewriting(route => {
            route.timeout = 50 * Millisecond
          }),
        )
        .mount(new Router('/t').get('/').handler(observer.hook)),
    )
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })

    try {
      const answering = a.request('/t')
      await observer.started
      await vi.advanceTimersByTimeAsync(50 * Millisecond)
      const res = await answering

      expect(res.status).toBe(503)
    } finally {
      observer.release()
      vi.useRealTimers()
    }
  })

  it("replaces the route's schema with a schema a hook writes", async () => {
    const a = await boot(a =>
      a
        .use(
          rewriting(route => {
            route.schema = { headers: $t.Object({ 'x-need': $t.String() }) }
          }),
        )
        .mount(
          new Router('/s')
            .post('/')
            .schema({ body: $t.Object({ a: $t.String() }) })
            .handler(() => 'ok'),
        ),
    )
    const post = (headers: Record<string, string>) =>
      a.request('/s', {
        method: 'POST',
        body: JSON.stringify({ a: 1 }),
        headers: { 'content-type': 'application/json', ...headers },
      })

    expect((await post({})).status).toBe(400)
    expect((await post({ 'x-need': 'yes' })).status).toBe(200)
  })

  it('answers with a handler a hook wraps', async () => {
    const a = await boot(a =>
      a
        .use(
          rewriting(route => {
            const handler = route.handler
            route.handler = ctx => ({ wrapped: handler(ctx) })
          }),
        )
        .mount(new Router('/w').get('/').handler(() => 'inner')),
    )

    expect(await (await a.request('/w')).json()).toEqual({ wrapped: 'inner' })
  })

  it('serves a route at the methods and url a hook moves it to', async () => {
    const a = await boot(a =>
      a
        .use(
          rewriting(route => {
            route.url = '/new'
            route.methods = ['GET', 'PUT']
          }),
        )
        .mount(new Router('/m').get('/old').handler(() => 'moved')),
    )

    expect((await a.request('/new')).status).toBe(200)
    expect((await a.request('/new', { method: 'PUT' })).status).toBe(200)
    expect((await a.request('/new', { method: 'HEAD' })).status).toBe(200)
    expect((await a.request('/m/old')).status).toBe(404)
    expect((await a.request('/m/old', { method: 'PUT' })).status).toBe(404)
  })

  it('answers the status, content type and headers a hook writes', async () => {
    const a = await boot(a =>
      a
        .use(
          rewriting(route => {
            route.statusCode = 201
            route.contentType = 'text/x-written'
            route.header = new Map([['x-written', 'yes']])
          }),
        )
        .mount(new Router('/h').get('/').handler(() => 'ok')),
    )

    const res = await a.request('/h')

    expect(res.status).toBe(201)
    expect(res.headers.get('content-type')).toBe('text/x-written')
    expect(res.headers.get('x-written')).toBe('yes')
  })

  it('shows a later hook and ctx.route what a hook wrote', async () => {
    const seen: Array<number | undefined> = []
    const a = await boot(a =>
      a
        .use(
          rewriting(route => {
            route.bodyLimit = 1 * KiB
          }),
        )
        .use(rewriting(route => void seen.push(route.bodyLimit)))
        .onRequest(ctx => void seen.push(ctx.route?.bodyLimit))
        .mount(new Router('/r').get('/').handler(() => 'ok')),
    )

    await a.request('/r')

    expect(seen).toEqual([1 * KiB, 1 * KiB])
  })

  it('changes nothing the router does for a constraint a hook writes', async () => {
    const a = await boot(a =>
      a
        .use(
          rewriting(route => {
            route.options.constraints = version('2.0.0').constraints
          }),
        )
        .mount(new Router('/c').get('/').handler(() => 'ok')),
    )

    expect((await a.request('/c')).status).toBe(200)
  })

  it('keeps the declared constraints when a hook deletes one from the declared map', async () => {
    const a = await boot(a =>
      a
        .use(
          rewriting(route => {
            route.options.constraints?.delete('version')
          }),
        )
        .mount(
          new Router('/c')
            .config(version('2.0.0'))
            .get('/')
            .handler(() => 'ok'),
        ),
    )

    expect((await a.request('/c')).status).toBe(404)
    expect((await a.request('/c', { headers: { 'accept-version': '2.0.0' } })).status).toBe(200)
  })

  it('adds a HEAD route for a route a hook turns into a GET, and none for one it turns from a GET', async () => {
    const a = await boot(a =>
      a
        .use(
          rewriting(route => {
            route.methods = route.url === '/m/post' ? ['GET'] : ['POST']
          }),
        )
        .mount(
          new Router('/m')
            .post('/post')
            .handler(() => 'was post')
            .get('/get')
            .handler(() => 'was get'),
        ),
    )

    expect((await a.request('/m/post', { method: 'HEAD' })).status).toBe(200)
    expect((await a.request('/m/get', { method: 'HEAD' })).status).toBe(404)
  })

  it('serializes the answer with a response schema a hook writes', async () => {
    const a = await boot(a =>
      a
        .use(
          rewriting(route => {
            route.schema = { response: { 200: $t.Object({ id: $t.Integer() }) } }
          }),
        )
        .mount(new Router('/r').get('/').handler(() => ({ id: 1, secret: 'x' }))),
    )

    expect(await (await a.request('/r')).json()).toEqual({ id: 1 })
  })

  it('reads the body as a hook writes bodyAs', async () => {
    const a = await boot(a =>
      a
        .use(
          rewriting(route => {
            route.bodyAs = 'buffer'
          }),
        )
        .mount(
          new Router('/b').post('/').handler(ctx => {
            const body = ctx.req.body() as unknown
            return { bytes: body instanceof Uint8Array, text: new TextDecoder().decode(body as Uint8Array) }
          }),
        ),
    )

    const res = await a.request('/b', { method: 'POST', body: 'raw', headers: { 'content-type': 'text/plain' } })

    expect(await res.json()).toEqual({ bytes: true, text: 'raw' })
  })

  it('does not fail start-up for an async hook that slipped past the types', async () => {
    const a = await boot(a =>
      a
        .use(({ server }) => {
          server.onRoute((async () => undefined) as unknown as () => void)
        })
        .mount(new Router('/a').get('/').handler(() => 'ok')),
    )

    expect((await a.request('/a')).status).toBe(200)
  })

  it('serves a declared timeout a hook corrects', async () => {
    const a = createWebApplication({ adapter: adapter() })
      .use(
        rewriting(route => {
          route.timeout = 5 * Second
        }),
      )
      .mount(
        new Router('/t')
          .get('/')
          .timeout(0)
          .handler(() => 'ok'),
      )
    app = a as App

    await expect(a.bootstrap()).resolves.toBe(undefined)
  })

  it('fails start-up for a body limit a hook writes that is not a size', async () => {
    const a = createWebApplication({ adapter: adapter() })
      .use(
        rewriting(route => {
          route.bodyLimit = 1.5
        }),
      )
      .mount(new Router('/b').post('/').handler(() => 'ok'))
    app = a as App

    await expect(a.bootstrap()).rejects.toBeInstanceOf(ErrConfiguration)
  })

  it('fails start-up for a hook that writes GET on a route with a body schema', async () => {
    const a = createWebApplication({ adapter: adapter() })
      .use(
        rewriting(route => {
          route.methods = ['GET']
        }),
      )
      .mount(
        new Router('/g')
          .post('/')
          .schema({ body: $t.Object({ a: $t.String() }) })
          .handler(() => 'ok'),
      )
    app = a as App

    await expect(a.bootstrap()).rejects.toBeInstanceOf(ErrConfiguration)
  })
})

/** A router that answers `body` at `path`, marked as one a hook mounted: the hooks that mount skip it. */
function companion(path: string, body = 'companion'): AnyRouter {
  return new Router(path)
    .config({ testCompanion: true })
    .get('/')
    .handler(() => body)
}

/** A plugin whose `onRoute` hook mounts `build()` through the route's own `server`, for every route but a companion. */
function mounting(build: () => AnyRouter): HTTPPlugin {
  return ({ server }) => {
    server.onRoute((route, kit) => {
      if (route.options.testCompanion) {
        return
      }

      kit.server.mount(build())
    })
  }
}

describe('an onRoute hook that mounts', () => {
  it("nests a mounted route under the route's router", async () => {
    const a = await boot(a =>
      a.use(mounting(() => companion('/companion'))).mount(
        new Router('/admin')
          .guards([DenyGuard])
          .get('/')
          .handler(() => 'admin'),
      ),
    )

    expect((await a.request('/admin/companion')).status).toBe(403)
    expect((await a.request('/companion')).status).toBe(404)
  })

  it('runs every hook that covers a mounted route', async () => {
    const urls: string[] = []
    const a = await boot(a =>
      a
        .use(mounting(() => companion('/companion')))
        .use(({ server }) => {
          server.onRoute(route => void urls.push(route.url))
        })
        .mount(new Router('/src').get('/').handler(() => 'src')),
    )

    expect(urls).toEqual(['/src/companion', '/src'])
    expect((await a.request('/src/companion')).status).toBe(200)
  })

  it("mounts in the plugin's own scope through the server the plugin closed over", async () => {
    const a = await boot(a =>
      a
        .use(({ server }) => {
          server.onRoute(route => {
            if (!route.options.testCompanion) {
              server.mount(companion('/companion'))
            }
          })
        })
        .mount(new Router('/admin').get('/').handler(() => 'admin')),
    )

    expect((await a.request('/companion')).status).toBe(200)
    expect((await a.request('/admin/companion')).status).toBe(404)
  })

  it('fails start-up for a mounted router that uses a plugin', async () => {
    const a = createWebApplication({ adapter: adapter() })
      .use(mounting(() => companion('/companion').use(() => undefined)))
      .mount(new Router('/src').get('/').handler(() => 'src'))
    app = a as App

    await expect(a.bootstrap()).rejects.toBeInstanceOf(ErrConfiguration)
  })

  it('fails start-up for a mounted route that asks for authorization with no authentication', async () => {
    const a = createWebApplication({ adapter: adapter() })
      .use(
        mounting(() =>
          new Router('/secret')
            .config({ testCompanion: true })
            .authorize()
            .get('/', () => 'secret'),
        ),
      )
      .mount(new Router('/src').get('/').handler(() => 'src'))
    app = a as App

    await expect(a.bootstrap()).rejects.toBeInstanceOf(ErrAuthenticationRequired)
  })

  it('fails start-up for a mounted route at a method and path another route holds', async () => {
    const a = createWebApplication({ adapter: adapter() })
      .use(mounting(() => companion('/taken')))
      .mount(
        new Router('/src')
          .get('/')
          .handler(() => 'src')
          .get('/taken')
          .config({ testCompanion: true })
          .handler(() => 'taken'),
      )
    app = a as App

    await expect(a.bootstrap()).rejects.toBeInstanceOf(ErrRouteConflict)
  })

  it('matches a mounted router by a version no other route declares, and varies on it', async () => {
    const a = await boot(a =>
      a
        .use(
          mounting(() =>
            new Router('/versioned')
              .config(version('2.0.0'), { testCompanion: true })
              .get('/')
              .handler(() => 'v2'),
          ),
        )
        .mount(new Router('/src').get('/').handler(() => 'src')),
    )

    const matched = await a.request('/src/versioned', { headers: { 'accept-version': '2.0.0' } })
    const unmatched = await a.request('/src/versioned')

    expect(matched.status).toBe(200)
    expect(matched.headers.get('vary')).toBe(kVersionHeader)
    expect(unmatched.status).toBe(404)
  })

  it('nests a router mounted from a mounted route under it', async () => {
    const nesting: HTTPPlugin = ({ server }) => {
      server.onRoute((route, kit) => {
        if (route.url === '/src') {
          kit.server.mount(new Router('/one').get('/').handler(() => 'one'))
        } else if (route.url === '/src/one') {
          kit.server.mount(new Router('/two').get('/').handler(() => 'two'))
        }
      })
    }
    const a = await boot(a => a.use(nesting).mount(new Router('/src').get('/').handler(() => 'src')))

    const res = await a.request('/src/one/two')

    expect(res.status).toBe(200)
    expect(await res.text()).toBe('two')
  })
})

@Injectable()
class Greeter {
  readonly value = 'injected'
}

describe('a route an onRoute hook mounted', () => {
  it('refuses a mount through a kept hook server once the routes have registered', async () => {
    let kept: RouteScopeServer | undefined
    let refused: unknown
    const a = await boot(a =>
      a
        .use(({ server }) => {
          server.onRoute((_route, kit) => {
            kept = kit.server
          })
          server.onReady(() => {
            try {
              kept!.mount(companion('/late'))
            } catch (err) {
              refused = err
            }
          })
        })
        .mount(new Router('/src').get('/').handler(() => 'src')),
    )

    expect(refused).toBeInstanceOf(ErrConfiguration)
    expect((await a.request('/src/late')).status).toBe(404)
  })

  it("runs the request hooks of the route's scope on a route a hook mounted there", async () => {
    const seen: string[] = []
    const a = await boot(a =>
      a.use(mounting(() => companion('/companion'))).mount(
        new Router('/p')
          .use(({ server }) => {
            server.onRequest(ctx => void seen.push(ctx.req.path))
          })
          .get('/')
          .handler(() => 'p'),
      ),
    )

    expect((await a.request('/p/companion')).status).toBe(200)
    expect(seen).toEqual(['/p/companion'])
  })

  it('answers HEAD on a GET route a hook mounted', async () => {
    const a = await boot(a =>
      a.use(mounting(() => companion('/companion'))).mount(new Router('/src').get('/').handler(() => 'src')),
    )

    expect((await a.request('/src/companion', { method: 'HEAD' })).status).toBe(200)
  })

  it("hands a mounted route the dependencies its place's router declared", async () => {
    const a = await boot(a =>
      a
        .use(
          mounting(() =>
            new Router('/companion')
              .config({ testCompanion: true })
              .get('/')
              .handler(((_ctx: IContext, deps: { svc: Greeter }) => deps.svc.value) as never),
          ),
        )
        .mount(
          new Router('/p')
            .inject({ svc: Greeter })
            .get('/')
            .handler(() => 'p'),
        ),
    )

    const res = await a.request('/p/companion')

    expect(res.status).toBe(200)
    expect(await res.text()).toBe('injected')
  })
})

// A decorated class is served by every default container built after it: these two run last, each with a container of
// its own.
describe('an onRoute hook under a controller', () => {
  it("hands a hook its route's own scope as kit.server", async () => {
    const prefixes: string[] = []
    const recording: HTTPPlugin = ({ server }) => {
      server.onRoute((_route, kit) => void prefixes.push(kit.server.prefix))
    }
    @Controller('/pets')
    class Pets {
      @Get('/')
      list() {
        return []
      }
    }
    const container = new CaffeineIoC({ decorators: false })
    container.bind(Pets, t => t.toSelf().labels(Keys.CONTROLLER))
    app = createWebApplication({ adapter: adapter(), container }) as App
    app.use(recording).mount(new Router('/outer').mount(new Router('/inner').get('/').handler(() => 'ok')))
    await app.bootstrap()

    expect(prefixes.sort()).toEqual(['/outer/inner', '/pets'])
  })

  it("nests a mounted route under a controller's path", async () => {
    @Controller('/pets')
    class Pets {
      @Get('/')
      list() {
        return []
      }
    }
    const container = new CaffeineIoC({ decorators: false })
    container.bind(Pets, t => t.toSelf().labels(Keys.CONTROLLER))
    const a = createWebApplication({ adapter: adapter(), container }).use(mounting(() => companion('/companion')))
    app = a as App
    await a.bootstrap()

    expect((await a.request('/pets/companion')).status).toBe(200)
    expect((await a.request('/companion')).status).toBe(404)
  })
})

describe('a route an onRoute hook mounted under a guarded controller', () => {
  it("guards a route a hook mounted under the controller with the controller's guards", async () => {
    @UseGuards(DenyGuard)
    @Controller('/vault')
    class Vault {
      @Get('/')
      list() {
        return []
      }
    }
    const container = new CaffeineIoC({ decorators: false })
    container.bind(Vault, t => t.toSelf().labels(Keys.CONTROLLER))
    container.bind(DenyGuard, t => t.toSelf())
    const a = createWebApplication({ adapter: adapter(), container }).use(mounting(() => companion('/companion')))
    app = a as App
    await a.bootstrap()

    expect((await a.request('/vault')).status).toBe(403)
    expect((await a.request('/vault/companion')).status).toBe(403)
  })
})
