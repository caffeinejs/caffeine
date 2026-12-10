import { describe, it, expect } from 'vitest'

import { createWebApplication } from '../application.js'
import { Controller, Get, Timeout } from '../index.js'
import { adapter } from '../platform/adapter.testkit.js'

describe('Timeout', () => {
  it('method-level @Timeout overrides class-level timeout', async () => {
    @Timeout(1)
    @Controller('/timed-class')
    class TimedClassController {
      @Get('/slow')
      async slow() {
        await new Promise(resolve => setTimeout(resolve, 50))
        return { ok: true }
      }

      @Timeout(500)
      @Get('/fast-enough')
      async fastEnough() {
        await new Promise(resolve => setTimeout(resolve, 50))
        return { ok: true }
      }
    }

    void [TimedClassController]

    const app = createWebApplication({ adapter: adapter() })
    await app.bootstrap()

    const slowRes = await app.request('/timed-class/slow')
    const fastRes = await app.request('/timed-class/fast-enough')

    expect(slowRes.status).toBe(503)
    expect(fastRes.status).toBe(200)
  })

  it('method-level @Timeout triggers 503 when handler exceeds the timeout', async () => {
    @Controller('/timed')
    @Timeout(250)
    class TimedController {
      @Timeout(1)
      @Get('/slow')
      async slow() {
        await new Promise(resolve => setTimeout(resolve, 50))
        return { ok: true }
      }
    }

    void [TimedController]

    const app = createWebApplication({ adapter: adapter() })
    await app.bootstrap()

    const res = await app.request('/timed/slow')

    expect(res.status).toBe(503)
  })
})
