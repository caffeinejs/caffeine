import { CaffeineIoC, Injectable } from '@caffeinejs/di'
import { describe, it, expect, vi } from 'vitest'

import { createWebApplication } from '../../../../application.js'
import { authentication } from '../../../../core/security/security.js'
import {
  Authorize,
  Claim,
  type IContext,
  Controller,
  Get,
  Identity,
  OpaqueTokenStore,
  Args,
  Principal,
  Router,
  $p,
  Authentication,
  Authorization,
} from '../../../../index.js'
import { adapter } from '../../../../platform/adapter.testkit.js'

@Injectable(OpaqueTokenStore)
class FakeOpaqueStore implements OpaqueTokenStore {
  validate(token: string): Principal | null {
    if (token === 'good-token') {
      return new Principal(
        true,
        new Identity('OpaqueToken', true, [new Claim('sub', 'user-1', ''), new Claim('scope', 'orders:write', '')]),
      )
    }
    if (token === 'reader-token') {
      return new Principal(
        true,
        new Identity('OpaqueToken', true, [new Claim('sub', 'user-2', ''), new Claim('scope', 'orders:read', '')]),
      )
    }
    return null
  }
}

function opaqueBuilder() {
  const container = new CaffeineIoC()
  const builder = createWebApplication({ adapter: adapter(), container })
  // Only the policy this file's own controller references — no cross-section superset needed, since
  // each test file has an isolated decorator registrar.
  builder.install(
    Authorization(authz =>
      authz.addPolicy('WriteOrders', b => b.requireAuthenticated().claim('scope', 'orders:write')),
    ),
  )
  return builder
}

describe('OpaqueTokenAuthenticationHandler (application, DI-bound store)', () => {
  it('authenticates a known token via the container-resolved store and exposes ctx.user', async () => {
    @Authorize()
    @Controller('/opaque-ok')
    class OpaqueOkController {
      @Args([$p.context()])
      @Get('/')
      list(ctx: IContext) {
        return { sub: ctx.user.findFirst('sub')?.value, scope: ctx.user.findFirst('scope')?.value }
      }
    }
    void [OpaqueOkController]

    const builder = opaqueBuilder()
    builder.install(Authentication(auth => auth.addOpaqueToken())).use(authentication())
    const app = builder
    await app.bootstrap()

    const res = await app.request('/opaque-ok', { headers: { authorization: 'Bearer good-token' } })
    expect(res.status).toBe(200)
    const body = (await res.json()) as Record<string, unknown>
    expect(body.sub).toBe('user-1')
    expect(body.scope).toBe('orders:write')
  })

  it('returns 401 when no token is sent', async () => {
    @Authorize()
    @Controller('/opaque-none')
    class OpaqueNoneController {
      @Get('/')
      list() {
        return { ok: true }
      }
    }
    void [OpaqueNoneController]

    const builder = opaqueBuilder()
    builder.install(Authentication(auth => auth.addOpaqueToken())).use(authentication())
    const app = builder
    await app.bootstrap()

    const res = await app.request('/opaque-none')
    expect(res.status).toBe(401)
  })

  it('returns 401 when the store rejects the token (unknown/revoked/expired)', async () => {
    @Authorize()
    @Controller('/opaque-bad')
    class OpaqueBadController {
      @Get('/')
      list() {
        return { ok: true }
      }
    }
    void [OpaqueBadController]

    const builder = opaqueBuilder()
    builder.install(Authentication(auth => auth.addOpaqueToken())).use(authentication())
    const app = builder
    await app.bootstrap()

    const res = await app.request('/opaque-bad', { headers: { authorization: 'Bearer bad-token' } })
    expect(res.status).toBe(401)
  })

  it('gates a route by a scope claim through the real policy pipeline', async () => {
    @Authorize({ policy: 'WriteOrders' })
    @Controller('/opaque-scope')
    class OpaqueScopeController {
      @Get('/')
      list() {
        return { ok: true }
      }
    }
    void [OpaqueScopeController]

    const builder = opaqueBuilder()
    builder.install(Authentication(auth => auth.addOpaqueToken())).use(authentication())
    const app = builder
    await app.bootstrap()

    const granted = await app.request('/opaque-scope', { headers: { authorization: 'Bearer good-token' } })
    expect(granted.status).toBe(200)

    const denied = await app.request('/opaque-scope', { headers: { authorization: 'Bearer reader-token' } })
    expect(denied.status).toBe(403)
  })

  // A wiring mistake answered as a bad token would send the application's author looking at their tokens.
  it('fails the request, rather than refusing the token, when the store cannot be created', async () => {
    const onFail = vi.fn()
    const onError = vi.fn()
    const failure = new Error('no database')
    const container = new CaffeineIoC({ decorators: false })
    container.bind(OpaqueTokenStore, t =>
      t
        .toFactory((): OpaqueTokenStore => {
          throw failure
        })
        .lazy(),
    )
    const app = createWebApplication({ adapter: adapter(), container })
      .install(Authentication(auth => auth.addOpaqueToken(o => o.onFail(onFail))))
      .install(Authorization())
      .use(authentication())
      .onError((_ctx, err) => onError(err))
      .mount(
        new Router('/opaque-broken')
          .authorize()
          .get('/')
          .handler(() => 'ok'),
      )
    await app.bootstrap()

    const res = await app.request('/opaque-broken', { headers: { authorization: 'Bearer good-token' } })

    expect(res.status).toBe(500)
    expect(onError).toHaveBeenCalledOnce()
    expect(onError.mock.calls[0][0]).toBe(failure)
    expect(onFail).not.toHaveBeenCalled()
  })
})
