import { describe, it, expect } from 'vitest'

import { createWebApplication } from '../../../../application.js'
import { authentication } from '../../../../core/security/security.js'
import {
  Authorize,
  Claim,
  type IContext,
  Controller,
  Get,
  Identity,
  Args,
  Principal,
  $p,
  Authentication,
} from '../../../../index.js'
import { adapter } from '../../../../platform/adapter.testkit.js'

function basicHeader(user: string, pass: string): string {
  return `Basic ${Buffer.from(`${user}:${pass}`).toString('base64')}`
}

describe('BasicAuthenticationHandler (application)', () => {
  it('accepts valid credentials on a protected route and exposes ctx.user', async () => {
    @Authorize()
    @Controller('/basic-ok')
    class BasicOkController {
      @Args([$p.context()])
      @Get('/')
      list(ctx: IContext) {
        return { sub: ctx.user.findFirst('sub')?.value }
      }
    }
    void [BasicOkController]

    const builder = createWebApplication({ adapter: adapter() })
    builder
      .install(
        Authentication(auth =>
          auth.addBasic(b =>
            b.validate((_ctx, user, pass) =>
              user === 'alice' && pass === 'secret'
                ? new Principal(true, new Identity('Basic', true, [new Claim('sub', user, '')]))
                : null,
            ),
          ),
        ),
      )
      .use(authentication())
    const app = builder
    await app.bootstrap()

    const res = await app.request('/basic-ok', { headers: { authorization: basicHeader('alice', 'secret') } })
    expect(res.status).toBe(200)
    expect(((await res.json()) as Record<string, unknown>).sub).toBe('alice')
  })

  it('challenges with 401 and WWW-Authenticate: Basic when no credentials are sent', async () => {
    @Authorize()
    @Controller('/basic-challenge')
    class BasicChallengeController {
      @Get('/')
      list() {
        return { ok: true }
      }
    }
    void [BasicChallengeController]

    const builder = createWebApplication({ adapter: adapter() })
    builder
      .install(Authentication(auth => auth.addBasic(b => b.realm('My App').validate(() => null))))
      .use(authentication())
    const app = builder
    await app.bootstrap()

    const res = await app.request('/basic-challenge')
    expect(res.status).toBe(401)
    expect(res.headers.get('WWW-Authenticate')).toBe('Basic realm="My App", charset="UTF-8"')
  })

  it('returns 401 when validate rejects the credentials', async () => {
    @Authorize()
    @Controller('/basic-bad')
    class BasicBadController {
      @Get('/')
      list() {
        return { ok: true }
      }
    }
    void [BasicBadController]

    const builder = createWebApplication({ adapter: adapter() })
    builder.install(Authentication(auth => auth.addBasic(b => b.validate(() => null)))).use(authentication())
    const app = builder
    await app.bootstrap()

    const res = await app.request('/basic-bad', { headers: { authorization: basicHeader('alice', 'wrong') } })
    expect(res.status).toBe(401)
  })
})
