import { Injectable, Lifetime, Scopes } from '@caffeinejs/di'
import { Millisecond } from '@caffeinejs/std/duration'
import { afterEach, describe, expect, it, vi } from 'vitest'

import { createWebApplication, type WebApplication } from '../../application.js'
import type { IContext } from '../../context.js'
import { Catch, Controller, Get, OnBeforeHandler, OnSend, UseGuards } from '../../decorators/index.js'
import { type HTTPPlugin } from '../../plugin.js'
import type { ErrorHandler } from '../error/handler.js'
import { ErrHTTPNotFound } from '../error/http.js'
import type { Guard } from '../guards/guard.js'
import type { RouteDefinition } from '../lifecycle/route_definition.js'
import { Router } from '../routing/programmatic/programmatic.js'
import type { IRouteGroup } from '../routing/route.js'
import type { Context } from './context.js'
import { compileLevel, composeRouteHooks } from './hooks.js'

let app: WebApplication<any, any, any> | undefined
const trace: string[] = []

afterEach(async () => {
  vi.useRealTimers()
  await app?.close()
  app = undefined
  trace.length = 0
})

function step(name: string) {
  return (): void => void trace.push(name)
}

function hooking(name: string): HTTPPlugin {
  return ({ server }) => {
    server.onRequest(step(name))
  }
}

describe('composeRouteHooks', () => {
  // Each level runs what was written in the order written: a hook written before a plugin runs before it.
  it("runs a level's hooks and plugins in the order written", async () => {
    const a = createWebApplication()
      .onRequest(step('hook'))
      .use(({ server: ops }) => void ops.onRequest(step('plugin')))
      .mount(new Router('/x').get('/').handler(() => 'x'))
    app = a
    await a.bootstrap()

    await a.request('/x')

    expect(trace).toEqual(['hook', 'plugin'])
  })

  it("hands a route's onBeforeSerialization hook what the server's left", async () => {
    const a = createWebApplication()
      .onBeforeSerialization(() => ({ step: 1 }))
      .mount(
        new Router('/x')
          .get('/')
          .onBeforeSerialization((_ctx, value) => ({ ...(value as object), next: true }))
          .handler(() => ({ from: 'x' })),
      )
    app = a
    await a.bootstrap()

    const res = await a.request('/x')

    expect(await res.json()).toEqual({ step: 1, next: true })
  })

  // A miss has no route: only the server's own hooks run, ahead of the not-found answer.
  it('runs the root hooks alone on a miss', async () => {
    const a = createWebApplication()
      .onRequest(step('root'))
      .mount(
        new Router('/x')
          .onRequest(step('router'))
          .get('/')
          .handler(() => 'x'),
      )
    app = a
    await a.bootstrap()

    const res = await a.request('/nowhere')

    expect(res.status).toBe(404)
    expect(trace).toEqual(['root'])
  })

  // The route timeout expires the request while a guard is out, and an async onError hook still holds its 503: the
  // guard after it must not run on the request meanwhile.
  it('runs no later guard once the route timeout expired the request', async () => {
    let releaseGuard!: () => void
    const guardHeld = new Promise<void>(resolve => {
      releaseGuard = resolve
    })
    let releaseError!: () => void
    const errorHeld = new Promise<void>(resolve => {
      releaseError = resolve
    })
    let erring!: () => void
    const errored = new Promise<void>(resolve => {
      erring = resolve
    })
    let checked = 0
    @Injectable()
    class HeldGuard implements Guard {
      async guard(): Promise<boolean> {
        await guardHeld
        return true
      }
    }
    @Injectable()
    class CountingGuard implements Guard {
      guard(): boolean {
        checked++
        return true
      }
    }
    const a = createWebApplication()
      .onError(async () => {
        erring()
        await errorHeld
      })
      .mount(
        new Router('/g')
          .guards([HeldGuard, CountingGuard])
          .get('/')
          .timeout(50 * Millisecond)
          .handler(() => 'late'),
      )
    app = a
    await a.bootstrap()
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })

    const pending = a.request('/g')
    await vi.advanceTimersByTimeAsync(50)
    await errored
    releaseGuard()
    await vi.advanceTimersByTimeAsync(0)
    releaseError()
    const res = await pending

    expect(res.status).toBe(503)
    expect(checked).toBe(0)
  })
})

