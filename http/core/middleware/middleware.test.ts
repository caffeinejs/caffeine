import { setTimeout as sleep } from 'node:timers/promises'

import { ErrApplicationStarted, newConfiguration } from '@caffeinejs/application'
import type { InferConfig } from '@caffeinejs/application/config'
import { InlineConfigSource } from '@caffeinejs/application/config/inline'
import { $t } from '@caffeinejs/application/schema'
import { CaffeineIoC, Scopes, token } from '@caffeinejs/di'
import { afterEach, describe, it, expect } from 'vitest'

import {
  createWebApplication,
  type IContext,
  Controller,
  ErrHTTPForbidden,
  Get,
  type HTTPSetupContext,
  type Middleware,
  type MiddlewareFn,
  type MiddlewareOptions,
  type WebApplication,
  type Next,
  Router,
  kMiddlewareHook,
  type HTTPPlugin,
  type RequestHookName,
} from '../../index.js'
import { node as nodeAdapter } from '../../platform/node.testkit.js'
import { parseUse } from './middleware.js'

@Controller('/mw')
class MiddlewareController {
  @Get('/echo')
  echo() {
    return { ok: true }
  }
}
void [MiddlewareController]

const kTagger = token<Tagger>(Symbol('tagger'))
const stringKey = token<Tagger>('mounted-tagger')

class Tag {
  constructor(readonly value: string) {}
}

class Tagger implements Middleware {
  constructor(private readonly tag: Tag) {}

  handle(ctx: IContext, next: Next): void {
    ctx.header('x-tag', this.tag.value)
    next()
  }
}

let counterInstances = 0

class Counter implements Middleware {
  readonly id = ++counterInstances

  handle(ctx: IContext, next: Next): void {
    ctx.header('x-instance', String(this.id))
    next()
  }
}

function newApp(configure: (container: CaffeineIoC) => void = () => {}) {
  const container = new CaffeineIoC()
  configure(container)
  return createWebApplication({ adapter: nodeAdapter(), container })
}

