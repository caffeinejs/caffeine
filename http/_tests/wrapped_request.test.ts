import { AsyncLocalStorage } from 'node:async_hooks'
import { connect } from 'node:net'

import type { Logger } from '@caffeinejs/application/logger'
import {
  bindContextStorageFactory,
  CaffeineIoC,
  Scopes,
  token,
  type ContextStorageFactory,
  type ExecutionContext,
} from '@caffeinejs/di'
import { Millisecond } from '@caffeinejs/std/duration'
import { afterEach, describe, expect, it } from 'vitest'

import { kErrorHandler } from '../core/error/index.js'
import {
  Args,
  Authentication,
  authentication,
  Authorization,
  Catch,
  Claim,
  Controller,
  createWebApplication,
  ErrCookieTooLate,
  Get,
  Identity,
  Keys,
  OnBeforeHandler,
  Principal,
  Responder,
  Router,
  SSE,
  $p,
  type ActionResult,
  type ErrorHandler,
  type HookFn,
  type IContext,
  type RequestWrapper,
  type WebApplication,
} from '../index.js'
import { adapter, type NodeAdapter } from '../platform/adapter.testkit.js'
import { on } from '../platform/runtime.testkit.js'

type App = WebApplication<never, never, unknown, NodeAdapter>
let app: App | undefined

afterEach(async () => {
  await app?.close()
  app = undefined
})

// The request whose wrapper is running. No async context: it is set only while the wrapper's call lasts, so whatever does
// not find it was not called by the server inside the wrapper.
let current: string | undefined

const inside =
  (path: string): RequestWrapper =>
  next => {
    const before = current
    current = path
    try {
      return next()
    } finally {
      current = before
    }
  }

const tick = (): Promise<void> => new Promise(resolve => setImmediate(resolve))

function newContainer(storage: boolean): CaffeineIoC {
  const own = (() => new AsyncLocalStorage<ExecutionContext>()) satisfies ContextStorageFactory
  bindContextStorageFactory(storage ? own : ((() => undefined) as unknown as ContextStorageFactory))
  try {
    return new CaffeineIoC({ decorators: false })
  } finally {
    bindContextStorageFactory(own)
  }
}

const wrappers = ['wrap()', 'an onRequest hook', 'an async onRequest hook'] as const
const cases = wrappers.flatMap(from =>
  [false, true].flatMap(later => [true, false].map(storage => ({ from, later, storage }))),
)

