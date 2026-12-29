import { AsyncLocalStorage } from 'node:async_hooks'
import { PassThrough, Readable, Stream } from 'node:stream'

import { newNoopLogger, type Logger } from '@caffeinejs/application/logger'
import {
  CaffeineIoC,
  type Container,
  type ContextKey,
  contextKey,
  ContextStorage,
  ExecutionContext,
  Injectable,
  Lifetime,
  Scopes,
} from '@caffeinejs/di'
import { Day, Millisecond, Second } from '@caffeinejs/std/duration'
import type { StandardSchemaV1 } from '@standard-schema/spec'
import { afterEach, describe, expect, it, vi, type Mock } from 'vitest'

import { createWebApplication, type WebApplication } from '../../application.js'
import { ErrWaitUntilClosed, IContext } from '../../context.js'
import { Catch, Controller, Get, Prefix } from '../../decorators/index.js'
import type { HTTPPlugin } from '../../plugin.js'
import { Responder, type ActionResult, type ResponderKit } from '../../response.js'
import { ErrCookieTooLate } from '../cookie/errors.js'
import { CookieSigner, type CookieUnsignResult } from '../cookie/signer.js'
import { ErrConfiguration } from '../error/common.js'
import type { ErrorHandler } from '../error/handler.js'
import { ErrHTTP, ErrHTTPServiceUnavailable } from '../error/http.js'
import type { Guard } from '../guards/guard.js'
import type { HookFn, RequestWrapper } from '../lifecycle/lifecycle.js'
import { ErrRouteConflict } from '../matcher/matcher.js'
import { NDJSON } from '../ndjson/ndjson.js'
import { Router } from '../routing/programmatic/programmatic.js'
import { Context } from './context.js'
import { failing, lost, uncaughtDuring } from './failing_stream.testkit.js'
import { fetchPlatform } from './fetch.js'
import { type FetchAdapter, fetchAdapter, kHosting } from './hosting.js'
import type { ContextPlatform, ResponseHead, SendHooks, ServerPlatform } from './platform.js'
import type { HTTPServer } from './server.js'

// Any router and any fetch application, as `mount` takes them: the route types each carries are not under test here.
type AnyRouter = Router<any, any, any, any, any>
type FetchApp = WebApplication<any, any, any>

// Served by every application of this file: each test reaches it at its own paths.
class ErrBoom extends Error {}

@Prefix('/v1')
@Controller('/')
class PrefixedRoot {
  @Get('/')
  root(): string {
    return 'root'
  }
}

@Controller('/catching')
class Catching {
  @Get('/')
  boom(): never {
    throw new ErrBoom('boom')
  }

  @Catch(ErrBoom)
  caught(_ctx: IContext, err: ErrBoom): object {
    return { caught: err.message }
  }
}

@Catch(Error)
class Describing implements ErrorHandler<Error> {
  handle(ctx: IContext, err: unknown): object {
    ctx.status(418)
    return { error: err instanceof Error, message: (err as Error).message }
  }
}
void [PrefixedRoot, Catching, Describing]

let serviceCounter = 0

@Lifetime(Scopes.REQUEST)
@Injectable()
class RequestScopedService {
  readonly id = ++serviceCounter
}

@Lifetime(Scopes.TRANSIENT)
@Controller('/transient-ctrl', [RequestScopedService])
class TransientController {
  constructor(private readonly svc: RequestScopedService) {}

  @Get('/svc-id')
  get(): object {
    return { id: this.svc.id }
  }
}
void [TransientController]

@Injectable()
class DenyGuard implements Guard {
  guard(): boolean {
    return false
  }
}

let app: FetchApp | undefined

afterEach(async () => {
  vi.useRealTimers()
  await app?.close().catch(() => undefined)
  app = undefined
})

async function serve(router: AnyRouter, configure: (app: FetchApp) => FetchApp = a => a): Promise<FetchApp> {
  app = configure(createWebApplication().mount(router))
  await app.bootstrap()
  return app
}

function fetchOn(served: FetchApp, path: string, init?: RequestInit) {
  return served.fetch(new Request(`http://localhost${path}`, init))
}

async function serveEngine(
  router: AnyRouter,
  options: { container?: Container; logger?: Logger; configure?: (app: FetchApp) => FetchApp } = {},
): Promise<HTTPServer> {
  let engine!: HTTPServer
  const adapter: FetchAdapter = {
    [kHosting](settings) {
      const hosting = fetchAdapter[kHosting](settings)
      return {
        ...hosting,
        serve(server, context, customize) {
          engine = server
          return hosting.serve(server, context, customize)
        },
      }
    },
  }
  const { logger, configure = a => a } = options
  const built = configure(createWebApplication({ adapter, container: options.container }).mount(router))
  app = logger === undefined ? built : built.logger(b => b.use(logger))
  await app.bootstrap()
  return engine
}

// What the engine hands the platform for `request`, beside the answer a fetch platform makes of it.
async function captured(engine: HTTPServer, request: Request): Promise<{ head: ResponseHead; res: Response }> {
  let last: ResponseHead | undefined
  const res = await engine.serve(
    {
      ...fetchPlatform,
      respond: (native, head, payload, hooks) => {
        last = head
        return fetchPlatform.respond(native, head, payload, hooks)
      },
    },
    request,
    [],
  )
  return { head: last!, res }
}

function latch(): { promise: Promise<void>; release: () => void } {
  let release!: () => void
  const promise = new Promise<void>(resolve => {
    release = resolve
  })
  return { promise, release }
}

function capturing(): Logger & { readonly error: Mock; readonly warn: Mock; readonly debug: Mock } {
  const error = vi.fn()
  const warn = vi.fn()
  const debug = vi.fn()
  return Object.assign({ ...newNoopLogger() }, { error, warn, debug })
}

const tick = () => new Promise(resolve => setImmediate(resolve))

