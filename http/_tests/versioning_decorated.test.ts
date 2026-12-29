import { CaffeineIoC } from '@caffeinejs/di'
import { describe, expect, it } from 'vitest'

import { createWebApplication } from '../application.js'
import { Controller, Get, Version } from '../index.js'
import { adapter } from '../platform/adapter.testkit.js'

// In a file of its own: every application here serves its controllers.
/** `@Version` compiles to the constraint a programmatic `.version()` does. */
describe('API versioning — decorated controllers', () => {
  it('selects the handler by Accept-Version with a class-level @Version', async () => {
    @Controller('/pets')
    @Version('1.0.0')
    class PetsV1 {
      @Get('/')
      list() {
        return { v: 1 }
      }
    }

    @Controller('/pets')
    @Version('2.0.0')
    class PetsV2 {
      @Get('/')
      list() {
        return { v: 2 }
      }
    }

    const container = new CaffeineIoC()
    const app = createWebApplication({ adapter: adapter(), container })
    await app.bootstrap()

    expect(await (await app.request('/pets', { headers: { 'accept-version': '1.x' } })).json()).toEqual({ v: 1 })
    expect(await (await app.request('/pets', { headers: { 'accept-version': '2.x' } })).json()).toEqual({ v: 2 })
    expect((await app.request('/pets')).status).toBe(404)

    await app.close()
  })

  it('a method-level @Version overrides the class-level one', async () => {
    @Controller('/catalog')
    @Version('1.0.0')
    class Catalog {
      @Get('/item')
      item() {
        return { at: 1 }
      }

      @Get('/item')
      @Version('2.0.0')
      itemV2() {
        return { at: 2 }
      }
    }

    const container = new CaffeineIoC()
    const app = createWebApplication({ adapter: adapter(), container })
    await app.bootstrap()

    expect(await (await app.request('/catalog/item', { headers: { 'accept-version': '1.x' } })).json()).toEqual({
      at: 1,
    })
    expect(await (await app.request('/catalog/item', { headers: { 'accept-version': '2.x' } })).json()).toEqual({
      at: 2,
    })

    await app.close()
  })
})
