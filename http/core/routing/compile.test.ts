import { afterEach, describe, expect, it } from 'vitest'

import { createWebApplication } from '../../application.js'
import {
  AuthenticateResult,
  Authentication,
  Authorization,
  BaseAuthenticationHandler,
  ErrAuthenticationGateRequired,
  Guards,
  Router,
  type Guard,
} from '../../index.js'

class NobodyScheme extends BaseAuthenticationHandler<object> {
  constructor() {
    super({})
  }

  async authenticate(): Promise<AuthenticateResult> {
    return AuthenticateResult.none()
  }
}

class DenyAll implements Guard {
  guard(): boolean {
    return false
  }
}

const open = () =>
  new Router('/open')
    .authorize({ allowAnonymous: true })
    .get('/')
    .handler(() => 'ok')
const plain = () => new Router('/plain').get('/').handler(() => 'ok')

/**
 * A route open to anonymous callers, as a health probe is: no authorization reaches it, and the application's global
 * guards run on it as on any route.
 */
describe('a route open to anonymous callers', () => {
  const opened: Array<{ close(): Promise<void> }> = []

  afterEach(async () => {
    await Promise.all(opened.splice(0).map(app => app.close().catch(() => undefined)))
  })

  it('runs the global guards on it, as on any route', async () => {
    const app = createWebApplication()
      .install(Guards(g => g.global(DenyAll)))
      .mount(open(), plain())
    app.container.bind(DenyAll, t => t.toSelf())
    opened.push(app)
    await app.bootstrap()

    expect((await app.request('/open')).status).toBe(403)
    expect((await app.request('/plain')).status).toBe(403)
  })

  it('compiles no authorization for it, so no fallback policy reaches it', async () => {
    const app = createWebApplication()
      .install(Authentication(a => a.addStrategy('Nobody', new NobodyScheme())))
      .install(Authorization(z => z.requireAuthenticatedByDefault()))
      .mount(open())
    opened.push(app)
    await app.bootstrap()

    expect((await app.request('/open')).status).toBe(200)
  })

  it('leaves a route that declares nothing under the fallback policy, which the fetch application refuses without a gate', async () => {
    const app = createWebApplication()
      .install(Authentication(a => a.addStrategy('Nobody', new NobodyScheme())))
      .install(Authorization(z => z.requireAuthenticatedByDefault()))
      .mount(plain())
    opened.push(app)

    await expect(app.bootstrap()).rejects.toThrow(ErrAuthenticationGateRequired)
  })

  // A probe under an authorized router is the framework's route, not the router's: its own declaration wins.
  it('lets an anonymous router under an authorized group through', async () => {
    const seen: unknown[] = []
    const app = createWebApplication()
      .use(({ server }) => {
        server.onRoute(route => {
          seen.push(route.authorization)
        })
      })
      .mount(
        new Router('/outer').authorize({ roles: ['admin'] }).mount(
          new Router('/inner')
            .authorize({ allowAnonymous: true })
            .get('/')
            .handler(() => 'ok'),
        ),
      )
    opened.push(app)
    await app.bootstrap()

    expect(seen).toEqual([expect.objectContaining({ hasProtection: false, authorizer: undefined })])
    expect((await app.request('/outer/inner')).status).toBe(200)
  })
})