describe('HTTPServer', () => {
  // No promise is created on the way: the runtime gets its answer in the tick it asked.
  it('answers a synchronous GET in the tick it arrived', async () => {
    const served = await serve(new Router('/s').get('/').handler(() => 'now'))

    const res = fetchOn(served, '/s')

    expect(res).toBeInstanceOf(Response)
    expect(await (res as Response).text()).toBe('now')
  })

  it('answers 404 through the error chain for an unknown route', async () => {
    const res = await fetchOn(await serve(new Router('/s')), '/nowhere')

    expect(res.status).toBe(404)
    const problem = (await res.json()) as { code: string; detail: string }
    expect(problem.code).toBe('ERR_HTTP_NOT_FOUND')
    expect(problem.detail).toBe('Route GET:/nowhere not found')
  })

  it('hands the error handler an Error for a handler that throws a value that has no string form', async () => {
    const served = await serve(
      new Router('/s').get('/').handler(() => {
        throw Object.create(null)
      }),
      a => a.errorHandling(e => e.globalHandlers(Describing)),
    )

    const res = await fetchOn(served, '/s')

    expect([res.status, await res.json()]).toEqual([
      418,
      { error: true, message: 'Cannot print the thrown object: it has no string form' },
    ])
  })

  it('hands the error handler an Error for a handler that rejects with a value that has no string form', async () => {
    const served = await serve(
      new Router('/s').get('/').handler(() => Promise.reject(Object.create(null))),
      a => a.errorHandling(e => e.globalHandlers(Describing)),
    )

    const res = await fetchOn(served, '/s')

    expect([res.status, await res.json()]).toEqual([
      418,
      { error: true, message: 'Cannot print the thrown object: it has no string form' },
    ])
  })

  it('answers 400 for a path that cannot be decoded', async () => {
    const served = await serve(new Router('/s').get('/:p').handler(ctx => ctx.req.param('p')))

    expect((await fetchOn(served, '/s/%E0%A4%A')).status).toBe(400)
  })

  it('refuses a path that cannot be decoded with a 400 whatever its method', async () => {
    const served = await serve(new Router().get('/a').handler(() => 'a'))

    expect((await fetchOn(served, '/%E0%A4%A', { method: 'DELETE' })).status).toBe(400)
  })

  // A fragment is no part of the query: `?b=1#c` holds `b=1`, and `#c?d=2` holds no query at all.
  it('reads the query up to a fragment', async () => {
    const served = await serve(new Router().get('/q').handler(ctx => ctx.req.query()))

    expect([
      await (await fetchOn(served, '/q?b=1#c')).json(),
      await (await fetchOn(served, '/q#c?d=2')).json(),
    ]).toEqual([{ b: '1' }, {}])
  })

  it('gives a refused request its path without the query', async () => {
    const served = await serve(
      new Router().get('/a').handler(() => 'a'),
      a => a.onSend(ctx => void ctx.header('x-path', ctx.req.path)),
    )

    const res = await fetchOn(served, '/%E0%A4%A?q=1')

    expect([res.status, res.headers.get('x-path')]).toEqual([400, '/%E0%A4%A'])
  })

  it('serves HEAD for a GET route with the length and no body', async () => {
    const served = await serve(new Router('/s').get('/').handler(() => 'héllo'))

    const res = await fetchOn(served, '/s', { method: 'HEAD' })

    expect(res.status).toBe(200)
    expect(res.headers.get('content-length')).toBe('6')
    expect(await res.text()).toBe('')
  })

  // A cache updates the response it stored with the headers of a 304, so a length there would tell it the
  // representation is now empty; a 204 has no content to measure.
  it.each([304, 204])('answers HEAD with %i and no body with no Content-Length', async status => {
    const served = await serve(
      new Router('/s').get('/bodyless').handler(ctx => {
        ctx.status(status)
        return undefined
      }),
    )

    const res = await fetchOn(served, '/s/bodyless', { method: 'HEAD' })

    expect(res.status).toBe(status)
    expect(res.headers.get('content-length')).toBe(null)
    expect(res.headers.get('content-type')).toBe(null)
  })

  // The length a HEAD reports is that of the GET's body: an empty one is 0.
  it('answers HEAD with 200 and an empty body with Content-Length 0', async () => {
    const served = await serve(new Router('/s').get('/empty').handler(() => undefined))

    const res = await fetchOn(served, '/s/empty', { method: 'HEAD' })

    expect(res.status).toBe(200)
    expect(res.headers.get('content-length')).toBe('0')
  })

  // A Node stream an answer carries reaches onSend as a web stream, and a web stream onSend returns goes out.
  it('hands onSend a web stream for a streamed answer and sends the stream it returns', async () => {
    let handed: unknown
    const served = await serve(
      new Router('/stream').get('/').handler(() => Readable.from(['a', 'b'])),
      a =>
        a.onSend((_ctx, payload) => {
          handed = payload
          return new Response('replaced').body
        }),
    )

    const res = await fetchOn(served, '/stream')

    expect(await res.text()).toBe('replaced')
    expect(handed).toBeInstanceOf(ReadableStream)
  })

  it('cancels the stream an onSend hook answers in place of with a value, so its source stops', async () => {
    const cancelled = Promise.withResolvers<void>()
    const served = await serve(
      new Router('/stream').get('/').handler(
        () =>
          new ReadableStream<Uint8Array>({
            pull: controller => controller.enqueue(new TextEncoder().encode('a')),
            cancel: () => cancelled.resolve(),
          }),
      ),
      a => a.onSend(() => 'replaced'),
    )

    const res = await fetchOn(served, '/stream')

    expect(await res.text()).toBe('replaced')
    await cancelled.promise
  })

  it('leaves a stream to the hook that answers with a stream reading it lazily', async () => {
    const served = await serve(
      new Router('/stream').get('/').handler(
        () =>
          new ReadableStream<Uint8Array>({
            start(controller) {
              controller.enqueue(new TextEncoder().encode('a'))
              controller.enqueue(new TextEncoder().encode('b'))
              controller.close()
            },
          }),
      ),
      a =>
        a.onSend((_ctx, payload) => {
          // Reads the stream it was handed only once its own is read: unlocked when the hook returns.
          let chunks: AsyncIterator<Uint8Array> | undefined
          return new ReadableStream<Uint8Array>(
            {
              async pull(controller) {
                chunks ??= (payload as ReadableStream<Uint8Array>)[Symbol.asyncIterator]()
                const next = await chunks.next()
                if (next.done) {
                  controller.close()
                } else {
                  controller.enqueue(next.value)
                }
              },
            },
            { highWaterMark: 0 },
          )
        }),
    )

    const res = await fetchOn(served, '/stream')

    expect(await res.text()).toBe('ab')
  })

  it('gives a transient controller a fresh request-scoped service per request', async () => {
    app = createWebApplication()
    await app.bootstrap()

    const r1 = await fetchOn(app, '/transient-ctrl/svc-id')
    const r2 = await fetchOn(app, '/transient-ctrl/svc-id')

    expect(r1.status).toBe(200)
    expect(r2.status).toBe(200)
    expect((await r2.json()) as { id: number }).toEqual({ id: ((await r1.json()) as { id: number }).id + 1 })
  })

  it("keeps an explicit HEAD route over the GET's twin, in either order", async () => {
    const router = new Router('/h')
    router
      .head('/first')
      .header('x-head', 'explicit')
      .handler(() => undefined)
    router.get('/first').handler(() => 'get')
    router.get('/last').handler(() => 'get')
    router
      .head('/last')
      .header('x-head', 'explicit')
      .handler(() => undefined)
    const served = await serve(router)

    for (const path of ['/h/first', '/h/last']) {
      expect((await fetchOn(served, path, { method: 'HEAD' })).headers.get('x-head')).toBe('explicit')
    }
  })

  it('registers a prefixed root at the prefix and with a trailing slash', async () => {
    const served = await serve(new Router('/s'))

    expect(await (await fetchOn(served, '/v1')).text()).toBe('root')
    expect(await (await fetchOn(served, '/v1/')).text()).toBe('root')
  })

  // A trailing slash never makes another route, a group root's included.
  it("answers a router's root at its path with and without the slash", async () => {
    const served = await serve(new Router('/r').get('/', () => 'root'))

    expect([(await fetchOn(served, '/r')).status, (await fetchOn(served, '/r/')).status]).toEqual([200, 200])
  })

  // A trailing slash never makes another route: a route declared with one answers both forms.
  it('answers a route declared with a trailing slash at both forms', async () => {
    const served = await serve(new Router('/r').get('/x/', () => 'x'))

    expect([(await fetchOn(served, '/r/x/')).status, (await fetchOn(served, '/r/x')).status]).toEqual([200, 200])
  })

  it('strips the base path, and routes a request without it as it came', async () => {
    const served = await serve(
      new Router('/s').get('/').handler(ctx => ctx.req.basePath),
      a => a.basePath('/api'),
    )

    expect(await (await fetchOn(served, '/api/s')).text()).toBe('/api')
    expect(await (await fetchOn(served, '/s')).text()).toBe('')
  })

  it('answers 503 when a route outlives its timeout and drops the late result', async () => {
    const logger = capturing()
    const held = latch()
    let signal: AbortSignal | undefined
    const served = await serve(
      new Router('/s')
        .get('/slow')
        .timeout(50 * Millisecond)
        .handler(async ctx => {
          signal = ctx.signal
          await held.promise
          return 'late'
        }),
      a => a.logger(b => b.use(logger)),
    )
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })

    const pending = fetchOn(served, '/s/slow')
    await vi.advanceTimersByTimeAsync(50)
    const res = await pending

    expect(res.status).toBe(503)
    expect(((await res.json()) as { code: string }).code).toBe('ERR_HTTP_SERVICE_UNAVAILABLE')
    expect(signal?.aborted).toBe(true)
    expect(signal?.reason).toBeInstanceOf(ErrHTTPServiceUnavailable)

    held.release()
    await tick()

    expect(logger.error).toHaveBeenCalledTimes(1)
    expect(logger.error).toHaveBeenCalledWith(
      expect.objectContaining({ status: 503 }),
      'Handler settled after its timeout',
    )
    vi.useRealTimers()
    await served.close()
    app = undefined
  })

  // The 503 stands once the timer fired, even while an asynchronous catch handler is still writing it.
  it('drops a handler result that settles while a catch handler answers the timeout', async () => {
    const handlerHeld = latch()
    const catchHeld = latch()
    @Catch(ErrHTTPServiceUnavailable)
    class SlowTimeoutHandler implements ErrorHandler<ErrHTTPServiceUnavailable> {
      async handle(ctx: IContext): Promise<unknown> {
        await catchHeld.promise
        return ctx.status(503).body({ caught: true })
      }
    }
    const served = await serve(
      new Router('/s')
        .get('/slow')
        .timeout(50 * Millisecond)
        .handler(async () => {
          await handlerHeld.promise
          return 'late'
        }),
      a => a.errorHandling(e => e.globalHandlers(SlowTimeoutHandler)),
    )
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })

    const pending = fetchOn(served, '/s/slow')
    await vi.advanceTimersByTimeAsync(50)
    handlerHeld.release()
    await vi.advanceTimersByTimeAsync(0)
    catchHeld.release()
    const res = await pending

    expect(res.status).toBe(503)
    expect(await res.json()).toEqual({ caught: true })
  })

  // The handler and the catch handler that answers its timeout write to one context: only the second may shape the 503.
  describe('while a catch handler answers the timeout', () => {
    interface TimedOut {
      readonly res: Response
      readonly logger: ReturnType<typeof capturing>
      /** The trailers the catch handler found once the late write was over. */
      readonly trailers: { kept: boolean; late: boolean }
      /** What the late write threw. */
      readonly thrown: unknown
    }

    // Answers a request whose handler makes `write` after its timeout, before the catch handler goes on.
    async function writeLate(write: (ctx: IContext) => unknown): Promise<TimedOut> {
      const logger = capturing()
      const handlerHeld = latch()
      const wrote = latch()
      const catching = latch()
      const catchHeld = latch()
      const trailers = { kept: false, late: false }
      let thrown: unknown

      @Catch(ErrHTTPServiceUnavailable)
      class SlowTimeoutHandler implements ErrorHandler<ErrHTTPServiceUnavailable> {
        async handle(ctx: IContext): Promise<string> {
          ctx
            .status(503)
            .header('x-caught', '1')
            .trailer('x-kept', () => 'kept')
          catching.release()
          await catchHeld.promise
          trailers.kept = ctx.hasTrailer('x-kept')
          trailers.late = ctx.hasTrailer('x-late')
          return 'too slow'
        }
      }

      const served = await serve(
        new Router('/s')
          .get('/slow')
          .timeout(50 * Millisecond)
          .handler(async ctx => {
            await handlerHeld.promise
            try {
              write(ctx as unknown as IContext)
            } catch (err) {
              thrown = err
            }
            wrote.release()
          }),
        a =>
          a
            .cookie(() => undefined)
            .errorHandling(e => e.globalHandlers(SlowTimeoutHandler))
            .logger(b => b.use(logger)),
      )
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })

      const pending = fetchOn(served, '/s/slow')
      await vi.advanceTimersByTimeAsync(50)
      await catching.promise
      handlerHeld.release()
      await wrote.promise
      catchHeld.release()
      return { res: await pending, logger, trailers, thrown }
    }

    it.each<[string, (ctx: IContext) => unknown]>([
      ['status()', ctx => ctx.status(201)],
      ['header()', ctx => ctx.header('content-type', 'text/html')],
      ['headers()', ctx => ctx.headers({ 'x-late': '1' })],
      ['removeHeader()', ctx => ctx.removeHeader('x-caught')],
      ['trailer()', ctx => ctx.trailer('x-late', () => 'late')],
      ['removeTrailer()', ctx => ctx.removeTrailer('x-kept')],
      ['body()', ctx => ctx.body('late')],
      ['redirect()', ctx => ctx.redirect('/late')],
      ['badRequest()', ctx => ctx.badRequest()],
      ['notFound()', ctx => ctx.notFound()],
      ['unprocessableContent()', ctx => ctx.unprocessableContent()],
      ['internalServerError()', ctx => ctx.internalServerError('late')],
    ])('keeps a late %s of the handler off its answer, and warns once', async (_name, write) => {
      const { res, logger, trailers, thrown } = await writeLate(write)

      expect(res.status).toBe(503)
      expect(await res.text()).toBe('too slow')
      expect(res.headers.get('content-type')).toBe('text/plain; charset=utf-8')
      expect(res.headers.get('x-caught')).toBe('1')
      expect(res.headers.get('x-late')).toBe(null)
      expect(res.headers.get('location')).toBe(null)
      expect(trailers).toEqual({ kept: true, late: false })
      expect(thrown).toBe(undefined)
      expect(logger.warn).toHaveBeenCalledTimes(1)
    })

    it.each<[string, (ctx: IContext) => unknown]>([
      ['cookie()', ctx => ctx.cookie('late', '1')],
      ['deleteCookie()', ctx => ctx.deleteCookie('late')],
    ])('refuses a late %s of the handler, as once the answer is sent', async (_name, write) => {
      const { res, thrown } = await writeLate(write)

      expect(thrown).toBeInstanceOf(ErrCookieTooLate)
      expect(res.status).toBe(503)
      expect(await res.text()).toBe('too slow')
      expect(res.headers.get('set-cookie')).toBe(null)
    })

    it('sends what the onError hooks, the catch handler and the onSend hooks write after an await', async () => {
      const never = latch()
      @Catch(ErrHTTPServiceUnavailable)
      class AwaitingTimeoutHandler implements ErrorHandler<ErrHTTPServiceUnavailable> {
        async handle(ctx: IContext): Promise<string> {
          await tick()
          ctx.status(504).header('x-caught', '1').cookie('caught', '1')
          return 'too slow'
        }
      }
      const plugin: HTTPPlugin = ({ server }) => {
        server.onError(async ctx => {
          await tick()
          ctx.header('x-on-error', '1')
        })
        server.onSend(async (ctx, payload) => {
          await tick()
          ctx.header('x-on-send', '1')
          return payload
        })
      }
      const served = await serve(
        new Router('/s')
          .get('/slow')
          .timeout(50 * Millisecond)
          .handler(() => never.promise),
        a =>
          a
            .cookie(() => undefined)
            .use(plugin)
            .errorHandling(e => e.globalHandlers(AwaitingTimeoutHandler)),
      )
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })

      const pending = fetchOn(served, '/s/slow')
      await vi.advanceTimersByTimeAsync(50)
      const res = await pending

      expect(res.status).toBe(504)
      expect(await res.text()).toBe('too slow')
      expect(res.headers.get('x-on-error')).toBe('1')
      expect(res.headers.get('x-caught')).toBe('1')
      expect(res.headers.get('x-on-send')).toBe('1')
      expect(res.headers.get('set-cookie')).toBe('caught=1; Path=/; SameSite=Lax')
    })

    // The hooks reopen the head for themselves alone: the handler must not slip a header in while one of them waits.
    it('keeps a late header of the handler off its answer while an async onSend hook holds it', async () => {
      const logger = capturing()
      const handlerHeld = latch()
      const wrote = latch()
      const sending = latch()
      const sendHeld = latch()
      const plugin: HTTPPlugin = ({ server }) => {
        server.onSend(async (ctx, payload) => {
          sending.release()
          await sendHeld.promise
          ctx.header('x-on-send', '1')
          return payload
        })
      }
      const served = await serve(
        new Router('/s')
          .get('/slow')
          .timeout(50 * Millisecond)
          .handler(async ctx => {
            await handlerHeld.promise
            ctx.header('x-late', '1')
            wrote.release()
          }),
        a => a.use(plugin).logger(b => b.use(logger)),
      )
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })

      const pending = fetchOn(served, '/s/slow')
      await vi.advanceTimersByTimeAsync(50)
      await sending.promise
      handlerHeld.release()
      await wrote.promise
      sendHeld.release()
      const res = await pending

      expect(res.status).toBe(503)
      expect(res.headers.get('x-on-send')).toBe('1')
      expect(res.headers.get('x-late')).toBe(null)
      expect(logger.warn).toHaveBeenCalledTimes(1)
    })

    // The answer is the listener's, not the timeout's: a compressor's Content-Encoding must not be taken for a late write.
    // On the real clock: a faked timer fires outside the request's async context, where no write is ever late.
    it('sends what an async onSend hook writes over an answer the handler gave as its signal aborted', async () => {
      const never = latch()
      const plugin: HTTPPlugin = ({ server }) => {
        server.onSend(async (ctx, payload) => {
          await tick()
          ctx.header('x-on-send', '1')
          return payload
        })
      }
      const served = await serve(
        new Router('/s')
          .get('/slow')
          .timeout(1 * Millisecond)
          .handler(ctx => {
            ctx.signal.addEventListener('abort', () => ctx.status(504).body('gave up'), { once: true })
            return never.promise
          }),
        a => a.use(plugin),
      )

      const res = await fetchOn(served, '/s/slow')

      expect(res.status).toBe(504)
      expect(await res.text()).toBe('gave up')
      expect(res.headers.get('x-on-send')).toBe('1')
    })

    // A callback API may call back outside the request's async context: the catch handler answers from there all the same.
    it('sends what the catch handler writes from a callback outside the request', async () => {
      const never = latch()
      const catching = latch()
      let callback!: () => void
      @Catch(ErrHTTPServiceUnavailable)
      class CallbackTimeoutHandler implements ErrorHandler<ErrHTTPServiceUnavailable> {
        handle(ctx: IContext): Promise<string> {
          return new Promise(resolve => {
            callback = () => {
              ctx.status(504).header('x-caught', '1')
              resolve('too slow')
            }
            catching.release()
          })
        }
      }
      const served = await serve(
        new Router('/s')
          .get('/slow')
          .timeout(50 * Millisecond)
          .handler(() => never.promise),
        a => a.errorHandling(e => e.globalHandlers(CallbackTimeoutHandler)),
      )
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })

      const pending = fetchOn(served, '/s/slow')
      await vi.advanceTimersByTimeAsync(50)
      await catching.promise
      callback()
      const res = await pending

      expect(res.status).toBe(504)
      expect(await res.text()).toBe('too slow')
      expect(res.headers.get('x-caught')).toBe('1')
    })
  })

  // The timeout expires the request at once, but a catch handler may still be writing its 503: a stage that was
  // waiting meanwhile must not start the handler, nor let a synchronous answer replace the 503.
  for (const kind of ['async', 'sync'] as const) {
    it(`starts no ${kind} handler after the timeout while a catch handler still answers it`, async () => {
      const beforeHandlerHeld = latch()
      const catching = latch()
      const catchHeld = latch()
      const handler = vi.fn((): string | Promise<string> => (kind === 'async' ? Promise.resolve('late') : 'late'))
      @Catch(ErrHTTPServiceUnavailable)
      class SlowTimeoutHandler implements ErrorHandler<ErrHTTPServiceUnavailable> {
        async handle(ctx: IContext): Promise<unknown> {
          catching.release()
          await catchHeld.promise
          return ctx.status(503).body({ caught: true })
        }
      }
      const served = await serve(
        new Router('/s')
          .get('/slow')
          .timeout(50 * Millisecond)
          .onBeforeHandler(() => beforeHandlerHeld.promise)
          .handler(handler),
        a => a.errorHandling(e => e.globalHandlers(SlowTimeoutHandler)),
      )
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })

      const pending = fetchOn(served, '/s/slow')
      await vi.advanceTimersByTimeAsync(50)
      await catching.promise
      beforeHandlerHeld.release()
      await vi.advanceTimersByTimeAsync(0)
      catchHeld.release()
      const res = await pending

      expect(res.status).toBe(503)
      expect(await res.json()).toEqual({ caught: true })
      expect(handler).toHaveBeenCalledTimes(0)
    })
  }

  it('runs no onBeforeHandler hook after the timeout while a catch handler still answers it', async () => {
    const onRequestHeld = latch()
    const catching = latch()
    const catchHeld = latch()
    const beforeHandler = vi.fn()
    @Catch(ErrHTTPServiceUnavailable)
    class SlowTimeoutHandler implements ErrorHandler<ErrHTTPServiceUnavailable> {
      async handle(ctx: IContext): Promise<unknown> {
        catching.release()
        await catchHeld.promise
        return ctx.status(503).body({ caught: true })
      }
    }
    const served = await serve(
      new Router('/s')
        .get('/slow')
        .timeout(50 * Millisecond)
        .onRequest(() => onRequestHeld.promise)
        .onBeforeHandler(beforeHandler)
        .handler(() => 'late'),
      a => a.errorHandling(e => e.globalHandlers(SlowTimeoutHandler)),
    )
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })

    const pending = fetchOn(served, '/s/slow')
    await vi.advanceTimersByTimeAsync(50)
    await catching.promise
    onRequestHeld.release()
    await vi.advanceTimersByTimeAsync(0)
    catchHeld.release()
    const res = await pending

    expect(res.status).toBe(503)
    expect(beforeHandler).toHaveBeenCalledTimes(0)
  })

  // Within one hook point too: an entry still waiting when the timeout fired must not hand on to the next one.
  it('runs no later onRequest hook after the timeout while a catch handler still answers it', async () => {
    const firstHeld = latch()
    const catching = latch()
    const catchHeld = latch()
    const later = vi.fn()
    @Catch(ErrHTTPServiceUnavailable)
    class SlowTimeoutHandler implements ErrorHandler<ErrHTTPServiceUnavailable> {
      async handle(ctx: IContext): Promise<unknown> {
        catching.release()
        await catchHeld.promise
        return ctx.status(503).body({ caught: true })
      }
    }
    const route = new Router('/s')
      .get('/slow')
      .timeout(50 * Millisecond)
      .onRequest(() => firstHeld.promise)
      .onRequest(later)
    const served = await serve(
      route.handler(() => 'late'),
      a => a.errorHandling(e => e.globalHandlers(SlowTimeoutHandler)),
    )
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })

    const pending = fetchOn(served, '/s/slow')
    await vi.advanceTimersByTimeAsync(50)
    await catching.promise
    firstHeld.release()
    await vi.advanceTimersByTimeAsync(0)
    catchHeld.release()
    const res = await pending

    expect(res.status).toBe(503)
    expect(later).toHaveBeenCalledTimes(0)
  })

  // The timeout is being answered, not answered yet: what it cut off must not let the request through meanwhile.
  it.each(['the handler', 'a later onRequest hook', 'the request validation'] as const)(
    'never runs %s when a hook settles while a catch handler answers the timeout',
    async what => {
      const hookHeld = latch()
      const catchHeld = latch()
      const handler = vi.fn(() => 'late')
      const laterHook = vi.fn()
      const validate = vi.fn((value: unknown) => ({ value }))
      const query: StandardSchemaV1 = { '~standard': { version: 1, vendor: 'test', validate } }
      @Catch(ErrHTTPServiceUnavailable)
      class SlowTimeoutHandler implements ErrorHandler<ErrHTTPServiceUnavailable> {
        async handle(ctx: IContext): Promise<unknown> {
          await catchHeld.promise
          return ctx.status(503).body({ caught: true })
        }
      }
      const route = new Router('/s')
        .get('/')
        .timeout(50 * Millisecond)
        .onRequest(() => hookHeld.promise)
      const configured =
        what === 'a later onRequest hook'
          ? route.onRequest(laterHook)
          : what === 'the request validation'
            ? route.schema({ querystring: query })
            : route
      const served = await serve(configured.handler(handler), a =>
        a.errorHandling(e => e.globalHandlers(SlowTimeoutHandler)),
      )
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })

      const pending = fetchOn(served, '/s')
      await vi.advanceTimersByTimeAsync(50)
      hookHeld.release()
      await vi.advanceTimersByTimeAsync(0)
      catchHeld.release()
      const res = await pending

      expect(res.status).toBe(503)
      expect(await res.json()).toEqual({ caught: true })
      expect(handler).toHaveBeenCalledTimes(0)
      if (what !== 'the handler') {
        expect(what === 'a later onRequest hook' ? laterHook : validate).toHaveBeenCalledTimes(0)
      }
    },
  )

  it("answers 503 under the server's handlerTimeout", async () => {
    const held = latch()
    const served = await serve(
      new Router('/s').get('/slow').handler(async () => {
        await held.promise
        return 'late'
      }),
      a => a.server(() => ({ handlerTimeout: 20 * Millisecond })),
    )
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })

    const pending = fetchOn(served, '/s/slow')
    await vi.advanceTimersByTimeAsync(20)

    expect((await pending).status).toBe(503)
    held.release()
  })

  it('times nothing for a synchronous handler', async () => {
    const served = await serve(
      new Router('/s')
        .get('/')
        .timeout(1 * Second)
        .handler(() => 'now'),
    )
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })

    await fetchOn(served, '/s')

    expect(vi.getTimerCount()).toBe(0)
  })

  // The answer goes out at `ctx.body`, so a handler may keep writing into the stream it answered with.
  it('sends the answer at ctx.body while the handler keeps writing into the stream', async () => {
    const served = await serve(
      new Router('/s')
        .get('/sse')
        .timeout(1 * Second)
        .handler(async ctx => {
          const stream = new TransformStream<string, string>()
          ctx.body(stream.readable)
          const writer = stream.writable.getWriter()
          await writer.write('a')
          await writer.write('b')
          await writer.close()
        }),
    )

    const res = await fetchOn(served, '/s/sse')

    expect(await res.text()).toBe('ab')
  })

  it('logs a throw after the answer and keeps the answer', async () => {
    const logger = capturing()
    const served = await serve(
      new Router('/s').get('/').handler(async ctx => {
        ctx.body('x')
        await Promise.resolve()
        throw new Error('after')
      }),
      a => a.logger(b => b.use(logger)),
    )

    const res = await fetchOn(served, '/s')
    await tick()

    expect(res.status).toBe(200)
    expect(await res.text()).toBe('x')
    expect(logger.error).toHaveBeenCalledTimes(1)
    expect(logger.error).toHaveBeenCalledWith(expect.anything(), 'Handler failed after its answer was sent')
  })

  it('ignores a header written after the answer', async () => {
    const logger = capturing()
    const served = await serve(
      new Router('/s').get('/').handler(async ctx => {
        ctx.body('x')
        await Promise.resolve()
        ctx.header('x-late', '1')
      }),
      a => a.logger(b => b.use(logger)),
    )

    const res = await fetchOn(served, '/s')
    await tick()

    expect(res.headers.get('x-late')).toBe(null)
    expect(logger.warn).toHaveBeenCalledTimes(1)
  })

  // The answer is final at ctx.body whichever way the handler runs.
  it('ignores a header a synchronous handler writes after the answer', async () => {
    const logger = capturing()
    const served = await serve(
      new Router('/s').get('/').handler(ctx => {
        ctx.body('x')
        ctx.header('x-late', '1')
      }),
      a => a.logger(b => b.use(logger)),
    )

    const res = await fetchOn(served, '/s')

    expect(res.headers.get('x-late')).toBe(null)
    expect(logger.warn).toHaveBeenCalledTimes(1)
  })

  it('logs a synchronous throw after the answer as the asynchronous one is, and keeps the answer', async () => {
    const logger = capturing()
    const served = await serve(
      new Router('/s').get('/').handler(ctx => {
        ctx.body('x')
        throw new Error('after')
      }),
      a => a.logger(b => b.use(logger)),
    )

    const res = await fetchOn(served, '/s')

    expect(await res.text()).toBe('x')
    expect(logger.error).toHaveBeenCalledWith(expect.anything(), 'Handler failed after its answer was sent')
  })

  it("runs a route's guards before its handler and answers their denial", async () => {
    const handler = vi.fn(() => 'reached')
    const served = await serve(new Router('/s').guards([DenyGuard]).get('/').handler(handler))

    const res = await fetchOn(served, '/s')

    expect(res.status).toBe(403)
    expect(handler).not.toHaveBeenCalled()
  })

  it("resolves a controller's @Catch method on the instance the request used", async () => {
    const res = await fetchOn(await serve(new Router('/s')), '/catching')

    expect(res.status).toBe(200)
    expect(await res.json()).toEqual({ caught: 'boom' })
  })

  it('resolves IContext from the container within the request', async () => {
    let same: boolean | undefined
    const served = await serve(
      new Router('/s').get('/').handler(ctx => {
        same = served.container.get(IContext) === (ctx as unknown as Context)
        return 'ok'
      }),
    )

    await fetchOn(served, '/s')

    expect(same).toBe(true)
  })

  it('resolves no request context in a request scope opened by work the request left running', async () => {
    // Torn down with the request's scope: its destroy hook says the scope is over.
    class RequestEnd {}
    const ended = latch()
    let late: Promise<IContext | undefined> | undefined
    const served = await serve(
      new Router('/s').get('/').handler(ctx => {
        served.container.get(RequestEnd)
        late = ended.promise.then(() =>
          served.container.requestScopeManager.run(() => served.container.get(IContext) as IContext | undefined),
        )
        ctx.server.waitUntil!(late)
        return 'ok'
      }),
      a => {
        a.container.bind(RequestEnd, t =>
          t
            .toSelf()
            .lifetime(Scopes.REQUEST)
            .preDestroy(() => ended.release()),
        )
        return a
      },
    )

    try {
      expect(await (await served.request('/s')).text()).toBe('ok')
      expect(await late).toBe(undefined)
    } finally {
      ended.release()
    }
  })

  it('resolves the request context in its end hooks, the last code its scope runs', async () => {
    const endRan = latch()
    let same: boolean | undefined
    const served = await serve(
      new Router('/s').get('/').handler(() => 'ok'),
      a =>
        a.onRequestEnd(ctx => {
          same = served.container.get(IContext) === (ctx as unknown as Context)
          endRan.release()
        }),
    )

    expect(await (await served.request('/s')).text()).toBe('ok')
    await endRan.promise

    expect(same).toBe(true)
  })

  // A field that describes the connection is the platform's to write, never the handler's.
  it.each<[string, Record<string, string>, string[], string[]]>([
    [
      'the fixed list',
      { 'keep-alive': 'timeout=5', 'transfer-encoding': 'chunked', 'x-kept': '1' },
      ['x-kept'],
      ['keep-alive', 'transfer-encoding'],
    ],
    [
      'what Connection names',
      { connection: 'x-hop', 'x-hop': '1', 'x-kept': '1' },
      ['x-kept'],
      ['connection', 'x-hop'],
    ],
  ])('drops the headers that describe a connection: %s', async (_case, set, kept, dropped) => {
    const served = await serve(new Router('/s').get('/').handler(ctx => ctx.headers(set).body('ok')))

    const res = await fetchOn(served, '/s')

    expect(kept.map(name => res.headers.get(name))).toEqual(kept.map(() => '1'))
    expect(dropped.map(name => res.headers.get(name))).toEqual(dropped.map(() => null))
  })

  it('hands the platform the trailers a handler set, computing them from the body that goes out', async () => {
    const engine = await serveEngine(
      new Router('/s').get('/').handler(ctx => {
        ctx.trailer('x-length', p => String((p as string).length))
        return 'hello'
      }),
    )

    const { head } = await captured(engine, new Request('http://localhost/s'))

    expect(head.trailers?.names).toEqual(['x-length'])
    expect(await head.trailers?.values()).toEqual({ 'x-length': '5' })
    expect(head.headers.trailer).toBeUndefined()
    expect(head.headers['content-length']).toBe('5')
  })

  it('computes the trailers from the bytes an onSend hook put in place of the body', async () => {
    let received: unknown
    const engine = await serveEngine(
      new Router('/s')
        .get('/')
        .onSend(() => new Uint8Array([1, 2, 3]))
        .handler(ctx => {
          ctx.trailer('x-sum', p => {
            received = p
            return String((p as Uint8Array).length)
          })
          return 'hello'
        }),
    )

    const { head } = await captured(engine, new Request('http://localhost/s'))

    expect(await head.trailers?.values()).toEqual({ 'x-sum': '3' })
    expect(received).toBeInstanceOf(Uint8Array)
    expect(Array.from(received as Uint8Array)).toEqual([1, 2, 3])
  })

  it('replaces a trailer set twice under names in another case', async () => {
    const engine = await serveEngine(
      new Router('/s').get('/').handler(ctx => {
        ctx.trailer('X-Sum', () => '1').trailer('x-sum', () => '2')
        return 'hello'
      }),
    )

    const { head } = await captured(engine, new Request('http://localhost/s'))

    expect(head.trailers?.names).toEqual(['x-sum'])
    expect(await head.trailers?.values()).toEqual({ 'x-sum': '2' })
  })

  it('hands no trailer the handler removed, and calls nothing for it', async () => {
    const removed = vi.fn(() => 'a')
    const engine = await serveEngine(
      new Router('/s').get('/').handler(ctx => {
        ctx
          .trailer('x-a', removed)
          .trailer('x-b', () => 'b')
          .removeTrailer('X-A')
        return 'hello'
      }),
    )

    const { head } = await captured(engine, new Request('http://localhost/s'))

    expect(head.trailers?.names).toEqual(['x-b'])
    expect(await head.trailers?.values()).toEqual({ 'x-b': 'b' })
    expect(removed).toHaveBeenCalledTimes(0)
  })

  // RFC 9110 §15.3.5 and §15.4.5, RFC 9112 §6.3: these answers cannot carry a trailer section.
  it.each<[string, string, string]>([
    ['HEAD answer', 'HEAD', '/plain'],
    ['204', 'GET', '/no-content'],
    ['304', 'GET', '/not-modified'],
  ])('hands no trailers to a %s', async (_case, method, path) => {
    const calls = vi.fn(() => 'v')
    const router = new Router('/s')
    router.get('/plain').handler(ctx => {
      ctx.trailer('x-v', calls)
      return 'hello'
    })
    router.get('/no-content').handler(ctx => {
      ctx.trailer('x-v', calls)
      ctx.status(204)
    })
    router.get('/not-modified').handler(ctx => {
      ctx.trailer('x-v', calls)
      ctx.status(304)
    })
    const engine = await serveEngine(router)

    const { head, res } = await captured(engine, new Request(`http://localhost/s${path}`, { method }))
    await res.text()

    expect(head.trailers).toBeUndefined()
    expect(calls).toHaveBeenCalledTimes(0)
  })

  it('hands trailers to a 205', async () => {
    const engine = await serveEngine(
      new Router('/s').get('/').handler(ctx => {
        ctx.trailer('x-v', () => 'v')
        ctx.status(205)
      }),
    )

    const { head } = await captured(engine, new Request('http://localhost/s'))

    expect(head.trailers?.names).toEqual(['x-v'])
    expect(await head.trailers?.values()).toEqual({ 'x-v': 'v' })
  })

  it('keeps the trailers on an answer an error replaced, computed over its body', async () => {
    const engine = await serveEngine(
      new Router('/s').get('/').handler(ctx => {
        ctx.trailer('x-length', p => String((p as string).length))
        throw new ErrHTTP(503, 'down')
      }),
    )

    const { head, res } = await captured(engine, new Request('http://localhost/s'))

    expect(head.trailers?.names).toEqual(['x-length'])
    expect(await head.trailers?.values()).toEqual({ 'x-length': String((await res.text()).length) })
  })

  it('keeps the trailers on the default problem after a catch handler throws', async () => {
    @Catch(Error)
    class Failing implements ErrorHandler<Error> {
      handle(ctx: IContext): never {
        ctx.trailer('x-caught', p => String((p as string).length))
        throw new Error('handler failed')
      }
    }
    const engine = await serveEngine(
      new Router('/s')
        .get('/')
        .catchBy([Failing])
        .handler(ctx => {
          ctx.trailer('x-v', () => 'v')
          throw new Error('boom')
        }),
      { logger: newNoopLogger() },
    )

    const { head, res } = await captured(engine, new Request('http://localhost/s'))

    expect(res.status).toBe(500)
    expect(head.trailers?.names).toEqual(['x-v', 'x-caught'])
    expect(await head.trailers?.values()).toEqual({ 'x-v': 'v', 'x-caught': String((await res.text()).length) })
  })

  it('keeps a trailer an onError hook sets on the answer of the error', async () => {
    const engine = await serveEngine(
      new Router('/s')
        .get('/')
        .onError(ctx => {
          ctx.trailer('x-error', () => 'e')
        })
        .handler(() => {
          throw new ErrHTTP(503, 'down')
        }),
    )

    const { head, res } = await captured(engine, new Request('http://localhost/s'))

    expect(res.status).toBe(503)
    expect(head.trailers?.names).toEqual(['x-error'])
    expect(await head.trailers?.values()).toEqual({ 'x-error': 'e' })
  })

  it("drops the trailers on the plain 500 after an error answer's onSend hook fails", async () => {
    const engine = await serveEngine(
      new Router('/s')
        .get('/')
        .onSend(ctx => {
          if (ctx.statusCode === 503) {
            throw new Error('onSend failed')
          }
        })
        .handler(ctx => {
          ctx.trailer('x-v', () => 'v')
          throw new ErrHTTP(503, 'down')
        }),
      { logger: newNoopLogger() },
    )

    const { head, res } = await captured(engine, new Request('http://localhost/s'))

    expect(res.status).toBe(500)
    expect(head.trailers).toBeUndefined()
  })

  it('hands no trailers to the plain 500, not even one its problem serializer sets', async () => {
    const serialized = vi.fn(() => 'c')
    const engine = await serveEngine(
      new Router('/s')
        .get('/')
        .onSend(ctx => {
          if (ctx.statusCode === 503) {
            throw new Error('onSend failed')
          }
        })
        .handler(() => {
          throw new ErrHTTP(503, 'down')
        }),
      {
        logger: newNoopLogger(),
        configure: a =>
          a.errorHandling(e =>
            e.serializer('application/json', (ctx, problem) => {
              ctx.trailer('x-check', serialized)
              return JSON.stringify(problem)
            }),
          ),
      },
    )

    const { head, res } = await captured(engine, new Request('http://localhost/s'))
    await res.text()

    expect(res.status).toBe(500)
    expect(head.trailers).toBeUndefined()
    expect(serialized).toHaveBeenCalledTimes(0)
  })

  it('hands no trailers to the last-resort answer of a failed error chain, not even one an onSend hook sets', async () => {
    @Catch(Error)
    class Failing implements ErrorHandler<Error> {
      handle(): never {
        // Its default problem fails too: a body that is a promise cannot be sent.
        throw new ErrHTTP(500, 'failed', { body: Promise.resolve('never') })
      }
    }
    const added = vi.fn(() => 'c')
    const engine = await serveEngine(
      new Router('/s')
        .get('/')
        .onSend(ctx => {
          ctx.trailer('x-check', added)
        })
        .handler(ctx => {
          ctx.trailer('x-v', () => 'v')
          throw new Error('boom')
        }),
      { logger: newNoopLogger(), configure: a => a.errorHandling(e => e.globalHandlers(Failing)) },
    )

    const { head, res } = await captured(engine, new Request('http://localhost/s'))
    await res.text()

    expect(res.status).toBe(500)
    expect(head.trailers).toBeUndefined()
    expect(added).toHaveBeenCalledTimes(0)
  })

  it('computes the other trailers when the logger fails on a dropped one', async () => {
    const logger = Object.assign(capturing(), {
      debug: vi.fn(() => {
        throw new Error('logger failed')
      }),
    })
    const engine = await serveEngine(
      new Router('/s').get('/').handler(ctx => {
        ctx
          .trailer('x-good', () => '1')
          .trailer('x-bad', () => {
            throw new Error('no')
          })
        return 'hello'
      }),
      { logger },
    )

    const { head } = await captured(engine, new Request('http://localhost/s'))

    expect(await head.trailers?.values()).toEqual({ 'x-good': '1' })
  })

  it('drops a trailer a Connection field names', async () => {
    const hop = vi.fn(() => 'h')
    const engine = await serveEngine(
      new Router('/s').get('/').handler(ctx => {
        ctx.header('connection', 'x-hop')
        ctx.trailer('x-hop', hop).trailer('x-kept', () => 'k')
        return 'hello'
      }),
    )

    const { head } = await captured(engine, new Request('http://localhost/s'))

    expect(head.trailers?.names).toEqual(['x-kept'])
    expect(await head.trailers?.values()).toEqual({ 'x-kept': 'k' })
    expect(hop).toHaveBeenCalledTimes(0)
  })

  const failure = new Error('no')
  const notFieldValue = 'Cannot send a trailer: its value is not a field value: dropping it'
  it.each<[string, () => string | Promise<string>, (reqId: string) => unknown[]]>([
    [
      'throws',
      () => {
        throw failure
      },
      reqId => [{ reqId, err: failure, trailer: 'x-bad' }, 'Cannot send a trailer: its function failed: dropping it'],
    ],
    [
      'rejects',
      async () => {
        throw failure
      },
      reqId => [{ reqId, err: failure, trailer: 'x-bad' }, 'Cannot send a trailer: its function failed: dropping it'],
    ],
    ['gives no string', () => 5 as never, reqId => [{ reqId, trailer: 'x-bad' }, notFieldValue]],
    ['gives a line break', () => 'a\r\nb', reqId => [{ reqId, trailer: 'x-bad' }, notFieldValue]],
    ['gives a leading space', () => ' a', reqId => [{ reqId, trailer: 'x-bad' }, notFieldValue]],
    ['gives a trailing space', () => 'a ', reqId => [{ reqId, trailer: 'x-bad' }, notFieldValue]],
    ['gives a trailing tab', () => 'a\t', reqId => [{ reqId, trailer: 'x-bad' }, notFieldValue]],
    ['gives a control character', () => 'a\x01b', reqId => [{ reqId, trailer: 'x-bad' }, notFieldValue]],
    ['gives a NUL', () => 'a\x00b', reqId => [{ reqId, trailer: 'x-bad' }, notFieldValue]],
  ])('drops and logs at debug a trailer whose function %s, keeping the others', async (_case, bad, logged) => {
    const logger = capturing()
    let reqId: string | undefined
    const engine = await serveEngine(
      new Router('/s').get('/').handler(ctx => {
        reqId = ctx.req.id
        ctx.trailer('x-good', () => '1').trailer('x-bad', bad)
        return 'hello'
      }),
      { logger },
    )

    const { head } = await captured(engine, new Request('http://localhost/s'))

    expect(await head.trailers?.values()).toEqual({ 'x-good': '1' })
    expect(logger.debug).toHaveBeenCalledExactlyOnceWith(...logged(reqId!))
    expect(logger.error).not.toHaveBeenCalled()
  })

  it('keeps a trailer whose value has a tab inside', async () => {
    const logger = capturing()
    const engine = await serveEngine(
      new Router('/s').get('/').handler(ctx => {
        ctx.trailer('x-tab', () => 'a\tb')
        return 'hello'
      }),
      { logger },
    )

    const { head } = await captured(engine, new Request('http://localhost/s'))

    expect(await head.trailers?.values()).toEqual({ 'x-tab': 'a\tb' })
    expect(logger.debug).not.toHaveBeenCalled()
  })

  it('keeps a trailer named __proto__', async () => {
    const engine = await serveEngine(
      new Router('/s').get('/').handler(ctx => {
        ctx.trailer('__proto__', () => 'v')
        return 'hello'
      }),
    )

    const { head } = await captured(engine, new Request('http://localhost/s'))

    expect(Object.keys((await head.trailers?.values()) ?? {})).toEqual(['__proto__'])
  })

  it.each(['another request', 'no request'])(
    'runs a trailer set and computed from %s in its own request',
    async from => {
      class Session {}
      const container = new CaffeineIoC()
      container.bind(Session, t => t.toSelf().lifetime(Scopes.REQUEST))
      const entered = latch()
      let setTrailer!: () => void
      let own: Session | undefined
      let found: Session | undefined
      // Runs a function in the async context of what sets the trailer.
      let elsewhere = AsyncLocalStorage.snapshot()
      const router = new Router('/s')
      router.get('/a').handler(async ctx => {
        own = container.get(Session)
        await new Promise<void>(resolve => {
          setTrailer = () => {
            ctx.trailer('x-scope', () => {
              found = container.get(Session)
              return 'v'
            })
            resolve()
          }
          entered.release()
        })
        return 'a'
      })
      router.get('/b').handler(() => {
        container.get(Session)
        elsewhere = AsyncLocalStorage.snapshot()
        setTrailer()
        return 'b'
      })
      const engine = await serveEngine(router, { container, logger: newNoopLogger() })
      // The trailers are computed as the head is handed over: the request scope ends once the answer has gone.
      let computed: Promise<Record<string, string>> | undefined
      const platform: typeof fetchPlatform = {
        ...fetchPlatform,
        respond: (native, head, payload, hooks) => {
          computed ??= elsewhere(() => head.trailers?.values())
          return fetchPlatform.respond(native, head, payload, hooks)
        },
      }

      const answered = engine.serve(platform, new Request('http://localhost/s/a'), [])
      await entered.promise
      if (from === 'another request') {
        await engine.serve(fetchPlatform, new Request('http://localhost/s/b'), [])
      } else {
        setTrailer()
      }
      await answered

      expect(await computed).toEqual({ 'x-scope': 'v' })
      expect(own).toBeInstanceOf(Session)
      expect(found).toBe(own)
    },
  )

  it.each<[string, (ctx: IContext) => unknown]>([
    ['trailer', ctx => ctx.trailer('x-late', () => 'v')],
    ['removeTrailer', ctx => ctx.removeTrailer('x-early')],
  ])('ignores a %s call once the answer has gone, with a warning', async (method, late) => {
    const logger = capturing()
    const responded = latch()
    let set: boolean[] | undefined
    const served = await serve(
      new Router('/s').get('/').handler(ctx => {
        ctx.trailer('x-early', () => 'e')
        return 'ok'
      }),
      a =>
        a
          .logger(b => b.use(logger))
          .onResponse(ctx => {
            late(ctx)
            set = [ctx.hasTrailer('x-late'), ctx.hasTrailer('x-early')]
            responded.release()
          }),
    )

    await (await fetchOn(served, '/s')).text()
    await responded.promise

    expect(set).toEqual([false, true])
    expect(logger.warn).toHaveBeenCalledExactlyOnceWith(
      { reqId: expect.any(String), method },
      'Cannot change the response once it is sent: ignoring',
    )
  })

  it('ignores trailers without an adapter, keeping content-length and calling nothing', async () => {
    const calls = vi.fn(() => 'v')
    const served = await serve(
      new Router('/s').get('/').handler(ctx => {
        ctx.trailer('x-v', calls)
        return 'hello'
      }),
    )

    const res = await fetchOn(served, '/s')

    expect(res.headers.get('content-length')).toBe('5')
    expect(res.headers.get('trailer')).toBe(null)
    expect(await res.text()).toBe('hello')
    expect(calls).toHaveBeenCalledTimes(0)
  })

  // The answer has left when the scope ends: a destroy hook that fails is reported, not answered.
  it('logs a request scope whose destroy hook fails, and still answers', async () => {
    class Session {}
    const logger = capturing()
    const container = new CaffeineIoC()
    container.bind(Session, t =>
      t
        .toSelf()
        .lifetime(Scopes.REQUEST)
        .preDestroy(() => {
          throw new Error('the session would not close')
        }),
    )
    const router = new Router('/s')
    router
      .get('/')
      .inject(i => ({ session: i.provide(Session) }))
      .handler((_ctx, deps) => {
        deps.session.get()
        return 'ok'
      })
    app = createWebApplication({ container })
      .logger(b => b.use(logger))
      .mount(router)
    await app.bootstrap()

    const res = await fetchOn(app, '/s')

    expect(res.status).toBe(200)
    expect(await res.text()).toBe('ok')
    await vi.waitFor(() =>
      expect(logger.error).toHaveBeenCalledWith(
        expect.objectContaining({ err: expect.any(AggregateError) }),
        'Cannot tear down the request scope',
      ),
    )
  })

  it.each<[string, (router: AnyRouter) => void]>([
    [
      'a schema that is neither a TypeBox schema nor a Standard Schema',
      r =>
        void r
          .get('/x')
          .schema({ querystring: { type: 'object' } } as never)
          .handler(() => 'x'),
    ],
    [
      'a constraint',
      r =>
        void r
          .get('/x')
          .config({ constraints: { version: '1.0.0' } } as never)
          .handler(() => 'x'),
    ],
    [
      'a @Timeout of 0',
      r =>
        void r
          .get('/x')
          .timeout(0)
          .handler(() => 'x'),
    ],
    // Past what a timer can wait, a timer fires at once.
    [
      'a @Timeout of 30 days',
      r =>
        void r
          .get('/x')
          .timeout(30 * Day)
          .handler(() => 'x'),
    ],
  ])('refuses %s at start-up', async (_feature, declare) => {
    const router = new Router('/refused')
    declare(router)
    app = createWebApplication().mount(router)

    const booting = app.bootstrap()

    await expect(booting).rejects.toThrow(ErrConfiguration)
    await expect(booting).rejects.toThrow('/refused/x')
  })

  it('refuses two routes on one method and path with ErrRouteConflict', async () => {
    app = createWebApplication().mount(
      new Router('/twice').get('/').handler(() => 'a'),
      new Router('/twice').get('/').handler(() => 'b'),
    )

    await expect(app.bootstrap()).rejects.toThrow(ErrRouteConflict)
  })

  it('answers 503 through the error chain while closing, and close() waits for the request in flight', async () => {
    const started = latch()
    const held = latch()
    const router = new Router('/s')
    router.get('/slow').handler(async () => {
      started.release()
      await held.promise
      return 'done'
    })
    router.get('/fast').handler(() => 'fast')
    const served = await serve(router, a => a.shutdown(s => s.drainDelay(0)))

    const first = fetchOn(served, '/s/slow')
    await started.promise
    let closed = false
    const closing = served.close().then(() => {
      closed = true
    })
    await tick()

    const second = await fetchOn(served, '/s/fast')
    expect(second.status).toBe(503)
    expect(((await second.json()) as { code: string }).code).toBe('ERR_HTTP_SERVICE_UNAVAILABLE')
    expect(closed).toBe(false)

    held.release()
    await closing
    expect(await (await first).text()).toBe('done')
    app = undefined
  })

  it('lets onBeforeClose end a request in flight, refused new requests meanwhile, before onClose runs', async () => {
    const started = latch()
    const held = latch()
    const trace: string[] = []
    let status: number | undefined
    const router = new Router('/s')
    router.get('/slow').handler(async () => {
      started.release()
      await held.promise
      return 'done'
    })
    router.get('/fast').handler(() => 'fast')
    const served = await serve(router, a =>
      a
        .shutdown(s => s.drainDelay(0))
        .onBeforeClose(async () => {
          trace.push('before')
          status = (await fetchOn(served, '/s/fast')).status
          held.release()
        })
        .onClose(() => void trace.push('closed')),
    )

    const slow = fetchOn(served, '/s/slow')
    await started.promise
    await served.close()

    expect(status).toBe(503)
    expect(await (await slow).text()).toBe('done')
    expect(trace).toEqual(['before', 'closed'])
    app = undefined
  })

  it('runs the next onBeforeClose and every onClose when one fails, and close() reports the first failure', async () => {
    const err = new Error('before')
    const err2 = new Error('close')
    const logger = capturing()
    const trace: string[] = []
    const served = await serve(new Router('/s'), a =>
      a
        .logger(b => b.use(logger))
        // Ends a tick later: a hook started before it had ended would push first.
        .onBeforeClose(async () => {
          await Promise.resolve()
          trace.push('first')
          throw err
        })
        .onBeforeClose(() => void trace.push('second'))
        .onClose(() => {
          trace.push('closed')
          throw err2
        }),
    )

    const failure = await served.close().catch((e: unknown) => e)

    expect(failure).toBeInstanceOf(AggregateError)
    expect((failure as AggregateError).errors).toHaveLength(1)
    expect((failure as AggregateError).errors[0]).toBe(err)
    expect(trace).toEqual(['first', 'second', 'closed'])
    expect(logger.error.mock.calls.some(([o]) => o?.err === err)).toBe(true)
    expect(logger.error.mock.calls.some(([o]) => o?.err === err2)).toBe(true)
    app = undefined
  })

  it('serves a request that arrives during onBeforeClose when return503OnClosing is false, with nothing in flight', async () => {
    let answer: Response | undefined
    const served = await serve(
      new Router('/s').get('/fast').handler(() => 'fast'),
      a =>
        a
          .server(() => ({ return503OnClosing: false }))
          .shutdown(s => s.drainDelay(0))
          .onBeforeClose(async () => {
            answer = await fetchOn(served, '/s/fast')
          }),
    )

    await served.close()

    expect(answer!.status).toBe(200)
    expect(await answer!.text()).toBe('fast')
    app = undefined
  })

  // The drain is held for the hooks even when none is registered: a request that arrives as the close begins is
  // served as `return503OnClosing` says, not answered the plain 503 of a closed server.
  it('serves a request that arrives as close() begins when return503OnClosing is false, with no onBeforeClose', async () => {
    const engine = await serveEngine(
      new Router('/s').get('/').handler(() => 'ok'),
      {
        configure: a => a.server(() => ({ return503OnClosing: false })).shutdown(s => s.drainDelay(0)),
      },
    )

    const closing = engine.close()
    const res = await engine.serve(fetchPlatform, new Request('http://localhost/s'), [])
    await closing

    expect(res.status).toBe(200)
    expect(await res.text()).toBe('ok')
  })

  it('refuses a request whose path cannot be decoded with the closing 503', async () => {
    const held = latch()
    const router = new Router('/s')
    router.get('/held').handler(async () => {
      await held.promise
      return 'done'
    })
    const served = await serve(router, a => a.shutdown(s => s.drainDelay(0)))

    const first = fetchOn(served, '/s/held')
    const closing = served.close()
    await tick()

    const res = await served.fetch(new Request('http://localhost/%'))
    expect(res.status).toBe(503)

    held.release()
    await closing
    await first
    app = undefined
  })

  it('hands the error handlers the decoded path of a request refused while closing', async () => {
    const held = latch()
    const seen = vi.fn()
    @Catch(ErrHTTPServiceUnavailable)
    class ClosingPath implements ErrorHandler<ErrHTTPServiceUnavailable> {
      handle(ctx: IContext): void {
        seen(ctx.req.path)
        ctx.status(503).body('closing')
      }
    }
    const router = new Router('/s')
    router.get('/held').handler(async () => {
      await held.promise
      return 'done'
    })
    const served = await serve(router, a =>
      a.errorHandling(e => e.globalHandlers(ClosingPath)).shutdown(s => s.drainDelay(0)),
    )

    const first = fetchOn(served, '/s/held')
    const closing = served.close()
    await tick()

    const res = await served.fetch(new Request('http://localhost/s/caf%C3%A9'))
    expect(res.status).toBe(503)
    expect(seen).toHaveBeenCalledExactlyOnceWith('/s/café')

    held.release()
    await closing
    await first
    app = undefined
  })

  it('serves a request that arrives while closing when return503OnClosing is false, and close() waits for it', async () => {
    const first = latch()
    const second = latch()
    const entered = latch()
    const onClose = vi.fn()
    let secondHadWaitUntil: boolean | undefined
    const router = new Router('/s')
    router.get('/first').handler(async () => {
      await first.promise
      return 'first'
    })
    router.get('/second').handler(async ctx => {
      secondHadWaitUntil = 'waitUntil' in ctx.server
      entered.release()
      await second.promise
      return 'second'
    })
    const served = await serve(router, a =>
      a
        .server(() => ({ return503OnClosing: false }))
        .shutdown(s => s.drainDelay(0))
        .onClose(onClose),
    )

    const firstRes = fetchOn(served, '/s/first')
    const closing = served.close()
    await tick()
    const secondRes = fetchOn(served, '/s/second')
    await entered.promise

    first.release()
    const answeredFirst = await firstRes
    expect(answeredFirst.status).toBe(200)
    await tick()
    expect(onClose).not.toHaveBeenCalled()

    second.release()
    const answeredSecond = await secondRes
    expect(answeredSecond.status).toBe(200)
    await closing
    expect(onClose).toHaveBeenCalledTimes(1)
    expect(secondHadWaitUntil).toBe(false)
    app = undefined
  })

  it('accepts work in onSend after ctx.body and observes refused work from onResponse', async () => {
    const accepted = latch()
    const refused = Promise.withResolvers<void>()
    const failure = new Error('refused work failed')
    const logger = capturing()
    const responded = latch()
    const onClose = vi.fn()
    let reqId: string | undefined
    let waitUntil: IContext['server']['waitUntil']
    let refusal: unknown
    const served = await serve(
      new Router('/s').get('/').handler(ctx => {
        reqId = ctx.req.id
        ctx.body('ok')
      }),
      a =>
        a
          .logger(b => b.use(logger))
          .shutdown(s => s.drainDelay(0))
          .onSend(ctx => {
            waitUntil = ctx.server.waitUntil!
            waitUntil(accepted.promise)
          })
          .onResponse(() => {
            try {
              waitUntil!(refused.promise)
            } catch (err) {
              refusal = err
            }
            responded.release()
          })
          .onClose(onClose),
    )

    try {
      const res = await served.request('/s')
      expect(await res.text()).toBe('ok')
      await responded.promise
      expect(refusal).toBeInstanceOf(ErrWaitUntilClosed)
      expect(refusal).toMatchObject({
        code: 'ERR_WAIT_UNTIL_CLOSED',
        message: expect.stringContaining('Cannot register background work: the request is no longer accepting work'),
      })

      const closing = served.close()
      await tick()
      expect(onClose).not.toHaveBeenCalled()
      accepted.release()
      await closing
      expect(onClose).toHaveBeenCalledTimes(1)

      refused.reject(failure)
      await tick()
      expect(logger.error).toHaveBeenCalledExactlyOnceWith({ reqId, err: failure }, 'Background work failed')
    } finally {
      accepted.release()
      refused.resolve()
    }
  })

  it('drains independent work registered by an already admitted request during graceful shutdown', async () => {
    const admitted = latch()
    const register = latch()
    const held = latch()
    const failure = new Error('one task failed')
    const logger = capturing()
    const onClose = vi.fn()
    let reqId: string | undefined
    const served = await serve(
      new Router('/s').get('/').handler(async ctx => {
        reqId = ctx.req.id
        const waitUntil = ctx.server.waitUntil!
        admitted.release()
        await register.promise
        waitUntil(held.promise)
        waitUntil(Promise.reject(failure))
        return 'ok'
      }),
      a =>
        a
          .logger(b => b.use(logger))
          .shutdown(s => s.drainDelay(0))
          .onClose(onClose),
    )

    try {
      const pending = served.request('/s')
      await admitted.promise
      const closing = served.close()
      await tick()
      register.release()

      expect(await (await pending).text()).toBe('ok')

      expect(logger.error).toHaveBeenCalledExactlyOnceWith({ reqId, err: failure }, 'Background work failed')
      expect(onClose).not.toHaveBeenCalled()

      const closingAgain = served.close()
      held.release()
      await Promise.all([closing, closingAgain])
      expect(onClose).toHaveBeenCalledTimes(1)
    } finally {
      register.release()
      held.release()
    }
  })

  it('answers a plain 503 when the last background task settles during shutdown', async () => {
    const work = latch()
    const errorHook = latch()
    const onError = vi.fn(() => errorHook.promise)
    const served = await serve(
      new Router('/s').get('/').handler(ctx => {
        ctx.server.waitUntil!(work.promise)
        return 'ok'
      }),
      a => a.shutdown(s => s.drainDelay(0)).onError(onError),
    )

    try {
      expect(await (await served.request('/s')).text()).toBe('ok')
      const closing = served.close()
      await tick()
      const late = work.promise.then(() => served.request('/s'))
      work.release()
      await tick()

      expect(onError).not.toHaveBeenCalled()
      const response = await late
      expect(response.status).toBe(503)
      expect(await response.text()).toBe('Service Unavailable')
      await closing
    } finally {
      work.release()
      errorHook.release()
    }
  })

  it('drains and reports rejected work when the container does not expose context storage', async () => {
    // The request scope owns its storage. This container exposes neither the storage nor its dependent IContext
    // binding.
    const container = new CaffeineIoC().overrides(ops => {
      ops.unbind(IContext)
      ops.unbind(ContextStorage)
    })
    const work = Promise.withResolvers<void>()
    const logger = capturing()
    const onClose = vi.fn()
    app = createWebApplication({ container })
      .logger(b => b.use(logger))
      .shutdown(s => s.drainDelay(0))
      .onClose(onClose)
      .mount(
        new Router('/s').get('/').handler(ctx => {
          ctx.server.waitUntil!(work.promise)
          return ctx.req.id
        }),
      )
    await app.bootstrap()

    try {
      const response = await app.request('/s')
      expect(response.status).toBe(200)
      const reqId = await response.text()
      const closing = app.close()
      await tick()
      expect(onClose).not.toHaveBeenCalled()
      const err = new Error('task failed')
      work.reject(err)
      await closing
      expect(logger.error).toHaveBeenCalledExactlyOnceWith({ reqId, err }, 'Background work failed')
      expect(onClose).toHaveBeenCalledTimes(1)
    } finally {
      work.resolve()
    }
  })

  it('finishes shutdown when reporting a rejected background task throws', async () => {
    const work = Promise.withResolvers<void>()
    const logger = capturing()
    logger.error.mockImplementation(() => {
      throw new Error('log transport failed')
    })
    const served = await serve(
      new Router('/s').get('/').handler(ctx => {
        ctx.server.waitUntil!(work.promise)
        return 'ok'
      }),
      a => a.logger(b => b.use(logger)).shutdown(s => s.drainDelay(0)),
    )

    try {
      expect(await (await served.request('/s')).text()).toBe('ok')
      const closing = served.close()
      const err = new Error('task failed')
      work.reject(err)
      await closing
      await tick()
      expect(logger.error).toHaveBeenCalledExactlyOnceWith({ reqId: expect.any(String), err }, 'Background work failed')
    } finally {
      work.resolve()
    }
  })

  // A logger that throws loses the line that reports a failed end hook, never the hooks after it nor the release.
  it('releases a request whose end hook fails while its logger throws', async () => {
    const logger = capturing()
    logger.error.mockImplementation(() => {
      throw new Error('log transport failed')
    })
    const trace: string[] = []
    const slot = {} as { key: ContextKey<IContext>; store: ContextStorage }
    let frame: ExecutionContext | undefined
    const served = await serve(
      new Router('/s').get('/').handler(() => {
        frame = slot.store.getStore()
        return 'ok'
      }),
      a =>
        a
          .logger(b => b.use(logger))
          .use(({ server, container }) => {
            slot.key = server.contextKey
            slot.store = container.get(ContextStorage)
          })
          .onRequestEnd(async () => {
            trace.push('first')
            throw new Error('end hook failed')
          })
          .onRequestEnd(() => void trace.push('second')),
    )

    expect(await (await served.request('/s')).text()).toBe('ok')
    await tick()

    expect(trace).toEqual(['first', 'second'])
    expect(frame!.get(slot.key)).toBe(undefined)
    await served.close()
  })

  // A task that starts its work as it is subscribed to, as a lazy promise does, must run it once, and in its request.
  it('subscribes once to a task waitUntil registered, in the request that registered it', async () => {
    let subscriptions = 0
    let handled: unknown
    let seen: unknown
    const slot = {} as { key: ContextKey<IContext>; store: ContextStorage }
    const task = {
      then(onFulfilled: () => void, onRejected: (err: unknown) => void): void {
        subscriptions++
        seen = slot.store.getStore()?.get(slot.key)
        void Promise.resolve().then(onFulfilled, onRejected)
      },
    } as unknown as Promise<void>
    const served = await serve(
      new Router('/s').get('/').handler(ctx => {
        handled = ctx
        ctx.server.waitUntil!(task)
        return 'ok'
      }),
      a =>
        a.use(({ server, container }) => {
          slot.key = server.contextKey
          slot.store = container.get(ContextStorage)
        }),
    )

    expect(await (await served.request('/s')).text()).toBe('ok')
    await tick()

    expect(subscriptions).toBe(1)
    expect(seen).toBe(handled)
  })

  it('cuts an unread injected stream when its adapter registers cancellation after a forced close', async () => {
    const register = latch()
    const cancel = vi.fn()
    const platform: typeof fetchPlatform = {
      ...fetchPlatform,
      respond: (native, head, payload, hooks) =>
        fetchPlatform.respond(native, head, payload, {
          sent: hooks.sent,
          cancelWith: cut => void register.promise.then(() => hooks.cancelWith(cut)),
        }),
    }
    const engine = await serveEngine(
      new Router('/s')
        .get('/')
        .handler(
          () => new ReadableStream<Uint8Array>({ start: controller => controller.enqueue(new Uint8Array(1)), cancel }),
        ),
    )
    const response = await engine.serve(platform, new Request('http://localhost/s'), [])

    try {
      const closing = engine.close()
      engine.forceClose()
      expect(cancel).not.toHaveBeenCalled()
      register.release()
      await tick()
      expect(cancel).toHaveBeenCalledExactlyOnceWith(expect.any(ErrHTTPServiceUnavailable))
      await expect(response.text()).rejects.toBeInstanceOf(ErrHTTPServiceUnavailable)
      await closing
    } finally {
      register.release()
      await response.body?.cancel().catch(() => undefined)
    }
  })

  it("runs onClose only once a request scope's async teardown has settled", async () => {
    class Scoped {}
    const entered = latch()
    const teardown = latch()
    const onClose = vi.fn()
    const served = await serve(
      new Router('/s').get('/').handler(() => {
        served.container.get(Scoped)
        return 'ok'
      }),
      a => {
        a.container.bind(Scoped, t =>
          t
            .toSelf()
            .lifetime(Scopes.REQUEST)
            .preDestroy(() => {
              entered.release()
              return teardown.promise
            }),
        )
        return a.shutdown(s => s.drainDelay(0)).onClose(onClose)
      },
    )

    try {
      expect(await (await served.request('/s')).text()).toBe('ok')
      await entered.promise
      const closing = served.close()
      await tick()
      expect(onClose).not.toHaveBeenCalled()
      teardown.release()
      await closing
      expect(onClose).toHaveBeenCalledTimes(1)
    } finally {
      teardown.release()
    }
  })

  it('cancels only the unread stream, once, when graceful shutdown becomes forced', async () => {
    const router = new Router('/s')
    router.get('/finished').handler(() => new Response('done').body)
    router
      .get('/unread')
      .handler(() => new ReadableStream<Uint8Array>({ start: controller => controller.enqueue(new Uint8Array(1)) }))
    const engine = await serveEngine(router)
    let hooks!: SendHooks
    const cancel = vi.fn()
    const platform: typeof fetchPlatform = {
      ...fetchPlatform,
      respond(native, head, payload, current) {
        hooks = current
        return fetchPlatform.respond(native, head, payload, {
          sent: current.sent,
          cancelWith: cut =>
            current.cancelWith(reason => {
              cancel(reason)
              cut(reason)
            }),
        })
      },
    }

    const finished = await engine.serve(platform, new Request('http://localhost/s/finished'), [])
    expect(await finished.text()).toBe('done')
    const afterFinish = vi.fn()
    hooks.cancelWith(afterFinish)

    const unread = await engine.serve(platform, new Request('http://localhost/s/unread'), [])
    const closing = engine.close()
    engine.forceClose()
    // Registered after the cut: ignored.
    const afterCut = vi.fn()
    hooks.cancelWith(afterCut)
    await closing

    await expect(unread.text()).rejects.toBeInstanceOf(ErrHTTPServiceUnavailable)
    expect(cancel).toHaveBeenCalledExactlyOnceWith(expect.any(ErrHTTPServiceUnavailable))
    expect(afterFinish).not.toHaveBeenCalled()
    expect(afterCut).not.toHaveBeenCalled()
  })

  describe('closing signal', () => {
    class KitKeeper extends Responder {
      kit: ResponderKit | undefined

      respond(_ctx: IContext, kit: ResponderKit): ActionResult {
        this.kit = kit
        return 'kept'
      }
    }

    async function served(
      configure?: (app: FetchApp) => FetchApp,
    ): Promise<{ engine: HTTPServer; signal: AbortSignal }> {
      const keeper = new KitKeeper()
      const engine = await serveEngine(
        new Router('/k').get('/').handler(() => keeper),
        { configure },
      )
      const response = await engine.serve(fetchPlatform, new Request('http://localhost/k'), [])
      expect(await response.text()).toBe('kept')
      return { engine, signal: keeper.kit!.closing }
    }

    it('aborts the closing signal when the server is force-closed', async () => {
      const { engine, signal } = await served()
      expect(signal.aborted).toBe(false)

      engine.forceClose()

      expect(signal.aborted).toBe(true)
    })

    it('runs onBeforeClose once the closing signal has aborted, and once for two close() calls', async () => {
      const aborted: boolean[] = []
      let signal: AbortSignal | undefined
      const { engine, signal: closing } = await served(a => a.onBeforeClose(() => void aborted.push(signal!.aborted)))
      signal = closing

      await Promise.all([engine.close(), engine.close()])

      expect(aborted).toEqual([true])
    })

    it('lets a closing listener call close() again', async () => {
      const { engine, signal } = await served()
      let again: Promise<void> | undefined
      signal.addEventListener('abort', () => {
        again = engine.close()
      })

      const closing = engine.close()

      await expect(closing).resolves.toBeUndefined()
      await expect(again).resolves.toBeUndefined()
    })
  })

  it('keeps registered work pending after the caller aborts its injected response stream', async () => {
    const held = latch()
    const onClose = vi.fn()
    const cancel = vi.fn()
    const served = await serve(
      new Router('/s').get('/').handler(ctx => {
        ctx.server.waitUntil!(held.promise)
        return new ReadableStream<Uint8Array>({ start: controller => controller.enqueue(new Uint8Array(1)), cancel })
      }),
      a => a.shutdown(s => s.drainDelay(0)).onClose(onClose),
    )
    const controller = new AbortController()
    const reason = new Error('caller disconnected')

    try {
      const response = await served.request('/s', { signal: controller.signal })
      expect(response.status).toBe(200)
      controller.abort(reason)
      await expect(response.text()).rejects.toBe(reason)
      expect(cancel).toHaveBeenCalledExactlyOnceWith(reason)

      const closing = served.close()
      await tick()
      expect(onClose).not.toHaveBeenCalled()
      held.release()
      await closing
      expect(onClose).toHaveBeenCalledTimes(1)
    } finally {
      controller.abort(reason)
      held.release()
    }
  })

  it('refuses work registered by a handler after its route timeout', async () => {
    const resume = latch()
    const attempted = latch()
    let refusal: unknown
    const served = await serve(
      new Router('/s')
        .get('/')
        .timeout(50 * Millisecond)
        .handler(async ctx => {
          const waitUntil = ctx.server.waitUntil!
          await resume.promise
          try {
            waitUntil(Promise.resolve())
          } catch (err) {
            refusal = err
          }
          attempted.release()
          return 'late'
        }),
      a => a.logger(b => b.use(newNoopLogger())),
    )
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })

    try {
      const pending = served.request('/s')
      await vi.advanceTimersByTimeAsync(50)
      expect((await pending).status).toBe(503)
      resume.release()
      await attempted.promise
      expect(refusal).toMatchObject({ code: 'ERR_WAIT_UNTIL_CLOSED' })
    } finally {
      resume.release()
    }
  })

  it('refuses work registered by the error handler that answers a failed onSend', async () => {
    let refusal: unknown
    let failed = false
    @Catch(Error)
    class RegisteringHandler implements ErrorHandler<Error> {
      async handle(ctx: IContext): Promise<unknown> {
        try {
          ctx.server.waitUntil!(Promise.resolve())
        } catch (err) {
          refusal = err
        }
        return ctx.status(418).body('caught')
      }
    }
    const served = await serve(
      new Router('/s').get('/').handler(() => 'ok'),
      a =>
        a
          .logger(b => b.use(newNoopLogger()))
          .errorHandling(e => e.globalHandlers(RegisteringHandler))
          .onSend(() => {
            if (!failed) {
              failed = true
              throw new Error('onSend failed')
            }
          }),
    )

    const res = await served.request('/s')

    expect(res.status).toBe(418)
    expect(await res.text()).toBe('caught')
    expect(refusal).toBeInstanceOf(ErrWaitUntilClosed)
    expect(refusal).toMatchObject({ code: 'ERR_WAIT_UNTIL_CLOSED' })
  })

  it('forces shutdown at its deadline and observes work that rejects after close', async () => {
    const registered = Promise.withResolvers<void>()
    const refused = Promise.withResolvers<void>()
    const failure = new Error('registered work failed')
    const lateFailure = new Error('refused work failed')
    const logger = capturing()
    const onClose = vi.fn()
    const admitted = latch()
    const resume = latch()
    const attempted = latch()
    let reqId: string | undefined
    let refusal: unknown
    const served = await serve(
      new Router('/s').get('/').handler(async ctx => {
        reqId = ctx.req.id
        const waitUntil = ctx.server.waitUntil!
        admitted.release()
        waitUntil(registered.promise)
        await resume.promise
        try {
          waitUntil(refused.promise)
        } catch (err) {
          refusal = err
        }
        attempted.release()
        return 'late'
      }),
      a =>
        a
          .logger(b => b.use(logger))
          .shutdown(s => s.drainDelay(0).shutdownTimeout(200 * Millisecond))
          .onClose(onClose),
    )
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })

    try {
      const pending = served.request('/s').catch((err: unknown) => err)
      await admitted.promise
      const closing = served.close().catch((err: unknown) => err)
      await vi.advanceTimersByTimeAsync(199)
      expect(onClose).not.toHaveBeenCalled()
      await vi.advanceTimersByTimeAsync(1)

      const error = await closing
      expect(error).toBeUndefined()
      expect(await pending).toBeInstanceOf(ErrHTTPServiceUnavailable)
      expect(onClose).toHaveBeenCalledTimes(1)

      resume.release()
      await attempted.promise
      expect(refusal).toMatchObject({ code: 'ERR_WAIT_UNTIL_CLOSED' })
      registered.reject(failure)
      refused.reject(lateFailure)
      await tick()
      expect(logger.error.mock.calls.filter(([, message]) => message === 'Background work failed')).toEqual([
        [{ reqId, err: failure }, 'Background work failed'],
        [{ reqId, err: lateFailure }, 'Background work failed'],
      ])
    } finally {
      resume.release()
      registered.resolve()
      refused.resolve()
      await vi.runOnlyPendingTimersAsync()
    }
  })

  // The container may be disposed by then: an error handler would run on what it can no longer reach.
  it('never starts an error handler for a request a forced close cut while its onError hook ran', async () => {
    const observing = latch()
    const held = latch()
    const handled = vi.fn()

    @Catch(Error)
    class Recovering implements ErrorHandler<Error> {
      handle(): string {
        handled()
        return 'recovered'
      }
    }

    let failed = false
    const served = await serve(
      new Router('/s').get('/').handler(() => 'ok'),
      a =>
        a
          .errorHandling(e => e.globalHandlers(Recovering))
          .shutdown(s => s.drainDelay(0).shutdownTimeout(50 * Millisecond))
          .onError(() => {
            observing.release()
            return held.promise
          })
          .onSend(() => {
            if (!failed) {
              failed = true
              throw new Error('send')
            }
          }),
    )

    try {
      const pending = served.request('/s').catch((err: unknown) => err)
      await observing.promise
      await served.close().catch(() => undefined)
      expect(await pending).toBeInstanceOf(ErrHTTPServiceUnavailable)

      held.release()
      await tick()
      expect(handled).not.toHaveBeenCalled()
    } finally {
      held.release()
    }
  })

  // As with onError above: the container may be disposed by then.
  it('never answers again a request a forced close cut while its failing onSend hook ran', async () => {
    const sending = latch()
    const held = latch()
    const failed = latch()
    const onError = vi.fn()
    const logger = capturing()

    const served = await serve(
      new Router('/s').get('/').handler(() => 'ok'),
      a =>
        a
          .logger(b => b.use(logger))
          .shutdown(s => s.drainDelay(0).shutdownTimeout(50 * Millisecond))
          .onError(onError)
          .onSend(async () => {
            sending.release()
            await held.promise
            failed.release()
            throw new Error('send')
          }),
    )

    try {
      const pending = served.request('/s').catch((err: unknown) => err)
      await sending.promise
      await served.close().catch(() => undefined)
      held.release()
      await failed.promise
      await tick()

      expect(await pending).toBeInstanceOf(ErrHTTPServiceUnavailable)
      expect(logger.error).toHaveBeenCalledWith(
        expect.objectContaining({ err: expect.any(Error) }),
        'onSend hook failed',
      )
      expect(onError).toHaveBeenCalledTimes(0)
    } finally {
      held.release()
    }
  })

  it('answers a plain 503 after close, without the container', async () => {
    const served = await serve(new Router('/s').get('/').handler(() => 'ok'))
    await served.close()
    app = undefined

    const res = await fetchOn(served, '/s')

    expect(res.status).toBe(503)
    expect(res.headers.get('content-type')).toBe('text/plain; charset=utf-8')
    expect(await res.text()).toBe('Service Unavailable')
  })

  it('waits on close() for a streamed body fetch() handed out, until it has been read', async () => {
    const held = latch()
    const onClose = vi.fn()
    const served = await serve(
      new Router('/s').get('/').handler(
        () =>
          new ReadableStream<Uint8Array>({
            start: controller => controller.enqueue(new Uint8Array(0)),
            async pull(controller) {
              await held.promise
              controller.enqueue(new TextEncoder().encode('late'))
              controller.close()
            },
          }),
      ),
      a => a.shutdown(s => s.drainDelay(0)).onClose(onClose),
    )
    const res = await fetchOn(served, '/s')

    const closing = served.close()
    await tick()
    expect(onClose).not.toHaveBeenCalled()

    held.release()
    expect(await res.text()).toBe('late')
    await closing
    expect(onClose).toHaveBeenCalledTimes(1)
    app = undefined
  })

  it('ends a stalled streamed body when the shutdown budget runs out', async () => {
    const served = await serve(
      new Router('/s')
        .get('/')
        .handler(() => new ReadableStream<Uint8Array>({ start: controller => controller.enqueue(new Uint8Array(1)) })),
      a => a.shutdown(s => s.drainDelay(0).shutdownTimeout(200 * Millisecond)),
    )
    const res = await fetchOn(served, '/s')
    const reader = res.body!.getReader()
    await reader.read()
    const read = reader.read()

    const error = await served.close().catch((err: unknown) => err)

    await expect(read).rejects.toBeInstanceOf(ErrHTTPServiceUnavailable)
    expect(error).toBeUndefined()
    app = undefined
  })

  // A request still in flight is cut: the caller's request fails rather than waiting on a
  // handler that never settles, and the request scope ends with it.
  it.each<[string, (served: FetchApp) => Response | Promise<Response>]>([
    ['fetch', served => fetchOn(served, '/s')],
    ['request', served => served.request('/s')],
  ])('fails a stalled %s and aborts its handler when the shutdown budget runs out', async (_entry, send) => {
    const started = latch()
    let signal: AbortSignal | undefined
    const served = await serve(
      new Router('/s').get('/').handler(async ctx => {
        signal = ctx.signal
        started.release()
        await new Promise(() => undefined)
      }),
      a => a.shutdown(s => s.drainDelay(0).shutdownTimeout(200 * Millisecond)),
    )
    const pending = send(served)
    await started.promise

    const error = await served.close().catch((err: unknown) => err)

    expect(error).toBeUndefined()
    await expect(Promise.resolve(pending)).rejects.toBeInstanceOf(ErrHTTPServiceUnavailable)
    expect(signal?.aborted).toBe(true)
    app = undefined
  })

  it("does not hang when a listener's handler stalls past the budget", async () => {
    const started = latch()
    const admin = new Router('/admin').get('/').handler(async () => {
      started.release()
      await new Promise(() => undefined)
    })
    app = createWebApplication()
      .listener('admin', l => l.mount(admin))
      .shutdown(s => s.drainDelay(0).shutdownTimeout(200 * Millisecond))
    await app.run()
    const pending = app.listeners.get('admin')!.fetch(new Request('http://localhost/admin'))
    await started.promise

    const error = await app.close().catch((err: unknown) => err)

    expect(error).toBeUndefined()
    await expect(pending).rejects.toBeInstanceOf(ErrHTTPServiceUnavailable)
    app = undefined
  })

  it('answers 500 when an async route sets a header Headers refuses, and close() still resolves', async () => {
    const served = await serve(
      new Router('/s').get('/').handler(async ctx => {
        await Promise.resolve()
        ctx.header('x-a', 'a\r\nb')
        return 'x'
      }),
    )

    expect((await fetchOn(served, '/s')).status).toBe(500)
    await served.close()
    app = undefined
  })

  // The refused answer never left, but the error's did: a hook that reports a delivered response runs for that one.
  for (const kind of ['sync', 'async'] as const) {
    it(`runs onResponse, not onRequestAborted, for the answer sent in place of a ${kind} one the runtime refused`, async () => {
      const trace: string[] = []
      const served = await serve(
        new Router('/s').get('/').handler(ctx => {
          ctx.header('x-a', 'a\r\nb')
          return kind === 'async' ? Promise.resolve('x') : 'x'
        }),
        a =>
          a
            .onResponse(() => void trace.push('onResponse'))
            .onRequestAborted(() => void trace.push('onRequestAborted'))
            .onRequestEnd(() => void trace.push('onRequestEnd')),
      )

      await fetchOn(served, '/s')
      await served.close()
      app = undefined

      expect(trace).toEqual(['onResponse', 'onRequestEnd'])
    })
  }

  describe('when the runtime refuses the head of an answer', () => {
    const BAD = 'a\r\nb'

    const refused = (ctx: IContext): string => {
      ctx.header('x-ok', '1')
      ctx.header('x-bad', BAD)
      return 'never'
    }

    // Answers with its own name and status. `clean` removes the header the runtime refuses.
    function handler(by: string, status: number, clean: boolean, seen: unknown[] = []) {
      @Catch(Error)
      class Answering implements ErrorHandler<Error> {
        handle(ctx: IContext, err: Error): object {
          seen.push(err)
          if (clean) {
            ctx.removeHeader('x-bad')
          }
          ctx.status(status)
          return { by }
        }
      }
      return Answering
    }

    async function expectPlain500(res: Response): Promise<void> {
      const text = await res.text()
      expect(res.status).toBe(500)
      expect((JSON.parse(text) as { code: string }).code).toBe('ERR_INTERNAL')
      expect(res.headers.has('x-bad')).toBe(false)
      expect(res.headers.has('x-ok')).toBe(false)
    }

    for (const kind of ['sync', 'async'] as const) {
      it(`hands the runtime's error to the error handler, which sees the headers of the ${kind} answer and answers`, async () => {
        const seen: Array<{ err: Error; bad: unknown }> = []
        const observed: Error[] = []
        const onSend = vi.fn()

        @Catch(TypeError)
        class Removing implements ErrorHandler<TypeError> {
          handle(ctx: IContext, err: TypeError): object {
            seen.push({ err, bad: ctx.getHeader('x-bad') })
            ctx.removeHeader('x-bad')
            ctx.status(422)
            return { handled: true }
          }
        }

        const served = await serve(
          new Router('/s')
            .catchBy([Removing])
            .get('/')
            .handler(ctx => (kind === 'async' ? Promise.resolve().then(() => refused(ctx)) : refused(ctx))),
          a => a.onError((_ctx, err) => void observed.push(err)).onSend(() => onSend()),
        )

        const res = await fetchOn(served, '/s')

        expect(res.status).toBe(422)
        expect(await res.json()).toEqual({ handled: true })
        expect(res.headers.get('x-ok')).toBe('1')
        expect(seen).toHaveLength(1)
        expect(seen[0]!.bad).toBe(BAD)
        expect(observed).toHaveLength(1)
        expect(observed[0]).toBe(seen[0]!.err)
        expect(onSend).toHaveBeenCalledTimes(2)
      })
    }

    it('hands onError and the error handler the very error the platform threw', async () => {
      const failure = new TypeError('refused')
      const seen: unknown[] = []
      const engine = await serveEngine(
        new Router('/s')
          .catchBy([handler('route', 422, true, seen)])
          .get('/')
          .handler(() => 'never'),
        { configure: a => a.onError((_ctx, err) => void seen.push(err)) },
      )
      let calls = 0
      const platform: typeof fetchPlatform = {
        ...fetchPlatform,
        respond: (...args) => {
          if (++calls === 1) {
            throw failure
          }
          return fetchPlatform.respond(...args)
        },
      }

      const res = await engine.serve(platform, new Request('http://localhost/s'), [])

      expect(res.status).toBe(422)
      expect(seen).toHaveLength(2)
      expect(seen[0]).toBe(failure)
      expect(seen[1]).toBe(failure)
    })

    // The runtime's message can quote the header's value: the client gets neither.
    it('answers the plain 500 with none of the headers of the application when nothing handles it', async () => {
      const served = await serve(
        new Router('/s').get('/').handler(ctx => {
          ctx.header('x-ok', '1')
          ctx.header('x-bad', 'secret\r\nvalue')
          return 'never'
        }),
      )

      const res = await fetchOn(served, '/s')

      expect(await res.clone().text()).not.toContain('secret')
      await expectPlain500(res)
    })

    it("asks the global handlers when a route's error handler leaves the refused header in place", async () => {
      const scoped: unknown[] = []
      const global: unknown[] = []
      const onError = vi.fn()
      const served = await serve(
        new Router('/s')
          .catchBy([handler('route', 422, false, scoped)])
          .get('/')
          .handler(refused),
        a => a.errorHandling(e => e.globalHandlers(handler('global', 418, true, global))).onError(onError),
      )

      const res = await fetchOn(served, '/s')

      expect(res.status).toBe(418)
      expect(await res.json()).toEqual({ by: 'global' })
      expect(scoped).toHaveLength(1)
      expect(global).toHaveLength(1)
      expect(onError).toHaveBeenCalledTimes(1)
    })

    it('answers the plain 500 once every error handler left the refused header in place', async () => {
      const scoped: unknown[] = []
      const global: unknown[] = []
      const served = await serve(
        new Router('/s')
          .catchBy([handler('route', 422, false, scoped)])
          .get('/')
          .handler(refused),
        a => a.errorHandling(e => e.globalHandlers(handler('global', 418, false, global))),
      )

      await expectPlain500(await fetchOn(served, '/s'))

      expect(scoped).toHaveLength(1)
      expect(global).toHaveLength(1)
    })

    it('answers the plain 500 when an onSend hook sets the refused header and always throws', async () => {
      const served = await serve(
        new Router('/s').get('/').handler(() => 'never'),
        a =>
          a.onSend(ctx => {
            ctx.header('x-bad', BAD)
            throw new Error('send')
          }),
      )

      await expectPlain500(await fetchOn(served, '/s'))
    })

    it('cancels the stream of the refused answer, so its source stops', async () => {
      const cancel = vi.fn()
      const served = await serve(
        new Router('/s').get('/').handler(ctx => {
          refused(ctx)
          return new ReadableStream<Uint8Array>({ start: controller => controller.enqueue(new Uint8Array(1)), cancel })
        }),
      )

      const res = await fetchOn(served, '/s')
      await tick()

      expect(res.status).toBe(500)
      expect(cancel).toHaveBeenCalledTimes(1)
    })

    it('sends the cookies of a refused answer once, with the answer of the error handler', async () => {
      const served = await serve(
        new Router('/s')
          .catchBy([handler('route', 422, true)])
          .get('/')
          .handler(ctx => {
            ctx.cookie('a', '1')
            return refused(ctx)
          }),
      )

      const res = await fetchOn(served, '/s')

      expect(res.status).toBe(422)
      expect(res.headers.getSetCookie()).toHaveLength(1)
    })

    it("asks the global handlers when the answer of a route's async error handler is refused", async () => {
      const route: unknown[] = []
      const global: unknown[] = []
      @Catch(TypeError)
      class Leaving implements ErrorHandler<TypeError> {
        async handle(_ctx: IContext, err: TypeError): Promise<object> {
          route.push(err)
          await Promise.resolve()
          return { by: 'route' }
        }
      }
      const served = await serve(new Router('/s').catchBy([Leaving]).get('/').handler(refused), a =>
        a.errorHandling(e => e.globalHandlers(handler('global', 418, true, global))),
      )

      const res = await fetchOn(served, '/s')

      expect(res.status).toBe(418)
      expect(await res.json()).toEqual({ by: 'global' })
      expect(route).toHaveLength(1)
      expect(global).toHaveLength(1)
    })

    it("waits for an async global handler after the answer of a route's error handler is refused", async () => {
      const route: unknown[] = []
      @Catch(TypeError)
      class Removing implements ErrorHandler<TypeError> {
        async handle(ctx: IContext): Promise<object> {
          await Promise.resolve()
          ctx.removeHeader('x-bad')
          ctx.status(418)
          return { by: 'global' }
        }
      }
      const served = await serve(
        new Router('/s')
          .catchBy([handler('route', 422, false, route)])
          .get('/')
          .handler(refused),
        a => a.errorHandling(e => e.globalHandlers(Removing)),
      )

      const res = await fetchOn(served, '/s')

      expect(res.status).toBe(418)
      expect(await res.json()).toEqual({ by: 'global' })
      expect(route).toHaveLength(1)
    })

    it("does not ask the global handlers twice when a route's error handler threw and their answer is refused", async () => {
      const global: unknown[] = []
      const failure = new Error('scoped')
      @Catch(TypeError)
      class Throwing implements ErrorHandler<TypeError> {
        handle(): never {
          throw failure
        }
      }
      const served = await serve(new Router('/s').catchBy([Throwing]).get('/').handler(refused), a =>
        a.errorHandling(e => e.globalHandlers(handler('global', 418, false, global))),
      )

      await expectPlain500(await fetchOn(served, '/s'))
      expect(global).toHaveLength(1)
      expect(global[0]).toBe(failure)
    })

    it('leaves the answer of a handler that answered and then threw to the plain 500, asking no error handler', async () => {
      const asked: unknown[] = []
      const served = await serve(
        new Router('/s')
          .catchBy([handler('route', 422, true, asked)])
          .get('/')
          .handler(ctx => {
            refused(ctx)
            ctx.body('answered')
            throw new Error('late')
          }),
        a => a.errorHandling(e => e.globalHandlers(handler('global', 418, true, asked))),
      )

      await expectPlain500(await fetchOn(served, '/s'))
      expect(asked).toEqual([])
    })

    it('fails the request when the platform refuses the plain 500 too', async () => {
      const failure = new Error('refused')
      const trace: string[] = []
      const engine = await serveEngine(
        new Router('/s').get('/').handler(() => 'never'),
        {
          configure: a =>
            a
              .onResponse(() => void trace.push('onResponse'))
              .onRequestAborted(() => void trace.push('onRequestAborted'))
              .onRequestEnd(() => void trace.push('onRequestEnd')),
        },
      )
      const platform = {
        ...fetchPlatform,
        respond: (): Response => {
          throw failure
        },
      }

      let thrown: unknown
      try {
        await engine.serve(platform, new Request('http://localhost/s'), [])
      } catch (err) {
        thrown = err
      }
      await tick()

      expect(thrown).toBe(failure)
      expect(trace).toEqual(['onRequestAborted', 'onRequestEnd'])
    })
  })

  // One rule for every failure over an error's answer: the handlers not asked yet answer it.
  it("asks the global handlers when onSend fails over the answer of a route's error handler", async () => {
    const handled: string[] = []
    let sends = 0

    @Catch(Error)
    class Scoped implements ErrorHandler<Error> {
      handle(): object {
        handled.push('route')
        return { by: 'route' }
      }
    }

    @Catch(Error)
    class Global implements ErrorHandler<Error> {
      handle(ctx: IContext): object {
        handled.push('global')
        ctx.status(418)
        return { by: 'global' }
      }
    }

    const served = await serve(
      new Router('/s')
        .catchBy([Scoped])
        .get('/')
        .handler(() => 'ok'),
      a =>
        a
          .errorHandling(e => e.globalHandlers(Global))
          .onSend(() => {
            if (++sends <= 2) {
              throw new Error('send')
            }
          }),
    )

    const res = await fetchOn(served, '/s')

    expect(res.status).toBe(418)
    expect(await res.json()).toEqual({ by: 'global' })
    expect(handled).toEqual(['route', 'global'])
    expect(sends).toBe(3)
  })

  it('runs onRequestAborted at once, not onResponse, for a request whose signal aborted before it was served', async () => {
    const trace: string[] = []
    const ended = latch()
    const served = await serve(
      new Router('/s').get('/').handler(() => {
        trace.push('handler')
        return 'ok'
      }),
      a =>
        a
          .onRequestAborted(() => void trace.push('onRequestAborted'))
          .onResponse(() => void trace.push('onResponse'))
          .onRequestEnd(() => {
            trace.push('onRequestEnd')
            ended.release()
          }),
    )

    await Promise.resolve(fetchOn(served, '/s', { signal: AbortSignal.abort() })).catch(() => undefined)
    await ended.promise

    expect(trace).toEqual(['onRequestAborted', 'handler', 'onRequestEnd'])
  })

  it('throws from app.fetch called inside a request of the same application, logs it, and close() still resolves', async () => {
    const error = vi.fn()
    let inner: unknown
    const router = new Router('/s')
    router.get('/inner').handler(() => 'inner')
    router.get('/outer').handler(() => {
      try {
        void served.fetch(new Request('http://localhost/s/inner'))
      } catch (err) {
        inner = err
      }
      return 'outer'
    })
    const served = await serve(router, a => a.logger(b => b.use({ ...newNoopLogger(), error })))

    await (await fetchOn(served, '/s/outer')).text()

    expect((inner as Error).name).toBe('ErrIllegalScopeState')
    expect(error.mock.calls.map(call => call[1])).toEqual(['Cannot serve the request'])
    await served.close()
    app = undefined
  })

  describe('closeConnection', () => {
    function closingRouter(): { router: Router<any, any, any, any, any>; held: ReturnType<typeof latch> } {
      const held = latch()
      const router = new Router('/s')
      router.get('/held').handler(async () => {
        await held.promise
        return 'held'
      })
      router.get('/now').handler(() => 'now')
      return { router, held }
    }

    it('leaves the connection open for an answer sent before closing', async () => {
      const { router } = closingRouter()
      const engine = await serveEngine(router, { configure: a => a.shutdown(s => s.drainDelay(0)) })
      const closeConnection = vi.fn()

      const res = await engine.serve({ ...fetchPlatform, closeConnection }, new Request('http://localhost/s/now'), [])

      expect(res.status).toBe(200)
      expect(closeConnection).not.toHaveBeenCalled()
    })

    it('leaves the connection open for an answer to a request in flight when closing starts', async () => {
      const { router, held } = closingRouter()
      const engine = await serveEngine(router, { configure: a => a.shutdown(s => s.drainDelay(0)) })
      const closeConnection = vi.fn()

      const pending = engine.serve({ ...fetchPlatform, closeConnection }, new Request('http://localhost/s/held'), [])
      const closing = engine.close()
      held.release()

      expect((await pending).status).toBe(200)
      expect(closeConnection).not.toHaveBeenCalled()
      await closing
    })

    it('closes the connection of an answer to a request served while closing', async () => {
      const { router, held } = closingRouter()
      const engine = await serveEngine(router, {
        configure: a => a.server(() => ({ return503OnClosing: false })).shutdown(s => s.drainDelay(0)),
      })
      const closeConnection = vi.fn()
      const platform = { ...fetchPlatform, closeConnection }

      const pending = engine.serve(platform, new Request('http://localhost/s/held'), [])
      const closing = engine.close()
      const now = new Request('http://localhost/s/now')

      expect((await engine.serve(platform, now, [])).status).toBe(200)
      expect(closeConnection).toHaveBeenCalledExactlyOnceWith(now)

      held.release()
      await pending
      await closing
    })

    it('closes the connection of the 503 answered while closing', async () => {
      const { router, held } = closingRouter()
      const engine = await serveEngine(router, { configure: a => a.shutdown(s => s.drainDelay(0)) })
      const closeConnection = vi.fn()
      const platform = { ...fetchPlatform, closeConnection }

      const pending = engine.serve(platform, new Request('http://localhost/s/held'), [])
      const closing = engine.close()
      const now = new Request('http://localhost/s/now')

      expect((await engine.serve(platform, now, [])).status).toBe(503)
      expect(closeConnection).toHaveBeenCalledExactlyOnceWith(now)

      held.release()
      await pending
      await closing
    })

    it('closes the connection of the plain 503 after the drain', async () => {
      const { router } = closingRouter()
      const engine = await serveEngine(router, { configure: a => a.shutdown(s => s.drainDelay(0)) })
      const closeConnection = vi.fn()

      await engine.close()
      const res = await engine.serve({ ...fetchPlatform, closeConnection }, new Request('http://localhost/s/now'), [])

      expect(res.status).toBe(503)
      expect(closeConnection).toHaveBeenCalledTimes(1)
    })
  })
})