describe('composeRouteHooks without hooks of its own', () => {
  it("a route under scopes that add no hook shares the server's hooks", () => {
    const root = compileLevel([])

    const hooks = composeRouteHooks({
      root,
      scopes: [compileLevel([])],
      group: {} as IRouteGroup<Context>,
      vars: undefined,
      guards: undefined,
      target: { clazz: undefined, handler: 'x' },
      own: undefined,
      added: {},
      first: {},
      last: {},
    })

    expect(hooks).toBe(root)
  })
})

describe('composeRouteHooks with a hook position', () => {
  function adding(name: string, position?: 'first' | 'last'): HTTPPlugin {
    return ({ server }) => {
      server.onRoute(route => {
        route.onSend(step(name), position === undefined ? undefined : { position })
      })
    }
  }

  // A plugin that must see the body before any transform, or settle after every one, cannot rely on the order it was
  // registered in: what onRoute adds otherwise runs after the server's own hooks.
  it("runs 'first' before the server's onSend hooks and 'last' after every default one", async () => {
    const a = createWebApplication()
      .onSend(step('root'))
      .use(adding('last', 'last'))
      .use(adding('first', 'first'))
      .use(adding('default'))
      .mount(new Router('/x').get('/').handler(() => 'x'))
    app = a
    await a.bootstrap()

    await a.request('/x')

    expect(trace).toEqual(['first', 'root', 'default', 'last'])
  })

  it("runs a 'last' hook of an earlier plugin after a default hook of a later one", async () => {
    const a = createWebApplication()
      .use(adding('early-last', 'last'))
      .use(adding('late-default'))
      .mount(new Router('/x').get('/').handler(() => 'x'))
    app = a
    await a.bootstrap()

    await a.request('/x')

    expect(trace).toEqual(['late-default', 'early-last'])
  })
})

describe('compileLevel', () => {
  async function served(build: (a: WebApplication<any, any, any>) => void, path = '/x'): Promise<number> {
    const a = createWebApplication().mount(new Router('/x').get('/').handler(() => 'x'))
    build(a)
    app = a
    await a.bootstrap()
    return (await a.request(path)).status
  }

  it("runs hooks and a plugin's hook in the order written at one point", async () => {
    await served(a => a.onRequest(step('m1')).use(hooking('p')).onRequest(step('m2')))

    expect(trace).toEqual(['m1', 'p', 'm2'])
  })

  it('runs what a plugin adds at its position, in its call order', async () => {
    await served(a =>
      a
        .onRequest(step('before'))
        .use(({ server }) => {
          server.onRequest(step('a'))
          server.onRequest(step('m'))
          server.onRequest(step('b'))
        })
        .onRequest(step('after')),
    )

    expect(trace).toEqual(['before', 'a', 'm', 'b', 'after'])
  })

  it('keeps the order per point', async () => {
    await served(a =>
      a
        .onRequest(step('m1'))
        .use(({ server }) => {
          server.onSend(step('send'))
        })
        .onRequest(step('m2')),
    )

    expect(trace).toEqual(['m1', 'm2', 'send'])
  })

  it('runs a server-level hook and plugin on a request no route matches', async () => {
    const status = await served(a => a.onRequest(step('m')).use(hooking('p')), '/nowhere')

    expect(status).toBe(404)
    expect(trace).toEqual(['m', 'p'])
  })

  // No route says how to read the body of a request none matched: it is left unread.
  it("runs a server's onBeforeValidation hook on a request no route matches, its body unread", async () => {
    const seen: unknown[] = []
    app = createWebApplication()
      .mount(new Router('/x').get('/').handler(() => 'x'))
      .onBeforeValidation((_ctx, body) => void seen.push(body))
    await app.bootstrap()

    const res = await app.request('/nowhere', {
      method: 'POST',
      body: '{"a":1}',
      headers: { 'content-type': 'application/json' },
    })

    expect(res.status).toBe(404)
    expect(seen).toEqual([undefined])
  })

  it.each(['onRequest', 'onBeforeValidation', 'onBeforeHandler'] as const)(
    'runs onBeforeSerialization once over an object an %s hook answers with',
    async point => {
      const handler = vi.fn()
      const hook = vi.fn((_ctx: IContext, value: unknown) => ({ wrapped: value }))
      app = createWebApplication()
        .onBeforeSerialization(hook)
        [point](ctx => void ctx.status(404).body({ error: 'no tenant' }))
        .mount(new Router('/x').get('/').handler(handler))
      await app.bootstrap()

      const res = await app.request('/x')

      expect(res.status).toBe(404)
      expect(await res.json()).toEqual({ wrapped: { error: 'no tenant' } })
      expect(hook).toHaveBeenCalledTimes(1)
      expect(handler).toHaveBeenCalledTimes(0)
    },
  )

  it("runs a server's onBeforeSerialization hook over the object that answers a request no route matches", async () => {
    @Catch(ErrHTTPNotFound)
    class Missing implements ErrorHandler<ErrHTTPNotFound> {
      handle(ctx: IContext): object {
        ctx.status(404)
        return { missing: true }
      }
    }
    app = createWebApplication()
      .errorHandling(e => e.globalHandlers(Missing))
      .onBeforeSerialization((_ctx, value) => ({ wrapped: value }))
      .mount(new Router('/x').get('/').handler(() => 'x'))
    await app.bootstrap()

    const res = await app.request('/nowhere')

    expect(res.status).toBe(404)
    expect(await res.json()).toEqual({ wrapped: { missing: true } })
  })

  it('runs no onBeforeSerialization hook of a server over the default answer to a request no route matches', async () => {
    const hook = vi.fn()
    app = createWebApplication()
      .mount(new Router('/x').get('/').handler(() => 'x'))
      .onBeforeSerialization(hook)
    await app.bootstrap()

    const res = await app.request('/nowhere')

    expect(res.status).toBe(404)
    expect(hook).toHaveBeenCalledTimes(0)
  })
})