describe.each(cases)('a request inside what $from returns, async hooks: $later, context storage: $storage', setup => {
  const { from, later, storage } = setup
  let seen: Array<[what: string, path: string | undefined]> = []

  const note = (what: string): void => {
    seen.push([what, current])
  }

  // A piece of application code: it notes where it was called, and settles with `value`, later when `later`.
  function step<T>(what: string, value: T): T | Promise<T> {
    note(what)
    return later ? tick().then(() => value) : value
  }
  const hook = (what: string) => (): void | Promise<void> => step(what, undefined)

  // A promise that starts its work once something waits for it, as a query builder does.
  const lazy = (what: string, value: unknown): Promise<any> =>
    ({
      then(resolve: (value: unknown) => void) {
        note(what)
        resolve(value)
      },
    }) as unknown as Promise<unknown>

  function build(container = newContainer(storage), logger: Logger | false = false): App {
    seen = []
    const built = createWebApplication({ adapter: adapter(), container, logger } as never) as unknown as App
    const hooks: Record<(typeof wrappers)[number], () => App> = {
      'wrap()': () => built.wrap(ctx => inside(ctx.req.path)),
      'an onRequest hook': () => built.onRequest(ctx => inside(ctx.req.path)),
      'an async onRequest hook': () =>
        built.onRequest(async ctx => {
          await tick()
          return inside(ctx.req.path)
        }),
    }
    app = hooks[from]()
    return app
  }

  const endHooks = ['onResponse 1', 'onResponse 2', 'onRequestEnd 1', 'onRequestEnd 2']
  let ended = Promise.withResolvers<void>()

  // Two of each hook that runs around an answer: the second follows what the first settled with.
  function answered(built: App): App {
    ended = Promise.withResolvers<void>()
    const last = ended
    return built
      .onSend(hook('onSend 1'))
      .onSend(hook('onSend 2'))
      .onResponse(hook('onResponse 1'))
      .onResponse(hook('onResponse 2'))
      .onRequestEnd(hook('onRequestEnd 1'))
      .onRequestEnd(async () => {
        await hook('onRequestEnd 2')()
        last.resolve()
      })
  }

  // Everything seen ran inside `path`, and nothing is left behind.
  function expectInside(path: string, whats: readonly string[]): void {
    expect(seen.toSorted()).toEqual(whats.map(what => [what, path]).toSorted())
    expect(current).toBe(undefined)
  }

  it('covers what reads, checks and answers a POST', async () => {
    const schema = {
      '~standard': {
        version: 1,
        vendor: 'test',
        validate: (value: unknown) => step('schema', { value }),
      },
    }
    const routes = new Router('/post')
      .guards([() => step('guard 1', true), () => step('guard 2', true)])
      .vars(() => step('vars 1', { a: 1 }))
      .vars(() => step('vars 2', { b: 2 }))
    routes
      .post('/')
      .schema({ body: schema } as never)
      .onBeforeValidation(hook('route onBeforeValidation'))
      .handler(ctx => {
        note('handler')
        ctx.server.waitUntil!(lazy('waitUntil', undefined))
        ctx.cookie('signed', 'v', {
          signed: true,
          encode: value => {
            note('cookie encode')
            return value
          },
        })
        return lazy('lazy answer', {
          toJSON() {
            note('toJSON')
            return { ok: true }
          },
        })
      })
    const built = answered(build())
      .cookie(k => k.secret('s'.repeat(32)))
      .bodyParser('application/x-test', () => step('body parser', { q: 1 }))
      .onRequest(hook('onRequest 1'))
      .onRequest(hook('onRequest 2'))
      .onBeforeValidation(hook('onBeforeValidation 1'))
      .onBeforeValidation(hook('onBeforeValidation 2'))
      .onBeforeHandler(hook('onBeforeHandler 1'))
      .onBeforeHandler(hook('onBeforeHandler 2'))
      .onBeforeSerialization(hook('onBeforeSerialization 1'))
      .onBeforeSerialization(hook('onBeforeSerialization 2'))
      .mount(routes)
    await built.bootstrap()

    const res = await built.request('/post', {
      method: 'POST',
      headers: { 'content-type': 'application/x-test' },
      body: 'x',
    })
    const text = await res.text()
    await ended.promise

    expect([res.status, text]).toEqual([200, '{"ok":true}'])
    expectInside('/post', [
      'onRequest 1',
      'onRequest 2',
      'body parser',
      'onBeforeValidation 1',
      'onBeforeValidation 2',
      'vars 1',
      'vars 2',
      'guard 1',
      'guard 2',
      'route onBeforeValidation',
      'schema',
      'onBeforeHandler 1',
      'onBeforeHandler 2',
      'handler',
      'waitUntil',
      'lazy answer',
      'onBeforeSerialization 1',
      'onBeforeSerialization 2',
      'toJSON',
      // As it is set, to refuse one that cannot be written, and as it goes out.
      'cookie encode',
      'cookie encode',
      'onSend 1',
      'onSend 2',
      ...endHooks,
    ])
  })

  it("covers a controller's hook, its parameters, its method and its error handler", async () => {
    class Boom extends Error {}

    class BoomHandler implements ErrorHandler<Boom> {
      async handle(ctx: IContext): Promise<unknown> {
        await step('global error handler', undefined)
        return ctx.status(418).body('handled')
      }
    }

    @Controller('/controller')
    class Things {
      constructor() {
        note('constructor')
      }

      @OnBeforeHandler()
      check() {
        return step('hook method', undefined)
      }

      @Args([
        $p.mapAsync(
          $p.pick(() => tick().then(() => 'picked')),
          async (value: unknown) => step('parameter map', value),
        ),
        $p.pick(() => lazy('lazy parameter', 'p'), { async: true }),
      ] as never)
      @Get('/')
      get(value: string): never {
        note(`method ${value}`)
        throw new Boom('boom')
      }

      @Catch(Boom)
      async onBoom(_ctx: IContext, err: Boom): Promise<never> {
        await step('controller error handler', undefined)
        throw err
      }
    }

    const container = newContainer(storage)
    container.bind(BoomHandler, t => t.toSelf().tags(kErrorHandler, { errors: [Boom] }))
    container.bind(Things, t => t.toSelf().lifetime(Scopes.TRANSIENT).labels(Keys.CONTROLLER))
    const built = answered(build(container))
      .errorHandling(e => e.globalHandlers(BoomHandler))
      .onError(hook('onError 1'))
      .onError(hook('onError 2'))
    await built.bootstrap()

    const res = await built.request('/controller')
    const text = await res.text()
    await ended.promise

    expect([res.status, text]).toEqual([418, 'handled'])
    expectInside('/controller', [
      'constructor',
      'hook method',
      'parameter map',
      'lazy parameter',
      'method picked',
      'onError 1',
      'onError 2',
      'controller error handler',
      'global error handler',
      'onSend 1',
      'onSend 2',
      ...endHooks,
    ])
  })

  // One that extends `Promise`, as the queries of some database clients do.
  class Query extends Promise<unknown> {
    static override get [Symbol.species]() {
      return Promise
    }

    static of(what: string, value: unknown): Query {
      const query = new Query(resolve => resolve(value))
      query.#what = what
      return query
    }

    #what = ''

    override then(...args: Parameters<Promise<unknown>['then']>): never {
      note(this.#what)
      return super.then(...args) as never
    }
  }

  it.each([
    ['a thenable', lazy],
    ['a promise of its own class', Query.of],
  ])('covers a lazy answer that is %s, whether or not its method waited for its parameters', async (_name, query) => {
    @Controller('/')
    class Queries {
      @Get('/none')
      none() {
        return query('none', 'ok')
      }

      @Args([$p.pick(() => tick().then(() => 'a'), { async: true })] as never)
      @Get('/one')
      one(value: string) {
        return query(`one ${value}`, 'ok')
      }

      @Args([$p.pick(() => 'a'), $p.pick(() => tick().then(() => 'b'), { async: true })] as never)
      @Get('/two')
      two(a: string, b: string) {
        return query(`two ${a}${b}`, 'ok')
      }

      @OnBeforeHandler()
      check() {}
    }

    const container = newContainer(storage)
    container.bind(Queries, t => t.toSelf().lifetime(Scopes.TRANSIENT).labels(Keys.CONTROLLER))
    const built = build(container)
    await built.bootstrap()

    for (const [path, what] of [
      ['/none', 'none'],
      ['/one', 'one a'],
      ['/two', 'two ab'],
    ]) {
      seen = []
      expect(await (await built.request(path)).text()).toBe('ok')
      expectInside(path, [what])
    }
  })

  it.runIf(storage)('covers each destroy hook of the request scope', async () => {
    const container = newContainer(true)
    const kFirst = token<object>('first' as never)
    const kSecond = token<object>('second' as never)
    for (const [key, name] of [
      [kFirst, 'first'],
      [kSecond, 'second'],
    ] as const) {
      container.bind(key, t =>
        t
          .toFactory(() => ({}))
          .lifetime(Scopes.REQUEST)
          .preDestroy(() => step(`destroy ${name}`, undefined)),
      )
    }
    const destroyed = Promise.withResolvers<void>()
    const kLast = token<object>('last' as never)
    container.bind(kLast, t =>
      t
        .toFactory(() => ({}))
        .lifetime(Scopes.REQUEST)
        .preDestroy(() => {
          note('destroy last')
          destroyed.resolve()
        }),
    )
    const built = build(container).mount(
      new Router('/scoped').get('/').handler(() => {
        container.get(kLast)
        container.get(kFirst)
        container.get(kSecond)
        return 'ok'
      }),
    )
    await built.bootstrap()

    await (await built.request('/scoped')).text()
    await destroyed.promise

    expectInside('/scoped', ['destroy second', 'destroy first', 'destroy last'])
  })

  it('covers what a Responder answers, and a trailer', async () => {
    class Late extends Responder {
      respond(ctx: IContext): ActionResult {
        note('respond')
        return ctx.body({ a: 1 })
      }
    }
    const built = answered(build()).mount(
      new Router('/responder').get('/').handler(async ctx => {
        ctx.trailer('x-t', () => {
          note('trailer')
          return 'v'
        })
        await tick()
        return new Late()
      }),
    )
    const { address } = await built.run({ host: '127.0.0.1', port: 0 })

    await exchange(address.port, 'GET /responder HTTP/1.1\r\nHost: x\r\nTE: trailers\r\nConnection: close\r\n\r\n')
    await ended.promise

    // Bun sends no trailers.
    const trailer = on('node') ? ['trailer'] : []
    expectInside('/responder', ['respond', ...trailer, 'onSend 1', 'onSend 2', ...endHooks])
  })

  // Nothing has read the ID before: the line about the trailer is the first to.
  // Bun sends no trailers.
  it.runIf(on('node'))('covers the correlation ID of a trailer that is dropped', async () => {
    const own = Object.assign(
      Object.fromEntries(['trace', 'info', 'warn', 'error', 'fatal'].map(level => [level, () => undefined])),
      { debug: () => note('log'), child: () => own },
    ) as unknown as Logger
    const built = build(newContainer(storage), own)
      .correlationID(() => {
        note('correlation ID')
        return 'id'
      })
      .mount(new Router('/dropped').get('/').handler(ctx => ctx.trailer('x-t', () => 'not\na value').body('ok')))
    const { address } = await built.run({ host: '127.0.0.1', port: 0 })
    seen = []

    await exchange(address.port, 'GET /dropped HTTP/1.1\r\nHost: x\r\nTE: trailers\r\nConnection: close\r\n\r\n')

    expectInside('/dropped', ['correlation ID', 'log'])
  })

  it('covers each read of a generator, and what writes its rows', async () => {
    const built = answered(build()).mount(
      new Router('/rows').get('/').handler(async function* () {
        for (const n of [1, 2, 3]) {
          note(`read ${n}`)
          yield {
            toJSON() {
              note(`row ${n}`)
              return n
            },
          }
        }
        note('read end')
      }),
    )
    const { address } = await built.run({ host: '127.0.0.1', port: 0 })

    const text = await (await fetch(`http://127.0.0.1:${address.port}/rows`)).text()
    await ended.promise

    expect(text).toBe('1\n2\n3\n')
    expectInside('/rows', [
      'read 1',
      'row 1',
      'read 2',
      'row 2',
      'read 3',
      'row 3',
      'read end',
      'onSend 1',
      'onSend 2',
      ...endHooks,
    ])
  })

  // An async generator waits for what it yields on its own. Any other iterable hands it over as it is.
  it('covers a promise an iterable yields', async () => {
    let n = 0
    const rows: AsyncIterable<unknown> = {
      [Symbol.asyncIterator]: () => ({
        next: () => {
          note(`next ${++n}`)
          return Promise.resolve(n === 3 ? { done: true, value: undefined } : { value: lazy(`lazy row ${n}`, { n }) })
        },
      }),
    }
    const built = answered(build()).mount(new Router('/lazy').get('/').handler(() => rows))
    await built.bootstrap()

    const text = await (await built.request('/lazy')).text()
    await ended.promise

    expect(text).toBe('{"n":1}\n{"n":2}\n')
    expectInside('/lazy', [
      'next 1',
      'lazy row 1',
      'next 2',
      'lazy row 2',
      'next 3',
      'onSend 1',
      'onSend 2',
      ...endHooks,
    ])
  })

  it('covers the events of SSE(), and the end of their source', async () => {
    const built = answered(build()).mount(
      new Router('/sse').get('/').handler(() =>
        SSE(async function* (signal) {
          signal.addEventListener('abort', () => note('source signal'))
          note('event')
          yield {
            data: {
              toJSON() {
                note('event toJSON')
                return 1
              },
            },
          } as never
        }),
      ),
    )
    const { address } = await built.run({ host: '127.0.0.1', port: 0 })

    await (await fetch(`http://127.0.0.1:${address.port}/sse`)).text()
    await ended.promise

    expectInside('/sse', ['event', 'event toJSON', 'source signal', 'onSend 1', 'onSend 2', ...endHooks])
  })

  it('tells the source of SSE() that the server is closing', async () => {
    const waiting = Promise.withResolvers<void>()
    const told = Promise.withResolvers<void>()
    const built = build().mount(
      new Router('/sse').get('/').handler(() =>
        SSE(async function* (signal) {
          signal.addEventListener('abort', () => {
            note('closing')
            told.resolve()
          })
          yield 'first'
          waiting.resolve()
          await told.promise
        }),
      ),
    )
    const { address } = await built.run({ host: '127.0.0.1', port: 0 })
    const answer = exchange(address.port, 'GET /sse HTTP/1.1\r\nHost: x\r\nConnection: close\r\n\r\n')
    await waiting.promise

    const closing = built.close()
    await answer
    await closing

    expectInside('/sse', ['closing'])
  })

  it('covers the default answer to a failure, and the log line about it', async () => {
    const logger = Object.fromEntries(
      ['trace', 'debug', 'info', 'warn', 'fatal'].map(level => [level, () => undefined]),
    ) as unknown as Logger
    const own = Object.assign(logger, {
      error: () => note('log'),
      child: () => own,
    }) as unknown as Logger
    const built = answered(build(newContainer(storage), own))
      .errorHandling(e =>
        e.serializer('application/x-problem', () => {
          note('problem format')
          return 'problem'
        }),
      )
      .onError(async () => {
        await step('onError', undefined)
        throw new Error('observer')
      })
      .mount(
        new Router('/fails').get('/').handler(async () => {
          await tick()
          throw new Error('boom')
        }),
      )
    await built.bootstrap()

    const res = await built.request('/fails', { headers: { accept: 'application/x-problem' } })
    const text = await res.text()
    await ended.promise

    expect([res.status, text]).toEqual([500, 'problem'])
    // One line for the hook that failed, one for the error.
    expectInside('/fails', ['onError', 'log', 'log', 'problem format', 'onSend 1', 'onSend 2', ...endHooks])
  })

  it('covers the answer to a timeout, and what listens for it', async () => {
    const held = Promise.withResolvers<void>()
    const built = answered(build())
      .onError(hook('onError 1'))
      .onError(hook('onError 2'))
      .mount(
        new Router('/slow')
          .get('/')
          .timeout(20 * Millisecond)
          .handler(async ctx => {
            ctx.signal.addEventListener('abort', () => note('signal'))
            await held.promise
          }),
      )
    await built.bootstrap()

    const res = await built.request('/slow')
    await res.text()
    await ended.promise
    held.resolve()

    expect(res.status).toBe(503)
    expectInside('/slow', ['signal', 'onError 1', 'onError 2', 'onSend 1', 'onSend 2', ...endHooks])
  })

  it('covers what runs as the client leaves', async () => {
    const started = Promise.withResolvers<void>()
    const held = Promise.withResolvers<void>()
    const over = Promise.withResolvers<void>()
    const built = build()
      .onRequestAborted(hook('onRequestAborted 1'))
      .onRequestAborted(hook('onRequestAborted 2'))
      .onRequestEnd(() => {
        note('onRequestEnd')
        over.resolve()
      })
      .mount(
        new Router('/left').get('/').handler(async ctx => {
          ctx.signal.addEventListener('abort', () => note('signal'))
          started.resolve()
          await held.promise
        }),
      )
    const { address } = await built.run({ host: '127.0.0.1', port: 0 })

    const client = connect(address.port, '127.0.0.1')
    client.write('GET /left HTTP/1.1\r\nHost: x\r\n\r\n')
    await started.promise
    client.destroy()
    await expect.poll(() => seen.length).toBe(3)
    held.resolve()
    await over.promise

    expectInside('/left', ['signal', 'onRequestAborted 1', 'onRequestAborted 2', 'onRequestEnd'])
  })

  it('covers what runs as a forced close cuts the request', async () => {
    const started = Promise.withResolvers<void>()
    const held = Promise.withResolvers<void>()
    const over = Promise.withResolvers<void>()
    const built = build()
      .shutdown(s => s.shutdownTimeout(20 * Millisecond))
      .onRequestAborted(hook('onRequestAborted'))
      .onRequestEnd(() => {
        note('onRequestEnd')
        over.resolve()
      })
      .mount(
        new Router('/cut').get('/').handler(async ctx => {
          ctx.signal.addEventListener('abort', () => note('signal'))
          started.resolve()
          await held.promise
        }),
      )
    await built.bootstrap()

    const pending = Promise.resolve(built.request('/cut')).catch(() => 'cut')
    await started.promise
    // Past its budget, the close cuts what still runs.
    const closing = built.close().catch(() => undefined)
    await pending
    held.resolve()
    await over.promise
    await closing

    expectInside('/cut', ['signal', 'onRequestAborted', 'onRequestEnd'])
  })

  describe.each(['another request', 'no request'])('answered from the event of %s', emitter => {
    const answers: Array<[name: string, answer: (ctx: IContext) => unknown, status: number, whats: string[]]> = [
      [
        'ctx.body',
        ctx =>
          ctx
            .trailer('x-t', () => 'v')
            .body({
              toJSON() {
                note('toJSON')
                return 1
              },
            }),
        200,
        ['onBeforeSerialization 1', 'onBeforeSerialization 2', 'toJSON'],
      ],
      ['ctx.notFound', ctx => ctx.notFound(), 404, ['problem format']],
      ['ctx.redirect', ctx => ctx.redirect('/elsewhere'), 302, []],
    ]

    it.each(answers)('covers what follows %s', async (_name, answer, status, whats) => {
      const waiting = Promise.withResolvers<void>()
      let emit!: () => void
      let after: string | undefined = 'unread'
      // One for each request, where there is a request scope: what each request finds, and what is there after the answer.
      const kOwn = token<object>('own' as never)
      const container = newContainer(storage)
      container.bind(kOwn, t => t.toFactory(() => ({})).lifetime(storage ? Scopes.REQUEST : Scopes.SINGLETON))
      const found: Record<string, object> = {}
      const routes = new Router('/')
      routes.get('/waits').handler(ctx => {
        found.waits = container.get(kOwn)
        return new Promise<void>(() => {
          emit = () => {
            answer(ctx)
            after = current
          }
          waiting.resolve()
        })
      })
      routes.get('/emits').handler(() => {
        found.emits = container.get(kOwn)
        emit()
        found.emitsAfter = container.get(kOwn)
        return 'emitted'
      })
      const own =
        (fn: HookFn<'onSend'>): HookFn<'onSend'> =>
        (ctx, payload) =>
          ctx.req.path === '/waits' ? fn(ctx, payload) : undefined
      const built = build(container)
        .errorHandling(e =>
          e.serializer('application/x-problem', () => {
            note('problem format')
            return 'problem'
          }),
        )
        .onBeforeSerialization(hook('onBeforeSerialization 1'))
        .onBeforeSerialization(hook('onBeforeSerialization 2'))
        .onSend(own(hook('onSend 1')))
        .onSend(own(hook('onSend 2')))
        .onSend(
          own(() => {
            found.answered = container.get(kOwn)
          }),
        )
        .mount(routes)
      await built.bootstrap()

      const pending = built.request('/waits', { headers: { accept: 'application/x-problem' } })
      await waiting.promise
      if (emitter === 'another request') {
        await (await built.request('/emits')).text()
      } else {
        emit()
      }
      const res = await pending
      await res.text()

      expect(res.status).toBe(status)
      expect(after).toBe(emitter === 'another request' ? '/emits' : undefined)
      expect(found.answered).toBe(found.waits)
      expect(found.emitsAfter).toBe(found.emits)
      expect(found.emits === found.waits).toBe(!storage && emitter === 'another request')
      expectInside('/waits', [...whats, 'onSend 1', 'onSend 2'])
    })
  })

  it('covers what authenticates and authorizes a request', async () => {
    const built = answered(build())
      .install(
        Authentication(auth =>
          auth
            .addBasic(b =>
              b.validate(async (_ctx, user) => {
                await step('validate', undefined)
                return new Principal(true, new Identity('Basic', true, [new Claim('sub', user, '')]))
              }),
            )
            .mapUser(async (_ctx, user) => step('map user', user)),
        ),
      )
      .install(
        Authorization(z =>
          z.addPolicy('two', p =>
            p.assert(() => step('requirement 1', true)).assert(() => step('requirement 2', true)),
          ),
        ),
      )
      .use(authentication())
      .mount(
        new Router('/private')
          .get('/')
          .authorize({ policy: 'two' })
          .handler(() => {
            note('handler')
            return 'ok'
          }),
      )
    await built.bootstrap()

    const res = await built.request('/private', { headers: { authorization: `Basic ${btoa('ana:x')}` } })
    const text = await res.text()
    await ended.promise

    expect([res.status, text]).toEqual([200, 'ok'])
    expectInside('/private', [
      'validate',
      'map user',
      'requirement 1',
      'requirement 2',
      'handler',
      'onSend 1',
      'onSend 2',
      ...endHooks,
    ])
  })
})

// The handler that timed out and what answers its timeout write to one answer. The object each was handed tells them apart.
describe.each([true, false])('while a timeout is answered, context storage: %s', storage => {
  // Answers a request that times out, once `use` has written to it from another request.
  async function timedOut(use: (late: IContext, own: IContext) => Promise<void>): Promise<Response> {
    const late = Promise.withResolvers<IContext>()
    const own = Promise.withResolvers<IContext>()
    const held = Promise.withResolvers<void>()
    const used = Promise.withResolvers<void>()
    const routes = new Router('/')
    routes
      .get('/slow')
      .timeout(20 * Millisecond)
      .onError(async ctx => {
        own.resolve(ctx)
        await used.promise
      })
      .handler(async ctx => {
        late.resolve(ctx)
        await held.promise
      })
    routes.get('/other').handler(async () => {
      await use(await late.promise, await own.promise)
      return 'ok'
    })
    app = createWebApplication({ adapter: adapter(), container: newContainer(storage), logger: false } as never).mount(
      routes,
    ) as unknown as App
    await app.bootstrap()

    const pending = app.request('/slow')
    await own.promise
    const other = await app.request('/other')
    used.resolve()
    const res = await pending
    held.resolve()
    expect(other.status).toBe(200)
    return res
  }

  it('drops what the handler writes, at once and later', async () => {
    const res = await timedOut(async (late, own) => {
      late.header('x-late', '1').status(200).body('late')
      await tick()
      expect(() => late.cookie('late', '1')).toThrow(ErrCookieTooLate)
      late.redirect('/late')
      own.header('x-own', '1')
    })

    expect(res.status).toBe(503)
    expect(((await res.json()) as { code: string }).code).toBe('ERR_HTTP_SERVICE_UNAVAILABLE')
    expect([res.headers.get('x-late'), res.headers.get('set-cookie'), res.headers.get('x-own')]).toEqual([
      null,
      null,
      '1',
    ])
  })

  it('sends what is written through the context that answers it, at once and later', async () => {
    const res = await timedOut(async (late, own) => {
      own.vars.set('n' as never, 1 as never)
      expect((late.vars as unknown as { n: number }).n).toBe(1)
      expect(own.req).toBe(late.req)
      expect(own.header('x-own', '1')).toBe(own)
      await tick()
      own.status(504).body('own')
      late.body('late')
    })

    expect([res.status, await res.text(), res.headers.get('x-own')]).toEqual([504, 'own', '1'])
  })
})

/** Sends `request` over a socket of its own, and settles with the answer once the server has closed it. */
function exchange(port: number, request: string): Promise<string> {
  return new Promise((resolve, reject) => {
    const client = connect(port, '127.0.0.1')
    let answer = ''
    client.setEncoding('utf8').on('data', (chunk: string) => {
      answer += chunk
    })
    client.once('close', () => resolve(answer)).once('error', reject)
    client.write(request)
  })
}