declare module '../routing/options.js' {
  interface RouteOptions {
    testGreeting?: string
  }
}

describe('HTTPServer hooks', () => {
  // A plugin reads a route's options through `ctx.route`: the engine serves a key it does not know itself.
  it("serves a route whose options key is a plugin's own", async () => {
    const served = await serve(
      new Router('/s')
        .get('/')
        .config({ testGreeting: 'hello' })
        .handler(() => 'ok'),
      a => a.onSend(ctx => void ctx.header('x-greeting', String(ctx.route?.options.testGreeting))),
    )

    const res = await fetchOn(served, '/s')

    expect(res.headers.get('x-greeting')).toBe('hello')
  })

  // `onRoute` reads the route; the guards it declared were taken before, so a hook cannot drop them.
  it('keeps a guard an onRoute hook tried to drop', async () => {
    const served = await serve(
      new Router('/s')
        .guards([DenyGuard])
        .get('/')
        .handler(() => 'ok'),
      a =>
        a.onRoute(route => {
          ;(route as { guards?: unknown[] }).guards = []
        }),
    )

    const res = await fetchOn(served, '/s')

    expect(res.status).toBe(403)
  })

  // Once the timeout answered 503, the request is over: a later point must not act on it.
  it('runs no onBeforeHandler after the timeout answered', async () => {
    const held = latch()
    const onBeforeHandler = vi.fn()
    const served = await serve(
      new Router('/s')
        .get('/')
        .timeout(50 * Millisecond)
        .onRequest(() => held.promise)
        .onBeforeHandler(onBeforeHandler)
        .handler(() => 'late'),
    )
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })

    const pending = fetchOn(served, '/s')
    await vi.advanceTimersByTimeAsync(50)
    const res = await pending
    held.release()
    vi.useRealTimers()
    await tick()

    expect(res.status).toBe(503)
    expect(onBeforeHandler).toHaveBeenCalledTimes(0)
  })

  /** Serves `/s`, answered once `held` is released, to a caller that has aborted by the time this resolves. */
  async function abandoned(configure: (app: FetchApp) => FetchApp): Promise<() => void> {
    const started = latch()
    const held = latch()
    const served = await serve(
      new Router('/s').get('/').handler(async () => {
        started.release()
        await held.promise
        return 'late'
      }),
      configure,
    )
    const caller = new AbortController()

    void Promise.resolve(fetchOn(served, '/s', { signal: caller.signal })).catch(() => undefined)
    await started.promise
    caller.abort()
    return held.release
  }

  it('runs every onRequestAborted hook though one throws, and logs it', async () => {
    const trace: string[] = []
    const logger = capturing()
    const ended = latch()
    const failure = new Error('observer')
    const release = await abandoned(a =>
      a
        .logger(b => b.use(logger))
        .onRequestAborted(() => {
          trace.push('first')
          throw failure
        })
        .onRequestAborted(() => void trace.push('second'))
        .onRequestEnd(ended.release),
    )
    release()
    await ended.promise

    expect(trace).toEqual(['first', 'second'])
    expect(logger.error).toHaveBeenCalledWith(
      { reqId: expect.any(String), err: failure },
      'onRequestAborted hook failed',
    )
  })

  // The value has no string form: the request still ends, and the application closes.
  it('ends the request whose onRequestAborted hook rejects with a value that has no string form', async () => {
    const ended = latch()
    const release = await abandoned(a =>
      a.onRequestAborted(() => Promise.reject(Object.create(null))).onRequestEnd(ended.release),
    )
    release()
    await ended.promise

    await expect(app!.close()).resolves.toBe(undefined)
  })

  // Reading `then` of what the hook returned throws: that is the hook's failure, and the request still ends.
  it('ends the request whose onRequestAborted hook returns a result whose then cannot be read', async () => {
    const ended = latch()
    const unreadable = Object.defineProperty({}, 'then', {
      get() {
        throw new Error('then')
      },
    })
    const release = await abandoned(a =>
      a.onRequestAborted(() => unreadable as unknown as void).onRequestEnd(ended.release),
    )
    release()
    await ended.promise

    await expect(app!.close()).resolves.toBe(undefined)
  })

  it('runs every onRequestAborted hook though one throws a value that has no string form, and logs it', async () => {
    const thrown: unknown = Object.create(null)
    const trace: string[] = []
    const logger = capturing()
    const ended = latch()
    const release = await abandoned(a =>
      a
        .logger(b => b.use(logger))
        .onRequestAborted(() => {
          trace.push('first')
          throw thrown
        })
        .onRequestAborted(() => void trace.push('second'))
        .onRequestEnd(ended.release),
    )
    release()
    await ended.promise

    expect(trace).toEqual(['first', 'second'])
    expect(logger.error).toHaveBeenCalledExactlyOnceWith(
      { reqId: expect.any(String), err: new Error('Cannot print the thrown object: it has no string form') },
      'onRequestAborted hook failed',
    )
    await expect(app!.close()).resolves.toBe(undefined)
  })

  it('answers a request whose onResponse hook throws a value that has no string form, and logs it', async () => {
    const thrown: unknown = Object.create(null)
    const logger = capturing()
    const ended = latch()
    const served = await serve(
      new Router('/s').get('/').handler(() => 'ok'),
      a =>
        a
          .logger(b => b.use(logger))
          .onResponse(() => {
            throw thrown
          })
          .onRequestEnd(ended.release),
    )

    const res = await fetchOn(served, '/s')
    await ended.promise

    expect([res.status, await res.text()]).toEqual([200, 'ok'])
    expect(logger.error).toHaveBeenCalledExactlyOnceWith(
      { reqId: expect.any(String), err: new Error('Cannot print the thrown object: it has no string form') },
      'onResponse hook failed',
    )
    await expect(served.close()).resolves.toBe(undefined)
  })

  it('answers a request whose onRequestEnd hook throws a value that has no string form, and logs it', async () => {
    const logger = capturing()
    const logged = latch()
    logger.error.mockImplementation(() => logged.release())
    const served = await serve(
      new Router('/s').get('/').handler(() => 'ok'),
      a =>
        a
          .logger(b => b.use(logger))
          .onRequestEnd(() => {
            throw Object.create(null)
          }),
    )

    const res = await fetchOn(served, '/s')
    await logged.promise

    expect([res.status, await res.text()]).toEqual([200, 'ok'])
    expect(logger.error).toHaveBeenCalledExactlyOnceWith(
      { reqId: expect.any(String), err: new Error('Cannot print the thrown object: it has no string form') },
      'onRequestEnd hook failed',
    )
    await expect(served.close()).resolves.toBe(undefined)
  })

  it('ends the request after an asynchronous onRequestAborted', async () => {
    const trace: string[] = []
    const observing = latch()
    const ended = latch()
    const release = await abandoned(a =>
      a
        .onRequestAborted(async () => {
          await observing.promise
          trace.push('onRequestAborted')
        })
        .onRequestEnd(() => {
          trace.push('onRequestEnd')
          ended.release()
        }),
    )
    release()
    await tick()
    observing.release()
    await ended.promise

    expect(trace).toEqual(['onRequestAborted', 'onRequestEnd'])
  })

  // Answering in the hook ends the request while its own hooks still run.
  it('runs onRequestEnd after every onRequestAborted hook, though one answers', async () => {
    const trace: string[] = []
    const ended = latch()
    const release = await abandoned(a =>
      a
        .onRequestAborted(ctx => {
          trace.push('first')
          ctx.body('to no one')
        })
        .onRequestAborted(() => void trace.push('second'))
        .onResponse(() => void trace.push('onResponse'))
        .onRequestEnd(() => {
          trace.push('onRequestEnd')
          ended.release()
        }),
    )
    release()
    await ended.promise

    expect(trace).toEqual(['first', 'second', 'onRequestEnd'])
  })

  // Its answer has left whole: a forced close while the hooks of its end still run cuts nothing of it.
  it('leaves ctx.signal unaborted for an answered request whose onRequestEnd a forced close outlasts', async () => {
    const ending = latch()
    const held = latch()
    let ctx: IContext | undefined
    const served = await serve(
      new Router('/s').get('/').handler(() => 'ok'),
      a =>
        a
          .shutdown(s => s.drainDelay(0).shutdownTimeout(50 * Millisecond))
          .onRequestEnd(seen => {
            ctx = seen
            ending.release()
            return held.promise
          }),
    )

    try {
      expect(await (await fetchOn(served, '/s')).text()).toBe('ok')
      await ending.promise
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
      let settled = false
      const closing = served.close().finally(() => (settled = true))
      await vi.advanceTimersByTimeAsync(49)
      expect(settled).toBe(false)

      await vi.advanceTimersByTimeAsync(1)
      await expect(closing).resolves.toBeUndefined()
      expect(ctx?.signal.aborted).toBe(false)
    } finally {
      held.release()
    }
  })

  // onResponse runs inside the request: what the request resolved is still there to read.
  it('lets onResponse resolve a request-scoped dependency', async () => {
    class Session {
      readonly id = Math.random()
    }
    const ran = latch()
    const ids: number[] = []
    const container = new CaffeineIoC()
    container.bind(Session, t => t.toSelf().lifetime(Scopes.REQUEST))

    app = createWebApplication({ container })
      .onRequest(() => void ids.push(container.get(Session).id))
      .onResponse(() => {
        ids.push(container.get(Session).id)
        ran.release()
      })
      .mount(new Router('/s').get('/').handler(() => 'ok'))
    await app.bootstrap()

    await (await fetchOn(app, '/s')).text()
    await ran.promise

    expect(ids).toHaveLength(2)
    expect(ids[1]).toBe(ids[0])
  })

  // onClose sees a server with nothing in flight: what it closes, nothing still serving needs.
  it('runs onClose only once a held request is answered', async () => {
    const held = latch()
    const closed = vi.fn()
    const served = await serve(
      new Router('/s').get('/').handler(async () => {
        await held.promise
        return 'ok'
      }),
      a => a.onClose(closed),
    )

    const pending = fetchOn(served, '/s')
    const closing = served.close()
    await tick()

    expect(closed).toHaveBeenCalledTimes(0)

    held.release()
    await (await pending).text()
    await closing
    app = undefined

    expect(closed).toHaveBeenCalledTimes(1)
  })
})