@Injectable()
class TenantGuard implements Guard {
  guard(): boolean {
    trace.push('TenantGuard')
    return true
  }
}

@Injectable()
class ClosedGuard implements Guard {
  guard(): boolean {
    return false
  }
}

function stamp(): void {
  trace.push('stamp')
}

@Controller('/traced-pets')
class PetsController {
  @OnBeforeHandler()
  check(): void {
    trace.push('check')
  }

  @OnSend(stamp)
  @UseGuards(TenantGuard)
  @Get('/')
  list(): string {
    return 'pets'
  }
}

@Controller('/traced-orders')
class OrdersController {
  @OnSend()
  sign(): void {
    trace.push('sign')
  }

  @Get('/')
  list(): string {
    return 'orders'
  }
}
void [PetsController, OrdersController]

describe('route.trace', () => {
  // Records in `trace` where each hook and guard of the routes under `path` starts and ends.
  const bracketing =
    (path: string) =>
    (route: RouteDefinition): void => {
      if (route.url.startsWith(path)) {
        route.trace = (point, name, run) => (ctx, arg) => {
          trace.push(`> ${point} ${name}`)
          const result = run(ctx, arg)
          trace.push(`< ${point} ${name}`)
          return result
        }
      }
    }

  async function serving(a: WebApplication<any, any, any>): Promise<WebApplication<any, any, any>> {
    app = a
    await a.bootstrap()
    return a
  }

  it("runs what it returns in place of each hook and guard, under the function's, the method's or the class's name", async () => {
    const a = await serving(
      createWebApplication()
        .onRequest(function audit() {
          trace.push('audit')
        })
        .onRoute(bracketing('/traced-pets')),
    )

    const res = await a.request('/traced-pets')

    expect(await res.text()).toBe('pets')
    expect(trace).toEqual([
      '> onRequest audit',
      'audit',
      '< onRequest audit',
      '> guard TenantGuard',
      'TenantGuard',
      '< guard TenantGuard',
      '> onBeforeHandler check',
      'check',
      '< onBeforeHandler check',
      '> onSend stamp',
      'stamp',
      '< onSend stamp',
    ])
  })

  // Such a method runs on the controller the request reached. A request refused before that reaches none.
  it("runs nothing for a controller's hook method on a request answered before its controller", async () => {
    const a = await serving(
      createWebApplication()
        .onRequest(function refuse(ctx) {
          if (ctx.req.hasHeader('x-refuse')) {
            ctx.status(401).body()
          }
        })
        .onRoute(bracketing('/traced-orders')),
    )

    await a.request('/traced-orders')
    const reached = trace.splice(0)
    await a.request('/traced-orders', { headers: { 'x-refuse': 'yes' } })

    expect(reached).toEqual(['> onRequest refuse', '< onRequest refuse', '> onSend sign', 'sign', '< onSend sign'])
    expect(trace).toEqual(['> onRequest refuse', '< onRequest refuse'])
  })

  it('calls a function with no name anonymous', async () => {
    const a = await serving(
      createWebApplication()
        .onRoute(bracketing('/x'))
        .mount(
          new Router('/x')
            .guards([() => true])
            .get('/')
            .onRequest(() => undefined)
            .handler(() => 'x'),
        ),
    )

    await a.request('/x')

    expect(trace).toEqual(['> onRequest anonymous', '< onRequest anonymous', '> guard anonymous', '< guard anonymous'])
  })

  it('leaves the hooks the server shares as they are on a route that has none', async () => {
    const a = await serving(
      createWebApplication()
        .onRequest(step('hook'))
        .onRoute(bracketing('/x'))
        .mount(
          new Router('/x').get('/').handler(() => 'x'),
          new Router('/y').get('/').handler(() => 'y'),
        ),
    )

    await a.request('/y')

    expect(trace).toEqual(['hook'])
  })

  // It wraps the gate: what a guard decided must reach the server as it was.
  it('refuses a request a guard denied, and runs no guard after it', async () => {
    const a = await serving(
      createWebApplication()
        .onRoute(bracketing('/x'))
        .mount(
          new Router('/x')
            .guards([ClosedGuard, TenantGuard])
            .get('/')
            .handler(() => 'x'),
        ),
    )

    const res = await a.request('/x')

    expect(res.status).toBe(403)
    expect(trace).toEqual(['> guard ClosedGuard', '< guard ClosedGuard'])
  })

  // Such a guard has no instance while the server builds the route, and each request has its own.
  it('runs a request-scoped guard on the instance of each request', async () => {
    const instances: MembershipGuard[] = []
    @Injectable()
    @Lifetime(Scopes.REQUEST)
    class MembershipGuard implements Guard {
      guard(): boolean {
        instances.push(this)
        return true
      }
    }
    const a = await serving(
      createWebApplication()
        .onRoute(bracketing('/x'))
        .mount(
          new Router('/x')
            .guards([MembershipGuard])
            .get('/')
            .handler(() => 'x'),
        ),
    )

    const first = await a.request('/x')
    const second = await a.request('/x')

    expect([first.status, second.status]).toEqual([200, 200])
    expect(new Set(instances).size).toBe(2)
    expect(trace).toEqual([
      '> guard MembershipGuard',
      '< guard MembershipGuard',
      '> guard MembershipGuard',
      '< guard MembershipGuard',
    ])
  })

  // A plugin used on a router times that router's routes, whatever one used on the server wrote before it.
  it('wraps with what the last onRoute hook wrote, a router over the server', async () => {
    const naming =
      (by: string): HTTPPlugin =>
      ({ server }) => {
        server.onRoute(route => {
          route.trace = (_point, name, run) => (ctx, arg) => {
            trace.push(`${by} ${name}`)
            return run(ctx, arg)
          }
        })
      }
    const a = await serving(
      createWebApplication()
        .onRequest(function audit() {
          trace.push('audit')
        })
        .use(naming('server'))
        .mount(
          new Router('/x')
            .use(naming('router'))
            .get('/')
            .handler(() => 'x'),
        ),
    )

    await a.request('/x')

    expect(trace).toEqual(['router audit', 'audit'])
  })
})
