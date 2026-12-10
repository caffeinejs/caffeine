import { describe, it, expect } from 'vitest'

import { createWebApplication } from '../application.js'
import { Controller, Get, Prefix } from '../index.js'
import { adapter } from '../platform/adapter.testkit.js'

describe('Prefix', () => {
  it('prepends prefix to all routes in the controller', async () => {
    @Prefix('/v1')
    @Controller('/users')
    class UsersController {
      @Get('/list')
      list() {
        return { ok: true }
      }
    }

    void [UsersController]

    const app = createWebApplication({ adapter: adapter() })
    await app.bootstrap()

    const hit = await app.request('/v1/users/list')
    const miss = await app.request('/users/list')

    expect(hit.status).toBe(200)
    expect(miss.status).toBe(404)
  })

  it('each controller gets its own independent prefix', async () => {
    @Prefix('/v1')
    @Controller('/items')
    class ItemsController {
      @Get('/all')
      all() {
        return { items: true }
      }
    }

    @Prefix('/v2')
    @Controller('/items')
    class ItemsV2Controller {
      @Get('/all')
      all() {
        return { items: true, v2: true }
      }
    }

    void [ItemsController, ItemsV2Controller]

    const app = createWebApplication({ adapter: adapter() })
    await app.bootstrap()

    const v1 = await app.request('/v1/items/all')
    const v2 = await app.request('/v2/items/all')

    expect(v1.status).toBe(200)
    expect(v2.status).toBe(200)
  })
})