describe('onBeforeSerialization', () => {
  it('runs onBeforeSerialization after the handler and before onSend', async () => {
    const trace: string[] = []
    const served = await serve(
      new Router('/s')
        .get('/')
        .onSend(() => void trace.push('onSend'))
        .onBeforeSerialization(() => void trace.push('onBeforeSerialization'))
        .onBeforeHandler(() => void trace.push('onBeforeHandler'))
        .handler(() => {
          trace.push('handler')
          return {}
        }),
    )

    await fetchOn(served, '/s')

    expect(trace).toEqual(['onBeforeHandler', 'handler', 'onBeforeSerialization', 'onSend'])
  })

  it.each<[string, () => ActionResult]>([
    [
      'throws',
      () => {
        throw new Error('boom')
      },
    ],
    [
      'rejects',
      async () => {
        throw new Error('boom')
      },
    ],
  ])('runs no onBeforeSerialization hook when the handler %s', async (_name, handler) => {
    const hook = vi.fn()
    const served = await serve(new Router('/s').get('/').onBeforeSerialization(hook).handler(handler))

    const res = await fetchOn(served, '/s')

    expect(res.status).toBe(500)
    expect(hook).toHaveBeenCalledTimes(0)
  })

  const err = new Error('boom')
  const throwing = (): never => {
    throw err
  }
  const rejecting = async (): Promise<never> => {
    throw err
  }

  const returned = (): ActionResult => ({ a: 1 })
  const given = (ctx: IContext): ActionResult => ctx.body({ a: 1 })

  it.each<[string, string, () => unknown, (ctx: IContext) => ActionResult]>([
    ['throws', 'returned', throwing, returned],
    ['throws', 'given to ctx.body', throwing, given],
    ['rejects with', 'returned', rejecting, returned],
    ['rejects with', 'given to ctx.body', rejecting, given],
  ])(
    'hands what an onBeforeSerialization hook %s over a value %s to onError and the error handlers',
    async (_name, _how, fail, handler) => {
      const onError = vi.fn()
      const handled = vi.fn()
      @Catch(Error)
      class Handling implements ErrorHandler<Error> {
        handle(ctx: IContext, failure: unknown): string {
          handled(failure)
          ctx.status(418)
          return 'handled'
        }
      }
      const served = await serve(
        new Router('/s').get('/').onBeforeSerialization(fail).onError(onError).handler(handler),
        a => a.errorHandling(e => e.globalHandlers(Handling)),
      )

      const res = await fetchOn(served, '/s')

      expect(res.status).toBe(418)
      expect(await res.text()).toBe('handled')
      expect(onError).toHaveBeenCalledTimes(1)
      expect(onError.mock.calls[0]![1]).toBe(err)
      expect(handled).toHaveBeenCalledTimes(1)
      expect(handled.mock.calls[0]![0]).toBe(err)
    },
  )

  class Responding extends Responder {
    constructor(private readonly how: (ctx: IContext) => ActionResult | Promise<ActionResult>) {
      super()
    }

    respond(ctx: IContext): ActionResult {
      return this.how(ctx) as ActionResult
    }
  }

  // Over an answer given through the context, the handler may still be running: nothing of it may answer any more.
  it.each<[string, string, () => unknown, (ctx: IContext) => Promise<ActionResult>, boolean]>([
    ['throws', 'returned', throwing, async () => ({ a: 1 }), false],
    ['rejects', 'returned', rejecting, async () => ({ a: 1 }), false],
    ['throws', 'given to ctx.body', throwing, async ctx => ctx.body({ a: 1 }), true],
    ['rejects', 'given to ctx.body', rejecting, async ctx => ctx.body({ a: 1 }), true],
    ['throws', 'respond() returned', throwing, async () => new Responding(returned), false],
    ['throws', 'an async respond() returned', throwing, async () => new Responding(async () => ({ a: 1 })), false],
    ['throws', 'respond() gave ctx.body', throwing, async () => new Responding(ctx => void given(ctx)), true],
    [
      'throws',
      'an async respond() gave ctx.body',
      throwing,
      async () => new Responding(async ctx => void given(ctx)),
      true,
    ],
  ])(
    'ends the first pass only over an answer given through the context, when a hook %s over a value %s',
    async (_name, _how, fail, handler, over) => {
      const seen: unknown[] = []
      const served = await serve(
        new Router('/s')
          .get('/')
          .onBeforeSerialization(fail)
          .onError(ctx => {
            seen.push(ctx.expired)
            try {
              ctx.server.waitUntil!(Promise.resolve())
              seen.push('accepted')
            } catch (refusal) {
              seen.push((refusal as { code?: unknown }).code)
            }
          })
          .handler(handler),
      )

      expect((await served.request('/s')).status).toBe(500)

      expect(seen).toEqual(over ? [true, 'ERR_WAIT_UNTIL_CLOSED'] : [false, 'accepted'])
    },
  )

  it("sends the error handler's answer though a Responder that answered through the context settles first", async () => {
    const responding = latch()
    const settled = latch()
    const handling = latch()
    const answer = latch()
    class Answering extends Responder {
      async respond(ctx: IContext): Promise<ActionResult> {
        ctx.body({ a: 1 })
        await responding.promise
        settled.release()
        return undefined
      }
    }
    @Catch(Error)
    class Held implements ErrorHandler<Error> {
      async handle(ctx: IContext): Promise<ActionResult> {
        handling.release()
        await answer.promise
        ctx.status(418)
        return 'handled'
      }
    }
    const served = await serve(
      new Router('/s')
        .get('/')
        .onBeforeSerialization(rejecting)
        .handler(() => new Answering()),
      a => a.errorHandling(e => e.globalHandlers(Held)),
    )

    const pending = fetchOn(served, '/s')
    await handling.promise
    responding.release()
    await settled.promise
    await tick()
    answer.release()
    const res = await pending

    expect(res.status).toBe(418)
    expect(await res.text()).toBe('handled')
  })

  it('runs once over the object an error handler answers with', async () => {
    const seen: unknown[] = []
    @Catch(Error)
    class Handling implements ErrorHandler<Error> {
      handle(ctx: IContext): object {
        ctx.status(418)
        return { handled: true }
      }
    }
    const served = await serve(
      new Router('/s')
        .get('/')
        .onBeforeSerialization((_ctx, value) => {
          seen.push(value)
          return { wrapped: value }
        })
        .handler(throwing),
      a => a.errorHandling(e => e.globalHandlers(Handling)),
    )

    const res = await fetchOn(served, '/s')

    expect(res.status).toBe(418)
    expect(await res.json()).toEqual({ wrapped: { handled: true } })
    expect(seen).toEqual([{ handled: true }])
  })

  it.each<[string, () => unknown]>([
    ['throws', throwing],
    ['rejects', rejecting],
  ])("answers the default problem when a hook %s over an error handler's object too", async (_name, fail) => {
    @Catch(Error)
    class Handling implements ErrorHandler<Error> {
      handle(ctx: IContext): object {
        ctx.status(418)
        return { handled: true }
      }
    }
    const served = await serve(new Router('/s').get('/').onBeforeSerialization(fail).handler(returned), a =>
      a.errorHandling(e => e.globalHandlers(Handling)),
    )

    const res = await fetchOn(served, '/s')

    expect(res.status).toBe(500)
    expect(((await res.json()) as { code: string }).code).toBe('ERR_INTERNAL')
  })

  it('keeps the first answer while an async hook runs over it', async () => {
    const held = latch()
    const hook = vi.fn(async (ctx: IContext) => {
      await held.promise
      ctx.header('x-hook', '1')
    })
    let sent: boolean | undefined
    const served = await serve(
      new Router('/s')
        .get('/')
        .onBeforeSerialization(hook)
        .handler(async ctx => {
          ctx.badRequest({ first: true })
          sent = ctx.sent
          await Promise.resolve()
          ctx.body({ second: true })
          held.release()
        }),
    )

    const res = await fetchOn(served, '/s')

    expect(sent).toBe(true)
    expect(res.status).toBe(400)
    expect(res.headers.get('x-hook')).toBe('1')
    expect(await res.json()).toEqual({ first: true })
    expect(hook).toHaveBeenCalledTimes(1)
  })

  it.each<[string, () => unknown]>([
    ['a synchronous', () => ({ hooked: true })],
    ['an asynchronous', async () => ({ hooked: true })],
  ])('sends what %s hook leaves of an answer whose handler still runs', async (_name, hook) => {
    const held = latch()
    const served = await serve(
      new Router('/s')
        .get('/')
        .onBeforeSerialization(hook)
        .handler(async ctx => {
          ctx.body({ a: 1 })
          await held.promise
        }),
    )

    const res = await fetchOn(served, '/s')
    const answered: unknown = await res.json()
    held.release()

    expect(answered).toEqual({ hooked: true })
  })

  it('sends what an async hook leaves of an answer whose handler then throws', async () => {
    const served = await serve(
      new Router('/s')
        .get('/')
        .onBeforeSerialization(async (_ctx, value) => ({ wrapped: value }))
        .handler(ctx => {
          ctx.body({ a: 1 })
          throw err
        }),
    )

    const res = await fetchOn(served, '/s')

    expect(res.status).toBe(200)
    expect(await res.json()).toEqual({ wrapped: { a: 1 } })
  })

  it('writes a cookie the hook sets', async () => {
    const served = await serve(
      new Router('/s')
        .get('/')
        .onBeforeSerialization(async ctx => void ctx.cookie('seen', '1'))
        .handler(given),
    )

    expect((await fetchOn(served, '/s')).headers.get('set-cookie')).toBe('seen=1; Path=/; SameSite=Lax')
  })

  it.each<[string, (ctx: IContext) => ActionResult]>([
    ['returned', returned],
    ['given to ctx.body', given],
  ])(
    'runs no later onBeforeSerialization hook over a value %s after the timeout, while a catch handler still answers it',
    async (_name, handler) => {
      const catching = latch()
      const catchHeld = latch()
      const started = latch()
      const held = latch()
      const second = vi.fn()
      @Catch(ErrHTTPServiceUnavailable)
      class SlowTimeoutHandler implements ErrorHandler<ErrHTTPServiceUnavailable> {
        async handle(ctx: IContext): Promise<unknown> {
          catching.release()
          await catchHeld.promise
          return ctx.status(503).body('caught')
        }
      }
      const served = await serve(
        new Router('/s')
          .get('/')
          .timeout(50 * Millisecond)
          .onBeforeSerialization(() => {
            started.release()
            return held.promise.then(() => ({ late: true }))
          })
          .onBeforeSerialization(second)
          .handler(handler),
        a => a.errorHandling(e => e.globalHandlers(SlowTimeoutHandler)),
      )
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })

      const pending = fetchOn(served, '/s')
      await started.promise
      await vi.advanceTimersByTimeAsync(50)
      await catching.promise
      held.release()
      await vi.advanceTimersByTimeAsync(0)
      catchHeld.release()
      const res = await pending

      expect(res.status).toBe(503)
      expect(await res.text()).toBe('caught')
      expect(second).toHaveBeenCalledTimes(0)
    },
  )

  it.each<[string, () => unknown, object]>([
    ['settles', () => undefined, {}],
    ['fails', throwing, { err }],
  ])('logs an async hook that %s after the timeout answered', async (_name, end, fields) => {
    const logger = capturing()
    const started = latch()
    const held = latch()
    const served = await serve(
      new Router('/s')
        .get('/')
        .timeout(50 * Millisecond)
        .onBeforeSerialization(() => {
          started.release()
          return held.promise.then(end)
        })
        .handler(given),
      a => a.logger(b => b.use(logger)),
    )
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })

    const pending = fetchOn(served, '/s')
    await started.promise
    await vi.advanceTimersByTimeAsync(50)
    expect((await pending).status).toBe(503)
    const before = logger.error.mock.calls.length
    held.release()
    await vi.advanceTimersByTimeAsync(0)

    const late = logger.error.mock.calls.slice(before)
    expect(late.length).toBe(1)
    expect((late[0]![0] as { err?: unknown }).err).toBe((fields as { err?: unknown }).err)
  })

  // A failure over a route's own error handling goes on to the global handlers.
  it.each<[string, () => unknown]>([
    ['throws', throwing],
    ['rejects', rejecting],
  ])("asks the global handlers when a hook %s over the object of a router's error handler", async (_name, fail) => {
    const failure = new Error('the handler failed')
    const asked: unknown[] = []
    const onError = vi.fn()
    @Catch(Error)
    class Scoped implements ErrorHandler<Error> {
      handle(_ctx: IContext, thrown: Error): object {
        asked.push('scoped', thrown)
        return { scoped: true }
      }
    }
    @Catch(Error)
    class Global implements ErrorHandler<Error> {
      handle(ctx: IContext, thrown: Error): string {
        asked.push('global', thrown)
        ctx.status(418)
        return 'global'
      }
    }
    const served = await serve(
      new Router('/s')
        .catchBy([Scoped])
        .get('/')
        .onBeforeSerialization(fail)
        .onError(onError)
        .handler(() => {
          throw failure
        }),
      a => a.errorHandling(e => e.globalHandlers(Global)),
    )

    const res = await fetchOn(served, '/s')

    expect(res.status).toBe(418)
    expect(await res.text()).toBe('global')
    expect(asked.length).toBe(4)
    expect([asked[0], asked[2]]).toEqual(['scoped', 'global'])
    expect(asked[1]).toBe(failure)
    expect(asked[3]).toBe(err)
    expect(onError).toHaveBeenCalledTimes(1)
  })

  it('sends the header and the status a handler writes while an async hook runs, and drops its second answer', async () => {
    const held = latch()
    const served = await serve(
      new Router('/s')
        .get('/')
        .onBeforeSerialization(() => held.promise)
        .handler(async ctx => {
          ctx.body({ first: true })
          await Promise.resolve()
          ctx.status(202).header('x-late', '1')
          ctx.redirect('/elsewhere')
          ctx.badRequest()
          held.release()
        }),
    )

    const res = await fetchOn(served, '/s')

    expect([res.status, res.headers.get('x-late'), res.headers.get('location')]).toEqual([202, '1', null])
    expect(await res.json()).toEqual({ first: true })
  })

  it("runs over an ErrHTTP's own body", async () => {
    const hook = vi.fn((_ctx: IContext, value: unknown) => ({ wrapped: value }))
    const served = await serve(
      new Router('/s')
        .get('/')
        .onBeforeSerialization(hook)
        .handler(() => {
          throw new ErrHTTP(409, 'taken', { body: { taken: true } })
        }),
    )

    const res = await fetchOn(served, '/s')

    expect(res.status).toBe(409)
    expect(await res.json()).toEqual({ wrapped: { taken: true } })
    expect(hook).toHaveBeenCalledTimes(1)
  })

  // Both passes run the hooks at once: what the first leaves must not take the place of the second's.
  it("answers the timeout with what the hooks leave of its handler's object, though the first pass's hook settles meanwhile", async () => {
    const started = latch()
    const first = latch()
    const second = latch()
    const again = latch()
    const seen: unknown[] = []
    // Nobody reads what the first pass leaves, so it is not written either.
    const toJSON = vi.fn(() => ({ late: true }))
    @Catch(ErrHTTPServiceUnavailable)
    class TimedOut implements ErrorHandler<ErrHTTPServiceUnavailable> {
      handle(ctx: IContext): object {
        ctx.status(503)
        return { timedOut: true }
      }
    }
    const served = await serve(
      new Router('/s')
        .get('/')
        .timeout(50 * Millisecond)
        .onBeforeSerialization(async (ctx, value) => {
          if ((value as { timedOut?: boolean }).timedOut === undefined) {
            started.release()
            await first.promise
            ctx.status(201).header('x-first', '1')
            return { toJSON }
          }
          again.release()
          await second.promise
          ctx.header('x-second', '1')
          return { wrapped: value }
        })
        .onBeforeSerialization((_ctx, value) => void seen.push(value))
        .handler(ctx => ctx.body({ a: 1 })),
      a => a.errorHandling(e => e.globalHandlers(TimedOut)),
    )
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })

    const pending = fetchOn(served, '/s')
    await started.promise
    await vi.advanceTimersByTimeAsync(50)
    await again.promise
    first.release()
    await vi.advanceTimersByTimeAsync(0)
    second.release()
    const res = await pending

    expect([res.status, res.headers.get('x-first'), res.headers.get('x-second')]).toEqual([503, null, '1'])
    expect(await res.json()).toEqual({ wrapped: { timedOut: true } })
    expect(seen).toEqual([{ wrapped: { timedOut: true } }])
    expect(toJSON).toHaveBeenCalledTimes(0)
  })

  it('answers a HEAD with the length of what an async hook leaves', async () => {
    const served = await serve(
      new Router('/s')
        .get('/')
        .onBeforeSerialization(async () => ({ much: 'longer than before' }))
        .handler(ctx => ctx.body({ a: 1 })),
    )

    const left = '{"much":"longer than before"}'
    const got = await fetchOn(served, '/s')
    const head = await fetchOn(served, '/s', { method: 'HEAD' })

    expect(await got.text()).toBe(left)
    expect(head.headers.get('content-length')).toBe(String(left.length))
    expect(head.headers.get('content-type')).toBe('application/json; charset=utf-8')
    expect(await head.text()).toBe('')
  })

  it.each<[string, () => unknown]>([
    ['throws', throwing],
    ['rejects', rejecting],
  ])('answers an early answer whose hook %s with the error handlers, and runs no handler', async (_name, fail) => {
    const seen: unknown[] = []
    const handler = vi.fn(() => 'handler')
    const served = await serve(
      new Router('/s')
        .get('/')
        .onRequest(ctx => void ctx.status(401).body({ error: 'no token' }))
        .onBeforeSerialization(fail)
        .onError((ctx, failure) => void seen.push(failure, ctx.expired))
        .handler(handler),
    )

    const res = await fetchOn(served, '/s')

    expect(res.status).toBe(500)
    expect(seen.length).toBe(2)
    expect(seen[0]).toBe(err)
    expect(seen[1]).toBe(true)
    expect(handler).toHaveBeenCalledTimes(0)
  })
})

