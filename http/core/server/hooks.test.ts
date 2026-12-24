import { Injectable } from '@caffeinejs/di'
import { Millisecond } from '@caffeinejs/std/duration'
import { afterEach, describe, expect, it, vi } from 'vitest'

import { createWebApplication, type WebApplication } from '../../application.js'
import { type HTTPPlugin } from '../../plugin.js'
import type { Guard } from '../guards/guard.js'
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

  it("hands a route's onAfterHandler hook what the server's left", async () => {
    const a = createWebApplication()
      .onAfterHandler(() => ({ step: 1 }))
      .mount(
        new Router('/x')
          .get('/')
          .onAfterHandler((_ctx, value) => ({ ...(value as object), next: true }))
          .handler(() => 'x'),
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
      compiled: undefined,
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

  it('runs no onAfterHandler hook of a server on a request no route matches', async () => {
    const hook = vi.fn()
    app = createWebApplication()
      .mount(new Router('/x').get('/').handler(() => 'x'))
      .onAfterHandler(hook)
    await app.bootstrap()

    const res = await app.request('/nowhere')

    expect(res.status).toBe(404)
    expect(hook).toHaveBeenCalledTimes(0)
  })
})
