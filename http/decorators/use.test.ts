import { CaffeineIoC, token } from '@caffeinejs/di'
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest'

import { createWebApplication, type WebApplication } from '../application.js'
import { Router } from '../core/routing/programmatic/programmatic.js'
import { adapter } from '../platform/adapter.testkit.js'
import type { HTTPPlugin } from '../plugin.js'
import { Controller } from './controller.js'
import { Use } from './use.js'
import { Get } from './verbs.js'

/**
 * Isolated: a `@Controller` registers into the process-wide registry, so the one application of this file serves every
 * controller declared in it.
 */

const trace: string[] = []

const stamp: HTTPPlugin = ({ server }) => {
  server.onRequest(ctx => {
    ctx.header('x-used', '1')
  })
}

const mw =
  (name: string): HTTPPlugin =>
  ({ server }) => {
    server.onRequest(() => {
      trace.push(name)
    })
  }

const kStamp = token<HTTPPlugin>('use-test-stamp')

@Use(stamp)
@Controller('/plugin/used')
class PluginUsed {
  @Get('/')
  get(): string {
    return 'ok'
  }
}

@Controller('/plugin/plain')
class PluginPlain {
  @Get('/')
  get(): string {
    return 'ok'
  }
}

@Use(kStamp)
@Controller('/key/used')
class KeyUsed {
  @Get('/')
  get(): string {
    return 'ok'
  }
}

@Controller('/key/plain')
class KeyPlain {
  @Get('/')
  get(): string {
    return 'ok'
  }
}

@Use(({ server }) => {
  server.mount(new Router('/m').get('/', () => 'm'))
})
@Controller('/mount/used')
class MountUsed {
  @Get('/')
  get(): string {
    return 'ok'
  }
}

@Controller('/mount/plain')
class MountPlain {
  @Get('/')
  get(): string {
    return 'ok'
  }
}

@Use(mw('first'))
@Use(mw('second'))
@Controller('/order/used')
class OrderUsed {
  @Get('/')
  get(): string {
    return 'ok'
  }
}

void [PluginUsed, PluginPlain, KeyUsed, KeyPlain, MountUsed, MountPlain, OrderUsed]

let app: WebApplication<any, any, any>

beforeAll(async () => {
  const container = new CaffeineIoC()
  container.bind(kStamp, t => t.toValue(stamp))
  app = createWebApplication({ adapter: adapter(), container })
  await app.bootstrap()
})

afterAll(async () => {
  await app.close()
})

afterEach(() => {
  trace.length = 0
})

describe('@Use', () => {
  async function used(kind: string): Promise<[string | null, string | null]> {
    const [on, off] = await Promise.all([app.request(`/${kind}/used`), app.request(`/${kind}/plain`)])
    return [on.headers.get('x-used'), off.headers.get('x-used')]
  }

  it('runs a plugin function on its controller only', async () => {
    expect(await used('plugin')).toEqual(['1', null])
  })

  it('resolves a container key on its controller only', async () => {
    expect(await used('key')).toEqual(['1', null])
  })

  it('mounts what a plugin mounts under the controller', async () => {
    const [on, off] = await Promise.all([app.request('/mount/used/m'), app.request('/mount/plain/m')])

    expect([on.status, off.status]).toEqual([200, 404])
  })

  it('runs two @Use in the order written', async () => {
    await app.request('/order/used')

    expect(trace).toEqual(['first', 'second'])
  })
})