describe('body parsers by scope', () => {
  const xml: HTTPPlugin = ({ server }) => {
    server.bodyParser('application/xml', () => 'xml')
  }
  const inside = () => new Router('/in').post('/').handler(ctx => ({ body: ctx.req.body() ?? null }))
  const outside = () => new Router('/out').post('/').handler(ctx => ({ body: ctx.req.body() ?? null }))

  function send(served: FetchApp, path: string, type: string) {
    return fetchOn(served, path, {
      method: 'POST',
      body: new TextEncoder().encode('x'),
      headers: { 'content-type': type },
    })
  }

  async function expectAnswer(res: Response, body: unknown): Promise<void> {
    expect(res.status).toBe(200)
    expect(await res.json()).toEqual({ body })
  }

  it('covers every route with a parser a plugin adds on the application', async () => {
    const served = await serve(inside(), a => a.mount(outside()).use(xml))

    await expectAnswer(await send(served, '/in', 'application/xml'), 'xml')
    await expectAnswer(await send(served, '/out', 'application/xml'), 'xml')
  })

  it("keeps a parser a router's plugin adds to that router's routes", async () => {
    const served = await serve(inside().use(xml), a => a.mount(outside()))

    await expectAnswer(await send(served, '/in', 'application/xml'), 'xml')
    expect((await send(served, '/out', 'application/xml')).status).toBe(415)
  })

  it("starts a scope from its parent's parsers", async () => {
    const served = await serve(inside().use(xml), a => a.mount(outside()).bodyParser('application/yaml', () => 'yaml'))

    await expectAnswer(await send(served, '/in', 'application/yaml'), 'yaml')
    await expectAnswer(await send(served, '/in', 'application/xml'), 'xml')
  })

  it("keeps a scope's removal inside it", async () => {
    const served = await serve(
      inside().use(({ server }) => {
        server.removeBodyParser('text/plain')
      }),
      a => a.mount(outside()),
    )

    expect((await send(served, '/in', 'text/plain')).status).toBe(415)
    await expectAnswer(await send(served, '/out', 'text/plain'), 'x')
  })

  it("keeps its parent's RegExps and strings with parameters in a scope that adds its own", async () => {
    const served = await serve(inside().use(xml), a =>
      a
        .mount(outside())
        .bodyParser(/^text\/x-/, () => 're')
        .bodyParser('a/b; x=1', () => 'param'),
    )

    await expectAnswer(await send(served, '/in', 'text/x-y'), 're')
    await expectAnswer(await send(served, '/in', 'a/b; x=1'), 'param')
    await expectAnswer(await send(served, '/in', 'application/xml'), 'xml')
  })

  it("reads a router's parsers from the routers it is nested in", async () => {
    const deep = new Router('/deep').post('/').handler(ctx => ({ body: ctx.req.body() ?? null }))
    const served = await serve(inside().use(xml).mount(deep), a => a.mount(outside()))

    await expectAnswer(await send(served, '/in/deep', 'application/xml'), 'xml')
  })

  it('refuses in a scope a type the scope above added', async () => {
    await expect(serve(inside().use(xml), a => a.mount(outside()).use(xml))).rejects.toMatchObject({
      code: 'ERR_CONFIGURATION',
    })
  })

  it('lets a scope replace "*"', async () => {
    const served = await serve(
      inside().use(({ server }) => {
        server.bodyParser('*', () => 'inner')
      }),
      a => a.mount(outside()).bodyParser('*', () => 'outer'),
    )

    await expectAnswer(await send(served, '/in', 'application/xml'), 'inner')
    await expectAnswer(await send(served, '/out', 'application/xml'), 'outer')
  })

  it('lets a scope add again a type it removed', async () => {
    const served = await serve(
      inside().use(({ server }) => {
        server.removeBodyParser('application/xml').bodyParser('application/xml', () => 'inner')
      }),
      a => a.mount(outside()).use(xml),
    )

    await expectAnswer(await send(served, '/in', 'application/xml'), 'inner')
    await expectAnswer(await send(served, '/out', 'application/xml'), 'xml')
  })
})

/** A route's caching options are data for a plugin: with none over the route to read them, it is served as declared. */
describe('a route that declares caching', () => {
  // Declaring caching is the route's setting for a plugin; with none to read it, the route answers as it would anyway.
  it('serves every request when nothing installed caching', async () => {
    let calls = 0
    const router = new Router('/cache-none')
    router
      .get('/x')
      .config({ cache: { ttl: 60 * Second } } as never)
      .handler(() => {
        calls++
        return 'x'
      })
    app = createWebApplication().mount(router)
    await app.bootstrap()

    await fetchOn(app, '/cache-none/x')
    await fetchOn(app, '/cache-none/x')

    expect(calls).toBe(2)
  })
})

describe('HTTPServer completion', () => {
  // Closes `served` and runs out its shutdown budget on a driven clock; what `close()` rejects with, or `undefined`.
  async function closedPastBudget(served: FetchApp): Promise<unknown> {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
    const closing = served.close().catch((err: unknown) => err)
    await vi.advanceTimersByTimeAsync(200 * Millisecond)
    return closing
  }

  // What `request` rejects with, or `undefined` once it resolves.
  function settledOf(request: Response | Promise<Response>): Promise<unknown> {
    return Promise.resolve(request).then(
      () => undefined,
      (err: unknown) => err,
    )
  }

  it('answers a request an async onRequest hook answered before its promise settles', async () => {
    const held = latch()
    const handler = vi.fn(() => 'handler')
    const served = await serve(new Router('/s').get('/').handler(handler), a =>
      a.onRequest(async ctx => {
        ctx.body('early')
        await held.promise
      }),
    )

    const res = await fetchOn(served, '/s')

    expect(await res.text()).toBe('early')
    held.release()
    await tick()
    expect(handler).toHaveBeenCalledTimes(0)
  })

  // A hook before the handler is where a request is refused: its handler must not run behind the refusal.
  it.each<[string, (ctx: IContext) => void | Promise<void>]>([
    ['a sync', ctx => void ctx.status(403).body('refused')],
    [
      'an async',
      async ctx => {
        await Promise.resolve()
        ctx.status(403).body('refused')
      },
    ],
  ])('never runs the handler of a request %s onBeforeHandler hook answered', async (_name, refuse) => {
    const handler = vi.fn(() => 'handler')
    const served = await serve(new Router('/s').get('/').onBeforeHandler(refuse).handler(handler))

    const res = await fetchOn(served, '/s')
    await tick()

    expect(res.status).toBe(403)
    expect(await res.text()).toBe('refused')
    expect(handler).toHaveBeenCalledTimes(0)
  })

  // A hook before validation is where a request is refused: nothing is validated, and its handler must not run.
  it.each<[string, (ctx: IContext) => void | Promise<void>]>([
    ['a sync', ctx => void ctx.status(403).body('refused')],
    [
      'an async',
      async ctx => {
        await Promise.resolve()
        ctx.status(403).body('refused')
      },
    ],
  ])('never validates nor runs the handler of a request %s onBeforeValidation hook answered', async (_name, refuse) => {
    const validate = vi.fn((value: unknown) => ({ value }))
    const body: StandardSchemaV1<unknown, unknown> = { '~standard': { version: 1, vendor: 'test', validate } }
    const handler = vi.fn(() => 'handler')
    const served = await serve(new Router('/s').post('/').schema({ body }).onBeforeValidation(refuse).handler(handler))

    const res = await fetchOn(served, '/s', {
      method: 'POST',
      body: '{}',
      headers: { 'content-type': 'application/json' },
    })
    await tick()

    expect(res.status).toBe(403)
    expect(await res.text()).toBe('refused')
    expect(validate).toHaveBeenCalledTimes(0)
    expect(handler).toHaveBeenCalledTimes(0)
  })

  it('runs onBeforeValidation after onRequest and before onBeforeHandler', async () => {
    const trace: string[] = []
    const served = await serve(
      new Router('/s')
        .get('/')
        .onBeforeHandler(() => void trace.push('onBeforeHandler'))
        .onBeforeValidation(() => void trace.push('onBeforeValidation'))
        .onRequest(() => void trace.push('onRequest'))
        .handler(() => void trace.push('handler')),
    )

    await fetchOn(served, '/s')

    expect(trace).toEqual(['onRequest', 'onBeforeValidation', 'onBeforeHandler', 'handler'])
  })

  it('runs no onBeforeValidation hook for a request a guard denied', async () => {
    const hook = vi.fn()
    const served = await serve(
      new Router('/s')
        .guards([DenyGuard])
        .get('/')
        .onBeforeValidation(hook)
        .handler(() => 'ok'),
    )

    const res = await fetchOn(served, '/s')

    expect(res.status).toBe(403)
    expect(hook).toHaveBeenCalledTimes(0)
  })

  const err = new Error('boom')

  it.each<[string, () => unknown]>([
    [
      'throws',
      () => {
        throw err
      },
    ],
    [
      'rejects with',
      async () => {
        throw err
      },
    ],
  ])('hands what an onBeforeValidation hook %s to onError and the error handlers', async (_name, fail) => {
    const onError = vi.fn()
    const handled = vi.fn()
    @Catch(Error)
    class Handling implements ErrorHandler<Error> {
      handle(ctx: IContext, failure: unknown): object {
        handled(failure)
        ctx.status(418)
        return {}
      }
    }
    const handler = vi.fn(() => 'handler')
    const served = await serve(
      new Router('/s').get('/').onBeforeValidation(fail).onError(onError).handler(handler),
      a => a.errorHandling(e => e.globalHandlers(Handling)),
    )

    const res = await fetchOn(served, '/s')

    expect(res.status).toBe(418)
    expect(onError.mock.calls[0]![1]).toBe(err)
    expect(handled.mock.calls[0]![0]).toBe(err)
    expect(handler).toHaveBeenCalledTimes(0)
  })

  it('drops what an onBeforeValidation hook settles with after the timeout answered, and runs no later one', async () => {
    const started = latch()
    const held = latch()
    const second = vi.fn()
    let late!: IContext
    const served = await serve(
      new Router('/s')
        .post('/')
        .timeout(50 * Millisecond)
        .onBeforeValidation(ctx => {
          late = ctx
          started.release()
          return held.promise.then(() => ({ late: true }))
        })
        .onBeforeValidation(second)
        .handler(() => 'late'),
    )
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })

    const pending = fetchOn(served, '/s', {
      method: 'POST',
      body: '{"a":1}',
      headers: { 'content-type': 'application/json' },
    })
    await started.promise
    await vi.advanceTimersByTimeAsync(50)
    const res = await pending
    held.release()
    vi.useRealTimers()
    await tick()

    expect(res.status).toBe(503)
    expect(second).toHaveBeenCalledTimes(0)
    expect(late.req.body()).toEqual({ a: 1 })
  })

  // Nothing above the request's own promises is left to catch this: unanswered, the client would wait for ever.
  it('answers 500 when an async error handler rejects with what the default problem cannot send either', async () => {
    let ended = 0
    @Catch(Error)
    class Failing implements ErrorHandler<Error> {
      async handle(): Promise<never> {
        await Promise.resolve()
        throw new ErrHTTP(500, 'failed', { body: Promise.resolve('never') })
      }
    }
    const served = await serve(
      new Router('/s').get('/').handler(async () => {
        throw new Error('the handler failed')
      }),
      a => a.errorHandling(e => e.globalHandlers(Failing)).onRequestEnd(() => void ended++),
    )

    const res = await fetchOn(served, '/s')
    await res.text()
    await tick()

    expect(res.status).toBe(500)
    expect(ended).toBe(1)
  })

  // A timer left behind holds the request, and the process, until the route's timeout.
  it('leaves no timer behind once an async handler answered within its timeout', async () => {
    const served = await serve(
      new Router('/s')
        .get('/')
        .timeout(1 * Second)
        .handler(async () => 'ok'),
    )
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })

    const pending = fetchOn(served, '/s')
    expect(vi.getTimerCount()).toBe(1)
    await (await pending).text()

    expect(vi.getTimerCount()).toBe(0)
  })

  it('leaves no timer behind for a request a forced close cut before its timeout', async () => {
    const started = latch()
    const served = await serve(
      new Router('/s')
        .get('/')
        .timeout(1 * Second)
        .handler(async () => {
          started.release()
          await new Promise(() => undefined)
        }),
      a => a.shutdown(s => s.drainDelay(0).shutdownTimeout(200 * Millisecond)),
    )
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
    const pending = settledOf(fetchOn(served, '/s'))
    await started.promise

    const closing = served.close()
    await vi.advanceTimersByTimeAsync(200 * Millisecond)
    await closing
    app = undefined

    expect(await pending).toBeInstanceOf(ErrHTTPServiceUnavailable)
    expect(vi.getTimerCount()).toBe(0)
  })

  it('logs what a handler fails with after its timeout answered', async () => {
    const logger = capturing()
    const held = latch()
    const failure = new Error('the handler failed late')
    const served = await serve(
      new Router('/s')
        .get('/')
        .timeout(50 * Millisecond)
        .handler(async () => {
          await held.promise
          throw failure
        }),
      a => a.logger(b => b.use(logger)),
    )
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })

    const pending = fetchOn(served, '/s')
    await vi.advanceTimersByTimeAsync(50)
    expect((await pending).status).toBe(503)
    held.release()
    await tick()

    expect(logger.error.mock.calls.filter(([fields]) => (fields as { err?: unknown }).err === failure)).toHaveLength(1)
  })

  // An upload nobody will use is not read into memory behind the timeout's answer.
  it('never reads the body of a request whose timeout fired while a hook held it', async () => {
    const hookHeld = latch()
    const catchHeld = latch()
    @Catch(ErrHTTPServiceUnavailable)
    class SlowTimeoutHandler implements ErrorHandler<ErrHTTPServiceUnavailable> {
      async handle(ctx: IContext): Promise<unknown> {
        await catchHeld.promise
        return ctx.status(503).body('timed out')
      }
    }
    const engine = await serveEngine(
      new Router('/s')
        .post('/')
        .timeout(50 * Millisecond)
        .onRequest(() => hookHeld.promise)
        .handler(() => 'late'),
      { configure: a => a.errorHandling(e => e.globalHandlers(SlowTimeoutHandler)) },
    )
    const readBody = vi.fn(fetchPlatform.readBody)
    const upload = new Request('http://localhost/s', {
      method: 'POST',
      body: 'ping',
      headers: { 'content-type': 'text/plain' },
    })
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })

    const pending = engine.serve({ ...fetchPlatform, readBody }, upload, [])
    await vi.advanceTimersByTimeAsync(50)
    hookHeld.release()
    await tick()
    catchHeld.release()

    expect((await pending).status).toBe(503)
    expect(readBody).toHaveBeenCalledTimes(0)
  })

  // The handler runs in a continuation of the hook's promise, where nothing above it catches a throw.
  it('answers through the error handler when a handler throws after an async hook, and leaves no rejection', async () => {
    const unhandled = vi.fn()
    process.on('unhandledRejection', unhandled)
    try {
      const failure = new Error('the handler failed')
      let handled: unknown

      @Catch(Error)
      class Recording implements ErrorHandler<Error> {
        handle(ctx: IContext, err: Error) {
          handled = err
          ctx.status(418)
          return 'handled'
        }
      }

      const served = await serve(
        new Router('/s')
          .get('/')
          .catchBy([Recording])
          .handler(() => {
            throw failure
          }),
        a => a.onRequest(async () => undefined),
      )

      const res = await fetchOn(served, '/s')

      expect(res.status).toBe(418)
      expect(handled).toBe(failure)
      await tick()
      expect(unhandled).toHaveBeenCalledTimes(0)
    } finally {
      process.off('unhandledRejection', unhandled)
    }
  })

  it('sends what an async onSend hook resolves after a synchronous handler', async () => {
    const served = await serve(
      new Router('/s').get('/').handler(() => 'ok'),
      a => a.onSend(async () => 'changed'),
    )

    const res = await fetchOn(served, '/s')

    expect(res.status).toBe(200)
    expect(await res.text()).toBe('changed')
  })

  // The error answer gets an onSend pass of its own; failing again, it goes out as the plain 500.
  it('answers 500 when an async onSend hook rejects', async () => {
    const logger = capturing()
    const first = new Error('the hook failed')
    const again = new Error('the hook failed again')
    let calls = 0
    const served = await serve(
      new Router('/s').get('/').handler(() => 'ok'),
      a =>
        a
          .logger(b => b.use(logger))
          .onSend(async () => {
            calls++
            throw calls === 1 ? first : again
          }),
    )

    const res = await fetchOn(served, '/s')

    expect(res.status).toBe(500)
    expect(((await res.json()) as { code: string }).code).toBe('ERR_INTERNAL')
    // The failure over the error answer is logged itself: the plain 500 carries nothing of it.
    expect(logger.error.mock.calls.some(([fields]) => (fields as { err?: unknown }).err === again)).toBe(true)
  })

  // The failed answer is taken back and the failure goes through the route's error handler, whose answer gets an onSend
  // pass of its own.
  it('answers through the error handler when an async onSend hook rejects once', async () => {
    const failure = new Error('the hook failed')
    let handled: unknown
    let calls = 0

    @Catch(Error)
    class Recording implements ErrorHandler<Error> {
      handle(ctx: IContext, err: Error) {
        handled = err
        ctx.status(418)
        return 'handled'
      }
    }

    const served = await serve(
      new Router('/s')
        .get('/')
        .catchBy([Recording])
        .handler(() => 'ok'),
      a =>
        a
          .logger(b => b.use(capturing()))
          .onSend(async (_ctx, payload) => {
            calls++
            if (calls === 1) {
              throw failure
            }
            return payload
          }),
    )

    const res = await fetchOn(served, '/s')

    expect(res.status).toBe(418)
    expect(handled).toBe(failure)
    expect(calls).toBe(2)
  })

  it('fails a request whose async onSend hook never settles when a forced close cuts it', async () => {
    const started = latch()
    const served = await serve(
      new Router('/s').get('/').handler(() => 'ok'),
      a =>
        a
          .onSend(async () => {
            started.release()
            await new Promise(() => undefined)
          })
          .shutdown(s => s.drainDelay(0).shutdownTimeout(200 * Millisecond)),
    )
    // Settled with a handler already attached: the cut lands while the clock is driven.
    const pending = settledOf(fetchOn(served, '/s'))
    await started.promise

    const error = await closedPastBudget(served)

    expect(error).toBeUndefined()
    expect(await pending).toBeInstanceOf(ErrHTTPServiceUnavailable)
    app = undefined
  })

  describe('on a platform that sends its answers itself', () => {
    // Keeps the status of each answer it is handed. `send` serves a request on it, and keeps the rejection of the promise
    // serving returns.
    function reporting() {
      const statuses: number[] = []
      const failures: unknown[] = []
      const platform: ServerPlatform<Request, ContextPlatform, void> = {
        ...fetchPlatform,
        respond: (_native, head, _payload, hooks) => {
          statuses.push(head.status)
          hooks.sent(true)
        },
      }
      const send = (engine: HTTPServer): void => {
        void Promise.resolve(engine.serve(platform, new Request('http://localhost/s'), [])).then(
          undefined,
          (err: unknown) => void failures.push(err),
        )
      }
      return { platform, statuses, failures, send }
    }

    it('returns a promise only for a request that has to wait', async () => {
      const router = new Router('/s')
      router.get('/sync').handler(() => 'ok')
      router.get('/async').handler(async ctx => {
        ctx.status(201)
        return 'ok'
      })
      const engine = await serveEngine(router)
      const { platform, statuses } = reporting()

      expect(engine.serve(platform, new Request('http://localhost/s/sync'), [])).toBe(undefined)
      expect(statuses).toEqual([200])
      const waiting = engine.serve(platform, new Request('http://localhost/s/async'), [])
      expect(waiting).toBeInstanceOf(Promise)
      await waiting

      expect(statuses).toEqual([200, 201])
    })

    it.each<[string, (started: () => void) => AnyRouter]>([
      [
        'its handler',
        started =>
          new Router('/s').get('/').handler(async () => {
            started()
            await new Promise(() => undefined)
          }),
      ],
      [
        'its onSend hook',
        started =>
          new Router('/s')
            .get('/')
            .onSend(async () => {
              started()
              await new Promise(() => undefined)
            })
            .handler(() => 'ok'),
      ],
    ])('rejects for a request a forced close cuts while %s never settles', async (_name, route) => {
      const started = latch()
      const engine = await serveEngine(route(started.release), {
        configure: a => a.shutdown(s => s.drainDelay(0).shutdownTimeout(200 * Millisecond)),
      })
      const { statuses, failures, send } = reporting()

      send(engine)
      await started.promise
      await closedPastBudget(app!)
      app = undefined

      expect(statuses).toEqual([])
      expect(failures).toHaveLength(1)
      expect(failures[0]).toBeInstanceOf(ErrHTTPServiceUnavailable)
    })

    // The platform has the answer, and is still sending it: it is no failure of the request, and it must not answer twice.
    it('resolves though a forced close cuts an answer the platform was already handed', async () => {
      const engine = await serveEngine(
        new Router('/s').get('/').handler(async () => 'ok'),
        {
          configure: a => a.shutdown(s => s.drainDelay(0).shutdownTimeout(200 * Millisecond)),
        },
      )
      const { platform } = reporting()
      const handed = latch()
      const respond = vi.fn(() => handed.release())

      const served = Promise.resolve(engine.serve({ ...platform, respond }, new Request('http://localhost/s'), []))
      await handed.promise
      await closedPastBudget(app!)
      app = undefined

      await expect(served).resolves.toBe(undefined)
      expect(respond).toHaveBeenCalledTimes(1)
    })

    // Serves one request, cuts it with a forced close once `started`, then lets what held it go on.
    async function cutWhileHeld(
      engine: HTTPServer,
      send: (engine: HTTPServer) => void,
      started: Promise<void>,
      held: { release: () => void },
    ): Promise<void> {
      send(engine)
      await started
      await closedPastBudget(app!)
      app = undefined
      held.release()
      await tick()
    }

    const forced = (a: FetchApp): FetchApp => a.shutdown(s => s.drainDelay(0).shutdownTimeout(200 * Millisecond))

    it('sends nothing, and runs no onSend hook, for a request cut while its cookies were being signed', async () => {
      const started = latch()
      const held = latch()
      const onSend = vi.fn()
      class Slow implements CookieSigner {
        async sign(value: string): Promise<string> {
          started.release()
          await held.promise
          return value
        }
        unsign(): Promise<CookieUnsignResult> {
          return Promise.resolve({ valid: false, renew: false, value: null })
        }
      }
      const engine = await serveEngine(
        new Router('/s').get('/').handler(ctx => {
          ctx.cookie('s', 'v', { signed: true })
          return 'ok'
        }),
        { configure: a => forced(a.cookie(k => k.signer(new Slow())).onSend(onSend)) },
      )
      const { statuses, failures, send } = reporting()

      await cutWhileHeld(engine, send, started.promise, held)

      expect(statuses).toEqual([])
      expect(failures).toHaveLength(1)
      expect(onSend).toHaveBeenCalledTimes(0)
    })

    // Nothing will read the stream: left open, its source would stay open with it.
    it('sends nothing for a request cut while its onSend hook ran, and cancels the stream the hook answers with', async () => {
      const started = latch()
      const held = latch()
      const cancelled = vi.fn()
      const engine = await serveEngine(
        new Router('/s')
          .get('/')
          .onSend(async () => {
            started.release()
            await held.promise
            return new ReadableStream<Uint8Array>({ cancel: cancelled })
          })
          .handler(() => 'ok'),
        { configure: forced },
      )
      const { statuses, failures, send } = reporting()

      await cutWhileHeld(engine, send, started.promise, held)

      expect(statuses).toEqual([])
      expect(failures).toHaveLength(1)
      expect(cancelled).toHaveBeenCalledTimes(1)
    })

    it('sends nothing for a request cut while its error handler ran', async () => {
      const started = latch()
      const held = latch()
      @Catch(Error)
      class Slow implements ErrorHandler<Error> {
        async handle(): Promise<string> {
          started.release()
          await held.promise
          return 'recovered'
        }
      }
      const engine = await serveEngine(
        new Router('/s').get('/').handler(() => {
          throw new Error('the handler failed')
        }),
        { configure: a => forced(a.errorHandling(e => e.globalHandlers(Slow))) },
      )
      const { statuses, failures, send } = reporting()

      await cutWhileHeld(engine, send, started.promise, held)

      expect(statuses).toEqual([])
      expect(failures).toHaveLength(1)
      expect(failures[0]).toBeInstanceOf(ErrHTTPServiceUnavailable)
    })

    const unsendable = new Error('the head was refused')

    it.each<[string, ServerPlatform<Request, ContextPlatform, void>['respond']]>([
      [
        'throws',
        () => {
          throw unsendable
        },
      ],
      ['rejects', () => Promise.reject(unsendable)],
    ])('rejects for a waiting request whose answer cannot be sent, as a respond that %s', async (_name, respond) => {
      const engine = await serveEngine(new Router('/s').get('/').handler(async () => 'ok'))
      const { platform } = reporting()

      const served = Promise.resolve(engine.serve({ ...platform, respond }, new Request('http://localhost/s'), []))

      await expect(served).rejects.toBe(unsendable)
    })

    it('throws for an answer that cannot be sent when the request did not wait', async () => {
      const engine = await serveEngine(new Router('/s').get('/').handler(() => 'ok'))
      const { platform } = reporting()
      const respond = (): void => {
        throw unsendable
      }
      let thrown: unknown

      try {
        void engine.serve({ ...platform, respond }, new Request('http://localhost/s'), [])
      } catch (err) {
        thrown = err
      }

      expect(thrown).toBe(unsendable)
    })
  })

  it('fails a request whose async error handler never settles when a forced close cuts it', async () => {
    const started = latch()
    @Catch(Error)
    class Stalled implements ErrorHandler<Error> {
      async handle() {
        started.release()
        await new Promise(() => undefined)
      }
    }
    const router = new Router('/s').catchBy([Stalled])
    router.get('/').handler(() => {
      throw new Error('the handler failed')
    })
    const served = await serve(router, a => a.shutdown(s => s.drainDelay(0).shutdownTimeout(200 * Millisecond)))
    // Settled with a handler already attached: the cut lands while the clock is driven.
    const pending = settledOf(fetchOn(served, '/s'))
    await started.promise

    const error = await closedPastBudget(served)

    expect(error).toBeUndefined()
    expect(await pending).toBeInstanceOf(ErrHTTPServiceUnavailable)
    app = undefined
  })

  // The cut answered nothing, and the request is over: what the handler settles with later is logged, not handled.
  it('logs a handler that rejects after a forced close cut its request, and runs no onError for it', async () => {
    const logger = capturing()
    const started = latch()
    const fail = latch()
    const onError = vi.fn()
    const failure = new Error('the handler failed late')
    const served = await serve(
      new Router('/s').get('/').handler(async () => {
        started.release()
        await fail.promise
        throw failure
      }),
      a =>
        a
          .logger(b => b.use(logger))
          .onError(onError)
          .shutdown(s => s.drainDelay(0).shutdownTimeout(200 * Millisecond)),
    )
    const pending = settledOf(fetchOn(served, '/s'))
    await started.promise

    await closedPastBudget(served)
    expect(await pending).toBeInstanceOf(ErrHTTPServiceUnavailable)
    vi.useRealTimers()
    fail.release()
    await tick()

    expect(onError).toHaveBeenCalledTimes(0)
    const late = logger.error.mock.calls.filter(([fields]) => (fields as { err?: unknown }).err === failure)
    expect(late).toHaveLength(1)
    app = undefined
  })

  it('logs an async onBeforeSerialization hook that fails after a forced close cut its request, and runs no onError for it', async () => {
    const logger = capturing()
    const started = latch()
    const held = latch()
    const onError = vi.fn()
    const failure = new Error('the hook failed late')
    const served = await serve(
      new Router('/s')
        .get('/')
        .onBeforeSerialization(() => {
          started.release()
          return held.promise.then(() => {
            throw failure
          })
        })
        .handler(ctx => ctx.body({ a: 1 })),
      a =>
        a
          .logger(b => b.use(logger))
          .onError(onError)
          .shutdown(s => s.drainDelay(0).shutdownTimeout(200 * Millisecond)),
    )
    const pending = settledOf(fetchOn(served, '/s'))
    await started.promise

    await closedPastBudget(served)
    app = undefined
    expect(await pending).toBeInstanceOf(ErrHTTPServiceUnavailable)
    vi.useRealTimers()
    held.release()
    await tick()

    expect(onError).toHaveBeenCalledTimes(0)
    expect(logger.error.mock.calls.filter(([fields]) => (fields as { err?: unknown }).err === failure)).toHaveLength(1)
  })

  it('runs no later onBeforeSerialization hook once a forced close cut the request', async () => {
    const started = latch()
    const held = latch()
    const second = vi.fn()
    const onSend = vi.fn()
    const served = await serve(
      new Router('/s')
        .get('/')
        .onBeforeSerialization(() => {
          started.release()
          return held.promise
        })
        .onBeforeSerialization(second)
        .onSend(onSend)
        .handler(ctx => ctx.body({ a: 1 })),
      a => a.shutdown(s => s.drainDelay(0).shutdownTimeout(200 * Millisecond)),
    )
    const pending = settledOf(fetchOn(served, '/s'))
    await started.promise

    await closedPastBudget(served)
    app = undefined
    expect(await pending).toBeInstanceOf(ErrHTTPServiceUnavailable)
    vi.useRealTimers()
    held.release()
    await tick()

    expect(second).toHaveBeenCalledTimes(0)
    expect(onSend).toHaveBeenCalledTimes(0)
  })

  // Reporting the failure fails too: the request still ends, once, rather than staying in flight.
  it('rejects a request whose failing onSend hook its logger cannot report, and ends it once', async () => {
    const logger = capturing()
    const sinkDown = new Error('the sink is down')
    logger.error.mockImplementation(() => {
      throw sinkDown
    })
    let ended = 0
    const served = await serve(
      new Router('/s').get('/').handler(() => 'ok'),
      a =>
        a
          .logger(b => b.use(logger))
          .onSend(async () => {
            throw new Error('the hook failed')
          })
          .onRequestEnd(() => {
            ended++
          }),
    )

    await expect(fetchOn(served, '/s')).rejects.toBe(sinkDown)
    await tick()
    expect(ended).toBe(1)
  })

  it("rejects a stalled handler's request on forced close and tears its request scope down once", async () => {
    class Session {}
    let teardowns = 0
    const destroyed = latch()
    const started = latch()
    const container = new CaffeineIoC()
    container.bind(Session, t =>
      t
        .toSelf()
        .lifetime(Scopes.REQUEST)
        .preDestroy(() => {
          teardowns++
          destroyed.release()
        }),
    )
    const router = new Router('/s')
    router
      .get('/')
      .inject(i => ({ session: i.provide(Session) }))
      .handler(async (_ctx, deps) => {
        deps.session.get()
        started.release()
        await new Promise(() => undefined)
      })
    app = createWebApplication({ container })
      .shutdown(s => s.drainDelay(0).shutdownTimeout(200 * Millisecond))
      .mount(router)
    await app.bootstrap()
    const pending = settledOf(fetchOn(app, '/s'))
    await started.promise

    await closedPastBudget(app)

    expect(await pending).toBeInstanceOf(ErrHTTPServiceUnavailable)
    await destroyed.promise
    await tick()
    expect(teardowns).toBe(1)
    app = undefined
  })

  // A request target in absolute form routes by its path, and its query is read up to the fragment.
  it('routes an absolute-form target by its path', async () => {
    const engine = await serveEngine(new Router('/s').get('/a').handler(ctx => `${ctx.req.path}|${ctx.req.query('q')}`))

    const res = await engine.serve(
      { ...fetchPlatform, target: () => 'http://h.example/s/a?q=1#f' },
      new Request('http://localhost/s/a?q=1'),
      [],
    )

    expect(await res.text()).toBe('/s/a|1')
  })
})

