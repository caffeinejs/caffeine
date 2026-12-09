import { ErrFeatureNotInstalled } from '@caffeinejs/application'
import { Injectable } from '@caffeinejs/di'
import { afterEach, describe, expect, it } from 'vitest'

import { createWebApplication } from '../application.js'
import {
  ErrAuthenticationRequired,
  ErrConfiguration,
  type Guard,
  type GuardInput,
  Guards,
  type HTTPPlugin,
  type HTTPSetupContext,
  Router,
  type WebApplication,
} from '../index.js'
import { adapter } from '../platform/adapter.testkit.js'

/**
 * Scenario: a plugin written against Caffeine alone. An `HTTPPlugin` runs where its `.use(...)` was written, and
 * `context.server` mounts routers and adds hooks where that slot belongs: on a server, or on a router. What a plugin
 * function does in that slot is `plugins.test.ts`'s; a controller's `@Use(...)` is in its own files.
 */

/** A plugin marking every response it covers with `header`. */
function marking(header: string, value = 'yes'): HTTPPlugin {
  return ({ server }) => {
    server.onRequest(ctx => void ctx.header(header, value))
  }
}

/** The error `fn` throws, `undefined` when it does not throw. */
function thrownBy(fn: () => unknown): unknown {
  try {
    fn()
  } catch (err) {
    return err
  }
  return undefined
}

@Injectable()
class DenyGuard implements Guard {
  guard(): boolean {
    return false
  }
}

@Injectable()
class TokenGuard implements Guard {
  guard(input: GuardInput): boolean {
    return input.context.req.header('x-token') === 'ok'
  }
}

@Injectable()
class Greeter {
  greet(): string {
    return 'hello'
  }
}

void [DenyGuard, TokenGuard, Greeter]

/** The simplest plugin: one router, mounted from the plugin. */
const metrics: HTTPPlugin = ({ server }) => {
  server.mount(new Router('/metrics').get('/', () => ({ metrics: true })))
}

/** Mounts `/jobs` wherever it runs. */
const nester: HTTPPlugin = ({ server }) => {
  server.mount(new Router('/jobs').get('/', () => ({ jobs: true })))
}

/** Collects the URL of every route registered after it. */
function collector(seen: string[]): HTTPPlugin {
  return ({ server }) => {
    server.onRoute(route => {
      seen.push(route.url)
    })
  }
}

/** Mounts the routers it was built with, wherever it runs. */
function mounter(...routers: Router<any, any, any, any, any>[]): HTTPPlugin {
  return ({ server }) => {
    server.mount(...routers)
  }
}

