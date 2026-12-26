import { afterEach, describe, expect, it } from 'vitest'

import { createWebApplication, type WebApplication } from '../application.js'
import { compression } from '../core/compress/compress.js'
import { decompression } from '../core/compress/decompression.js'
import { cors } from '../core/cors/cors.js'
import { csrf } from '../core/csrf/csrf.js'
import { helmet } from '../core/helmet/helmet.js'
import { multipart } from '../core/multipart/multipart.js'
import { Router } from '../core/routing/programmatic/programmatic.js'
import { Authentication } from '../core/security/auth/auth.js'
import { BaseAuthenticationHandler } from '../core/security/auth/handler.js'
import { AuthenticateResult } from '../core/security/auth/ticket.js'
import { authentication } from '../core/security/security.js'
import { adapter } from '../platform/adapter.testkit.js'
import type { HTTPPlugin } from '../plugin.js'

let app: WebApplication<any, any, any> | undefined

afterEach(async () => {
  await app?.close()
  app = undefined
})

class NoScheme extends BaseAuthenticationHandler<object> {
  constructor() {
    super({})
  }

  async authenticate(): Promise<AuthenticateResult> {
    return AuthenticateResult.none()
  }
}

// The hooks `plugin` adds to a POST route, as `route.trace` is told of them.
async function hooksOf(plugin: HTTPPlugin): Promise<string[]> {
  const asked: string[] = []
  const built = createWebApplication({ adapter: adapter() })
    .install(Authentication(a => a.addStrategy('none', new NoScheme()).default('none')))
    .use(plugin)
    .onRoute(route => {
      route.trace = (point, name, run) => {
        asked.push(`${point} ${name}`)
        return run
      }
    })
    .mount(new Router('/x').post('/').handler(() => 'x'))
  app = built
  await built.bootstrap()
  return asked
}

// A trace names each hook after its function: one with no name says nothing about the plugin that was slow.
describe('the hooks of the plugins of this package', () => {
  it.each<[string, HTTPPlugin, string[]]>([
    ['cors()', cors(c => c.origins('*')), ['onRequest cors', 'onSend cors']],
    ['csrf()', csrf(), ['onRequest csrf']],
    ['helmet()', helmet(), ['onRequest helmet', 'onSend helmet', 'onSend helmet']],
    [
      'helmet() with a nonce',
      helmet(h => h.contentSecurityPolicy({ nonceDirectives: ['script-src'] })),
      ['onRequest helmet', 'onSend helmet', 'onSend helmet', 'onSend helmet'],
    ],
    ['multipart()', multipart(), ['onBeforeHandler multipart']],
    ['authentication()', authentication(), ['onRequest authentication']],
    ['compression()', compression(), ['onSend compression']],
    ['decompression()', decompression(), ['onRequest decompression']],
  ])('%s names the ones it adds', async (_name, plugin, expected) => {
    expect((await hooksOf(plugin)).toSorted()).toEqual(expected.toSorted())
  })
})
