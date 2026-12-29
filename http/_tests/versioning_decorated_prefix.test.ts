import { CaffeineIoC } from '@caffeinejs/di'
import { describe, expect, it } from 'vitest'

import { createWebApplication } from '../application.js'
import { Controller, Get, Prefix } from '../index.js'
import { adapter } from '../platform/adapter.testkit.js'

// In a file of its own: beside the controllers of `versioning_decorated.test.ts`, its application would serve them too.
describe('API versioning — decorated controllers', () => {
  it('@Prefix is URI versioning and stays unconstrained — /v1/pets answers with no Accept-Version', async () => {
    @Prefix('/v1')
    @Controller('/pets')
    class V1Pets {
      @Get('/')
      list() {
        return { prefixed: true }
      }
    }

    const container = new CaffeineIoC()
    const app = createWebApplication({ adapter: adapter(), container })
    await app.bootstrap()

    expect(await (await app.request('/v1/pets')).json()).toEqual({ prefixed: true })

    await app.close()
  })
})