describe('HTTPServer client signal', () => {
  function counting(): { platform: typeof fetchPlatform; reads: () => number; stops: () => number } {
    let reads = 0
    let stops = 0
    return {
      platform: {
        ...fetchPlatform,
        watch: (native, onLeave) => {
          reads++
          const unwatch = fetchPlatform.watch(native, onLeave)
          return () => {
            stops++
            unwatch()
          }
        },
      },
      reads: () => reads,
      stops: () => stops,
    }
  }

  // A request over keeps no listener on its client.
  it('stops watching the client once the request is over', async () => {
    const engine = await serveEngine(
      new Router('/s').get('/').handler(ctx => String(ctx.signal.aborted)),
      {
        configure: a => a.onRequestAborted(() => undefined),
      },
    )
    const { platform, reads, stops } = counting()

    const res = await engine.serve(platform, new Request('http://localhost/s'), [])

    expect(await res.text()).toBe('false')
    expect([reads(), stops()]).toEqual([1, 1])
  })

  // A source a timeout's catch handler answers with is released as a forced close cuts the request, whether the close
  // came before the source was read or after it was handed over: its caller never leaves, and no watch of the client
  // is left behind.
  it.each([
    ['read before', true],
    ['handed over after', false],
  ])(
    "releases the source a catch handler's %s a forced close, though its caller never leaves, and stops watching",
    async (_name, before) => {
      const started = latch()
      const held = latch()
      const reading = latch()
      const released = latch()
      const never = latch()
      let nextCalls = 0
      let returnCalls = 0
      let releasedWith: unknown
      let timeout: unknown
      let context!: IContext
      const idle: AsyncIterableIterator<unknown> = {
        [Symbol.asyncIterator]: () => idle,
        next: () => {
          nextCalls++
          reading.release()
          return new Promise<IteratorResult<unknown>>(() => undefined)
        },
        return: reason => {
          returnCalls++
          releasedWith = reason
          released.release()
          return Promise.resolve({ done: true, value: undefined })
        },
      }

      @Catch(ErrHTTPServiceUnavailable)
      class TimeoutSource implements ErrorHandler<ErrHTTPServiceUnavailable> {
        async handle(ctx: IContext, error: ErrHTTPServiceUnavailable) {
          timeout = error
          context = ctx
          started.release()
          await held.promise
          return idle
        }
      }

      const router = new Router('/s').catchBy([TimeoutSource])
      router
        .get('/')
        .timeout(1 * Second)
        .handler(async () => {
          await never.promise
          return 'never'
        })
      const engine = await serveEngine(router, { logger: newNoopLogger() })
      const { platform, reads, stops } = counting()
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })

      try {
        const pending = Promise.resolve(engine.serve(platform, new Request('http://localhost/s'), [])).then(
          () => undefined,
          (err: unknown) => err,
        )
        await vi.advanceTimersByTimeAsync(1 * Second)
        await started.promise
        if (before) {
          held.release()
          await reading.promise
          engine.forceClose()
        } else {
          engine.forceClose()
          held.release()
          await released.promise
          expect(nextCalls).toBe(0)
        }
        await released.promise
        const cut = await pending

        expect(returnCalls).toBe(1)
        // The close's own error, not the timeout's: both are `ErrHTTPServiceUnavailable`.
        expect(cut).toBeInstanceOf(ErrHTTPServiceUnavailable)
        expect(cut).not.toBe(timeout)
        expect(releasedWith).toBe(cut)
        expect(context.signal.reason).toBe(timeout)
        expect(stops()).toBe(reads())
      } finally {
        never.release()
        vi.useRealTimers()
      }
    },
  )

  // `request()` counts the request toward `close()` until it is answered: the shutdown budget runs out and cuts it.
  it("releases a timed-out catch handler's source through request() when a forced close cuts it", async () => {
    const started = latch()
    const held = latch()
    const reading = latch()
    const released = latch()
    const never = latch()
    let returnCalls = 0
    let releasedWith: unknown
    const idle: AsyncIterableIterator<unknown> = {
      [Symbol.asyncIterator]: () => idle,
      next: () => {
        reading.release()
        return new Promise<IteratorResult<unknown>>(() => undefined)
      },
      return: reason => {
        returnCalls++
        releasedWith = reason
        released.release()
        return Promise.resolve({ done: true, value: undefined })
      },
    }

    @Catch(ErrHTTPServiceUnavailable)
    class TimeoutSource implements ErrorHandler<ErrHTTPServiceUnavailable> {
      async handle() {
        started.release()
        await held.promise
        return idle
      }
    }

    const router = new Router('/s').catchBy([TimeoutSource])
    router
      .get('/')
      .timeout(1 * Second)
      .handler(async () => {
        await never.promise
        return 'never'
      })
    const served = await serve(router, a => a.shutdown(s => s.drainDelay(0).shutdownTimeout(50 * Millisecond)))
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })

    try {
      const pending = served.request('/s').then(
        () => undefined,
        (err: unknown) => err,
      )
      await vi.advanceTimersByTimeAsync(1 * Second)
      await started.promise
      held.release()
      await reading.promise
      const closing = served.close().then(
        () => undefined,
        (err: unknown) => err,
      )
      await vi.advanceTimersByTimeAsync(50 * Millisecond)
      expect(await closing).toBeUndefined()
      const cut = await pending
      expect(cut).toBeInstanceOf(ErrHTTPServiceUnavailable)
      await released.promise

      expect([returnCalls, releasedWith]).toEqual([1, cut])
    } finally {
      never.release()
      vi.useRealTimers()
    }
  })

  // Asked why only once the request is over, the platform watches for that answer alone.
  it('stops watching a client first asked about as the answer finds it gone', async () => {
    const started = latch()
    const answered = latch()
    const engine = await serveEngine(
      new Router('/s').get('/').handler(async () => {
        started.release()
        await answered.promise
        return 'late'
      }),
    )
    const { platform, reads, stops } = counting()
    const client = new AbortController()

    const pending = Promise.resolve(
      engine.serve(platform, new Request('http://localhost/s', { signal: client.signal }), []),
    ).catch(() => undefined)
    await started.promise
    client.abort()
    answered.release()
    await pending

    expect([reads(), stops()]).toEqual([1, 1])
  })

  // `null` is a reason the caller gave, not a missing one.
  it.each([
    ['the handler watched the client', true],
    ['the answer finds the client gone', false],
  ])('aborts ctx.signal with the null reason a caller aborted with, when %s', async (_name, watched) => {
    const started = latch()
    const answered = latch()
    const ended = latch()
    let reason: unknown = 'unset'
    const served = await serve(
      new Router('/s').get('/').handler(async ctx => {
        if (watched) {
          void ctx.signal
        }
        started.release()
        await answered.promise
        return 'late'
      }),
      a =>
        a.onRequestEnd(ctx => {
          reason = ctx.signal.reason
          ended.release()
        }),
    )
    const client = new AbortController()

    void Promise.resolve(fetchOn(served, '/s', { signal: client.signal })).catch(() => undefined)
    await started.promise
    client.abort(null)
    answered.release()
    await ended.promise

    expect(reason).toBe(null)
  })

  // `ctx.signal`'s reason once a caller aborted with `null` and the route's timeout fired after: the first cause the
  // engine observes wins.
  async function reasonAfterNullAbortThenTimeout(heard: boolean): Promise<unknown> {
    const started = latch()
    const never = latch()
    const ended = latch()
    const client = new AbortController()
    let reason: unknown = 'unset'
    const served = await serve(
      new Router('/s')
        .get('/')
        .timeout(1 * Second)
        .handler(async () => {
          started.release()
          await never.promise
          return 'late'
        }),
      a =>
        (heard ? a.onRequestAborted(() => undefined) : a).onRequestEnd(ctx => {
          reason = ctx.signal.reason
          ended.release()
        }),
    )
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })

    try {
      void Promise.resolve(fetchOn(served, '/s', { signal: client.signal })).catch(() => undefined)
      await started.promise
      client.abort(null)
      await vi.advanceTimersByTimeAsync(1 * Second)
      await ended.promise
      return reason
    } finally {
      never.release()
    }
  }

  it("keeps a caller's null abort reason through the route timeout that follows, once the engine heard it", async () => {
    expect(await reasonAfterNullAbortThenTimeout(true)).toBe(null)
  })

  it("keeps the route timeout's reason for a caller's null abort the engine never heard", async () => {
    expect(await reasonAfterNullAbortThenTimeout(false)).toBeInstanceOf(ErrHTTPServiceUnavailable)
  })

  // A listener on the runtime's own request can answer before the engine hears the client left: the answer still
  // gives the client's own reason.
  it("aborts ctx.signal with the client's reason when an earlier listener answered as the client left", async () => {
    const ended = latch()
    const started = latch()
    let reason: unknown
    const served = await serve(
      new Router('/s').get('/').handler(async ctx => {
        const never = Promise.withResolvers<string>()
        ctx.req.raw.signal.addEventListener('abort', () => void ctx.body('left'), { once: true })
        void ctx.signal
        started.release()
        return never.promise
      }),
      a =>
        a.onRequestEnd(ctx => {
          reason = ctx.signal.reason
          ended.release()
        }),
    )
    const client = new AbortController()
    const left = new Error('the client went away')

    void Promise.resolve(fetchOn(served, '/s', { signal: client.signal })).catch(() => undefined)
    await started.promise
    client.abort(left)
    await ended.promise

    expect(reason).toBe(left)
  })

  // The engine tells the platform the length it checked, so the platform need not read the header again.
  it.each([
    ['declared', { 'content-length': '4' }, 4],
    ['not declared', {}, undefined],
    ['not a number', { 'content-length': 'four' }, Number.NaN],
  ])('hands readBody the Content-Length the engine checked, when %s', async (_name, headers, declared) => {
    const engine = await serveEngine(new Router('/s').post('/').handler(ctx => ctx.req.body()))
    const seen: unknown[] = []
    const platform: typeof fetchPlatform = {
      ...fetchPlatform,
      readBody: (native, limit, length, done) => {
        seen.push(length)
        fetchPlatform.readBody(native, limit, length, done)
      },
    }

    const res = await engine.serve(
      platform,
      new Request('http://localhost/s', {
        method: 'POST',
        body: 'ping',
        headers: { 'content-type': 'text/plain', ...headers },
      }),
      [],
    )

    expect(await res.text()).toBe('ping')
    expect(seen).toEqual([declared])
  })

  // One client per request: every reader shares what the platform reports once.
  it('watches the client once for a request whose handler and hooks all watch it', async () => {
    const engine = await serveEngine(
      new Router('/s').get('/').handler(ctx => String(ctx.signal.aborted)),
      { configure: a => a.onRequestAborted(() => undefined).onRequest(ctx => void ctx.signal) },
    )
    const { platform, reads } = counting()

    const res = await engine.serve(platform, new Request('http://localhost/s'), [])

    expect(await res.text()).toBe('false')
    expect(reads()).toBe(1)
  })

  // `IContext.signal`: an answer sent in full never aborts it, though its client leaves afterwards.
  it('never aborts ctx.signal once the answer was sent in full', async () => {
    let signal: AbortSignal | undefined
    const ended = latch()
    const served = await serve(
      new Router('/s').get('/').handler(ctx => {
        signal = ctx.signal
        return 'ok'
      }),
      a => a.onRequestEnd(() => ended.release()),
    )
    const client = new AbortController()

    const res = await fetchOn(served, '/s', { signal: client.signal })
    expect(await res.text()).toBe('ok')
    await ended.promise
    client.abort()

    expect(signal?.aborted).toBe(false)
  })

  it('never aborts a ctx.signal first read once the answer was sent in full, though its client left', async () => {
    const released = latch()
    const ended = latch()
    let aborted: boolean | undefined
    const served = await serve(
      new Router('/s').get('/').handler(() => 'ok'),
      a =>
        a
          .onResponse(async ctx => {
            await released.promise
            aborted = ctx.signal.aborted
          })
          .onRequestEnd(() => ended.release()),
    )
    const client = new AbortController()

    const res = await fetchOn(served, '/s', { signal: client.signal })
    expect(await res.text()).toBe('ok')
    client.abort()
    released.release()
    await ended.promise

    expect(aborted).toBe(false)
  })

  // Nothing watched the client while the handler ran: the answer finds it gone, and asks the platform why it left.
  it("aborts ctx.signal with the client's own reason when the answer finds the client gone", async () => {
    const started = latch()
    const answered = latch()
    const ended = latch()
    let reason: unknown
    const served = await serve(
      new Router('/s').get('/').handler(async () => {
        started.release()
        await answered.promise
        return 'late'
      }),
      a =>
        a.onRequestEnd(ctx => {
          reason = ctx.signal.reason
          ended.release()
        }),
    )
    const client = new AbortController()
    const left = new Error('the client went away')

    void Promise.resolve(fetchOn(served, '/s', { signal: client.signal })).catch(() => undefined)
    await started.promise
    client.abort(left)
    answered.release()
    await ended.promise

    expect(reason).toBe(left)
  })

  it('watches no client for a request nothing watches', async () => {
    const engine = await serveEngine(new Router('/s').get('/').handler(() => 'ok'))
    const { platform, reads } = counting()

    const res = await engine.serve(platform, new Request('http://localhost/s'), [])

    expect(await res.text()).toBe('ok')
    expect(reads()).toBe(0)
  })
})

describe('wrap', () => {
  const through: RequestWrapper = next => next()

  // Notes `name` once for each request.
  function noting(order: string[], name: string): HookFn<'wrap'> {
    return () => {
      order.push(name)
      return through
    }
  }

  // A global error handler that records what it caught and answers 418 'handled'.
  function recorder(): { Handler: new () => ErrorHandler<Error>; seen: unknown[] } {
    const seen: unknown[] = []
    @Catch(Error)
    class Recorder implements ErrorHandler<Error> {
      handle(ctx: IContext, err: unknown): string {
        seen.push(err)
        ctx.status(418)
        return 'handled'
      }
    }
    return { Handler: Recorder, seen }
  }

  it('runs once per request, before onRequest, with the context the handler gets', async () => {
    const order: string[] = []
    let hooked: IContext | undefined
    let handled: IContext | undefined
    const served = await serve(
      new Router('/s').get('/').handler(ctx => {
        order.push('handler')
        handled = ctx
        return 'ok'
      }),
      a =>
        a
          .wrap(ctx => {
            order.push('wrap')
            hooked = ctx
            return through
          })
          .onRequest(() => void order.push('request')),
    )

    expect(await (await served.request('/s')).text()).toBe('ok')

    expect(order).toEqual(['wrap', 'request', 'handler'])
    expect(hooked).toBe(handled)
  })

  it('runs in the continuation that called the server, outside the request frame', async () => {
    const key = contextKey<string>('outer')
    const outer = ExecutionContext.ROOT.with(key, 'v')
    const slot = {} as { store: ContextStorage }
    let inHook: ExecutionContext | undefined
    let inHandler: string | undefined = 'unread'
    const served = await serve(
      new Router('/s').get('/').handler(() => {
        inHandler = slot.store.getStore()?.get(key)
        return 'ok'
      }),
      a =>
        a
          .use(({ container }) => {
            slot.store = container.get(ContextStorage)
          })
          .wrap(() => {
            inHook = slot.store.getStore()
            return through
          }),
    )

    await slot.store.run(outer, () => served.request('/s'))

    expect(inHook).toBe(outer)
    expect(inHandler).toBe(undefined)
  })

  it("runs the server's hooks for a request no route matched", async () => {
    let runs = 0
    const served = await serve(
      new Router('/s').get('/').handler(() => 'ok'),
      a =>
        a.wrap(() => {
          runs++
          return through
        }),
    )

    expect((await served.request('/missing')).status).toBe(404)
    expect(runs).toBe(1)
  })

  it("runs a router plugin's hooks only for that router's routes, after the server's own", async () => {
    const order: string[] = []
    const other = new Router('/r')
      .use(({ server }) => {
        server.wrap(noting(order, 'b1'))
      })
      .get('/x', () => 'r')
    const served = await serve(
      new Router('/s').get('/').handler(() => 'ok'),
      a => a.mount(other).wrap(noting(order, 'a1')),
    )

    await served.request('/r/x')
    expect(order).toEqual(['a1', 'b1'])
    order.length = 0
    await served.request('/s')
    expect(order).toEqual(['a1'])
  })

  it("runs the hooks of every router a route is nested in, outermost first, and only the server's for a miss", async () => {
    const order: string[] = []
    const hooked = (name: string) => (r: AnyRouter) =>
      r.use(({ server }) => {
        server.wrap(noting(order, name))
      })
    const child = hooked('child')(new Router('/c')).get('/x', () => 'x')
    const parent = hooked('parent')(new Router('/p')).mount(child)
    const served = await serve(
      new Router('/s').get('/').handler(() => 'ok'),
      a => a.mount(parent).wrap(noting(order, 'root')),
    )

    await served.request('/p/c/x')
    expect(order).toEqual(['root', 'parent', 'child'])
    order.length = 0
    expect((await served.request('/missing')).status).toBe(404)
    expect(order).toEqual(['root'])
  })

  it('hands each hook the kit of the plugin that added it', async () => {
    let prefix: string | undefined
    const other = new Router('/r')
      .use(({ server }) => {
        server.wrap((_ctx, kit) => {
          prefix = kit.server.prefix
          return through
        })
      })
      .get('/x', () => 'r')
    const served = await serve(
      new Router('/s').get('/').handler(() => 'ok'),
      a => a.mount(other),
    )

    await served.request('/r/x')

    expect(prefix).toBe('/r')
  })

  it('fails the request through the error handler on a throw, running the others but not the handler', async () => {
    const thrown = new Error('x')
    const order: string[] = []
    const { Handler, seen } = recorder()
    const served = await serve(
      new Router('/s').get('/').handler(() => {
        order.push('handler')
        return 'ok'
      }),
      a =>
        a
          .errorHandling(e => e.globalHandlers(Handler))
          .wrap(() => {
            order.push('wrap-1')
            throw thrown
          })
          .wrap(noting(order, 'wrap-2'))
          .onRequest(() => void order.push('request'))
          .onError(() => void order.push('error'))
          .onResponse(() => void order.push('response')),
    )

    const res = await served.request('/s')

    expect(res.status).toBe(418)
    expect(await res.text()).toBe('handled')
    await tick()
    expect(order).toEqual(['wrap-1', 'wrap-2', 'error', 'response'])
    expect(seen).toEqual([thrown])
    expect(seen[0]).toBe(thrown)
  })

  it('reports the first of two hooks that throw', async () => {
    const first = new Error('first')
    const { Handler, seen } = recorder()
    const served = await serve(
      new Router('/s').get('/').handler(() => 'ok'),
      a =>
        a
          .errorHandling(e => e.globalHandlers(Handler))
          .wrap(() => {
            throw first
          })
          .wrap(() => {
            throw new Error('second')
          }),
    )

    await served.request('/s')

    expect(seen).toHaveLength(1)
    expect(seen[0]).toBe(first)
  })

  it('takes back an answer a hook made, and fails the request with ErrConfiguration', async () => {
    const { Handler, seen } = recorder()
    const served = await serve(
      new Router('/s').get('/').handler(() => 'ok'),
      a =>
        a
          .errorHandling(e => e.globalHandlers(Handler))
          .wrap(ctx => {
            ctx.body('early')
            return through
          }),
    )

    const res = await served.request('/s')

    expect(res.status).toBe(418)
    expect(await res.text()).toBe('handled')
    expect(seen[0]).toBeInstanceOf(ErrConfiguration)
  })

  it('takes back an empty answer a hook made', async () => {
    const { Handler, seen } = recorder()
    const served = await serve(
      new Router('/s').get('/').handler(() => 'ok'),
      a =>
        a
          .errorHandling(e => e.globalHandlers(Handler))
          .wrap(ctx => {
            ctx.body(null)
            return through
          }),
    )

    const res = await served.request('/s')

    expect(res.status).toBe(418)
    expect(await res.text()).toBe('handled')
    expect(seen[0]).toBeInstanceOf(ErrConfiguration)
  })

  it('reports the throw of a hook that answered and then threw, and takes the answer back', async () => {
    const thrown = new Error('x')
    const { Handler, seen } = recorder()
    const served = await serve(
      new Router('/s').get('/').handler(() => 'ok'),
      a =>
        a
          .errorHandling(e => e.globalHandlers(Handler))
          .wrap(ctx => {
            ctx.body('early')
            throw thrown
          }),
    )

    const res = await served.request('/s')

    expect(await res.text()).toBe('handled')
    expect(seen[0]).toBe(thrown)
  })

  it('cancels a stream a hook answered with', async () => {
    const cancelled = latch()
    const { Handler } = recorder()
    const served = await serve(
      new Router('/s').get('/').handler(() => 'ok'),
      a =>
        a
          .errorHandling(e => e.globalHandlers(Handler))
          .wrap(ctx => {
            ctx.body(new ReadableStream<Uint8Array>({ cancel: cancelled.release }))
            return through
          }),
    )

    const res = await served.request('/s')

    expect(res.status).toBe(418)
    await cancelled.promise
  })

  it('keeps the failure of a request refused before the hooks, and still runs them, over a hook that throws', async () => {
    const started = latch()
    const held = latch()
    const paths: string[] = []
    const router = new Router('/s')
    router.get('/slow').handler(async () => {
      started.release()
      await held.promise
      return 'done'
    })
    router.get('/fast').handler(() => 'fast')
    const served = await serve(router, a =>
      a
        .shutdown(s => s.drainDelay(0))
        .wrap(ctx => {
          paths.push(ctx.req.path)
          if (ctx.req.path === '/s/fast') {
            throw new Error('x')
          }
          return through
        }),
    )

    const first = fetchOn(served, '/s/slow')
    await started.promise
    const closing = served.close()
    await tick()

    const second = await fetchOn(served, '/s/fast')

    expect(second.status).toBe(503)
    expect(paths).toEqual(['/s/slow', '/s/fast'])
    held.release()
    await first
    await closing
  })

  describe('what it returned', () => {
    const store = new AsyncLocalStorage<string>()
    const inStore: HookFn<'wrap'> = () => next => store.run('in', next)

    // Notes the store under each name, and answers what it catches with 418 'handled'.
    function noted(): {
      seen: Record<string, string | undefined>
      note: (where: string) => void
      caught: unknown[]
      Handler: new () => ErrorHandler<Error>
    } {
      const seen: Record<string, string | undefined> = {}
      const caught: unknown[] = []
      const note = (where: string): void => {
        seen[where] = store.getStore()
      }
      @Catch(Error)
      class Noting implements ErrorHandler<Error> {
        handle(ctx: IContext, err: unknown): string {
          note('error handler')
          caught.push(err)
          ctx.status(418)
          return 'handled'
        }
      }
      return { seen, note, caught, Handler: Noting }
    }

    it('runs everything of a request inside it, and nothing of its caller', async () => {
      const { seen, note } = noted()
      const ended = latch()
      const served = await serve(
        new Router('/s')
          .post('/')
          .guards([
            () => {
              note('guard')
              return true
            },
          ])
          .handler(async () => {
            await tick()
            note('handler')
            return { ok: true }
          }),
        a =>
          a
            .onRequest(() => note('onRequest'))
            .wrap(inStore)
            .onBeforeValidation(() => note('onBeforeValidation'))
            .onBeforeHandler(() => note('onBeforeHandler'))
            .onBeforeSerialization(() => note('onBeforeSerialization'))
            .onSend(() => note('onSend'))
            .onResponse(() => note('onResponse'))
            .onRequestEnd(() => {
              note('onRequestEnd')
              ended.release()
            }),
      )

      const res = await served.request('/s', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: '{}',
      })
      note('caller')
      await ended.promise

      expect(await res.json()).toEqual({ ok: true })
      expect(seen).toStrictEqual({
        onRequest: 'in',
        guard: 'in',
        onBeforeValidation: 'in',
        onBeforeHandler: 'in',
        handler: 'in',
        onBeforeSerialization: 'in',
        onSend: 'in',
        onResponse: 'in',
        onRequestEnd: 'in',
        caller: undefined,
      })
    })

    it("nests the first added outermost, a server's around a router's", async () => {
      const order: string[] = []
      let atHandler: string[] = []
      const entering = (name: string): HookFn<'wrap'> => {
        return () => next => {
          order.push(name)
          return next()
        }
      }
      const nested = new Router('/r')
        .use(({ server }) => {
          server.wrap(entering('router'))
        })
        .get('/', () => {
          order.push('handler')
          atHandler = [...order]
          return 'ok'
        })
      const served = await serve(nested, a => a.wrap(entering('a')).wrap(entering('b')))

      await served.request('/r')

      expect(atHandler).toEqual(['a', 'b', 'router', 'handler'])
    })

    // Reads `res` to its end from outside the request, letting the stream come to rest between reads: one still being read
    // goes on in the context it is already in.
    async function readOutside(res: Response): Promise<string> {
      const reader = res.body!.getReader()
      const decoder = new TextDecoder()
      let text = ''
      for (;;) {
        const { done, value } = await store.run('reader', () => reader.read())
        if (done) {
          return text
        }
        text += decoder.decode(value)
        await tick()
      }
    }

    it('is entered again for each read of a generator, for one call of the hook', async () => {
      const seen: Array<string | undefined> = []
      let calls = 0
      let entries = 0
      const served = await serve(
        new Router('/s').get('/').handler(async function* () {
          for (const chunk of ['a', 'b', 'c']) {
            seen.push(store.getStore())
            yield chunk
          }
        }),
        a =>
          a.wrap(() => {
            calls++
            return next => store.run(`entry ${++entries}`, next)
          }),
      )

      const res = await served.request('/s')

      expect(await readOutside(res)).toBe('abc')
      // The request starts in the first: each read has one of its own, the first read too.
      expect(new Set(seen).size).toBe(3)
      expect(seen.every(entry => entry?.startsWith('entry ') === true && entry !== 'entry 1')).toBe(true)
      expect(calls).toBe(1)
    })

    it('covers a request refused before its hooks run', async () => {
      const { seen, caught, Handler } = noted()
      const started = latch()
      const held = latch()
      const served = await serve(
        new Router('/s').get('/').handler(async () => {
          started.release()
          await held.promise
          return 'done'
        }),
        a =>
          a
            .shutdown(s => s.drainDelay(0))
            .errorHandling(e => e.globalHandlers(Handler))
            .wrap(inStore),
      )
      const first = fetchOn(served, '/s')
      await started.promise
      const closing = served.close()
      await tick()

      const refused = await fetchOn(served, '/s')
      held.release()
      await first
      await closing

      expect(refused.status).toBe(418)
      expect(caught[0]).toBeInstanceOf(ErrHTTPServiceUnavailable)
      expect(seen).toStrictEqual({ 'error handler': 'in' })
    })

    // A faked timer calls back in the context of the test, so only the server can put the request's back.
    it('covers the answer to a timeout', async () => {
      const { seen, note, Handler } = noted()
      const held = latch()
      const served = await serve(
        new Router('/s')
          .get('/')
          .timeout(50 * Millisecond)
          .handler(async () => {
            await held.promise
            return 'late'
          }),
        a =>
          a
            .errorHandling(e => e.globalHandlers(Handler))
            .wrap(inStore)
            .onError(() => note('onError')),
      )
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })

      const pending = fetchOn(served, '/s')
      await vi.advanceTimersByTimeAsync(50)
      const res = await pending
      held.release()

      expect(res.status).toBe(418)
      expect(seen).toStrictEqual({ onError: 'in', 'error handler': 'in' })
    })

    it('covers a trailer', async () => {
      const { seen, note } = noted()
      const engine = await serveEngine(
        new Router('/s').get('/').handler(ctx => {
          ctx.trailer('x-t', () => {
            note('trailer')
            return 'v'
          })
          return 'ok'
        }),
        { configure: a => a.wrap(inStore) },
      )

      const { head } = await captured(engine, new Request('http://localhost/s'))

      expect(await head.trailers?.values()).toEqual({ 'x-t': 'v' })
      expect(seen).toStrictEqual({ trailer: 'in' })
    })

    it('fails the request through the error handlers, outside it, when it throws as the request starts', async () => {
      const thrown = new Error('x')
      const { seen, note, caught, Handler } = noted()
      const ended = latch()
      const handler = vi.fn(() => 'ok')
      const served = await serve(new Router('/s').get('/').handler(handler), a =>
        a
          .errorHandling(e => e.globalHandlers(Handler))
          .wrap(inStore)
          .wrap(() => () => {
            throw thrown
          })
          .onRequestEnd(() => {
            note('onRequestEnd')
            ended.release()
          }),
      )

      const res = await served.request('/s')
      await ended.promise

      expect(res.status).toBe(418)
      expect(caught).toHaveLength(1)
      expect(caught[0]).toBe(thrown)
      expect(handler).not.toHaveBeenCalled()
      expect(seen).toStrictEqual({ 'error handler': 'in', onRequestEnd: 'in' })
    })

    // A wrapper that throws `thrown` once: before `next` on the call that follows `arm()`, or `later` calls later, or after
    // it, as the call that `arm()` was made in returns.
    function breaking(when: 'before' | 'after', thrown: Error, later = 0) {
      let left = -1
      let threw = false
      const wrap: HookFn<'wrap'> = () => next => {
        if (when === 'before' && left >= 0 && left-- === 0) {
          threw = true
          throw thrown
        }
        const result = next()
        if (when === 'after' && left === 0) {
          left = -1
          throw thrown
        }
        return result
      }
      return {
        wrap,
        threw: (): boolean => threw,
        arm: (): void => {
          left = later
        },
      }
    }

    it.each(['before', 'after'] as const)(
      'answers through the error handlers when it throws %s the rest as the body arrives',
      async when => {
        const thrown = new Error('x')
        const { caught, Handler } = noted()
        const { wrap, arm } = breaking(when, thrown)
        const handler = vi.fn(() => 'ok')
        const served = await serve(new Router('/s').post('/').handler(handler), a =>
          a
            .errorHandling(e => e.globalHandlers(Handler))
            .wrap(wrap)
            [when === 'before' ? 'onRequest' : 'onBeforeValidation'](() => arm())
            .onBeforeHandler(async () => {
              await tick()
            }),
        )

        const res = await served.request('/s', {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: '{}',
        })

        expect(res.status).toBe(418)
        expect(caught).toHaveLength(1)
        expect(caught[0]).toBe(thrown)
        expect(handler).not.toHaveBeenCalled()
      },
    )

    it.each([
      { when: 'before', handled: 0 },
      { when: 'after', handled: 1 },
    ] as const)(
      'answers through the error handlers when it throws $when a handler that follows a hook that waited',
      async ({ when, handled }) => {
        const thrown = new Error('x')
        const { caught, Handler } = noted()
        const { wrap, arm } = breaking(when, thrown)
        const held = latch()
        // Set only while a call lasts, so nothing carries it to what the server runs later.
        let inside = false
        const seen: Array<[what: string, inside: boolean]> = []
        const handler = vi.fn(async () => {
          arm()
          await held.promise
          return 'late'
        })
        const served = await serve(new Router('/s').get('/').handler(handler), a =>
          a
            .errorHandling(e => e.globalHandlers(Handler))
            .wrap(wrap)
            .wrap(() => next => {
              const before = inside
              inside = true
              try {
                return next()
              } finally {
                inside = before
              }
            })
            .onBeforeHandler(async () => {
              await tick()
              if (when === 'before') {
                arm()
              }
            })
            .onError(() => void seen.push(['onError', inside]))
            .onSend(() => void seen.push(['onSend', inside])),
        )

        const res = await served.request('/s')
        held.release()

        expect(res.status).toBe(418)
        expect(caught).toHaveLength(1)
        expect(caught[0]).toBe(thrown)
        expect(handler).toHaveBeenCalledTimes(handled)
        // What the other hook returned is still around them.
        expect(seen).toEqual([
          ['onError', true],
          ['onSend', true],
        ])
      },
    )

    it('answers a timeout through the error handlers when it throws as the timeout fires', async () => {
      const thrown = new Error('x')
      const { caught, Handler } = noted()
      const { wrap, arm } = breaking('before', thrown)
      const held = latch()
      const served = await serve(
        new Router('/s')
          .get('/')
          .timeout(50 * Millisecond)
          .handler(async () => {
            arm()
            await held.promise
            return 'late'
          }),
        a => a.errorHandling(e => e.globalHandlers(Handler)).wrap(wrap),
      )
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })

      const pending = fetchOn(served, '/s')
      await vi.advanceTimersByTimeAsync(50)
      const res = await pending
      held.release()

      expect(res.status).toBe(418)
      expect(caught).toHaveLength(1)
      expect(caught[0]).toBe(thrown)
    })

    // Whichever of its calls throws while the answer is prepared, the request is answered, what it threw is told once, and
    // the source is let go. A number past its last call throws nothing.
    it.each(
      [
        'the hooks that serialize it',
        'its first chunk',
        'a first chunk that is late',
        'a late stream of its own',
      ].flatMap(what => [0, 1, 2, 3, 4, 5].map(later => ({ what, later }))),
    )('answers when it throws while the answer waits for $what, $later calls later', async ({ what, later }) => {
      const thrown = new Error('x')
      const logger = capturing()
      const { caught, Handler } = noted()
      const { wrap, arm, threw } = breaking('before', thrown, later)
      const armed = latch()
      const held = latch()
      const letGo = vi.fn()
      const late = what.includes('late')
      const router = new Router('/s')
      if (what === 'the hooks that serialize it') {
        router
          .get('/')
          .onBeforeSerialization(async () => {
            await tick()
            arm()
          })
          .handler(() => ({ ok: true }))
      } else {
        router
          .get('/')
          .timeout(50 * Millisecond)
          .handler(async function* () {
            try {
              await tick()
              arm()
              armed.release()
              if (late) {
                await held.promise
              }
              yield what === 'a late stream of its own'
                ? new ReadableStream({ cancel: () => letGo('stream') }, { highWaterMark: 0 })
                : 'chunk'
            } finally {
              letGo('source')
            }
          })
      }
      const engine = await serveEngine(router, {
        logger,
        configure: a => a.errorHandling(e => e.globalHandlers(Handler)).wrap(wrap),
      })
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })

      const answering = engine.serve(fetchPlatform, new Request('http://localhost/s'), [])
      if (late) {
        await armed.promise
        await vi.advanceTimersByTimeAsync(50)
      }
      const res = await answering
      await res.text().catch(() => undefined)
      held.release()
      await tick()
      vi.useRealTimers()
      await engine.close()

      const logged = logger.error.mock.calls.map(([fields]) => (fields as { err: unknown }).err)
      expect([...caught, ...logged].filter(err => err === thrown)).toHaveLength(threw() ? 1 : 0)
      expect(res.status).toBe(caught.length === 0 ? 200 : 418)
      expect(letGo.mock.calls.flat().toSorted()).toEqual(
        {
          'the hooks that serialize it': [],
          'a late stream of its own': ['source', 'stream'],
        }[what] ?? ['source'],
      )
    })

    it.each(['before', 'after'] as const)(
      'is logged once when it throws %s the rest once the request is answered, and the request ends',
      async when => {
        const thrown = new Error('x')
        const logger = capturing()
        const ends = vi.fn()
        const { wrap, arm } = breaking(when, thrown)
        const engine = await serveEngine(
          new Router('/s').get('/').handler(() => 'ok'),
          {
            logger,
            configure: a =>
              a
                .wrap(wrap)
                [when === 'before' ? 'onSend' : 'onResponse'](() => arm())
                .onResponse(ends)
                .onRequestEnd(ends),
          },
        )

        const res = await engine.serve(fetchPlatform, new Request('http://localhost/s'), [])
        await engine.close()

        expect(await res.text()).toBe('ok')
        expect(ends).toHaveBeenCalledTimes(2)
        expect(logger.error).toHaveBeenCalledTimes(1)
        expect((logger.error.mock.calls[0]![0] as { err: unknown }).err).toBe(thrown)
      },
    )

    // The handler's answer calls it inside its first call, which returns before the request goes on.
    it('is not called again once it threw inside a call of its own', async () => {
      const thrown = new Error('x')
      const { caught, Handler } = noted()
      let running = false
      let threw = false
      const after = vi.fn()
      const served = await serve(
        new Router('/s').get('/').handler(ctx => ctx.body('ok')),
        a =>
          a
            .errorHandling(e => e.globalHandlers(Handler))
            .onSend(async () => {
              await tick()
            })
            .wrap(() => next => {
              if (threw) {
                after()
              } else if (running) {
                threw = true
                throw thrown
              }
              running = true
              try {
                return next()
              } finally {
                running = false
              }
            }),
      )

      expect((await served.request('/s')).status).toBe(418)
      expect(caught).toHaveLength(1)
      expect(caught[0]).toBe(thrown)
      expect(after).not.toHaveBeenCalled()
    })

    it('answers a hook that threw inside what the others returned', async () => {
      const { seen, Handler } = noted()
      const served = await serve(
        new Router('/s').get('/').handler(() => 'ok'),
        a =>
          a
            .errorHandling(e => e.globalHandlers(Handler))
            .wrap(() => {
              throw new Error('x')
            })
            .wrap(inStore),
      )

      expect((await served.request('/s')).status).toBe(418)
      expect(seen).toStrictEqual({ 'error handler': 'in' })
    })

    it('hands over an answer that cannot be sent as the failure it is, not as one of its own', async () => {
      const unsendable = new Error('the head was refused')
      const { caught, Handler } = noted()
      const engine = await serveEngine(
        new Router('/s').get('/').handler(() => 'ok'),
        { configure: a => a.errorHandling(e => e.globalHandlers(Handler)).wrap(inStore) },
      )
      const respond = (): never => {
        throw unsendable
      }
      let thrown: unknown

      try {
        void engine.serve({ ...fetchPlatform, respond }, new Request('http://localhost/s'), [])
      } catch (err) {
        thrown = err
      }

      expect(thrown).toBe(unsendable)
      expect(caught).toHaveLength(1)
    })

    it('reads what was active when the request arrived, whatever a hook before it returned', async () => {
      const { seen, note } = noted()
      const served = await serve(
        new Router('/s').get('/').handler(() => {
          note('handler')
          return 'ok'
        }),
        a =>
          a.wrap(inStore).wrap(() => {
            note('second hook')
            return through
          }),
      )

      await store.run('arrival', () => served.request('/s'))

      expect(seen).toStrictEqual({ 'second hook': 'arrival', handler: 'in' })
    })

    it('covers the cleanup of a generator whose reader leaves', async () => {
      const { seen, note } = noted()
      const cleaned = latch()
      const served = await serve(
        new Router('/s').get('/').handler(async function* () {
          try {
            yield 'a'
            yield 'b'
          } finally {
            note('finally')
            cleaned.release()
          }
        }),
        a => a.wrap(inStore),
      )
      const reader = (await served.request('/s')).body!.getReader()
      await reader.read()
      await tick()

      await store.run('reader', () => reader.cancel())
      await cleaned.promise

      expect(seen).toStrictEqual({ finally: 'in' })
    })

    it('is around what an onRequest hook returned', async () => {
      const inner = new AsyncLocalStorage<string>()
      let seen: unknown
      const served = await serve(
        new Router('/s').get('/').handler(() => {
          seen = [store.getStore(), inner.getStore()]
          return 'ok'
        }),
        a => a.onRequest(() => next => inner.run(`${store.getStore()} > hook`, next)).wrap(inStore),
      )

      await served.request('/s')

      expect(seen).toEqual(['in', 'in > hook'])
    })
  })
})