describe('HTTPPlugin', () => {
  let app: WebApplication | undefined

  afterEach(async () => {
    await app?.close().catch(() => undefined)
    app = undefined
  })

  it("serves what the plugin mounted, on the application's own server", async () => {
    app = createWebApplication({ adapter: adapter() }).use(metrics)
    await app.bootstrap()

    const res = await app.request('/metrics')
    expect(res.status).toBe(200)
    expect(await res.json()).toEqual({ metrics: true })
  })

  it('hands the plugin the setup context', async () => {
    let seen: HTTPSetupContext | undefined

    app = createWebApplication({ adapter: adapter() }).use(context => {
      seen = context
    })
    await app.bootstrap()

    expect(seen?.container).toBe(app.container)
    expect(seen?.hasFeature('cookie')).toBe(true)
    expect(seen?.hasFeature('nothing')).toBe(false)
  })

  it('refuses the start when the plugin throws ErrFeatureNotInstalled', async () => {
    app = createWebApplication({ adapter: adapter() }).use(({ hasFeature }) => {
      if (!hasFeature('thing')) {
        throw new ErrFeatureNotInstalled('thing', 'Install it: ".install(Thing())"')
      }
    })

    await expect(app.bootstrap()).rejects.toThrow(ErrFeatureNotInstalled)
    app = undefined
  })

  it('serves a router mounted twice on one server once, as app.mount(...) does', async () => {
    const shared = new Router('/shared').get('/', () => ({ shared: true }))

    app = createWebApplication({ adapter: adapter() }).use(({ server }) => {
      server.mount(shared)
      server.mount(shared)
    })
    await app.bootstrap()

    expect((await app.request('/shared')).status).toBe(200)
  })

  // `app.mount(...)` gave the server its groups before any slot ran: compiling the router again for the plugin would
  // register every route twice, and the second registration is refused.
  it('serves a router the application mounted once when a plugin on the same server mounts it again', async () => {
    const shared = new Router('/shared').get('/', () => ({ shared: true }))

    app = createWebApplication({ adapter: adapter() }).mount(shared).use(mounter(shared)) as WebApplication
    await app.bootstrap()

    expect((await app.request('/shared')).status).toBe(200)
  })

  // Nested under another router, it is a second place, not the same one: both are served.
  it('still serves a router where the application nested it when a plugin mounts it at the top', async () => {
    const shared = new Router('/shared').get('/', () => ({ shared: true }))

    app = createWebApplication({ adapter: adapter() })
      .mount(new Router('/outer').mount(shared))
      .use(mounter(shared)) as WebApplication
    await app.bootstrap()

    expect((await app.request('/outer/shared')).status).toBe(200)
    expect((await app.request('/shared')).status).toBe(200)
  })

  it('keeps the group a plugin mounted out of app.routeGroups', async () => {
    app = createWebApplication({ adapter: adapter() }).use(metrics)
    await app.bootstrap()

    expect(app.routeGroups.some(group => group.path === '/metrics')).toBe(false)
  })

  describe('on a listener', () => {
    it('serves on the listener whose l.use(...) installed it, and nowhere else', async () => {
      app = createWebApplication({ adapter: adapter() }).listener('admin', l => l.use(metrics))
      await app.bootstrap()

      const admin = await app.listeners.get('admin')!.request('/metrics')
      expect(admin.status).toBe(200)
      expect(await admin.json()).toEqual({ metrics: true })
      expect((await app.request('/metrics')).status).toBe(404)
    })

    it('serves a router once on the listener that mounts it and whose plugin mounts it again', async () => {
      const shared = new Router('/shared-admin').get('/', () => ({ shared: true }))

      app = createWebApplication({ adapter: adapter() }).listener('admin', l =>
        l.mount(shared).use(mounter(shared)),
      ) as WebApplication
      await app.bootstrap()

      expect((await app.listeners.get('admin')!.request('/shared-admin')).status).toBe(200)
      expect((await app.request('/shared-admin')).status).toBe(404)
    })
  })

  describe('app.use on a server', () => {
    it('stays on the server it was registered on', async () => {
      app = createWebApplication({ adapter: adapter() })
        .listener('admin', l => l.use(marking('x-admin')).mount(new Router('/ops').get('/', () => ({}))))
        .mount(new Router('/own').get('/', () => ({}))) as WebApplication
      await app.bootstrap()

      expect((await app.listeners.get('admin')!.request('/ops')).headers.get('x-admin')).toBe('yes')
      expect((await app.request('/own')).headers.get('x-admin')).toBeNull()
    })

    it('refuses use from a server kept past the slot', async () => {
      let kept: HTTPSetupContext['server'] | undefined
      app = createWebApplication({ adapter: adapter() }).use(({ server }) => {
        kept = server
      })
      await app.bootstrap()

      const err = thrownBy(() => kept!.use(marking('x-late')))
      expect(err).toBeInstanceOf(ErrConfiguration)
      expect((err as ErrConfiguration).code).toBe('ERR_CONFIGURATION')
    })

    // The slot closes on every way out of it: a plugin that kept its server cannot mount after a later one failed.
    it('closes the slot when a later plugin fails', async () => {
      let kept: HTTPSetupContext['server'] | undefined
      app = createWebApplication({ adapter: adapter() })
        .use(({ server }) => {
          kept = server
        })
        .use(() => {
          throw new Error('boom')
        })

      await expect(app.bootstrap()).rejects.toThrow('boom')
      const err = thrownBy(() => kept!.mount(new Router('/late')))
      expect(err).toBeInstanceOf(ErrConfiguration)
      expect((err as ErrConfiguration).code).toBe('ERR_CONFIGURATION')
      app = undefined
    })
  })

  describe('app.mount outside a plugin slot', () => {
    const late = () => new Router('/late').get('/', () => ({}))

    it('lets a plugin function mount', async () => {
      app = createWebApplication({ adapter: adapter() }).use(context => {
        context.server.mount(late())
      })
      await app.bootstrap()

      expect((await app.request('/late')).status).toBe(200)
    })

    it('refuses it from a server kept past the slot', async () => {
      let kept: HTTPSetupContext['server'] | undefined
      app = createWebApplication({ adapter: adapter() }).use(({ server }) => {
        kept = server
      })
      await app.bootstrap()

      const err = thrownBy(() => kept!.mount(late()))
      expect(err).toBeInstanceOf(ErrConfiguration)
      expect((err as ErrConfiguration).code).toBe('ERR_CONFIGURATION')
    })
  })

  describe('on a router', () => {
    it('nests what it mounts under the router, behind its guards', async () => {
      const admin = new Router('/admin')
        .guards([TokenGuard])
        .use(nester)
        .get('/', () => ({ admin: true }))

      app = createWebApplication({ adapter: adapter() }).mount(admin) as WebApplication
      await app.bootstrap()

      expect((await app.request('/admin/jobs')).status).toBe(403)
      const allowed = await app.request('/admin/jobs', { headers: { 'x-token': 'ok' } })
      expect(allowed.status).toBe(200)
      expect(await allowed.json()).toEqual({ jobs: true })
      expect((await app.request('/jobs')).status).toBe(404)
    })

    it('serves what it nests on the server the router is mounted on', async () => {
      const bound = new Router('/admin-ops').use(nester).get('/', () => ({}))

      app = createWebApplication({ adapter: adapter() }).listener('admin', l => l.mount(bound)) as WebApplication
      await app.bootstrap()

      expect((await app.listeners.get('admin')!.request('/admin-ops/jobs')).status).toBe(200)
      expect((await app.request('/admin-ops/jobs')).status).toBe(404)
    })

    it("nests what the router's own plugin mounts, beside what a plugin it uses mounts", async () => {
      const host = new Router('/host')
        .use(({ server }) => {
          server.mount(new Router('/direct').get('/', () => ({ direct: true })))
          server.use(nester)
        })
        .get('/', () => ({}))

      app = createWebApplication({ adapter: adapter() }).mount(host) as WebApplication
      await app.bootstrap()

      expect((await app.request('/host/direct')).status).toBe(200)
      expect((await app.request('/host/jobs')).status).toBe(200)
    })

    it("runs the hooks a plugin adds in front of the router's routes alone, nested groups included", async () => {
      const scoped = new Router('/scoped')
        .use(marking('x-scoped'))
        .get('/', () => ({}))
        .group('/child', child => child.get('/', () => ({})))

      app = createWebApplication({ adapter: adapter() }).mount(
        scoped,
        new Router('/plain').get('/', () => ({})),
      ) as WebApplication
      await app.bootstrap()

      expect((await app.request('/scoped')).headers.get('x-scoped')).toBe('yes')
      expect((await app.request('/scoped/child')).headers.get('x-scoped')).toBe('yes')
      expect((await app.request('/plain')).headers.get('x-scoped')).toBeNull()
    })

    it('nests a router mounted twice once', async () => {
      const fresh = new Router('/fresh').get('/', () => ({ fresh: true }))
      const declared = new Router('/declared').get('/', () => ({ declared: true }))

      const host = new Router('/twice').mount(declared).use(mounter(fresh, fresh, declared))

      app = createWebApplication({ adapter: adapter() }).mount(host) as WebApplication
      await app.bootstrap()

      expect((await app.request('/twice/fresh')).status).toBe(200)
      expect((await app.request('/twice/declared')).status).toBe(200)
    })

    // What a plugin mounts is kept by the application, never written into the router: a router whose plugin mounts a
    // new router each time would otherwise carry both into the second application, and fail there on a duplicate.
    it('starts from what the router declared in every application', async () => {
      const shared = new Router('/every').use(({ server }) => {
        server.mount(new Router('/inner').get('/', () => ({ inner: true })))
      })

      for (let run = 0; run < 2; run++) {
        const each = createWebApplication({ adapter: adapter() }).mount(shared) as WebApplication
        await each.bootstrap()
        expect((await each.request('/every/inner')).status).toBe(200)
        await each.close()
      }
    })

    it("resolves the plugins of a router a server's plugin mounted", async () => {
      app = createWebApplication({ adapter: adapter() }).use(({ server }) => {
        server.mount(new Router('/outer-mounted').use(nester))
      })
      await app.bootstrap()

      expect((await app.request('/outer-mounted/jobs')).status).toBe(200)
    })

    it("closes a router's slot when its plugin fails", async () => {
      let kept: HTTPSetupContext['server'] | undefined
      const failing = new Router('/failing')
        .use(({ server }) => {
          kept = server
        })
        .use(() => {
          throw new Error('router boom')
        })
        .get('/', () => ({}))

      app = createWebApplication({ adapter: adapter() }).mount(failing) as WebApplication

      await expect(app.bootstrap()).rejects.toThrow('router boom')
      const err = thrownBy(() => kept!.mount(new Router('/late')))
      expect(err).toBeInstanceOf(ErrConfiguration)
      expect((err as ErrConfiguration).code).toBe('ERR_CONFIGURATION')
      app = undefined
    })

    // Two plugins can close a loop that no `.mount(...)` call shows. Refused at start-up, naming the loop, rather than
    // walked until the stack runs out.
    it("refuses a loop two routers' plugins close", async () => {
      const a = new Router('/loop-a').get('/', () => ({ a: true }))
      const b = new Router('/loop-b').get('/', () => ({ b: true }))
      a.use(mounter(b))
      b.use(mounter(a))

      app = createWebApplication({ adapter: adapter() }).mount(a) as WebApplication

      await expect(app.bootstrap()).rejects.toThrow(
        /^Cannot nest router "\/loop-a" in itself: "\/loop-a" → "\/loop-b" → "\/loop-a"/,
      )
      app = undefined
    })

    it('refuses a router whose plugin mounts the router itself', async () => {
      const self = new Router('/self').get('/', () => ({ self: true }))
      self.use(mounter(self))

      app = createWebApplication({ adapter: adapter() }).mount(self) as WebApplication

      await expect(app.bootstrap()).rejects.toThrow(/^Cannot nest router "\/self" in itself: "\/self" → "\/self"/)
      app = undefined
    })
  })

  describe('compiled like a mounted router', () => {
    it("denies with the router's own guards", async () => {
      app = createWebApplication({ adapter: adapter() }).use(({ server }) => {
        server.mount(new Router('/closed').guards([DenyGuard]).get('/', () => ({ ok: true })))
      })
      await app.bootstrap()

      expect((await app.request('/closed')).status).toBe(403)
    })

    it('runs the global guards', async () => {
      app = createWebApplication({ adapter: adapter() })
        .install(Guards(g => g.global(TokenGuard)))
        .use(metrics)
      await app.bootstrap()

      expect((await app.request('/metrics')).status).toBe(403)
      expect((await app.request('/metrics', { headers: { 'x-token': 'ok' } })).status).toBe(200)
    })

    it('takes part in the start-up check for a protected route with no authentication configured', async () => {
      app = createWebApplication({ adapter: adapter() }).use(({ server }) => {
        server.mount(new Router('/secret').authorize().get('/', () => ({ ok: true })))
      })

      await expect(app.bootstrap()).rejects.toThrow(ErrAuthenticationRequired)
      app = undefined
    })

    // Registered with every other group, after the whole `.use(...)` loop: a plugin written after the one that
    // mounted still sees the route from its `onRoute` hook, which it would not if the route registered in its slot.
    it("registers after every plugin, so a later plugin's onRoute hook still sees it", async () => {
      const seen: string[] = []

      app = createWebApplication({ adapter: adapter() }).use(metrics).use(collector(seen))
      await app.bootstrap()

      expect(seen).toContain('/metrics')
    })

    it("installs a mounted router's own plugin in front of its routes only", async () => {
      app = createWebApplication({ adapter: adapter() }).use(({ server }) => {
        server.mount(
          new Router('/stamped').use(marking('x-router-plugin')).get('/', () => ({ stamped: true })),
          new Router('/plain').get('/', () => ({ plain: true })),
        )
      })
      await app.bootstrap()

      expect((await app.request('/stamped')).headers.get('x-router-plugin')).toBe('yes')
      expect((await app.request('/plain')).headers.get('x-router-plugin')).toBeNull()
    })

    // Each server a router is mounted on registers its plugins in its own scope: once on each, and once in front of
    // the group there.
    it("registers a router's own plugin on each server it is mounted on", async () => {
      let resolved = 0
      const shared = new Router('/shared')
        .use(context => {
          resolved++
          return marking('x-shared')(context)
        })
        .get('/', () => ({ shared: true }))

      app = createWebApplication({ adapter: adapter() })
        .listener('admin', l => l.use(mounter(shared)))
        .mount(shared) as WebApplication
      await app.bootstrap()

      expect(resolved).toBe(2)
      expect((await app.listeners.get('admin')!.request('/shared')).headers.get('x-shared')).toBe('yes')
      expect((await app.request('/shared')).headers.get('x-shared')).toBe('yes')
    })

    it('flattens nested groups and resolves what the router injected', async () => {
      app = createWebApplication({ adapter: adapter() }).use(({ server }) => {
        server.mount(
          new Router('/outer')
            .inject({ greeter: Greeter })
            .group('/inner', r => r.get('/', (_ctx, deps) => ({ text: deps.greeter.greet() }))),
        )
      })
      await app.bootstrap()

      const res = await app.request('/outer/inner')
      expect(res.status).toBe(200)
      expect(await res.json()).toEqual({ text: 'hello' })
    })

    // A guard used by both an ordinary route and a plugin's must resolve through the one compiler `buildRouting()`
    // built: a singleton guard with no request-scoped dependencies is constructed once.
    it('shares one guard instance with an ordinary route', async () => {
      let constructions = 0

      @Injectable()
      class CountingGuard implements Guard {
        constructor() {
          constructions++
        }

        guard(): boolean {
          return true
        }
      }

      const ordinary = new Router('/ordinary').guards([CountingGuard])
      ordinary.get('/', () => ({ ok: true }))

      app = createWebApplication({ adapter: adapter() })
        .use(({ server }) => {
          server.mount(new Router('/counted').guards([CountingGuard]).get('/', () => ({ ok: true })))
        })
        .mount(ordinary) as WebApplication
      await app.bootstrap()

      expect((await app.request('/counted')).status).toBe(200)
      expect((await app.request('/ordinary')).status).toBe(200)
      expect(constructions).toBe(1)
    })
  })
})
