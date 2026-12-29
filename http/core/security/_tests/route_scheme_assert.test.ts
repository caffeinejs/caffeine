import { describe, expect, it } from 'vitest'

import { createWebApplication } from '../../../application.js'
import {
  AuthenticateResult,
  Authentication,
  Authorize,
  BaseAuthenticationHandler,
  Controller,
  Get,
} from '../../../index.js'
import { adapter } from '../../../platform/adapter.testkit.js'

// Kept in its own file: a controller registers globally.
/** A route naming a scheme that is not registered fails start-up, with or without a gate. */

class AlwaysAnonymous extends BaseAuthenticationHandler<object> {
  constructor() {
    super({})
  }

  async authenticate(): Promise<AuthenticateResult> {
    return AuthenticateResult.none()
  }
}

@Authorize({ schemes: ['Ghost'] })
@Controller('/ghost-scheme')
class GhostSchemeController {
  @Get('/')
  list() {
    return { ok: true }
  }
}
void [GhostSchemeController]

describe('route scheme resolution', () => {
  it('refuses a route naming an unregistered scheme even with no gate registered', async () => {
    const app = createWebApplication({ adapter: adapter() }).install(
      Authentication(auth => auth.addStrategy('Real', new AlwaysAnonymous()).default('Real')),
    )

    await expect(app.bootstrap()).rejects.toMatchObject({ code: 'ERR_AUTH_SCHEME_NOT_FOUND' })
  })
})