describe('an onRequest hook that wraps the request', () => {
  const store = new AsyncLocalStorage<string>()

  // The same hook, returning `wrap` at once and once it has awaited.
  function forms(wrap: RequestWrapper): Record<'sync' | 'async', HookFn<'onRequest'>> {
    return {
      sync: () => wrap,
      async: async () => {
        await tick()
        return wrap
      },
    }
  }
  const inStore = forms(next => store.run('in', next))
  const both = ['sync', 'async'] as const

  it.each(both)('runs everything after it inside the function it returned, when it is %s', async form => {
    const seen: Record<string, string | undefined> = {}
    const note = (where: string) => {
      seen[where] = store.getStore()
    }
    const ended = latch()
    const served = await serve(
      new Router('/s').post('/').handler(async () => {
        await tick()
        note('handler')
        return { ok: true }
      }),
      a =>
        a
          .onRequest(() => note('before'))
          .onRequest(inStore[form])
          .onRequest(() => note('onRequest'))
          .onBeforeValidation(() => note('onBeforeValidation'))
          .onBeforeHandler(() => note('onBeforeHandler'))
          .onBeforeSerialization(() => note('onBeforeSerialization'))
          .onSend(() => note('onSend'))
          .onResponse(() => note('onResponse'))
          .onRequestEnd(() => {
            note('onRequestEnd')
            ended.release()
          }),
    )

    const res = await served.request('/s', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: '{}',
    })
    note('caller')
    await ended.promise

    expect(await res.json()).toEqual({ ok: true })
    expect(seen).toStrictEqual({
      before: undefined,
      onRequest: 'in',
      onBeforeValidation: 'in',
      onBeforeHandler: 'in',
      handler: 'in',
      onBeforeSerialization: 'in',
      onSend: 'in',
      onResponse: 'in',
      onRequestEnd: 'in',
      caller: undefined,
    })
  })

  it('nests the wrappers in the order of their hooks', async () => {
    const order: string[] = []
    const around = (name: string): HookFn<'onRequest'> => {
      return () => next => {
        order.push(`${name} in`)
        const rest = next()
        order.push(`${name} out`)
        return rest
      }
    }
    const served = await serve(
      new Router('/s').get('/').handler(() => {
        order.push('handler')
        return 'ok'
      }),
      a => a.onRequest(around('a')).onRequest(around('b')),
    )

    expect(await (await served.request('/s')).text()).toBe('ok')

    // The server calls them again for what follows, such as the end hooks.
    expect(order.slice(0, 3)).toEqual(['a in', 'b in', 'handler'])
    expect(order.slice(-2)).toEqual(['b out', 'a out'])
  })

  it.each(both)('runs what answers a failing handler inside it, when it is %s', async form => {
    const seen: (string | undefined)[] = []
    @Catch(ErrBoom)
    class Handler implements ErrorHandler<ErrBoom> {
      handle(ctx: IContext): string {
        seen.push(store.getStore())
        ctx.status(418)
        return 'handled'
      }
    }
    const served = await serve(
      new Router('/s').get('/').handler(() => {
        throw new ErrBoom('boom')
      }),
      a =>
        a
          .errorHandling(e => e.globalHandlers(Handler))
          .onRequest(inStore[form])
          .onError(() => void seen.push(store.getStore())),
    )

    const res = await served.request('/s')

    expect(res.status).toBe(418)
    expect(await res.text()).toBe('handled')
    expect(seen).toEqual(['in', 'in'])
  })

  it.each(both)(
    'answers a wrapper that throws before the rest through the error handlers, when it is %s',
    async form => {
      const thrown = new ErrBoom('boom')
      const caught: unknown[] = []
      const handler = vi.fn(() => 'ok')
      @Catch(ErrBoom)
      class Handler implements ErrorHandler<ErrBoom> {
        handle(_ctx: IContext, err: unknown): string {
          caught.push(err)
          return 'handled'
        }
      }
      const throwing = forms(() => {
        throw thrown
      })
      const served = await serve(new Router('/s').get('/').handler(handler), a =>
        a.errorHandling(e => e.globalHandlers(Handler)).onRequest(throwing[form]),
      )

      const res = await served.request('/s')

      expect(await res.text()).toBe('handled')
      expect(caught).toHaveLength(1)
      expect(caught[0]).toBe(thrown)
      expect(handler).not.toHaveBeenCalled()
    },
  )

  // The error handler is still at work when the handler settles: what that returned must not go out in its place.
  it.each(both)(
    'answers a wrapper that throws while the handler runs, not with what that returns, when it is %s',
    async form => {
      const thrown = new ErrBoom('boom')
      const caught: unknown[] = []
      const catching = latch()
      const handlerHeld = latch()
      const catchHeld = latch()
      @Catch(ErrBoom)
      class Handler implements ErrorHandler<ErrBoom> {
        async handle(_ctx: IContext, err: unknown): Promise<string> {
          caught.push(err)
          catching.release()
          await catchHeld.promise
          return 'handled'
        }
      }
      const throwing = forms(next => {
        next()
        throw thrown
      })
      const served = await serve(
        new Router('/s').get('/').handler(async () => {
          await handlerHeld.promise
          return 'late'
        }),
        a => a.errorHandling(e => e.globalHandlers(Handler)).onRequest(throwing[form]),
      )

      const pending = served.request('/s')
      await catching.promise
      handlerHeld.release()
      await tick()
      catchHeld.release()
      const res = await pending

      expect(await res.text()).toBe('handled')
      expect(caught).toHaveLength(1)
      expect(caught[0]).toBe(thrown)
    },
  )

  it.each(both)(
    'keeps the answer of a request whose wrapper throws after it, and logs it, when it is %s',
    async form => {
      const thrown = new ErrBoom('boom')
      const logger = capturing()
      const failed = vi.fn()
      const throwing = forms(next => {
        next()
        throw thrown
      })
      const engine = await serveEngine(
        new Router('/s').get('/').handler(() => 'ok'),
        { logger, configure: a => a.onRequest(throwing[form]).onError(failed) },
      )

      const res = await engine.serve(fetchPlatform, new Request('http://localhost/s'), [])

      expect(res.status).toBe(200)
      expect(await res.text()).toBe('ok')
      expect(failed).not.toHaveBeenCalled()
      expect(logger.error).toHaveBeenCalledTimes(1)
      expect((logger.error.mock.calls[0]![0] as { err: unknown }).err).toBe(thrown)
    },
  )

  it('answers a wrapped request that times out with a 503', async () => {
    const held = latch()
    let seen: string | undefined
    const served = await serve(
      new Router('/s')
        .get('/')
        .timeout(50 * Millisecond)
        .handler(async () => {
          seen = store.getStore()
          await held.promise
          return 'late'
        }),
      a => a.onRequest(inStore.sync),
    )
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })

    const pending = fetchOn(served, '/s')
    await vi.advanceTimersByTimeAsync(50)
    const res = await pending
    held.release()

    expect(res.status).toBe(503)
    expect(seen).toBe('in')
  })

  it('never calls a wrapper that comes after the timeout', async () => {
    const held = latch()
    const wrapper = vi.fn()
    const handler = vi.fn(() => 'ok')
    const served = await serve(
      new Router('/s')
        .get('/')
        .timeout(50 * Millisecond)
        .handler(handler),
      a =>
        a.onRequest(async () => {
          await held.promise
          return next => {
            wrapper()
            return next()
          }
        }),
    )
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })

    const pending = fetchOn(served, '/s')
    await vi.advanceTimersByTimeAsync(50)
    const res = await pending
    held.release()
    await tick()

    expect(res.status).toBe(503)
    expect(wrapper).not.toHaveBeenCalled()
    expect(handler).not.toHaveBeenCalled()
  })

  // On the runtime's own timer: a faked one runs in the context of the test, wherever it was started.
  it.each(both)('answers a timeout inside the wrapper, when it is %s', async form => {
    const held = latch()
    const ended = latch()
    const seen: Record<string, string | undefined> = {}
    const note = (where: string) => {
      seen[where] = store.getStore()
    }
    const served = await serve(
      new Router('/s')
        .get('/')
        .timeout(50 * Millisecond)
        .handler(async () => {
          await held.promise
          return 'late'
        }),
      a =>
        a
          .onRequest(inStore[form])
          .onError(() => note('onError'))
          .onSend(() => note('onSend'))
          .onResponse(() => note('onResponse'))
          .onRequestEnd(() => {
            note('onRequestEnd')
            ended.release()
          }),
    )

    const res = await fetchOn(served, '/s')
    held.release()
    await ended.promise

    expect(res.status).toBe(503)
    expect(seen).toStrictEqual({
      onError: 'in',
      onSend: 'in',
      onResponse: 'in',
      onRequestEnd: 'in',
    })
  })

  // Only the route's timeout can answer it: nothing of the request is left to run.
  it.each(both)('answers a request whose wrapper never calls next with the timeout, when it is %s', async form => {
    const handler = vi.fn(() => 'ok')
    const forgetful = forms((() => undefined) as unknown as RequestWrapper)
    const served = await serve(
      new Router('/s')
        .get('/')
        .timeout(50 * Millisecond)
        .handler(handler),
      a => a.onRequest(forgetful[form]),
    )
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })

    const pending = fetchOn(served, '/s')
    await tick()
    await vi.advanceTimersByTimeAsync(50)

    expect((await pending).status).toBe(503)
    expect(handler).not.toHaveBeenCalled()
  })

  it.each(both)('never calls the wrapper of a hook that answered the request, when it is %s', async form => {
    const wrapper = vi.fn()
    const handler = vi.fn(() => 'ok')
    const wrap: RequestWrapper = next => {
      wrapper()
      return next()
    }
    const answering: Record<'sync' | 'async', HookFn<'onRequest'>> = {
      sync: ctx => {
        ctx.body('from the hook')
        return wrap
      },
      async: async ctx => {
        await tick()
        ctx.body('from the hook')
        return wrap
      },
    }
    const served = await serve(new Router('/s').get('/').handler(handler), a => a.onRequest(answering[form]))

    const res = await served.request('/s')

    expect(await res.text()).toBe('from the hook')
    expect(wrapper).not.toHaveBeenCalled()
    expect(handler).not.toHaveBeenCalled()
  })

  it.each([
    { when: 'before the rest starts', started: false },
    { when: 'while the rest runs', started: true },
  ])('answers a wrapper that throws $when inside the wrapper around it alone', async ({ started }) => {
    const held = latch()
    const ended = latch()
    const seen: Record<string, string | undefined> = {}
    const note = (where: string) => {
      seen[where] = store.getStore()
    }
    const handler = vi.fn(() => 'ok')
    let expired: boolean | undefined
    let refused: unknown
    @Catch(ErrBoom)
    class Handler implements ErrorHandler<ErrBoom> {
      handle(ctx: IContext): string {
        note('error handler')
        expired = ctx.expired
        try {
          ctx.server.waitUntil!(Promise.resolve())
        } catch (err) {
          refused = err
        }
        return 'handled'
      }
    }
    const served = await serve(new Router('/s').get('/').handler(handler), a =>
      a
        .errorHandling(e => e.globalHandlers(Handler))
        .onRequest(() => next => store.run('outer', next))
        .onRequest(
          () => next =>
            store.run('inner', () => {
              if (started) {
                next()
              }
              throw new ErrBoom('boom')
            }),
        )
        .onRequest(() => held.promise)
        .onBeforeHandler(() => note('onBeforeHandler'))
        .onError(() => note('onError'))
        .onResponse(() => note('onResponse'))
        .onRequestEnd(() => {
          note('onRequestEnd')
          ended.release()
        }),
    )

    const res = await served.request('/s')
    await ended.promise
    held.release()
    await tick()

    expect(await res.text()).toBe('handled')
    expect(seen).toEqual({
      onError: 'outer',
      'error handler': 'outer',
      onResponse: 'outer',
      onRequestEnd: 'outer',
    })
    expect(handler).not.toHaveBeenCalled()
    expect(expired).toBe(started)
    if (started) {
      expect(refused).toBeInstanceOf(ErrWaitUntilClosed)
    } else {
      expect(refused).toBe(undefined)
    }
  })

  it('keeps the answer of a request whose wrapper throws while its onBeforeSerialization hook runs', async () => {
    const thrown = new ErrBoom('boom')
    const logger = capturing()
    const engine = await serveEngine(
      new Router('/s').get('/').handler(() => ({ ok: true })),
      {
        logger,
        configure: a =>
          a
            .onRequest(() => next => {
              next()
              throw thrown
            })
            .onBeforeSerialization(async (_ctx, value) => {
              await tick()
              return value
            }),
      },
    )

    const res = await engine.serve(fetchPlatform, new Request('http://localhost/s'), [])

    expect(res.status).toBe(200)
    expect(await res.json()).toEqual({ ok: true })
    expect(logger.error).toHaveBeenCalledTimes(1)
    expect((logger.error.mock.calls[0]![0] as { err: unknown }).err).toBe(thrown)
  })

  it('fails a wrapped request a forced close cuts, and never calls a wrapper that comes after it', async () => {
    const started = latch()
    const held = latch()
    const wrapper = vi.fn()
    const engine = await serveEngine(
      new Router('/s').get('/').handler(() => 'ok'),
      {
        configure: a =>
          a.onRequest(inStore.sync).onRequest(async () => {
            started.release()
            await held.promise
            return next => {
              wrapper()
              return next()
            }
          }),
      },
    )

    const pending = Promise.resolve(engine.serve(fetchPlatform, new Request('http://localhost/s'), []))
    await started.promise
    const closing = engine.close()
    engine.forceClose()

    await expect(pending).rejects.toBeInstanceOf(ErrHTTPServiceUnavailable)
    held.release()
    await closing
    await tick()
    expect(wrapper).not.toHaveBeenCalled()
  })

  it('wraps only the route it is on', async () => {
    const router = new Router('/s')
    router
      .get('/wrapped')
      .onRequest(inStore.sync)
      .handler(() => store.getStore() ?? 'none')
    router.get('/sibling').handler(() => store.getStore() ?? 'none')
    const served = await serve(router)

    expect(await (await served.request('/s/wrapped')).text()).toBe('in')
    expect(await (await served.request('/s/sibling')).text()).toBe('none')
  })
})

// A stream nobody listens to ends the process with its error, and a file that cannot open fails after it was destroyed.
describe('a Node stream the answer holds or drops', () => {
  const failure = new Error('the file is not there')

  it('logs nothing for a HEAD answer whose dropped stream works', async () => {
    const logger = capturing()
    const source = new Readable({ read() {} })
    const served = await serve(
      new Router('/s').get('/').handler(() => source),
      a => a.logger(b => b.use(logger)),
    )

    const res = await fetchOn(served, '/s', { method: 'HEAD' })
    await lost(source)

    expect(res.status).toBe(200)
    expect(logger.error).toHaveBeenCalledTimes(0)
  })

  it('logs the failure of the stream a HEAD answer drops', async () => {
    const logger = capturing()
    const source = failing(failure)
    const served = await serve(
      new Router('/s').get('/').handler(() => source),
      a => a.logger(b => b.use(logger)),
    )

    const res = await fetchOn(served, '/s', { method: 'HEAD' })
    await lost(source)

    expect(res.status).toBe(200)
    expect(logger.error).toHaveBeenCalledTimes(1)
    expect((logger.error.mock.calls[0][0] as { err: unknown }).err).toBe(failure)
  })

  it('logs once the stream of a HEAD answer that failed while an async onSend hook ran', async () => {
    const logger = capturing()
    const source = failing(failure)
    const served = await serve(
      new Router('/s').get('/').handler(() => source),
      a =>
        a
          .logger(b => b.use(logger))
          .onSend(async () => {
            source.destroy()
            await lost(source)
          }),
    )

    const res = await fetchOn(served, '/s', { method: 'HEAD' })

    expect(res.status).toBe(200)
    expect(logger.error).toHaveBeenCalledTimes(1)
    expect((logger.error.mock.calls[0][0] as { err: unknown }).err).toBe(failure)
  })

  it('answers a HEAD though the logger throws on the failure of its stream', async () => {
    const logger = capturing()
    logger.error.mockImplementation(() => {
      throw new Error('the log transport is down')
    })
    const source = failing(failure)
    const served = await serve(
      new Router('/s').get('/').handler(() => source),
      a => a.logger(b => b.use(logger)),
    )

    const uncaught = await uncaughtDuring(async () => {
      expect((await fetchOn(served, '/s', { method: 'HEAD' })).status).toBe(200)
      await lost(source)
    })

    expect(uncaught).toEqual([])
  })

  it.each<[string, (ctx: IContext, source: Readable) => unknown]>([
    ['returned', (_ctx, source) => source],
    ['passed to ctx.body()', (ctx, source) => void ctx.body(source)],
  ])('answers 503 though the stream a timed-out handler %s fails as it closes', async (_case, late) => {
    const held = latch()
    const settled = latch()
    const source = failing(failure)
    const served = await serve(
      new Router('/s')
        .get('/slow')
        .timeout(50 * Millisecond)
        .handler(async ctx => {
          await held.promise
          settled.release()
          return late(ctx as unknown as IContext, source) as ActionResult
        }),
    )
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })

    const uncaught = await uncaughtDuring(async () => {
      const pending = fetchOn(served, '/s/slow')
      await vi.advanceTimersByTimeAsync(50)
      expect((await pending).status).toBe(503)
      held.release()
      await settled.promise
      await tick()
      source.destroy()
      await lost(source)
    })

    expect(uncaught).toEqual([])
  })

  it.each<[string, (ctx: IContext, source: Readable) => unknown]>([
    [
      'returned',
      (ctx, source) => {
        ctx.body('first')
        return source
      },
    ],
    ['passed to a second ctx.body()', (ctx, source) => void ctx.body('first').body(source)],
  ])('answers though a stream %s after the answer fails', async (_case, answerTwice) => {
    const source = failing(failure)
    const served = await serve(
      new Router('/s').get('/').handler(ctx => answerTwice(ctx as unknown as IContext, source) as ActionResult),
    )

    const uncaught = await uncaughtDuring(async () => {
      expect(await (await fetchOn(served, '/s')).text()).toBe('first')
      source.destroy()
      await lost(source)
    })

    expect(uncaught).toEqual([])
  })

  /** Serves a stream that fails while an `onSend` hook runs: what `onError` and the error handler saw. */
  async function failingDuringSend(answered?: string) {
    const source = failing(failure)
    source.push('first')
    const seen: Error[] = []
    const handled: unknown[] = []
    @Catch(Error)
    class Answering implements ErrorHandler<Error> {
      handle(ctx: IContext, err: Error): ActionResult {
        handled.push(err)
        ctx.status(500)
        return 'from the handler'
      }
    }
    const fail = async (): Promise<string | undefined> => {
      source.destroy()
      await lost(source)
      return answered
    }
    const served = await serve(
      new Router('/s').get('/').handler(() => source),
      a =>
        a
          .onSend(fail)
          .onError((_ctx, err) => void seen.push(err))
          .errorHandling(e => e.globalHandlers(Answering)),
    )
    let res!: Response
    const uncaught = await uncaughtDuring(async () => {
      res = await fetchOn(served, '/s')
    })
    return { res, seen, handled, uncaught }
  }

  it('answers 500 through the error handlers for a stream that failed while an async onSend hook ran', async () => {
    const { res, seen, handled, uncaught } = await failingDuringSend()

    expect(uncaught).toEqual([])
    expect(res.status).toBe(500)
    expect(await res.text()).toBe('from the handler')
    expect([seen.length, handled.length]).toEqual([1, 1])
    expect(seen[0]).toBe(failure)
    expect(handled[0]).toBe(failure)
  })

  const own = (): Readable => failing(failure)
  // As `readable-stream` 3 makes them: only the `error` event tells of the failure.
  const foreign = (): Readable => Object.defineProperty(failing(failure), 'errored', { value: undefined })
  const rows = (source: Readable, released: () => void): ActionResult => {
    source.once('close', released)
    return NDJSON(source)
  }
  async function* splicing(source: Readable, released: () => void): AsyncGenerator<unknown> {
    try {
      yield source
    } finally {
      released()
    }
  }

  // The first row was read before the hooks ran, so nothing else would find the failure before the head is out.
  it.each<[string, () => Readable, (source: Readable, released: () => void) => unknown]>([
    ["a stream of Node's that NDJSON() reads", own, rows],
    ["a stream of Node's that a generator yields", own, splicing],
    ["another library's stream that NDJSON() reads", foreign, rows],
    ["another library's stream that a generator yields", foreign, splicing],
  ])(
    'answers 500 through onError for %s and that failed while an async onSend hook ran',
    async (_case, make, answer) => {
      const source = make()
      source.push('row')
      const released = latch()
      const seen: Error[] = []
      const served = await serve(
        new Router('/s').get('/').handler(() => answer(source, released.release) as ActionResult),
        a =>
          a
            .onError((_ctx, err) => void seen.push(err))
            .onSend(async () => {
              source.destroy()
              await lost(source)
            }),
      )

      let res!: Response
      const uncaught = await uncaughtDuring(async () => {
        res = await fetchOn(served, '/s')
      })

      expect(uncaught).toEqual([])
      expect(res.status).toBe(500)
      expect(seen.length).toBe(1)
      expect(seen[0]).toBe(failure)
      await released.promise
    },
  )

  it('sends what an async onSend hook answered in place of a stream that failed', async () => {
    const { res, seen, uncaught } = await failingDuringSend('kept')

    expect(uncaught).toEqual([])
    expect(res.status).toBe(200)
    expect(await res.text()).toBe('kept')
    expect(seen).toEqual([])
  })

  it('answers a plain 500 for an error handler whose own stream failed while an async onSend hook ran', async () => {
    const logger = capturing()
    const source = failing(failure)
    source.push('first')
    @Catch(ErrBoom)
    class Streaming implements ErrorHandler<ErrBoom> {
      handle(ctx: IContext): ActionResult {
        ctx.status(418)
        return source
      }
    }
    const served = await serve(
      new Router('/s').get('/').handler(() => {
        throw new ErrBoom('boom')
      }),
      a =>
        a
          .errorHandling(e => e.globalHandlers(Streaming))
          .logger(b => b.use(logger))
          .onSend(async () => {
            source.destroy()
            await lost(source)
          }),
    )

    let res!: Response
    const uncaught = await uncaughtDuring(async () => {
      res = await fetchOn(served, '/s')
    })

    expect(uncaught).toEqual([])
    expect(res.status).toBe(500)
    expect(((await res.json()) as { code: string }).code).toBe('ERR_INTERNAL')
    expect(logger.error.mock.calls.filter(([fields]) => (fields as { err?: unknown }).err === failure).length).toBe(1)
  })

  it("asks the global handlers when the stream of a route's own error answer failed", async () => {
    const source = failing(failure)
    source.push('first')
    @Catch(ErrBoom)
    class Streaming implements ErrorHandler<ErrBoom> {
      handle(): ActionResult {
        return source
      }
    }
    const handled: unknown[] = []
    @Catch(Error)
    class Last implements ErrorHandler<Error> {
      handle(ctx: IContext, err: Error): ActionResult {
        handled.push(err)
        ctx.status(418)
        return 'from the global handler'
      }
    }
    const served = await serve(
      new Router('/s')
        .get('/')
        .catchBy([Streaming])
        .handler(() => {
          throw new ErrBoom('boom')
        }),
      a =>
        a
          .errorHandling(e => e.globalHandlers(Last))
          .onSend(async () => {
            source.destroy()
            await lost(source)
          }),
    )

    let res!: Response
    const uncaught = await uncaughtDuring(async () => {
      res = await fetchOn(served, '/s')
    })

    expect(uncaught).toEqual([])
    expect(res.status).toBe(418)
    expect(await res.text()).toBe('from the global handler')
    expect(handled.length).toBe(1)
    expect(handled[0]).toBe(failure)
  })
})

