import { CaffeineIoC, ErrInvalidDecorator, type Ctor } from '@caffeinejs/di'
import { afterEach, describe, expect, it } from 'vitest'

import { createWebApplication, type WebApplication } from '../application.js'
import type { IContext } from '../context.js'
import { $p } from '../core/routing/picker.js'
import { adapter, type NodeAdapter } from '../platform/adapter.testkit.js'
import { Keys } from '../symbols.js'
import { Args } from './args.js'
import { Controller } from './controller.js'
import { OnBeforeHandler, OnRequest, OnRequestAborted, OnRequestEnd, OnResponse, OnSend } from './hooks.js'
import { Get } from './verbs.js'

type App = WebApplication<never, never, unknown, NodeAdapter>
let app: App | undefined

afterEach(async () => {
  await app?.close()
  app = undefined
})

/** The fetch application serving `controller` alone, whatever else this file decorated. */
async function serve(controller: Ctor): Promise<App> {
  const container = new CaffeineIoC({ decorators: false })
  container.bind(controller, t => t.toSelf().labels(Keys.CONTROLLER))
  app = createWebApplication({ adapter: adapter(), container })
  await app.bootstrap()
  return app
}

describe('hook decorators', () => {
  it('runs a class-level hook for every route of the controller, in the order written', async () => {
    @OnRequest(ctx => void ctx.header('x-order', 'first', { append: true }))
    @OnRequest(ctx => void ctx.header('x-order', 'second', { append: true }))
    @Controller('/class')
    class ClassHooks {
      @Get('/a')
      a() {
        return 'a'
      }

      @Get('/b')
      b() {
        return 'b'
      }
    }

    const a = await serve(ClassHooks)

    expect((await a.request('/class/a')).headers.get('x-order')).toBe('first, second')
    expect((await a.request('/class/b')).headers.get('x-order')).toBe('first, second')
  })

  // The method form runs on the controller, so it reaches what the controller was built with.
  it('runs a hook method with this the controller', async () => {
    @Controller('/method')
    class MethodHooks {
      readonly tag = 'from-controller'

      @Get('/')
      get() {
        return 'ok'
      }

      @OnSend()
      stamp(ctx: IContext) {
        ctx.header('x-tag', this.tag)
      }
    }

    const res = await (await serve(MethodHooks)).request('/method')

    expect(res.headers.get('x-tag')).toBe('from-controller')
  })

  it('runs a route-level hook on that route alone, after the class-level one', async () => {
    @OnRequest(ctx => void ctx.header('x-order', 'class', { append: true }))
    @Controller('/route')
    class RouteHooks {
      @OnRequest(ctx => void ctx.header('x-order', 'route', { append: true }))
      @Get('/a')
      a() {
        return 'a'
      }

      @Get('/b')
      b() {
        return 'b'
      }
    }

    const a = await serve(RouteHooks)

    expect((await a.request('/route/a')).headers.get('x-order')).toBe('class, route')
    expect((await a.request('/route/b')).headers.get('x-order')).toBe('class')
  })

  // @OnBeforeHandler is written above @OnRequest here: the point decides the order, not the order of the decorators.
  it('runs an @OnBeforeHandler hook after the onRequest hooks and before the handler', async () => {
    @Controller('/points')
    class Points {
      @OnBeforeHandler(ctx => void ctx.header('x-order', 'before', { append: true }))
      @OnRequest(ctx => void ctx.header('x-order', 'request', { append: true }))
      @Get('/')
      @Args([$p.context()])
      get(ctx: IContext) {
        ctx.header('x-order', 'handler', { append: true })
        return 'ok'
      }
    }

    const res = await (await serve(Points)).request('/points')

    expect(res.headers.get('x-order')).toBe('request, before, handler')
  })

  // `@OnRequest()` on a class names no hook to run: refused where it is written, for a caller the types did not stop.
  it('runs an @OnRequestEnd hook after @OnResponse, and no @OnRequestAborted for an answered request', async () => {
    const trace: string[] = []
    const ended = Promise.withResolvers<void>()

    @Controller('/end')
    class EndHooks {
      @Get('/')
      get() {
        return 'ok'
      }

      @OnRequestEnd()
      end() {
        trace.push('onRequestEnd')
        ended.resolve()
      }

      @OnRequestAborted()
      aborted() {
        trace.push('onRequestAborted')
      }

      @OnResponse()
      left() {
        trace.push('onResponse')
      }
    }

    await (await serve(EndHooks)).request('/end')
    await ended.promise

    expect(trace).toEqual(['onResponse', 'onRequestEnd'])
  })

  it('refuses the method form on a class', () => {
    expect(() => {
      // @ts-expect-error -- the method form takes a method
      @OnRequest()
      class Nothing {}
      void Nothing
    }).toThrow(ErrInvalidDecorator)
  })
})
