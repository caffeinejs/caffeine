import { describe, it, expect } from 'vitest'

import { createWebApplication } from '../../../application.js'
import {
  CatchWith,
  type IContext,
  Controller,
  ErrConfiguration,
  ErrorHandler,
  Get,
  type ActionResult,
} from '../../../index.js'
import { adapter } from '../../../platform/adapter.testkit.js'

// Isolated: the unresolvable reference poisons every app build in its module, so it must be the only
// error-handler concern in this file.
class UnboundHandler implements ErrorHandler<Error> {
  async handle(_ctx: IContext, _error: Error): Promise<void> {}
}

@CatchWith(UnboundHandler)
@Controller('/unknown')
class UnknownRefController {
  @Get('/')
  boom(): ActionResult {
    throw new Error('boom')
  }
}
void [UnknownRefController]

describe('@CatchWith with an unregistered handler', () => {
  it('rejects when the referenced handler has no binding', async () => {
    const app = createWebApplication({ adapter: adapter() })

    await expect(app.bootstrap()).rejects.toThrow(ErrConfiguration)
  })
})
