import { CaffeineIoC, Injectable } from '@caffeinejs/di'
import {
  AuthenticateResult,
  Authentication,
  AuthenticationTicket,
  Authorize,
  BaseAuthenticationHandler,
  Controller,
  Get,
  Identity,
  Post,
  Principal,
  Router,
  UseGuards,
  authentication,
  type Guard,
  type GuardInput,
  type IContext,
  createWebApplication,
} from '@caffeinejs/http'
import { node } from '@caffeinejs/http-node'
import { Second } from '@caffeinejs/std/duration'
import { afterEach, describe, expect, it, vi } from 'vitest'

import { MemoryHTTPCacheStore } from '../store/memory/index.js'
import { CacheControl, CacheInvalidate, HTTPCaching } from './index.js'

// Signs in a request carrying a `session` cookie and no other.
class SessionCookieHandler extends BaseAuthenticationHandler<object> {
  constructor() {
    super({})
  }

  async authenticate(ctx: IContext): Promise<AuthenticateResult> {
    if (ctx.req.header('cookie')?.includes('session=') !== true) {
      return AuthenticateResult.none()
    }
    const principal = new Principal(true, [new Identity('session', true, [])])
    return AuthenticateResult.success(new AuthenticationTicket(principal, 'session'))
  }
}

@Injectable()
class PassHeaderGuard implements Guard {
  guard(input: GuardInput): boolean {
    return input.context.req.header('x-pass') === 'yes'
  }
}

let guardedCalls = 0
let signedInCalls = 0
let staffCalls = 0

@Controller('/cache-guarded')
class GuardedController {
  @CacheControl({ ttl: 60 * Second })
  @UseGuards(PassHeaderGuard)
  @Get('/report')
  report() {
    return { n: ++guardedCalls }
  }
}

@Controller('/cache-signed-in')
class SignedInController {
  @CacheControl({ ttl: 60 * Second, privacy: 'public' })
  @Authorize()
  @Get('/catalog')
  catalog() {
    return { n: ++signedInCalls }
  }
}

@Controller('/cache-staff')
class StaffController {
  @CacheControl({ ttl: 60 * Second, storeIdentified: true })
  @Authorize()
  @Get('/list')
  list() {
    return { n: ++staffCalls }
  }
}
void [GuardedController, SignedInController, StaffController]

/**
 * A stored response is served only to a request that passed every check the route makes: a cache hit that ran
 * ahead of a guard or of authentication hands a response to a caller the route refuses.
 */
describe('the cache on a protected route', () => {
  let close: (() => Promise<unknown>) | undefined

  afterEach(async () => {
    await close?.()
    close = undefined
  })

  async function start() {
    const app = createWebApplication({ adapter: node() })
      .install(Authentication(auth => auth.addStrategy('session', new SessionCookieHandler()).default('session')))
      .use(authentication())
      .use(HTTPCaching(b => b.store(new MemoryHTTPCacheStore())))
    close = () => app.close()
    await app.bootstrap()
    return app
  }

  it('serves a stored response only to a request its guard lets through', async () => {
    guardedCalls = 0
    const app = await start()

    const passed = await app.request('/cache-guarded/report', { headers: { 'x-pass': 'yes' } })
    expect(passed.status).toBe(200)
    expect(passed.headers.get('x-cache')).toBe('MISS')

    const refused = await app.request('/cache-guarded/report')
    expect(refused.status).toBe(403)
    expect(guardedCalls).toBe(1)

    // The entry the refusal was kept from is there: the guard, not an empty store, answered.
    const again = await app.request('/cache-guarded/report', { headers: { 'x-pass': 'yes' } })
    expect(again.headers.get('x-cache')).toBe('HIT')
    expect(again.status).toBe(200)
    expect(await again.json()).toEqual({ n: 1 })
  })

  it('serves a stored response only to a request that authenticates', async () => {
    signedInCalls = 0
    const app = await start()

    const alice = await app.request('/cache-signed-in/catalog', { headers: { cookie: 'session=alice' } })
    expect(alice.status).toBe(200)
    expect(alice.headers.get('x-cache')).toBe('MISS')

    const anonymous = await app.request('/cache-signed-in/catalog')
    expect(anonymous.status).toBe(401)
    expect(signedInCalls).toBe(1)

    // The route shares its entry between callers (`privacy: 'public'`), so another signed-in caller is served the
    // entry the anonymous request was kept from.
    const bob = await app.request('/cache-signed-in/catalog', { headers: { cookie: 'session=bob' } })
    expect(bob.headers.get('x-cache')).toBe('HIT')
    expect(bob.status).toBe(200)
    expect(await bob.json()).toEqual({ n: 1 })
  })

  // `storeIdentified` opens the store to identified clients, not to the ones authentication turns away.
  it('serves an entry stored for identified clients only to a request that authenticates', async () => {
    staffCalls = 0
    const app = await start()

    const alice = await app.request('/cache-staff/list', { headers: { cookie: 'session=alice' } })
    expect(alice.status).toBe(200)
    expect(alice.headers.get('x-cache')).toBe('MISS')
    expect(alice.headers.get('cache-control')).toBe('private, max-age=60')

    const anonymous = await app.request('/cache-staff/list')
    expect(anonymous.status).toBe(401)

    const bob = await app.request('/cache-staff/list', { headers: { cookie: 'session=bob' } })
    expect(bob.status).toBe(200)
    expect(bob.headers.get('x-cache')).toBe('HIT')
    expect(bob.headers.get('cache-control')).toBe('private, max-age=60')
    expect(await bob.json()).toEqual({ n: 1 })
    expect(staffCalls).toBe(1)
  })
})

