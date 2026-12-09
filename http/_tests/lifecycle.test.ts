import { Injectable, type OnBootstrap, type OnDestroy } from '@caffeinejs/di'
import { describe, it, expect, vi } from 'vitest'

import { createWebApplication } from '../application.js'
import { Controller, Get } from '../index.js'
import { adapter } from '../platform/adapter.testkit.js'

describe('Adapter Lifecycle', () => {
  it('a container OnBootstrap hook runs before the first request is served', async () => {
    const order: string[] = []

    @Injectable()
    class Warmup implements OnBootstrap {
      onBootstrap() {
        order.push('bootstrap')
      }
    }

    @Controller('/lc')
    class LifecycleController {
      @Get('/ping')
      ping() {
        order.push('request')
        return {}
      }
    }

    void [LifecycleController, Warmup]

    const app = createWebApplication({ adapter: adapter() })

    await app.bootstrap()

    const res = await app.request('/lc/ping')

    expect(res.status).toBe(200)
    expect(order).toEqual(['bootstrap', 'request'])
  })

  it('a container OnDestroy hook runs during close()', async () => {
    const closeFired = vi.fn()

    @Injectable()
    class Resource implements OnDestroy {
      onDestroy() {
        closeFired()
      }
    }

    @Controller('/lc3')
    class Lc3Controller {
      @Get('/ping')
      ping() {
        return {}
      }
    }

    void [Lc3Controller, Resource]

    const app = createWebApplication({ adapter: adapter() })

    await app.bootstrap()
    await app.close()

    expect(closeFired).toHaveBeenCalledOnce()
  })

  it('close() shuts down the server', async () => {
    @Controller('/lc4')
    class Lc4Controller {
      @Get('/ping')
      ping() {
        return {}
      }
    }

    void [Lc4Controller]

    const app = createWebApplication({ adapter: adapter() })
    await app.bootstrap()

    const beforeClose = await app.request('/lc4/ping')
    expect(beforeClose.status).toBe(200)

    await app.close()

    await expect(app.request('/lc4/ping')).rejects.toThrow()
  })
})
