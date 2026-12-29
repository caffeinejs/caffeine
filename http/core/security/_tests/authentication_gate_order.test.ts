import { describe, expect, it } from 'vitest'

import { createWebApplication } from '../../../application.js'
import {
  AuthenticateResult,
  Authentication,
  Authorize,
  BaseAuthenticationHandler,
  Controller,
  Get,
  type IContext,
} from '../../../index.js'
import { adapter } from '../../../platform/adapter.testkit.js'
import { type HTTPPlugin } from '../../../plugin.js'
import { authentication } from '../security.js'

// Kept in its own file: a controller registers globally.
/** The authentication gate runs where `.use(authentication())` was written among the plugins. */

class NeverAuthenticates extends BaseAuthenticationHandler<object> {
  constructor() {
    super({})
  }

  async authenticate(_ctx: IContext): Promise<AuthenticateResult> {
    return AuthenticateResult.none()
  }
}

/** Stands in for `@caffeinejs/cors`: stamps a header from an `onRequest` hook, and records that it ran. */
function stamping(name: string, ran: string[]): HTTPPlugin {
  return ({ server }) => {
    server.onRequest(ctx => {
      ran.push(name)
      ctx.header(`x-${name}`, 'yes')
    })
  }
}

@Authorize()
@Controller('/gate-order')
class GuardedController {
  @Get('/')
  list() {
    return { ok: true }
  }
}
void [GuardedController]

function guardedApp(ran: string[]) {
  return createWebApplication({ adapter: adapter() })
    .install(Authentication(auth => auth.addStrategy('Never', new NeverAuthenticates()).default('Never')))
    .use(stamping('before', ran))
    .use(authentication())
    .use(stamping('after', ran))
}

describe('the authentication gate registers where it was written', () => {
  it('runs a plugin extended before it, and carries its headers out on the 401', async () => {
    const ran: string[] = []
    const app = guardedApp(ran)

    try {
      await app.bootstrap()
      const res = await app.request('/gate-order')

      expect(res.status).toBe(401)
      // The CORS case: the hook ran before the gate short-circuited, so its header is on the rejection.
      expect(res.headers.get('x-before')).toBe('yes')
      expect(ran).toContain('before')
    } finally {
      await app.close()
    }
  })

  it('does not run a plugin extended after it for a request the gate rejected', async () => {
    const ran: string[] = []
    const app = guardedApp(ran)

    try {
      await app.bootstrap()
      const res = await app.request('/gate-order')

      expect(res.status).toBe(401)
      expect(res.headers.get('x-after')).toBeNull()
      expect(ran).not.toContain('after')
    } finally {
      await app.close()
    }
  })
})
