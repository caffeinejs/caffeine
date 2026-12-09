import { CaffeineIoC } from '@caffeinejs/di'
import { describe, it, expect } from 'vitest'

import { createWebApplication } from '../application.js'
import { Args, Catch, type IContext, Controller, Get, type MiddlewareFn, Router, $p } from '../index.js'
import { adapter } from '../platform/adapter.testkit.js'

declare module '../context.js' {
  interface ContextVariableMap {
    testRequestTag?: string
  }
}

// Controllers are registered globally at decoration time and a container snapshots them when it is
// constructed, so every controller in this file is declared up front rather than inside the test that uses
// it.

type Vars = { tenant?: string }

class ErrBoom extends Error {}

@Controller('/state')
class StateController {
  @Get('/read')
  @Args([$p.context()])
  read(ctx: IContext<Vars>) {
    return { tenant: ctx.vars.tenant ?? null }
  }

  @Get('/missing')
  @Args([$p.context()])
  missing(ctx: IContext<Vars>) {
    return { tenant: ctx.vars.tenant ?? null }
  }

  @Get('/identity')
  @Args([$p.context()])
  identity(ctx: IContext<Vars>) {
    return { same: ctx.vars === ctx.vars }
  }

  @Get('/slow')
  @Args([$p.context()])
  async slow(ctx: IContext<Vars>) {
    await new Promise(resolve => setTimeout(resolve, 20))
    return { tenant: ctx.vars.get('tenant') ?? null }
  }

  @Get('/boom')
  boom(): never {
    throw new ErrBoom('boom')
  }

  @Catch(ErrBoom)
  onBoom(ctx: IContext<Vars>) {
    ctx.status(500).body({ tenant: ctx.vars.get('tenant') ?? null })
  }
}
void [StateController]

/** Writes the tenant off a header, which is the shape a real tenancy middleware has. */
const tenancy: MiddlewareFn<Vars> = (ctx, next) => {
  const header = ctx.req.header('x-tenant')

  if (header !== undefined) {
    ctx.vars.set('tenant', header)
  }

  return next()
}

function newApp() {
  const app = createWebApplication({ adapter: adapter(), container: new CaffeineIoC() })
  app.use(tenancy, { hook: 'onRequest' })
  return app
}

describe('request variables', () => {
  it('carries a value from a middleware to the handler', async () => {
    const application = newApp()
    await application.bootstrap()

    const response = await application.request('/state/read', { headers: { 'x-tenant': 'acme' } })

    expect(await response.json()).toEqual({ tenant: 'acme' })

    await application.close()
  })

  it('reads undefined on a request no middleware wrote to', async () => {
    const application = newApp()
    await application.bootstrap()

    const response = await application.request('/state/missing')

    expect(response.status).toBe(200)
    expect(await response.json()).toEqual({ tenant: null })

    await application.close()
  })

  it('reaches an error handler, which serves the same context as the handler', async () => {
    const application = newApp()
    await application.bootstrap()

    const response = await application.request('/state/boom', { headers: { 'x-tenant': 'acme' } })

    expect(response.status).toBe(500)
    expect(await response.json()).toEqual({ tenant: 'acme' })

    await application.close()
  })

  it('hands out one vars object per request, not a fresh one per access', async () => {
    const application = newApp()
    await application.bootstrap()

    const response = await application.request('/state/identity')

    expect(await response.json()).toEqual({ same: true })

    await application.close()
  })

  it('keeps concurrent requests from seeing each other values', async () => {
    const application = newApp()
    await application.bootstrap()

    const [first, second] = await Promise.all([
      application.request('/state/slow', { headers: { 'x-tenant': 'acme' } }),
      application.request('/state/slow', { headers: { 'x-tenant': 'globex' } }),
    ])

    expect(await first.json()).toEqual({ tenant: 'acme' })
    expect(await second.json()).toEqual({ tenant: 'globex' })

    await application.close()
  })

  it('carries a value into a programmatic handler', async () => {
    const pets = new Router('/pets').vars<Vars>()
    const routes = pets.get('/', ctx => ({ tenant: ctx.vars.tenant ?? null }))

    const application = newApp().mount(routes)
    await application.bootstrap()

    const response = await application.request('/pets', { headers: { 'x-tenant': 'acme' } })

    expect(await response.json()).toEqual({ tenant: 'acme' })

    await application.close()
  })

  it('carries a value an extension declared into a router that declared none', async () => {
    const application = newApp()
      .use({
        register({ server }) {
          server.onRequest(ctx => ctx.vars.set('testRequestTag', 'a1'))
        },
      })
      .mount(new Router('/tagged').get('/', ctx => ({ tag: ctx.vars.testRequestTag ?? null })))
    await application.bootstrap()

    const response = await application.request('/tagged')

    expect(await response.json()).toEqual({ tag: 'a1' })

    await application.close()
  })
})
