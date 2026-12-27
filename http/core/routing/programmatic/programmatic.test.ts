import { afterEach, describe, expect, it } from 'vitest'

import { createWebApplication, type WebApplication } from '../../../application.js'
import { adapter } from '../../../platform/adapter.testkit.js'
import type { HTTPPlugin } from '../../../plugin.js'
import type { ActionResult } from '../../../response.js'
import { Router } from './programmatic.js'

let app: WebApplication | undefined

afterEach(async () => {
  await app?.close()
  app = undefined
})

describe('Router.mount', () => {
  // An empty mount path is a path like any other: it adds nothing, and is never taken for a router.
  it('mounts a router at an empty path as at none', async () => {
    app = createWebApplication().mount(
      new Router('/r').mount(
        '',
        new Router().get('/x', () => 'x'),
      ),
    ) as WebApplication
    await app.bootstrap()

    expect((await app.request('/r/x')).status).toBe(200)
  })
})

describe('Router.use', () => {
  const trace: string[] = []
  const hook =
    (name: string): HTTPPlugin =>
    ({ server }) => {
      server.onRequest(() => {
        trace.push(name)
      })
    }

  afterEach(() => {
    trace.length = 0
  })

  it("runs the hook a router's plugin adds in front of its routes only", async () => {
    app = createWebApplication().mount(
      new Router('/r').use(hook('r')).get('/', () => 'r'),
      new Router('/s').get('/', () => 's'),
    ) as WebApplication
    await app.bootstrap()

    await app.request('/r')
    expect(trace).toEqual(['r'])

    trace.length = 0
    await app.request('/s')
    expect(trace).toEqual([])
  })

  it("registers a router's plugin once per place", async () => {
    let runs = 0
    const shared = new Router('/r')
      .use(() => {
        runs++
      })
      .get('/', () => 'r')
    app = createWebApplication().mount(new Router('/a').mount(shared), new Router('/b').mount(shared)) as WebApplication
    await app.bootstrap()

    expect(runs).toBe(2)
  })

  it("hands a router's plugin the setup context", async () => {
    let seen = false
    app = createWebApplication().mount(
      new Router('/r')
        .use(({ logger, server }) => {
          seen = logger !== undefined
          server.onRequest(() => {
            trace.push('f')
          })
        })
        .get('/', () => 'r'),
    ) as WebApplication
    await app.bootstrap()

    await app.request('/r')
    expect({ seen, trace }).toEqual({ seen: true, trace: ['f'] })
  })
})

describe('Router on… methods', () => {
  // A subclass names its own methods freely: one called `addHook` that adds through `onRequest` must not loop.
  it('adds the hooks of a subclass that has a method named addHook of its own', async () => {
    class TracedRouter extends Router {
      readonly trace: string[] = []

      addHook(): this {
        return this.onRequest(() => void this.trace.push('onRequest'))
      }
    }
    const router = new TracedRouter()
    router.addHook().get('/', () => 'ok')
    app = createWebApplication().mount(router) as WebApplication
    await app.bootstrap()

    expect((await app.request('/')).status).toBe(200)
    expect(router.trace).toEqual(['onRequest'])
  })

  // Every request hook but `onBeforeValidation`, `onBeforeSerialization`, `onSend` and `onError` has one function type: a
  // method wired to another point would still compile. Each hook pushes its method's name, and they are added in
  // reverse, so a wrong point changes the trace. The first request fails, the second is answered with an object, and the
  // third ends aborted: its caller cancels the body.
  it('runs each hook at the point its method names', async () => {
    const trace: string[] = []
    let ended = Promise.withResolvers<void>()
    let calls = 0
    const router = new Router()
      .onRequestEnd(() => {
        trace.push('onRequestEnd')
        ended.resolve()
      })
      .onRequestAborted(() => void trace.push('onRequestAborted'))
      .onResponse(() => void trace.push('onResponse'))
      .onSend(() => void trace.push('onSend'))
      .onError(() => void trace.push('onError'))
      .onBeforeSerialization(() => void trace.push('onBeforeSerialization'))
      .onBeforeHandler(() => void trace.push('onBeforeHandler'))
      .onBeforeValidation(() => void trace.push('onBeforeValidation'))
      .onRequest(() => void trace.push('onRequest'))
      .get('/fail', (): ActionResult => {
        if (++calls === 1) {
          throw new Error('boom')
        }
        if (calls === 2) {
          return { a: 1 }
        }
        // Never ends: the caller cancels it.
        return new ReadableStream<Uint8Array>({ start: c => c.enqueue(new Uint8Array(1)) })
      })
    app = createWebApplication({ adapter: adapter() }).mount(router) as WebApplication
    await app.bootstrap()

    expect((await app.request('/fail')).status).toBe(500)
    await ended.promise

    ended = Promise.withResolvers<void>()
    expect(await (await app.request('/fail')).json()).toEqual({ a: 1 })
    await ended.promise

    ended = Promise.withResolvers<void>()
    await (await app.request('/fail')).body!.cancel()
    await ended.promise

    expect(trace).toEqual([
      'onRequest',
      'onBeforeValidation',
      'onBeforeHandler',
      'onError',
      'onSend',
      'onResponse',
      'onRequestEnd',
      'onRequest',
      'onBeforeValidation',
      'onBeforeHandler',
      'onBeforeSerialization',
      'onSend',
      'onResponse',
      'onRequestEnd',
      'onRequest',
      'onBeforeValidation',
      'onBeforeHandler',
      'onSend',
      'onRequestAborted',
      'onRequestEnd',
    ])
  })
})
