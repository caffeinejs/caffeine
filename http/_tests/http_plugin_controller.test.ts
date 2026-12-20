import { afterEach, describe, expect, it } from 'vitest'

import { createWebApplication } from '../application.js'
import { Args, Controller, Get, $p, Post, type HTTPPlugin, Use, type WebApplication } from '../index.js'
import { adapter } from '../platform/adapter.testkit.js'

/**
 * Scenario: a controller's `@Use(...)` taking an `HTTPPlugin`. The hooks it adds run in front of the controller's
 * routes alone. In a file of its own: every application built here picks up these
 * classes.
 */

function marking(header: string, value = 'yes'): HTTPPlugin {
  return ({ server }) => {
    server.onRequest(ctx => void ctx.header(header, value))
  }
}

const stamping: HTTPPlugin = ({ server }) => {
  server.onRequest(ctx => {
    ctx.header('x-all', 'yes')
  })
}

@Use(marking('x-marking'))
@Use(stamping)
@Controller('/ctl')
class StampedController {
  @Get('/sub')
  sub() {
    return {}
  }

  @Get('/other')
  other() {
    return {}
  }
}

@Controller('/plain')
class PlainController {
  @Get('/')
  get() {
    return {}
  }
}

const xml: HTTPPlugin = ({ server }) => {
  server.bodyParser('application/xml', () => 'xml')
}

@Use(xml)
@Controller('/parsed')
class ParsedController {
  @Post('/')
  @Args([$p.body()])
  post(body: unknown) {
    return { body: body ?? null }
  }
}

@Controller('/unparsed')
class UnparsedController {
  @Post('/')
  @Args([$p.body()])
  post(body: unknown) {
    return { body: body ?? null }
  }
}

void [StampedController, PlainController, ParsedController, UnparsedController]

describe('HTTPPlugin on a controller', () => {
  let app: WebApplication | undefined

  afterEach(async () => {
    await app?.close()
    app = undefined
  })

  it("runs its hooks in front of the controller's routes alone", async () => {
    app = createWebApplication({ adapter: adapter() })
    await app.bootstrap()

    const sub = await app.request('/ctl/sub')
    expect(sub.headers.get('x-all')).toBe('yes')
    // A second plugin on the same controller installs too.
    expect(sub.headers.get('x-marking')).toBe('yes')

    expect((await app.request('/ctl/other')).headers.get('x-all')).toBe('yes')

    expect((await app.request('/plain')).headers.get('x-all')).toBeNull()
  })

  it("keeps a parser a controller's @Use plugin adds to that controller's routes", async () => {
    app = createWebApplication({ adapter: adapter() })
    await app.bootstrap()
    const init = { method: 'POST', body: new TextEncoder().encode('x'), headers: { 'content-type': 'application/xml' } }

    const parsed = await app.request('/parsed', init)
    expect({ status: parsed.status, body: await parsed.json() }).toEqual({ status: 200, body: { body: 'xml' } })

    expect((await app.request('/unparsed', init)).status).toBe(415)
  })
})
