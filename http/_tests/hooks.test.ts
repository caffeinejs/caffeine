import { Injectable } from '@caffeinejs/di'
import { afterEach, describe, expect, it } from 'vitest'

import { createWebApplication, type WebApplication } from '../application.js'
import {
  type ActionResult,
  Catch,
  ErrHTTPNotFound,
  type ErrorHandler,
  type Guard,
  type IContext,
  Responder,
  type RouteDefinition,
  Router,
  type SendPayload,
} from '../index.js'
import { adapter, type NodeAdapter } from '../platform/adapter.testkit.js'

// The lifecycle as every application runs it: this file is in the Node and fetch projects alike.

const trace: string[] = []

@Injectable()
class TracingGuard implements Guard {
  guard(): boolean {
    trace.push('guard')
    return true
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
  }
}

describe('lifecycle hooks', () => {
  // The program's fixed order: the application's own hooks, then a router plugin's, then the guards, then the router's,
  // then the route's, then what onRoute added.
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
          new Router('/x')
            .get('/')
            .handler(() => new ReadableStream<Uint8Array>({ pull: () => undefined, cancel: () => released.resolve() })),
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
    const seen: Array<RouteDefinition | undefined> = []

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
