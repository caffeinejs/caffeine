import { Injectable } from '@caffeinejs/di'
import { Millisecond } from '@caffeinejs/std/duration'
import { afterEach, describe, expect, it, vi } from 'vitest'

import { createWebApplication, type WebApplication } from '../../application.js'
import { type HTTPPlugin, type HTTPSetupContext } from '../../plugin.js'
import type { Guard } from '../guards/guard.js'
import { HookBatch } from '../lifecycle/batch.js'
import type { MiddlewareFn } from '../middleware/middleware.js'
import { Router } from '../routing/programmatic/programmatic.js'
import { compileLevel, levelInput } from './hooks.js'
import { resolveServerSettings } from './settings.js'

let app: WebApplication<any, any, any> | undefined
const trace: string[] = []

afterEach(async () => {
  vi.useRealTimers()
  await app?.close()
  app = undefined
  trace.length = 0
})

function plugin(fn: (context: HTTPSetupContext) => void): () => HTTPPlugin {
  return () =>
    new (class implements HTTPPlugin {
      register(context: HTTPSetupContext): void {
        fn(context)
      }
    })()
}

function step(name: string) {
  return (): void => void trace.push(name)
}

function mw(name: string): MiddlewareFn {
  return (_ctx, next) => {
    trace.push(name)
    next()
  }
}

function hooking(name: string): HTTPPlugin {
  return {
    register({ server }) {
      server.hook('onRequest', step(name))
    },
  }
}

describe('composeRouteHooks', () => {
  // Each level runs what was written in the order written: a middleware written before a plugin runs before it.
  it("runs a level's middleware and plugins in the order written", async () => {
    const a = createWebApplication()
      .use((_ctx, next) => {
        trace.push('middleware')
        next()
      })
      .useFn(plugin(({ server: ops }) => ops.hook('onRequest', step('plugin'))))
      .mount(new Router('/x').get('/').handler(() => 'x'))
    app = a
    await a.bootstrap()

    await a.request('/x')

    expect(trace).toEqual(['middleware', 'plugin'])
  })

  // A miss has no route: only the server's own hooks run, ahead of the not-found answer.
  it('runs the root hooks alone on a miss', async () => {
    const a = createWebApplication()
      .hook('onRequest', step('root'))
      .mount(
        new Router('/x')
          .hook('onRequest', step('router'))
          .get('/')
          .handler(() => 'x'),
      )
    app = a
    await a.bootstrap()

    const res = await a.request('/nowhere')

    expect(res.status).toBe(404)
    expect(trace).toEqual(['root'])
  })

  // One router nested under two parents is one scope at two paths: its relative middleware starts from each.
  it("runs a router plugin's path-scoped middleware under every parent", async () => {
    const shared = new Router('/r')
      .useFn(
        plugin(({ server: ops }) =>
          ops.use('/jobs', (ctx, next) => {
            trace.push(ctx.req.url)
            next()
          }),
        ),
      )
      .get('/jobs')
      .handler(() => 'jobs')

    const a = createWebApplication().mount(new Router('/a').mount(shared), new Router('/b').mount(shared))
    app = a
    await a.bootstrap()

    await a.request('/a/r/jobs')
    await a.request('/b/r/jobs')

    // Once per request under each parent, reading the request's whole URL.
    expect(trace).toEqual(['/a/r/jobs', '/b/r/jobs'])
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
      .hook('onError', async () => {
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

describe('composeRouteHooks with a hook position', () => {
  function adding(name: string, position?: 'first' | 'last'): HTTPPlugin {
    return {
      register({ server }) {
        server.hook('onRoute', route => {
          route.hook('onSend', step(name), position === undefined ? undefined : { position })
        })
      },
    }
  }

  // A plugin that must see the body before any transform, or settle after every one, cannot rely on the order it was
  // registered in: what onRoute adds otherwise runs after the server's own hooks.
  it("runs 'first' before the server's onSend hooks and 'last' after every default one", async () => {
    const a = createWebApplication()
      .hook('onSend', step('root'))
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

  it("runs middleware, a plugin's hook and middleware in the order written at one point", async () => {
    await served(a => a.use(mw('m1')).use(hooking('p')).use(mw('m2')))

    expect(trace).toEqual(['m1', 'p', 'm2'])
  })

  it('runs what a plugin adds at its position, in its call order', async () => {
    await served(a =>
      a
        .use(mw('before'))
        .use({
          register({ server }) {
            server.hook('onRequest', step('a'))
            server.use(mw('m'))
            server.hook('onRequest', step('b'))
          },
        })
        .use(mw('after')),
    )

    expect(trace).toEqual(['before', 'a', 'm', 'b', 'after'])
  })

  it('keeps the order per point', async () => {
    await served(a =>
      a
        .use(mw('m1'))
        .use({
          register({ server }) {
            server.hook('onSend', step('send'))
          },
        })
        .use(mw('m2')),
    )

    expect(trace).toEqual(['m1', 'm2', 'send'])
  })

  it('runs a server-level use() on a request no route matches', async () => {
    const status = await served(a => a.use(mw('m')).use(hooking('p')), '/nowhere')

    expect(status).toBe(404)
    expect(trace).toEqual(['m', 'p'])
  })

  function batchOf(name: string): HookBatch {
    const batch = new HookBatch({} as HTTPSetupContext)
    batch.add('onRequest', step(name))
    return batch
  }

  function middleware(name: string) {
    return { path: undefined, hook: undefined, handle: mw(name) }
  }

  it('compiles plugins written before middleware into one hook and one chain', () => {
    const hooks = compileLevel(
      levelInput([batchOf('p'), middleware('m1'), middleware('m2')]),
      resolveServerSettings({}),
    )

    expect(hooks.onRequest.length).toBe(2)
    expect([hooks.preHandler.length, hooks.onSend.length, hooks.onResponse.length, hooks.onError.length]).toEqual([
      0, 0, 0, 0,
    ])
  })

  it("splits the chain where a plugin's hook sits between middleware", () => {
    const hooks = compileLevel(
      levelInput([middleware('m1'), batchOf('p'), middleware('m2')]),
      resolveServerSettings({}),
    )

    expect(hooks.onRequest.length).toBe(3)
  })
})
