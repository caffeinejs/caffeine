import { CaffeineIoC, token } from '@caffeinejs/di'
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest'

import { createWebApplication, type WebApplication } from '../application.js'
import type { IContext } from '../context.js'
import type { MiddlewareFn, Next } from '../core/middleware/middleware.js'
import { Router } from '../core/routing/programmatic/programmatic.js'
import { adapter } from '../platform/adapter.testkit.js'
import type { HTTPSetupContext } from '../plugin.js'
import { Controller } from './controller.js'
import { Use } from './use.js'
import { Get } from './verbs.js'

/**
 * Isolated: a `@Controller` registers into the process-wide registry, so the one application of this file serves every
 * controller declared in it.
 */

const trace: string[] = []

const stamp: MiddlewareFn = (ctx, next) => {
  ctx.header('x-used', '1')
  next()
}

const mw =
  (name: string): MiddlewareFn =>
  (_ctx, next) => {
    trace.push(name)
    next()
  }

class StampMiddleware {
  handle(ctx: IContext, next: Next): void {
    stamp(ctx, next)
  }
}

class StampPlugin {
  register({ server }: HTTPSetupContext): void {
    server.use(stamp)
  }
}

const kStamp = token<StampPlugin>('use-test-stamp')

@Use(stamp)
@Controller('/fn/used')
class FnUsed {
  @Get('/')
  get(): string {
    return 'ok'
  }
}

@Controller('/fn/plain')
class FnPlain {
  @Get('/')
  get(): string {
    return 'ok'
  }
}

@Use(new StampMiddleware())
@Controller('/instance/used')
class InstanceUsed {
  @Get('/')
  get(): string {
    return 'ok'
  }
}

@Controller('/instance/plain')
class InstancePlain {
  @Get('/')
  get(): string {
    return 'ok'
  }
}

@Use({
  register({ server }) {
    server.use(stamp)
  },
})
@Controller('/object/used')
class ObjectUsed {
  @Get('/')
  get(): string {
    return 'ok'
  }
}

@Controller('/object/plain')
class ObjectPlain {
  @Get('/')
  get(): string {
    return 'ok'
  }
}

@Use(StampPlugin)
@Controller('/class/used')
class ClassUsed {
  @Get('/')
  get(): string {
    return 'ok'
  }
}

@Controller('/class/plain')
class ClassPlain {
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

@Use({
  register({ server }) {
    server.mount(new Router('/m').get('/', () => 'm'))
  },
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

void [
  FnUsed,
  FnPlain,
  InstanceUsed,
  InstancePlain,
  ObjectUsed,
  ObjectPlain,
  ClassUsed,
  ClassPlain,
  KeyUsed,
  KeyPlain,
  MountUsed,
  MountPlain,
  OrderUsed,
]

let app: WebApplication<any, any, any>

beforeAll(async () => {
  const container = new CaffeineIoC()
  container.bind(StampPlugin, t => t.toClass(StampPlugin))
  container.bind(kStamp, t => t.toClass(StampPlugin))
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

  it('runs a (ctx, next) function on its controller only', async () => {
    expect(await used('fn')).toEqual(['1', null])
  })

  it('runs a middleware instance on its controller only', async () => {
    expect(await used('instance')).toEqual(['1', null])
  })

  it('registers a plugin object on its controller only', async () => {
    expect(await used('object')).toEqual(['1', null])
  })

  it('resolves a class on its controller only', async () => {
    expect(await used('class')).toEqual(['1', null])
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
