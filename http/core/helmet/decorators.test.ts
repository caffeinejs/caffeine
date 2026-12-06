import { CaffeineIoC } from '@caffeinejs/di'
import { afterEach, describe, expect, it } from 'vitest'

import { createWebApplication } from '../../application.js'
import { Controller } from '../../decorators/controller.js'
import { Get } from '../../decorators/verbs.js'
import { Helmet } from './decorators.js'
import { helmet } from './helmet.js'

let app: { close(): Promise<void> } | undefined

afterEach(async () => {
  await app?.close().catch(() => undefined)
  app = undefined
})

async function serve() {
  const built = createWebApplication({ container: new CaffeineIoC() }).use(helmet())
  app = built
  await built.bootstrap()
  return built
}

// Each controller has a path of its own: `@Controller` registers into a registry every later container snapshots.
describe('@Helmet', () => {
  it("sets one method's headers over the plugin's", async () => {
    @Controller('/z-helmet-method')
    class Pages {
      @Helmet({ xFrameOptions: 'deny' })
      @Get('/framed')
      framed(): string {
        return 'framed'
      }

      @Get('/plain')
      plain(): string {
        return 'plain'
      }
    }
    void Pages

    const built = await serve()
    const framed = await built.request('/z-helmet-method/framed')
    const plain = await built.request('/z-helmet-method/plain')

    expect(framed.headers.get('x-frame-options')).toBe('DENY')
    expect(framed.headers.get('x-content-type-options')).toBe('nosniff')
    expect(plain.headers.get('x-frame-options')).toBe('SAMEORIGIN')
  })

  it("sets a controller's routes, and lets a method decide for itself", async () => {
    @Helmet({ xFrameOptions: 'deny' })
    @Controller('/z-helmet-class')
    class Pages {
      @Get('/framed')
      framed(): string {
        return 'framed'
      }

      @Helmet(false)
      @Get('/bare')
      bare(): string {
        return 'bare'
      }
    }
    void Pages

    const built = await serve()
    const framed = await built.request('/z-helmet-class/framed')
    const bare = await built.request('/z-helmet-class/bare')

    expect(framed.headers.get('x-frame-options')).toBe('DENY')
    expect(bare.headers.get('x-frame-options')).toBe(null)
    expect(bare.headers.get('content-security-policy')).toBe(null)
  })
})