describe('middleware pipeline', () => {
  it('runs a function middleware before the handler', async () => {
    const seen: string[] = []

    const app = newApp()
    app.use((_ctx, next) => {
      seen.push('mw')
      next()
    })
    await app.bootstrap()

    const res = await app.request('/mw/echo')

    expect(res.status).toBe(200)
    expect(await res.json()).toEqual({ ok: true })
    expect(seen).toEqual(['mw'])
    await app.close()
  })

  it('runs a one-argument Caffeine middleware instead of treating it as a factory', async () => {
    const app = newApp()
    app.use(ctx => {
      ctx.header('x-tag', 'one-argument')
      ctx.status(401).body({ error: 'anonymous' })
    })
    await app.bootstrap()

    const res = await app.request('/mw/echo')

    expect(res.status).toBe(401)
    expect(res.headers.get('x-tag')).toBe('one-argument')
    expect(await res.json()).toEqual({ error: 'anonymous' })
    await app.close()
  })

  it('infers a configured factory alongside Caffeine middleware', async () => {
    const schema = $t.Object({ middleware: $t.Object({ tag: $t.String() }) })
    const conf = newConfiguration(schema)
      .source(new InlineConfigSource({ middleware: { tag: 'from-config' } }))
      .build().config
    const app = createWebApplication({ adapter: nodeAdapter(), container: new CaffeineIoC(), config: conf })
    const seen: string[] = []

    app.useFn(({ config }) => ({
      handle(ctx, next) {
        ctx.header('x-tag', config.middleware.tag)
        next()
      },
    }))
    app.use((ctx, next) => {
      seen.push(`caffeine:${ctx.req.url}`)
      next()
    })
    await app.bootstrap()

    const res = await app.request('/mw/echo')

    expect(res.status).toBe(200)
    expect(res.headers.get('x-tag')).toBe('from-config')
    expect(seen).toEqual(['caffeine:/mw/echo'])
    await app.close()
  })

  it('resolves a middleware class from the container, with its dependencies injected', async () => {
    const app = newApp(container => {
      container.bind(Tag, t => t.toValue(new Tag('injected')))
      container.bind(Tagger, t => t.toClass(Tagger, [Tag]))
    })
    app.use(Tagger)
    await app.bootstrap()

    const res = await app.request('/mw/echo')

    expect(res.headers.get('x-tag')).toBe('injected')
    await app.close()
  })

  it('resolves a middleware registered by container key', async () => {
    const app = newApp(container => {
      container.bind(Tag, t => t.toValue(new Tag('by-key')))
      container.bind(kTagger, t => t.toClass(Tagger, [Tag]))
    })
    app.use(kTagger)
    await app.bootstrap()

    const res = await app.request('/mw/echo')

    expect(res.headers.get('x-tag')).toBe('by-key')
    await app.close()
  })

  it('resolves a request-scoped middleware once per request, a singleton once for the process', async () => {
    counterInstances = 0

    const scoped = newApp(container => {
      container.bind(Counter, t => t.toClass(Counter).lifetime(Scopes.REQUEST))
    })
    scoped.use(Counter)
    await scoped.bootstrap()

    const first = await scoped.request('/mw/echo')
    const second = await scoped.request('/mw/echo')
    expect(first.headers.get('x-instance')).not.toBe(second.headers.get('x-instance'))
    await scoped.close()

    const singleton = newApp(container => {
      container.bind(Counter, t => t.toClass(Counter))
    })
    singleton.use(Counter)
    await singleton.bootstrap()

    const third = await singleton.request('/mw/echo')
    const fourth = await singleton.request('/mw/echo')
    expect(third.headers.get('x-instance')).toBe(fourth.headers.get('x-instance'))
    await singleton.close()
  })

  it('runs an onRequest middleware before an onBeforeHandler one', async () => {
    const order: string[] = []

    const app = newApp()
    app.use(
      (_ctx, next) => {
        order.push('onBeforeHandler')
        next()
      },
      { hook: 'onBeforeHandler' },
    )
    app.use((_ctx, next) => {
      order.push('onRequest')
      next()
    })
    await app.bootstrap()

    await app.request('/mw/echo')

    expect(order).toEqual(['onRequest', 'onBeforeHandler'])
    await app.close()
  })

  it('short-circuits from onRequest, skipping later middleware and the handler', async () => {
    const reached: string[] = []

    const app = newApp()
    app.use(
      (_ctx, next) => {
        reached.push('onBeforeHandler')
        next()
      },
      { hook: 'onBeforeHandler' },
    )
    app.use((ctx, _next) => {
      ctx.status(401).body({ error: 'anonymous' })
    })
    await app.bootstrap()

    const res = await app.request('/mw/echo')

    expect(res.status).toBe(401)
    expect(await res.json()).toEqual({ error: 'anonymous' })
    expect(reached).toEqual([])
    await app.close()
  })

  it('leaves a reply a middleware answered itself alone', async () => {
    const app = newApp()
    app.use((ctx, _next) => {
      ctx.status(418).body({ answered: 'directly' })
    })
    await app.bootstrap()

    const res = await app.request('/mw/echo')

    expect(res.status).toBe(418)
    expect(await res.json()).toEqual({ answered: 'directly' })
    await app.close()
  })

  // `writableEnded` is false for as long as an `onSend` hook that awaits holds the middleware's answer open, so
  // the chain asks the context too; otherwise `next()` would run the handler, and its send over the first.
  it('ends the chain at a middleware that answered and still called next, under an onSend hook that awaits', async () => {
    let runs = 0
    class SlowSend implements HTTPPlugin {
      register({ server }: HTTPSetupContext): void {
        server.onSend(async (_ctx, payload) => {
          runs++
          await sleep(20)
          return payload
        })
      }
    }
    const reached: string[] = []

    const app = newApp().useFn(() => new SlowSend())
    app.use((ctx, next) => {
      ctx.status(418).body({ answered: 'early' })
      next()
    })
    app.use((_ctx, next) => {
      reached.push('second')
      next()
    })
    await app.bootstrap()

    const res = await app.request('/mw/echo')

    expect(res.status).toBe(418)
    expect(await res.json()).toEqual({ answered: 'early' })
    expect(reached).toEqual([])
    expect(runs).toBe(1)
    await app.close()
  })

  it('refuses a registration after the application is ready', async () => {
    const app = newApp()
    await app.bootstrap()

    expect(() => app.use((_ctx, next) => next())).toThrow(ErrApplicationStarted)
    await app.close()
  })

  // A string token is a string at run time: options left undefined do not turn it into a path.
  it('runs a middleware used by a string key with undefined options', async () => {
    const options: MiddlewareOptions | undefined = undefined
    const app = newApp(c => c.bind(stringKey, t => t.toValue(new Tagger(new Tag('string'))))).use(stringKey, options)
    await app.bootstrap()

    const res = await app.request('/mw/echo')
    expect(res.headers.get('x-tag')).toBe('string')
    await app.close()
  })

  it('runs a class at its hinted hook when use() omits { hook }', async () => {
    const order: string[] = []

    class Hinted implements Middleware {
      static get [kMiddlewareHook](): RequestHookName {
        return 'onBeforeHandler'
      }

      handle(_ctx: IContext, next: Next): void {
        order.push('hinted')
        next()
      }
    }

    const app = newApp(container => {
      container.bind(Hinted, t => t.toClass(Hinted))
    })
    app.use(Hinted)
    app.use((_ctx, next) => {
      order.push('onRequest')
      next()
    })
    await app.bootstrap()

    await app.request('/mw/echo')

    expect(order).toEqual(['onRequest', 'hinted'])
    await app.close()
  })

  it('runs a hinted class at onRequest when { hook } overrides the getter', async () => {
    const order: string[] = []

    class Hinted implements Middleware {
      static get [kMiddlewareHook](): RequestHookName {
        return 'onBeforeHandler'
      }

      handle(_ctx: IContext, next: Next): void {
        order.push('hinted')
        next()
      }
    }

    const app = newApp(container => {
      container.bind(Hinted, t => t.toClass(Hinted))
    })
    app.use(Hinted, { hook: 'onRequest' })
    app.use((_ctx, next) => {
      order.push('second')
      next()
    })
    await app.bootstrap()

    await app.request('/mw/echo')

    expect(order).toEqual(['hinted', 'second'])
    await app.close()
  })
})

