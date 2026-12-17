import { ErrApplicationStarted } from '@caffeinejs/application'
import { ErrNoResolutionForKey, Scopes, token, type Container } from '@caffeinejs/di'
import { describe, expect, it } from 'vitest'

import { createWebApplication } from '../../application.js'
import { Router } from '../../index.js'
import { adapter } from '../../platform/adapter.testkit.js'
import { CorrelationIDProvider, type CorrelationIDSource } from './correlation.js'

describe('correlationID', () => {
  // Undecorated: a decorated class is registered under its own key and its base, and the bindings below would repeat it.
  class Bound extends CorrelationIDProvider {
    get(): string {
      return 'bound-1'
    }
  }

  const kIDs = token<CorrelationIDProvider>('test.correlation')

  function ids() {
    return new Router('/id').get('/', ctx => ctx.req.id)
  }

  it('gives each request a random UUID when no provider is set', async () => {
    const app = createWebApplication({ adapter: adapter() }).mount(ids())
    await app.bootstrap()

    const first = await (await app.request('/id')).text()
    const second = await (await app.request('/id')).text()

    expect(first).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/)
    expect(second).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/)
    expect(second).not.toBe(first)

    await app.close()
  })

  it("takes the ID from a function, handed the request's context", async () => {
    const app = createWebApplication({ adapter: adapter() })
      .correlationID(ctx => `id-${ctx.req.method}`)
      .mount(ids())
    await app.bootstrap()

    expect(await (await app.request('/id')).text()).toBe('id-GET')

    await app.close()
  })

  it('takes the ID from a provider instance', async () => {
    class Fixed extends CorrelationIDProvider {
      get(): string {
        return 'fixed-1'
      }
    }
    const app = createWebApplication({ adapter: adapter() }).correlationID(new Fixed()).mount(ids())
    await app.bootstrap()

    expect(await (await app.request('/id')).text()).toBe('fixed-1')

    await app.close()
  })

  it.each<[label: string, bind: (container: Container) => void, source: CorrelationIDSource]>([
    ['its own class', container => container.bind(Bound, t => t.toSelf().lifetime(Scopes.SINGLETON)), Bound],
    [
      'CorrelationIDProvider',
      container => container.bind(CorrelationIDProvider, t => t.toClass(Bound).lifetime(Scopes.SINGLETON)),
      CorrelationIDProvider,
    ],
    ['a named token', container => container.bind(kIDs, t => t.toValue(new Bound())), kIDs],
  ])('resolves the provider bound to %s', async (_label, bind, source) => {
    const app = createWebApplication({ adapter: adapter() })
    bind(app.container)
    app.correlationID(source).mount(ids())
    await app.bootstrap()

    expect(await (await app.request('/id')).text()).toBe('bound-1')

    await app.close()
  })

  it.each<[label: string, source: CorrelationIDSource]>([
    ['a named token', token<CorrelationIDProvider>('test.unbound')],
    ['a class', Bound],
    ['CorrelationIDProvider', CorrelationIDProvider],
  ])('fails start-up when nothing is bound to the key, %s', async (_label, source) => {
    const app = createWebApplication({ adapter: adapter() }).correlationID(source)

    await expect(app.bootstrap()).rejects.toBeInstanceOf(ErrNoResolutionForKey)

    await app.close()
  })

  // Transient, so a provider resolved per server or per request shows as another construction and a count of its own.
  it("gives the application's own server and a listener one provider", async () => {
    let built = 0
    class Counting extends CorrelationIDProvider {
      #n = 0

      constructor() {
        super()
        built++
      }

      get(): string {
        return `n-${++this.#n}`
      }
    }
    const app = createWebApplication({ adapter: adapter() })
    app.container.bind(Counting, t => t.toSelf().lifetime(Scopes.TRANSIENT))
    app
      .correlationID(Counting)
      .mount(ids())
      .listener('admin', l => l.mount(ids()))
    await app.bootstrap()

    expect(built).toBe(1)
    expect(await (await app.request('/id')).text()).toBe('n-1')
    expect(await (await app.listeners.get('admin')!.request('/id')).text()).toBe('n-2')
    expect(built).toBe(1)

    await app.close()
  })

  it('prefers the requestIDHeader value a request carries over the provider, which is not called', async () => {
    let calls = 0
    const app = createWebApplication({ adapter: adapter() })
      .server(() => ({ requestIDHeader: 'x-request-id' }))
      .correlationID(() => {
        calls++
        return 'from-provider'
      })
      .mount(ids())
    await app.bootstrap()

    expect(await (await app.request('/id', { headers: { 'x-request-id': 'edge-1' } })).text()).toBe('edge-1')
    expect(calls).toBe(0)
    expect(await (await app.request('/id')).text()).toBe('from-provider')
    expect(calls).toBe(1)
    expect(await (await app.request('/id', { headers: { 'x-request-id': '' } })).text()).toBe('from-provider')
    expect(calls).toBe(2)

    await app.close()
  })

  it("hands a provider's failure to whoever reads the ID, and asks it again on the next read", async () => {
    const failure = new Error('no id')
    let calls = 0
    const app = createWebApplication({ adapter: adapter() })
      .correlationID(() => {
        if (++calls === 1) {
          throw failure
        }
        return `id-${calls}`
      })
      .mount(
        new Router('/id').get('/', ctx => {
          let same = false
          try {
            void ctx.req.id
          } catch (err) {
            same = err === failure
          }
          return { same, then: [ctx.req.id, ctx.req.id] }
        }),
      )
    await app.bootstrap()

    expect(await (await app.request('/id')).json()).toEqual({ same: true, then: ['id-2', 'id-2'] })

    await app.close()
  })

  it('takes the last provider set, and no other once the application has started', async () => {
    const app = createWebApplication({ adapter: adapter() })
      .correlationID(() => 'first')
      .correlationID(() => 'last')
      .mount(ids())
    await app.bootstrap()

    expect(() => app.correlationID(() => 'late')).toThrow(ErrApplicationStarted)
    expect(await (await app.request('/id')).text()).toBe('last')

    await app.close()
  })
})