// Nothing has gone out before the first chunk, so a failure until then is still answered as a handler's throw is.
describe('a streamed answer before its first chunk', () => {
  const failure = new Error('the file is not there')
  const encode = (text: string): Uint8Array => new TextEncoder().encode(text)
  const failingNode = (err: Error = failure): Readable =>
    new Readable({
      read() {
        this.destroy(err)
      },
    })
  const failingWeb = (): ReadableStream<Uint8Array> =>
    new ReadableStream({
      pull() {
        throw failure
      },
    })

  /** Closes within 200 ms: a stream that sends nothing would hold the close until its budget. */
  const brief = (a: FetchApp): FetchApp => a.shutdown(s => s.drainDelay(0).shutdownTimeout(200 * Millisecond))

  /** An error handler that keeps what it was asked with, and answers with `answer`. */
  function answering(answer: (ctx: IContext) => ActionResult) {
    const handled: unknown[] = []
    @Catch(Error)
    class Answering implements ErrorHandler<Error> {
      handle(ctx: IContext, err: Error): ActionResult {
        handled.push(err)
        return answer(ctx)
      }
    }
    return { handled, Answering }
  }

  const fromHandler = (ctx: IContext): ActionResult => {
    ctx.status(500)
    return 'from the handler'
  }

  /** A stream that sends nothing, and counts how often it was let go. */
  const silent: readonly [string, () => { stream: ActionResult; released: () => number }][] = [
    [
      'a Node stream',
      () => {
        let released = 0
        const stream = new Readable({
          read: () => undefined,
          destroy: (err, done) => {
            released++
            done(err)
          },
        })
        return { stream, released: () => released }
      },
    ],
    [
      'a web stream',
      () => {
        let released = 0
        return { stream: new ReadableStream({ cancel: () => void released++ }), released: () => released }
      },
    ],
  ]

  it.each<[string, (ctx: IContext) => unknown]>([
    ['a Node stream', () => failingNode()],
    ['a web stream', () => failingWeb()],
    ['the web stream of a Response', () => new Response(failingWeb())],
    ['a Node stream given to ctx.body()', ctx => void ctx.body(failingNode())],
    [
      'a generator given to ctx.body()',
      ctx =>
        void ctx.body(
          // oxlint-disable-next-line require-yield
          (async function* () {
            throw failure
          })(),
        ),
    ],
  ])('answers 500 through the error handlers for %s that fails', async (_case, answer) => {
    const trace: string[] = []
    const seen: Error[] = []
    const { handled, Answering } = answering(fromHandler)
    const served = await serve(
      new Router('/s').get('/').handler(ctx => answer(ctx as unknown as IContext) as ActionResult),
      a =>
        a
          .onError((_ctx, err) => void seen.push(err))
          .onResponse(() => void trace.push('onResponse'))
          .onRequestAborted(() => void trace.push('onRequestAborted'))
          .errorHandling(e => e.globalHandlers(Answering)),
    )

    const res = await fetchOn(served, '/s')

    expect(res.status).toBe(500)
    expect(await res.text()).toBe('from the handler')
    expect([seen.length, handled.length]).toEqual([1, 1])
    expect(seen[0]).toBe(failure)
    expect(handled[0]).toBe(failure)
    expect(trace).toEqual(['onResponse'])
  })

  it('answers 500 for a Node stream that closes without an error', async () => {
    const seen: (Error & { code?: string })[] = []
    const served = await serve(
      new Router('/s').get('/').handler(() => {
        const source = new PassThrough()
        setImmediate(() => source.destroy())
        return source
      }),
      a => a.onError((_ctx, err) => void seen.push(err)),
    )

    expect((await fetchOn(served, '/s')).status).toBe(500)
    expect(seen.map(err => err.code)).toEqual(['ERR_STREAM_PREMATURE_CLOSE'])
  })

  it('answers 500, and cancels it, for a web stream whose first chunk is neither text nor bytes', async () => {
    const seen: (Error & { code?: string })[] = []
    const cancelled = latch()
    const cancel = vi.fn(() => cancelled.release())
    const served = await serve(
      new Router('/s')
        .get('/')
        .handler(() => new ReadableStream({ pull: controller => controller.enqueue(42 as never), cancel })),
      a => a.onError((_ctx, err) => void seen.push(err)),
    )

    expect((await fetchOn(served, '/s')).status).toBe(500)
    expect(seen.map(err => err.code)).toEqual(['ERR_INVALID_PAYLOAD_TYPE'])
    await cancelled.promise
    expect(cancel).toHaveBeenCalledTimes(1)
  })

  // `controller.error()` with no argument: the failure is `undefined`.
  it('answers 500, and aborts nothing, for a web stream that fails with no reason', async () => {
    let signal: AbortSignal | undefined
    const served = await serve(
      new Router('/s').get('/').handler(ctx => {
        signal = ctx.signal
        return new ReadableStream({ pull: controller => controller.error() })
      }),
    )

    expect((await fetchOn(served, '/s')).status).toBe(500)
    expect(signal!.aborted).toBe(false)
  })

  it('leaves nothing on the 500 of what described the stream', async () => {
    const served = await serve(
      new Router('/s').get('/').handler(ctx => {
        ctx.headers({ 'content-length': '5', 'content-disposition': 'attachment', etag: '"v1"' })
        return failingNode()
      }),
    )

    const res = await fetchOn(served, '/s')

    expect(res.status).toBe(500)
    expect([res.headers.get('content-disposition'), res.headers.get('etag')]).toEqual([null, null])
    expect(res.headers.get('content-length')).toBe(String((await res.arrayBuffer()).byteLength))
  })

  it('answers a plain 500 when the stream of the global error handler fails', async () => {
    const logger = capturing()
    const { Answering } = answering(() => failingNode())
    const served = await serve(
      new Router('/s').get('/').handler(() => {
        throw new ErrBoom('boom')
      }),
      a => a.errorHandling(e => e.globalHandlers(Answering)).logger(b => b.use(logger)),
    )

    const res = await fetchOn(served, '/s')

    expect(res.status).toBe(500)
    expect(((await res.json()) as { code: string }).code).toBe('ERR_INTERNAL')
    expect(logger.error.mock.calls.filter(([fields]) => (fields as { err?: unknown }).err === failure).length).toBe(1)
  })

  it.each<[string, (first: Promise<void>, rest: Promise<void>) => ActionResult]>([
    [
      'a Node stream',
      (first, rest) =>
        Readable.from(
          (async function* () {
            await first
            yield 'a'
            await rest
            yield* ['b', 'c']
          })(),
        ),
    ],
    [
      'a web stream',
      (first, rest) => {
        const chunks = ['a', 'b', 'c']
        return new ReadableStream({
          async pull(controller) {
            await (chunks.length === 3 ? first : rest)
            const next = chunks.shift()
            if (next === undefined) {
              controller.close()
            } else {
              controller.enqueue(encode(next))
            }
          },
        })
      },
    ],
  ])('answers with the first chunk of %s, and sends every one in order', async (_case, answer) => {
    for (const entry of ['request', 'fetch'] as const) {
      const first = latch()
      const rest = latch()
      const started = latch()
      const served = await serve(
        new Router('/s').get('/').handler(() => {
          started.release()
          return answer(first.promise, rest.promise)
        }),
      )
      let answered = false

      const pending = Promise.resolve(entry === 'fetch' ? fetchOn(served, '/s') : served.request('/s')).finally(
        () => (answered = true),
      )
      await started.promise
      await tick()
      expect(answered).toBe(false)
      first.release()
      const res = await pending
      rest.release()

      expect(res.status).toBe(200)
      expect(await res.text()).toBe('abc')
      await served.close()
    }
  })

  it.each<[string, () => ActionResult]>([
    ['a Node stream', () => Readable.from([])],
    ['a web stream', () => new ReadableStream({ start: controller => controller.close() })],
  ])('answers an empty 200 for %s that ends without a chunk', async (_case, answer) => {
    const served = await serve(new Router('/s').get('/').handler(answer))

    const res = await fetchOn(served, '/s')

    expect(res.status).toBe(200)
    expect(await res.text()).toBe('')
  })

  // A hook writes what it makes of the answer it is handed: of one that never goes out, that would stay on the error.
  it.each<[string, () => ActionResult]>([
    ['a Node stream', () => failingNode()],
    ['a web stream', () => failingWeb()],
  ])('runs the onSend hooks once, over the 500, for %s that fails', async (_case, answer) => {
    const statuses: number[] = []
    const served = await serve(new Router('/s').get('/').handler(answer), a =>
      a.onSend(ctx => {
        statuses.push(ctx.statusCode)
        ctx.header(`x-saw-${ctx.statusCode}`, '1')
      }),
    )

    const res = await fetchOn(served, '/s')

    expect(res.status).toBe(500)
    expect(statuses).toEqual([500])
    expect([res.headers.get('x-saw-200'), res.headers.get('x-saw-500')]).toEqual([null, '1'])
  })

  it.each<[string, (first: Promise<void>) => ActionResult]>([
    [
      'a Node stream',
      first =>
        Readable.from(
          (async function* () {
            await first
            yield* ['a', 'b']
          })(),
        ),
    ],
    [
      'a web stream',
      first => {
        const chunks = ['a', 'b']
        return new ReadableStream({
          async pull(controller) {
            await first
            const next = chunks.shift()
            if (next === undefined) {
              controller.close()
            } else {
              controller.enqueue(encode(next))
            }
          },
        })
      },
    ],
  ])('hands %s to the onSend hooks once its first chunk is there, that chunk included', async (_case, answer) => {
    const first = latch()
    const started = latch()
    let ran = false
    const served = await serve(
      new Router('/s').get('/').handler(() => {
        started.release()
        return answer(first.promise)
      }),
      a =>
        brief(a).onSend(async (_ctx, payload) => {
          ran = true
          return `<${await new Response(payload).text()}>`
        }),
    )

    const pending = fetchOn(served, '/s')
    await started.promise
    await tick()
    expect(ran).toBe(false)
    first.release()

    expect(await (await pending).text()).toBe('<ab>')
  })

  // A `data` listener makes the stream flow: resumed before the platform took it, its first chunk would go there alone.
  it.each(
    (['before the handler returns it', 'after ctx.body()'] as const).flatMap(when =>
      ([false, true] as const).map(waits => [when, waits] as const),
    ),
  )('sends every chunk of a Node stream the handler listens to %s (async onSend hook: %s)', async (when, waits) => {
    const heard: string[] = []
    const served = await serve(
      new Router('/s').get('/').handler(ctx => {
        const source = new PassThrough()
        const listen = (): void => void source.on('data', chunk => void heard.push(String(chunk)))
        setImmediate(() => {
          source.write('a')
          setImmediate(() => source.end('b'))
        })
        if (when === 'after ctx.body()') {
          ctx.body(source)
          listen()
          return
        }
        listen()
        return source
      }),
      a =>
        waits
          ? a.onSend(async () => {
              await tick()
              await tick()
              await tick()
            })
          : a,
    )

    expect(await (await fetchOn(served, '/s')).text()).toBe('ab')
    expect(heard.join('')).toBe('ab')
  })

  // More than the stream buffers: held back while it waits, it has to flow again once the answer takes it.
  it('sends the whole Node stream an error handler answers with and listens to', async () => {
    const chunk = Buffer.alloc(16 * 1024, 'a')
    let heard = 0
    const { Answering } = answering(() => {
      const source = Readable.from(Array.from({ length: 40 }, () => chunk))
      source.on('data', (piece: Buffer) => (heard += piece.length))
      return source
    })
    const served = await serve(
      new Router('/s').get('/').handler(async () => {
        await tick()
        throw new ErrBoom('boom')
      }),
      a => brief(a).errorHandling(e => e.globalHandlers(Answering)),
    )

    const res = await fetchOn(served, '/s', { signal: AbortSignal.timeout(1000) })

    expect((await res.arrayBuffer()).byteLength).toBe(40 * chunk.length)
    expect(heard).toBe(40 * chunk.length)
  })

  it.each(silent)('fails the request, and lets go of %s, when a forced close comes first', async (_case, make) => {
    const started = latch()
    const { stream, released } = make()
    const engine = await serveEngine(
      new Router('/s').get('/').handler(() => {
        started.release()
        return stream
      }),
    )

    const pending = Promise.resolve(engine.serve(fetchPlatform, new Request('http://localhost/s'), []))
    const failed = pending.then(
      () => undefined,
      (err: unknown) => err,
    )
    await started.promise
    await tick()
    const closing = engine.close()
    engine.forceClose()

    expect(await failed).toBeInstanceOf(ErrHTTPServiceUnavailable)
    await closing
    await tick()
    expect(released()).toBe(1)
  })

  it.each(silent)('lets go of %s when the client leaves first', async (_case, make) => {
    const started = latch()
    const ended = latch()
    const trace: string[] = []
    const { stream, released } = make()
    const served = await serve(
      new Router('/s').get('/').handler(() => {
        started.release()
        return stream
      }),
      a =>
        a
          .onError(() => void trace.push('onError'))
          .onRequestAborted(() => void trace.push('onRequestAborted'))
          .onRequestEnd(() => ended.release()),
    )
    const client = new AbortController()

    const pending = Promise.resolve(fetchOn(served, '/s', { signal: client.signal })).catch(() => undefined)
    await started.promise
    await tick()
    client.abort(new Error('the client left'))
    await ended.promise
    await pending
    await tick()

    expect(released()).toBe(1)
    expect(trace).toEqual(['onRequestAborted'])
  })

  // Nothing of the answer is out: what its source registers until then still belongs to it. Refused, it fails the stream.
  it('takes the cookie and the work its source registers', async () => {
    const work = latch()
    const served = await serve(
      new Router('/s').get('/').handler(ctx =>
        Readable.from(
          (async function* () {
            ctx.cookie('a', '1')
            ctx.server.waitUntil!(work.promise)
            yield 'a'
          })(),
        ),
      ),
    )

    const res = await served.request('/s')

    expect(res.status).toBe(200)
    expect(await res.text()).toBe('a')
    expect(res.headers.getSetCookie()).toEqual(['a=1; Path=/; SameSite=Lax'])

    let closed = false
    const closing = served.close().then(() => (closed = true))
    await tick()
    expect(closed).toBe(false)
    work.release()
    await closing
  })

  describe('on a timed route', () => {
    const LIMIT = 50 * Millisecond

    it.each(
      silent.flatMap(([kind, make]) => (['route', 'server'] as const).map(owner => [kind, owner, make] as const)),
    )('answers 503 once, and lets go of %s, when the timeout of the %s passes', async (_case, owner, make) => {
      const seen: Error[] = []
      let signal: AbortSignal | undefined
      const { stream, released } = make()
      const route = new Router('/s').get('/')
      const served = await serve(
        (owner === 'route' ? route.timeout(LIMIT) : route).handler(ctx => {
          signal = ctx.signal
          return stream
        }),
        a =>
          brief(owner === 'server' ? a.server(() => ({ handlerTimeout: LIMIT })) : a).onError(
            (_ctx, err) => void seen.push(err),
          ),
      )
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })

      const pending = fetchOn(served, '/s')
      await vi.advanceTimersByTimeAsync(LIMIT)
      const res = await pending

      expect(res.status).toBe(503)
      expect(seen.length).toBe(1)
      expect(seen[0]).toBeInstanceOf(ErrHTTPServiceUnavailable)
      expect(signal!.reason).toBe(seen[0])
      expect(released()).toBe(1)
      expect(vi.getTimerCount()).toBe(0)
    })

    it('counts the time of the handler and the wait together', async () => {
      const served = await serve(
        new Router('/s')
          .get('/')
          .timeout(LIMIT)
          .handler(async () => {
            await new Promise(resolve => setTimeout(resolve, 30))
            return new ReadableStream<Uint8Array>()
          }),
        brief,
      )
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'performance'] })
      let status: number | undefined

      const pending = Promise.resolve(fetchOn(served, '/s')).then(res => (status = res.status))
      await vi.advanceTimersByTimeAsync(49)
      expect(status).toBe(undefined)
      await vi.advanceTimersByTimeAsync(1)
      await pending

      expect(status).toBe(503)
    })

    // No timer runs while a synchronous handler does: its time is taken off all the same.
    it('counts the time of a synchronous handler', async () => {
      const served = await serve(
        new Router('/s')
          .get('/')
          .timeout(LIMIT)
          .handler(() => {
            vi.advanceTimersByTime(30)
            return new ReadableStream<Uint8Array>()
          }),
        brief,
      )
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'performance'] })
      let status: number | undefined

      const pending = Promise.resolve(fetchOn(served, '/s')).then(res => (status = res.status))
      await vi.advanceTimersByTimeAsync(19)
      expect(status).toBe(undefined)
      await vi.advanceTimersByTimeAsync(1)
      expect(status).toBe(503)
      await pending
    })

    it('counts the work a handler does before it first waits', async () => {
      const served = await serve(
        new Router('/s')
          .get('/')
          .timeout(LIMIT)
          .handler(async () => {
            vi.advanceTimersByTime(30)
            await new Promise(() => undefined)
          }),
        brief,
      )
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'performance'] })
      let status: number | undefined

      const pending = Promise.resolve(fetchOn(served, '/s')).then(res => (status = res.status))
      await vi.advanceTimersByTimeAsync(19)
      expect(status).toBe(undefined)
      await vi.advanceTimersByTimeAsync(1)
      expect(status).toBe(503)
      await pending
    })

    it.each(['an onSend hook', 'an error handler and its stream'])('does not count the time of %s', async slow => {
      const wait = (ms: number) => new Promise<void>(resolve => setTimeout(resolve, ms))
      const late = (ms: number) =>
        new ReadableStream<Uint8Array>({
          async pull(controller) {
            await wait(ms)
            controller.enqueue(encode('late'))
            controller.close()
          },
        })
      @Catch(Error)
      class Slow implements ErrorHandler<Error> {
        async handle(): Promise<ActionResult> {
          await wait(100)
          return late(100)
        }
      }
      let signal: AbortSignal | undefined
      const served = await serve(
        new Router('/s')
          .get('/')
          .timeout(LIMIT)
          .handler(async ctx => {
            signal = ctx.signal
            await wait(20)
            if (slow !== 'an onSend hook') {
              throw new ErrBoom('boom')
            }
            return late(20)
          }),
        a =>
          slow === 'an onSend hook'
            ? brief(a).onSend(() => wait(100))
            : brief(a).errorHandling(e => e.globalHandlers(Slow)),
      )
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'performance'] })

      const pending = fetchOn(served, '/s')
      await vi.advanceTimersByTimeAsync(220)

      expect(await (await pending).text()).toBe('late')
      expect(signal!.aborted).toBe(false)
    })

    it.each<[string, () => ActionResult | Promise<ActionResult>]>([
      ['stream', () => new ReadableStream()],
      ['handler', () => new Promise<never>(() => undefined)],
    ])('does not time the stream that answers the timeout of a %s', async (_case, silence) => {
      const first = latch()
      const { handled, Answering } = answering(ctx => {
        ctx.status(503)
        return new ReadableStream<Uint8Array>({
          async pull(controller) {
            await first.promise
            controller.enqueue(encode('late'))
            controller.close()
          },
        })
      })
      const served = await serve(new Router('/s').get('/').timeout(LIMIT).handler(silence), a =>
        brief(a).errorHandling(e => e.globalHandlers(Answering)),
      )
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })

      const pending = fetchOn(served, '/s')
      await vi.advanceTimersByTimeAsync(3 * LIMIT)
      first.release()
      const res = await pending

      expect(res.status).toBe(503)
      expect(await res.text()).toBe('late')
      expect(handled.length).toBe(1)
    })

    it('refuses what the handler still writes once its stream timed out', async () => {
      const timedOut = latch()
      const written = latch()
      const served = await serve(
        new Router('/s')
          .get('/')
          .timeout(LIMIT)
          .handler(async ctx => {
            ctx.body(new ReadableStream())
            await timedOut.promise
            ctx.header('x-late', '1')
            ctx.body('late')
            written.release()
          }),
        a =>
          brief(a).onError(() => {
            timedOut.release()
            return written.promise
          }),
      )
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })

      const pending = fetchOn(served, '/s')
      await vi.advanceTimersByTimeAsync(LIMIT)
      const res = await pending

      expect(res.status).toBe(503)
      expect(res.headers.get('x-late')).toBe(null)
      expect(((await res.json()) as { code: string }).code).toBe('ERR_HTTP_SERVICE_UNAVAILABLE')
    })

    it('cuts nothing once the first chunk is there', async () => {
      const second = latch()
      let sent = 0
      const served = await serve(
        new Router('/s')
          .get('/')
          .timeout(LIMIT)
          .handler(
            () =>
              new ReadableStream<Uint8Array>({
                async pull(controller) {
                  if (sent++ === 0) {
                    controller.enqueue(encode('a'))
                    return
                  }
                  await second.promise
                  controller.enqueue(encode('b'))
                  controller.close()
                },
              }),
          ),
      )
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })

      const res = await fetchOn(served, '/s')
      expect(vi.getTimerCount()).toBe(0)
      await vi.advanceTimersByTimeAsync(2 * LIMIT)
      second.release()

      expect(res.status).toBe(200)
      expect(await res.text()).toBe('ab')
    })

    it('sends the stream an abort listener answers the timeout with', async () => {
      const served = await serve(
        new Router('/s')
          .get('/')
          .timeout(LIMIT)
          .handler(ctx => {
            ctx.signal.addEventListener('abort', () => void ctx.status(504).body(Readable.from(['gave up'])), {
              once: true,
            })
            return new Promise<never>(() => undefined)
          }),
        brief,
      )
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })

      const pending = fetchOn(served, '/s')
      await vi.advanceTimersByTimeAsync(LIMIT)
      const res = await pending

      expect(res.status).toBe(504)
      expect(await res.text()).toBe('gave up')
    })
  })

  // `pipe` and `data` events, with no `read()` and no async iterator.
  describe('from a Node stream of the old kind', () => {
    /** One that calls `run` a turn after it is made, and counts what let it go. */
    function old(run: (source: Stream) => void) {
      const calls = { destroy: 0, close: 0, abort: 0 }
      const source = Object.assign(new Stream(), { destroy: () => void calls.destroy++ })
      setImmediate(() => run(source))
      return { source, calls }
    }

    /** One that sends nothing until `resume()`, which its own `pipe()` calls, as `form-data` does. */
    function resumed(): Stream {
      const source = new Stream()
      const pipe = source.pipe.bind(source)
      return Object.assign(source, {
        pipe: ((destination, options) => {
          pipe(destination, options)
          setImmediate(() => {
            source.emit('data', 'a')
            source.emit('data', 'b')
            source.emit('end')
          })
          return destination
        }) as Stream['pipe'],
      })
    }

    const ways: readonly [string, (ctx: IContext, source: Stream) => ActionResult][] = [
      ['returned', (_ctx, source) => source],
      ['given to ctx.body()', (ctx, source) => void ctx.body(source)],
    ]

    it.each(ways)('sends every chunk of one %s that ends while an async onSend hook waits', async (_way, answer) => {
      const ended = latch()
      const { source, calls } = old(s => {
        s.emit('data', 'a')
        s.emit('data', 'b')
        s.emit('end')
        s.emit('close')
        ended.release()
      })
      const served = await serve(
        new Router('/s').get('/').handler(ctx => answer(ctx as unknown as IContext, source)),
        a => a.onSend(() => ended.promise),
      )

      const res = await fetchOn(served, '/s')

      expect(res.status).toBe(200)
      expect(await res.text()).toBe('ab')
      expect(calls.destroy).toBe(0)
    })

    it.each(ways)('sends one %s that starts only once it is piped', async (_way, answer) => {
      const served = await serve(
        new Router('/s').get('/').handler(ctx => answer(ctx as unknown as IContext, resumed())),
      )

      const res = await fetchOn(served, '/s')

      expect(res.status).toBe(200)
      expect(await res.text()).toBe('ab')
    })

    // As `minipass` makes them: `read()` and an async iterator, yet it flows to `data` listeners whatever else listens.
    it.each(ways)(
      "sends every chunk of another library's stream the handler listens to as well, %s",
      async (_way, answer) => {
        const heard: string[] = []
        const served = await serve(
          new Router('/s').get('/').handler(ctx => {
            const { source } = old(s => {
              s.emit('data', 'a')
              setImmediate(() => {
                s.emit('data', 'b')
                s.emit('end')
                s.emit('close')
              })
            })
            Object.assign(source, {
              read: () => null,
              [Symbol.asyncIterator]: () => {
                throw new Error('it flows: nothing is left to iterate')
              },
            })
            source.on('data', chunk => void heard.push(String(chunk)))
            return answer(ctx as unknown as IContext, source)
          }),
          brief,
        )

        expect(await (await fetchOn(served, '/s')).text()).toBe('ab')
        expect(heard.join('')).toBe('ab')
      },
    )

    // Its `close` went by before the handler returned it: nothing more would tell that it is over.
    it('answers 500 for one that was destroyed before the handler returned it', async () => {
      const served = await serve(
        new Router('/s').get('/').handler(() => Object.assign(new Stream(), { destroyed: true })),
        brief,
      )
      const client = AbortSignal.timeout(1000)

      expect((await fetchOn(served, '/s', { signal: client })).status).toBe(500)
    })

    it('answers 500 with the failure of one that failed before the handler returned it', async () => {
      const seen: Error[] = []
      const served = await serve(
        new Router('/s').get('/').handler(() => Object.assign(new Stream(), { destroyed: true, errored: failure })),
        a => brief(a).onError((_ctx, err) => void seen.push(err)),
      )

      expect((await fetchOn(served, '/s', { signal: AbortSignal.timeout(1000) })).status).toBe(500)
      expect(seen.length).toBe(1)
      expect(seen[0]).toBe(failure)
    })

    // The answer says 200 where the GET fails: only the log tells.
    it('logs the failure of one a HEAD answer drops', async () => {
      const logger = capturing()
      const served = await serve(
        new Router('/s').get('/').handler(() => old(s => s.emit('error', failure)).source),
        a => a.logger(b => b.use(logger)),
      )

      const res = await fetchOn(served, '/s', { method: 'HEAD' })
      await tick()

      expect(res.status).toBe(200)
      expect(logger.error).toHaveBeenCalledTimes(1)
      expect((logger.error.mock.calls[0][0] as { err: unknown }).err).toBe(failure)
    })

    it('sends one a generator yields that starts only once it is piped', async () => {
      const served = await serve(
        new Router('/s').get('/').handler(async function* () {
          yield resumed()
        }),
        brief,
      )

      expect(await (await fetchOn(served, '/s')).text()).toBe('ab')
    })

    it('answers 500 through onError for one that fails', async () => {
      const seen: Error[] = []
      const served = await serve(
        new Router('/s').get('/').handler(() => old(s => s.emit('error', failure)).source),
        a => a.onError((_ctx, err) => void seen.push(err)),
      )

      expect((await fetchOn(served, '/s')).status).toBe(500)
      expect(seen.length).toBe(1)
      expect(seen[0]).toBe(failure)
    })

    it('answers 500 for one that closes without an error', async () => {
      const seen: (Error & { code?: string })[] = []
      const served = await serve(
        new Router('/s').get('/').handler(() => {
          const { source } = old(s => s.emit('close'))
          // As another library's may: its own `pipe()` passes on no close.
          source.pipe = (destination => destination) as Stream['pipe']
          return source
        }),
        a => a.onError((_ctx, err) => void seen.push(err)),
      )

      expect((await fetchOn(served, '/s')).status).toBe(500)
      expect(seen.map(err => err.code)).toEqual(['ERR_STREAM_PREMATURE_CLOSE'])
    })

    it.each(['destroy', 'close', 'abort'] as const)(
      'lets go of one that has %s() when the client leaves',
      async method => {
        const started = latch()
        const ended = latch()
        const { source, calls } = old(() => undefined)
        if (method !== 'destroy') {
          Object.assign(source, { destroy: undefined, [method]: () => void calls[method]++ })
        }
        const served = await serve(
          new Router('/s').get('/').handler(() => {
            started.release()
            return source
          }),
          a => a.onRequestEnd(() => ended.release()),
        )
        const client = new AbortController()

        const pending = Promise.resolve(fetchOn(served, '/s', { signal: client.signal })).catch(() => undefined)
        await started.promise
        await tick()
        client.abort(new Error('the client left'))
        await ended.promise
        await pending
        await tick()

        expect(calls[method]).toBe(1)
      },
    )
  })
})

// RFC 9110 §8.6 forbids the length on a 204, and an HTTP/2 client refuses one that names bytes.
describe('a 204', () => {
  const headers = { 'content-length': '5', 'content-type': 'text/plain' }

  it.each<[string, (ctx: IContext) => unknown]>([
    ['the handler set', ctx => void ctx.status(204).headers(headers)],
    ['a returned Response has', () => new Response(null, { status: 204, headers })],
  ])('goes out without the Content-Length and Content-Type %s', async (_case, handler) => {
    const served = await serve(
      new Router('/s').get('/').handler(ctx => handler(ctx as unknown as IContext) as ActionResult),
    )

    const res = await fetchOn(served, '/s')

    expect(res.status).toBe(204)
    expect(res.headers.get('content-length')).toBe(null)
    expect(res.headers.get('content-type')).toBe(null)
  })
})