describe('application middleware registration with a path', () => {
  let app: WebApplication | undefined

  afterEach(async () => {
    await app?.close()
    app = undefined
  })

  function newPathApp() {
    app = newApp(container => {
      container.bind(Tagger, t => t.toClass(Tagger, [Tag]))
      container.bind(Tag, t => t.toValue(new Tag('injected')))
      container.bind(kTagger, t => t.toValue(new Tagger(new Tag('symbol'))))
      container.bind(stringKey, t => t.toValue(new Tagger(new Tag('string'))))
    })
    return app
  }

  for (const hook of ['onRequest', 'onBeforeHandler'] as const) {
    it.each(['function', 'instance', 'class', 'symbol', 'string', 'factory'] as const)(
      `runs a path-scoped %s target with the ${hook} option without affecting sibling paths`,
      async kind => {
        const server = newPathApp()
        const order: string[] = []
        let factoryCalls = 0
        server.mount(
          new Router()
            .get('/api/orders', () => {
              order.push('handler')
              return { ok: true }
            })
            .get('/apiary/orders', () => ({ public: true })),
        )
        const fn: MiddlewareFn = (ctx, next) => {
          ctx.header('x-tag', 'function')
          next()
        }
        const factory = ({ container }: HTTPSetupContext): Middleware => {
          factoryCalls++
          return new Tagger(container.get(Tag))
        }
        // Keep each target's type intact so the check project verifies the public overloads too.
        switch (kind) {
          case 'function':
            server.use('/api', fn, { hook })
            break
          case 'instance':
            server.use('/api', new Tagger(new Tag('instance')), { hook })
            break
          case 'class':
            server.use('/api', Tagger, { hook })
            break
          case 'symbol':
            server.use('/api', kTagger, { hook })
            break
          case 'string':
            server.use('/api', stringKey, { hook })
            break
          case 'factory':
            server.useFn('/api', factory, { hook })
            break
        }
        server.use((_ctx, next) => {
          order.push('onRequest')
          next()
        })
        server.use(
          '/api',
          (ctx, next) => {
            order.push(`${hook}:${ctx.req.url}`)
            next()
          },
          { hook },
        )
        await server.bootstrap()

        for (let request = 0; request < 2; request++) {
          order.length = 0
          const response = await server.request('/api/orders')
          expect(response.status).toBe(200)
          expect(await response.json()).toEqual({ ok: true })
          expect(response.headers.get('x-tag')).toBe(
            {
              function: 'function',
              instance: 'instance',
              class: 'injected',
              symbol: 'symbol',
              string: 'string',
              factory: 'injected',
            }[kind],
          )
          expect(order).toEqual(['onRequest', `${hook}:/api/orders`, 'handler'])
        }
        const sibling = await server.request('/apiary/orders')
        expect(sibling.status).toBe(200)
        expect(await sibling.json()).toEqual({ public: true })
        expect(sibling.headers.get('x-tag')).toBeNull()
        expect(factoryCalls).toBe(kind === 'factory' ? 1 : 0)
      },
    )
  }

  it.each(['/api', '/api/'])(
    'matches %s at segment boundaries, preserving queries and the handler URL',
    async prefix => {
      const server = newPathApp()
      const seen: string[] = []
      server.mount(new Router().get('/', ctx => ({ url: ctx.req.url })).get('/*', ctx => ({ url: ctx.req.url })))
      server.use(prefix, (ctx, next) => {
        seen.push(ctx.req.url)
        next()
      })
      await server.bootstrap()

      for (const [url, runs] of [
        ['/api', true],
        ['/api/', true],
        ['/api?next=/outside', true],
        ['/api/orders/42?expand=items', true],
        ['/api/hello%20world%2Fitem?q=a%2Fb', true],
        ['/apiary', false],
        ['/api-v2/orders', false],
        ['/outside?next=/api', false],
        ['/', false],
      ] as const) {
        seen.length = 0
        const response = await server.request(url)
        expect(response.status, url).toBe(200)
        expect(await response.json(), url).toEqual({ url })
        expect(seen, url).toEqual(runs ? [url] : [])
      }
    },
  )

  it("runs overlapping array prefixes once, on the request's whole URL", async () => {
    const server = newPathApp()
    const seen: string[] = []
    server.use(['/api', '/api/orders', '/internal'] as const, (ctx, next) => {
      seen.push(`array:${ctx.req.url}`)
      next()
    })
    server.use('/api/orders', (ctx, next) => {
      seen.push(`parameter:${ctx.req.url}`)
      next()
    })
    server.use((ctx, next) => {
      seen.push(`global:${ctx.req.url}`)
      next()
    })
    server.mount(
      new Router().get('/*', ctx => {
        seen.push(`handler:${ctx.req.url}`)
        return { ok: true }
      }),
    )
    await server.bootstrap()

    for (const [url, expected] of [
      ['/api/orders/a%2Fb/items?q=1', ['array:/api/orders/a%2Fb/items?q=1', 'parameter:/api/orders/a%2Fb/items?q=1']],
      ['/internal/jobs', ['array:/internal/jobs']],
      ['/internalized/jobs', []],
    ] as const) {
      seen.length = 0
      const response = await server.request(url)
      expect(response.status).toBe(200)
      expect(await response.json()).toEqual({ ok: true })
      expect(seen).toEqual([...expected, `global:${url}`, `handler:${url}`])
    }
  })

  it('keeps state isolated while concurrent middleware waits to call next', async () => {
    const server = newPathApp()
    type State = { tenant: string }
    const barrier = Promise.withResolvers<void>()
    let arrivals = 0
    const tenancy: MiddlewareFn<State> = async (ctx, next) => {
      const tenant = ctx.req.header('x-tenant') ?? ''
      ctx.vars.set('tenant', tenant)
      if (++arrivals === 2) {
        barrier.resolve()
      }
      await barrier.promise
      next()
    }
    server.use('/tenants', tenancy)
    server.mount(
      new Router().vars<State>().get('/tenants/:tenant/orders', ctx => ({
        tenant: ctx.vars.get('tenant'),
        url: ctx.req.url,
      })),
    )
    await server.bootstrap()

    const tenants = ['acme', 'globex']
    const responses = await Promise.all(
      tenants.map(tenant =>
        server.request(`/tenants/${tenant}/orders?tenant=${tenant}`, { headers: { 'x-tenant': tenant } }),
      ),
    )
    for (const [index, response] of responses.entries()) {
      const tenant = tenants[index]
      expect(response.status).toBe(200)
      expect(await response.json()).toEqual({ tenant, url: `/tenants/${tenant}/orders?tenant=${tenant}` })
    }
    expect(arrivals).toBe(2)
  })

  it.each(['next', 'throw', 'reject'] as const)(
    'propagates a path-scoped middleware failure via %s and keeps subsequent requests usable',
    async mode => {
      const server = newPathApp()
      const reached: string[] = []
      const error = new ErrHTTPForbidden('Access denied')
      const fail: MiddlewareFn = (_ctx, next) => {
        if (mode === 'next') {
          next(error)
          return
        }
        if (mode === 'throw') {
          throw error
        }
        return Promise.reject(error)
      }
      server.use('/private', fail)
      server.use('/private', (_ctx, next) => {
        reached.push('same hook')
        next()
      })
      server.use(
        '/private',
        (_ctx, next) => {
          reached.push('later hook')
          next()
        },
        { hook: 'onBeforeHandler' },
      )
      server.mount(
        new Router()
          .get('/private/data', () => {
            reached.push('private handler')
            return { secret: true }
          })
          .get('/public', () => ({ public: true })),
      )
      await server.bootstrap()

      const denied = await server.request('/private/data')
      expect(denied.status).toBe(403)
      expect(await denied.json()).toMatchObject({ detail: 'Access denied' })
      expect(reached).toEqual([])
      const allowed = await server.request('/public')
      expect(allowed.status).toBe(200)
      expect(await allowed.json()).toEqual({ public: true })
      expect(reached).toEqual([])
    },
  )

  it('stops same-hook middleware, later hooks and the handler after a path-scoped response', async () => {
    const server = newPathApp()
    const reached: string[] = []
    server.use('/private', (ctx, _next) => {
      ctx.status(401).body('blocked')
    })
    for (const hook of ['onRequest', 'onBeforeHandler'] as const) {
      server.use(
        '/private',
        (_ctx, next) => {
          reached.push(hook)
          next()
        },
        { hook },
      )
    }
    server.mount(
      new Router().get('/private/data', () => {
        reached.push('handler')
        return { secret: true }
      }),
    )
    await server.bootstrap()

    const response = await server.request('/private/data')
    expect(response.status).toBe(401)
    expect(await response.text()).toBe('blocked')
    expect(reached).toEqual([])
  })

  // The router, the middleware and the handler read one path, so no spelling of a guarded path reaches its route
  // without its middleware.
  it('gives the route, every middleware path and ctx.req.path one path', async () => {
    const server = newPathApp()
    server.use('/admin', (ctx, next) => {
      ctx.header('x-admin', '1')
      next()
    })
    server.mount(new Router().get('/admin/:x', ctx => ctx.req.path))
    await server.bootstrap()

    const response = await server.request('/%61dmin/b%2Fc')

    expect([response.status, response.headers.get('x-admin'), await response.text()]).toEqual([
      200,
      '1',
      '/admin/b%2Fc',
    ])
  })
})

describe('parseUse', () => {
  // A plugin instance is not a `{ hook }` object: the string before it stays a path, so start-up can refuse it.
  it('reads a path before a plugin instance as a path', () => {
    expect(
      parseUse(
        '/a',
        new (class {
          register(): void {}
        })() as never,
        undefined,
      ).path,
    ).toBe('/a')
  })

  it('reads a string key followed by undefined options as a key', () => {
    expect(parseUse(stringKey, undefined, undefined)).toEqual({
      path: undefined,
      target: stringKey,
      hook: undefined,
    })
  })
})
