import { afterEach, describe, expect, it } from 'vitest'

import { createWebApplication, type WebApplication } from '../../../application.js'
import type { MiddlewareFn } from '../../middleware/middleware.js'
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
  const mw =
    (name: string): MiddlewareFn =>
    (_ctx, next) => {
      trace.push(name)
      next()
    }

  afterEach(() => {
    trace.length = 0
  })

  it("runs a router's middleware in front of its routes only", async () => {
    app = createWebApplication().mount(
      new Router('/r').use(mw('r')).get('/', () => 'r'),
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
      .use({
        register() {
          runs++
        },
      })
      .get('/', () => 'r')
    app = createWebApplication().mount(new Router('/a').mount(shared), new Router('/b').mount(shared)) as WebApplication
    await app.bootstrap()

    expect(runs).toBe(2)
  })

  it("builds a router's middleware from the setup context", async () => {
    let seen = false
    app = createWebApplication().mount(
      new Router('/r')
        .useFn(({ logger }) => {
          seen = logger !== undefined
          return mw('f')
        })
        .get('/', () => 'r'),
    ) as WebApplication
    await app.bootstrap()

    await app.request('/r')
    expect({ seen, trace }).toEqual({ seen: true, trace: ['f'] })
  })
})