@Controller('/cache-traced')
class TracedController {
  @CacheControl({ ttl: 60 * Second })
  @Get('/')
  list() {
    return []
  }

  @CacheControl(false)
  @Get('/live')
  live() {
    return []
  }

  @CacheInvalidate({ tags: () => ['pets'] })
  @Post('/')
  add() {
    return {}
  }

  @CacheInvalidate({ tags: ['pets'] })
  @Post('/all')
  addAll() {
    return {}
  }
}
void [TracedController]

// The hook runs before the store hook, and a hit replays the text it left.
it('stores what an onBeforeSerialization hook left of a value given to ctx.body, and serves it without running the hook', async () => {
  const hook = vi.fn((_ctx: IContext, value: unknown) => ({ id: (value as { id: number }).id }))
  const app = createWebApplication({ adapter: node(), container: new CaffeineIoC({ decorators: false }) })
    .use(HTTPCaching(b => b.store(new MemoryHTTPCacheStore())))
    .onBeforeSerialization(hook)
    .mount(
      new Router('/cache-user')
        .get('/')
        .config({ cache: { ttl: 60 * Second } })
        .handler(ctx => ctx.body({ id: 1, password: 'secret' })),
    )
  await app.bootstrap()

  try {
    const miss = await app.request('/cache-user')
    const hit = await app.request('/cache-user')

    expect(miss.headers.get('x-cache')).toBe('MISS')
    expect(await miss.text()).toBe('{"id":1}')
    expect(hit.headers.get('x-cache')).toBe('HIT')
    expect(await hit.text()).toBe('{"id":1}')
    expect(hook).toHaveBeenCalledTimes(1)
  } finally {
    await app.close()
  }
})

// A trace names each hook after its function: one with no name says nothing about what was slow.
it('names the hooks it adds after the decorator that asked for them', async () => {
  const asked: Record<string, string[]> = {}
  const app = createWebApplication({ adapter: node() })
    .install(Authentication(auth => auth.addStrategy('session', new SessionCookieHandler()).default('session')))
    .use(authentication())
    .use(
      HTTPCaching(b =>
        b.store(new MemoryHTTPCacheStore()).lock({ acquire: async () => ({ release: async () => undefined }) }),
      ),
    )
    .onRoute(route => {
      if (route.url.startsWith('/cache-traced')) {
        const names: string[] = (asked[`${route.methods[0]} ${route.url}`] = [])
        route.trace = (point, name, run) => {
          if (name !== 'authentication') {
            names.push(`${point} ${name}`)
          }
          return run
        }
      }
    })

  try {
    await app.bootstrap()

    expect(asked).toEqual({
      'GET /cache-traced': ['onBeforeValidation cacheControl', 'onSend cacheControl', 'onRequestEnd cacheControl'],
      'GET /cache-traced/live': ['onSend cacheControl'],
      'POST /cache-traced': ['onBeforeHandler cacheInvalidate', 'onSend cacheInvalidate'],
      'POST /cache-traced/all': ['onSend cacheInvalidate'],
    })
  } finally {
    await app.close()
  }
})
