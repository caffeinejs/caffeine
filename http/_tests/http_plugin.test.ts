import { ErrFeatureNotInstalled, kFeatureName } from '@caffeinejs/application'
import { Injectable } from '@caffeinejs/di'
import { afterEach, describe, expect, it } from 'vitest'

import { createWebApplication } from '../application.js'
import {
  type HTTPPluginFactory,
  type IContext,
  ErrAuthenticationRequired,
  type Guard,
  type GuardInput,
  Guards,
  type HTTPPlugin,
  type HTTPSetupContext,
  type MiddlewareFn,
  Router,
  type WebApplication,
} from '../index.js'
import { adapter } from '../platform/adapter.testkit.js'

/**
 * Scenario: a plugin written against Caffeine alone. An `HTTPPlugin` registers where its `.use(...)` was written, and
 * `context.server` mounts routers and adds middleware where that slot belongs: on a server, or on a router. What a
 * factory returning a plugin does in that slot is `plugins.test.ts`'s; a controller's `@Use(...)` is in its own files.
 */

/** A plugin marking every response it covers with `header`. */
class Marking implements HTTPPlugin {
  readonly #header: string
  readonly #value: string

  constructor(header: string, value = 'yes') {
    this.#header = header
    this.#value = value
  }

  register({ server }: HTTPSetupContext): void {
    server.onRequest(ctx => void ctx.header(this.#header, this.#value))
  }
}

function marking(header: string, value = 'yes') {
  return () => new Marking(header, value)
}

/** A middleware stamping `header` on what it covers. */
function stamp(header: string, value = 'yes'): MiddlewareFn {
  return (ctx, next) => {
    ctx.header(header, value)
    next()
  }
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

/** The simplest plugin: one router, mounted from `register`. */
class Metrics implements HTTPPlugin {
  register({ server }: HTTPSetupContext): void {
    server.mount(new Router('/metrics').get('/', () => ({ metrics: true })))
  }
}

/** Keeps the context it was handed, to call `app` once the slot has closed. */
class Keeper implements HTTPPlugin {
  context: HTTPSetupContext | undefined

  register(context: HTTPSetupContext): void {
    this.context = context
  }
}

/** Mounts `/jobs` wherever it registers. */
class Nester implements HTTPPlugin {
  register({ server }: HTTPSetupContext): void {
    server.mount(new Router('/jobs').get('/', () => ({ jobs: true })))
  }
}

/** Collects the URL of every route registered after it. */
class Collector implements HTTPPlugin {
  constructor(private readonly seen: string[]) {}

  register({ server }: HTTPSetupContext): void {
    server.onRoute(route => {
      this.seen.push(route.url)
    })
  }
}

/** Adds a middleware stamping `header`, under `path` when one is given. */
class Stamping implements HTTPPlugin {
  readonly #header: string
  readonly #path: string | string[] | undefined

  constructor(header: string, path?: string | string[]) {
    this.#header = header
    this.#path = path
  }

  register({ server }: HTTPSetupContext): void {
    if (this.#path === undefined) {
      server.use(stamp(this.#header))
    } else {
      server.use(this.#path, stamp(this.#header))
    }
  }
}

/** Adds a middleware from a factory, counting its calls and keeping the context it was handed. */
class Building implements HTTPPlugin {
  calls = 0
  seen: HTTPSetupContext | undefined

  register({ server }: HTTPSetupContext): void {
    server.useFn(context => {
      this.calls++
      this.seen = context
      return stamp('x-built')
    })
  }
}

/** Mounts the routers it was built with, wherever it registers. */
class Mounter implements HTTPPlugin {
  readonly #routers: Router<any, any, any, any, any>[]

  constructor(...routers: Router<any, any, any, any, any>[]) {
    this.#routers = routers
  }

  register({ server }: HTTPSetupContext): void {
    server.mount(...this.#routers)
  }
}

describe('HTTPPlugin', () => {
  let app: WebApplication | undefined

  afterEach(async () => {
    await app?.close().catch(() => undefined)
    app = undefined
  })

  it("serves what register() mounted, on the application's own server", async () => {
    app = createWebApplication({ adapter: adapter() }).useFn(() => new Metrics())
    await app.bootstrap()

    const res = await app.request('/metrics')
    expect(res.status).toBe(200)
    expect(await res.json()).toEqual({ metrics: true })
  })

  it('hands register() the setup context the factory got', async () => {
    let seen: HTTPSetupContext | undefined

    class Probe implements HTTPPlugin {
      register(context: HTTPSetupContext): void {
        seen = context
      }
    }

    app = createWebApplication({ adapter: adapter() }).useFn(() => new Probe())
    await app.bootstrap()

    expect(seen?.container).toBe(app.container)
    expect(seen?.hasFeature('cookie')).toBe(true)
    expect(seen?.hasFeature('nothing')).toBe(false)
  })

  it('refuses the start when register() throws ErrFeatureNotInstalled, as a useFn factory does', async () => {
    class NeedsThing implements HTTPPlugin {
      register({ hasFeature }: HTTPSetupContext): void {
        if (!hasFeature('thing')) {
          throw new ErrFeatureNotInstalled('thing', 'Install it: ".install(Thing())"')
        }
      }
    }

    app = createWebApplication({ adapter: adapter() }).useFn(() => new NeedsThing())

    await expect(app.bootstrap()).rejects.toThrow(ErrFeatureNotInstalled)
    app = undefined
  })

  it('lets a useFn factory mount from context.server and still return its plugin', async () => {
    app = createWebApplication({ adapter: adapter() }).useFn(context => {
      context.server.mount(new Router('/from-factory').get('/', () => ({ ok: true })))
      return new Marking('x-marked')
    })
    await app.bootstrap()

    const res = await app.request('/from-factory')
    expect(res.status).toBe(200)
    expect(res.headers.get('x-marked')).toBe('yes')
  })

  it('serves a router mounted twice on one server once, as app.mount(...) does', async () => {
    const shared = new Router('/shared').get('/', () => ({ shared: true }))

    class Twice implements HTTPPlugin {
      register({ server }: HTTPSetupContext): void {
        server.mount(shared)
        server.mount(shared)
      }
    }

    app = createWebApplication({ adapter: adapter() }).useFn(() => new Twice())
    await app.bootstrap()

    expect((await app.request('/shared')).status).toBe(200)
  })

  // `app.mount(...)` gave the server its groups before any slot ran: compiling the router again for the plugin would
  // register every route twice, and the second registration is refused.
  it('serves a router the application mounted once when a plugin on the same server mounts it again', async () => {
    const shared = new Router('/shared').get('/', () => ({ shared: true }))

    app = createWebApplication({ adapter: adapter() })
      .mount(shared)
      .useFn(() => new Mounter(shared)) as WebApplication
    await app.bootstrap()

    expect((await app.request('/shared')).status).toBe(200)
  })

  // Nested under another router, it is a second place, not the same one: both are served.
  it('still serves a router where the application nested it when a plugin mounts it at the top', async () => {
    const shared = new Router('/shared').get('/', () => ({ shared: true }))

    app = createWebApplication({ adapter: adapter() })
      .mount(new Router('/outer').mount(shared))
      .useFn(() => new Mounter(shared)) as WebApplication
    await app.bootstrap()

    expect((await app.request('/outer/shared')).status).toBe(200)
    expect((await app.request('/shared')).status).toBe(200)
  })

  it('keeps the group a plugin mounted out of app.routeGroups', async () => {
    app = createWebApplication({ adapter: adapter() }).useFn(() => new Metrics())
    await app.bootstrap()

    expect(app.routeGroups.some(group => group.path === '/metrics')).toBe(false)
  })

  it('types an HTTPPlugin factory as what .useFn(...) takes on a server and on a router', () => {
    const factory: HTTPPluginFactory = () => new Metrics()

    const typed = createWebApplication({ adapter: adapter() })
      .useFn(factory)
      .listener('admin', l => l.useFn(factory))
    new Router('/typed').useFn(factory)
    new Router('/typed-bound').useFn(factory)

    expect(typeof typed.bootstrap).toBe('function')
  })

  describe('on a listener', () => {
    it('serves on the listener whose l.use(...) installed it, and nowhere else', async () => {
      app = createWebApplication({ adapter: adapter() }).listener('admin', l => l.useFn(() => new Metrics()))
      await app.bootstrap()

      const admin = await app.listeners.get('admin')!.request('/metrics')
      expect(admin.status).toBe(200)
      expect(await admin.json()).toEqual({ metrics: true })
      expect((await app.request('/metrics')).status).toBe(404)
    })

    it('serves a router once on the listener that mounts it and whose plugin mounts it again', async () => {
      const shared = new Router('/shared-admin').get('/', () => ({ shared: true }))

      app = createWebApplication({ adapter: adapter() }).listener('admin', l =>
        l.mount(shared).useFn(() => new Mounter(shared)),
      ) as WebApplication
      await app.bootstrap()

      expect((await app.listeners.get('admin')!.request('/shared-admin')).status).toBe(200)
      expect((await app.request('/shared-admin')).status).toBe(404)
    })
  })

  describe('app.use and app.useFn on a server', () => {
    it("adds middleware after the application's own", async () => {
      const order =
        (value: string): MiddlewareFn =>
        (ctx, next) => {
          ctx.header('x-order', value, { append: true })
          next()
        }

      class Ordered implements HTTPPlugin {
        register({ server }: HTTPSetupContext): void {
          server.use(order('plugin'))
        }
      }

      app = createWebApplication({ adapter: adapter() })
        .use(order('app'))
        .useFn(() => new Ordered())
        .mount(new Router('/order').get('/', () => ({}))) as WebApplication
      await app.bootstrap()

      expect((await app.request('/order')).headers.get('x-order')).toBe('app, plugin')
    })

    it('stays on the server it was registered on', async () => {
      app = createWebApplication({ adapter: adapter() })
        .listener('admin', l => l.useFn(() => new Stamping('x-admin')).mount(new Router('/ops').get('/', () => ({}))))
        .mount(new Router('/own').get('/', () => ({}))) as WebApplication
      await app.bootstrap()

      expect((await app.listeners.get('admin')!.request('/ops')).headers.get('x-admin')).toBe('yes')
      expect((await app.request('/own')).headers.get('x-admin')).toBeNull()
    })

    it("matches a path of the server's own and takes a request hook point", async () => {
      class Hooked implements HTTPPlugin {
        register({ server }: HTTPSetupContext): void {
          server.use('/only', stamp('x-hooked'), { hook: 'onBeforeHandler' })
        }
      }

      app = createWebApplication({ adapter: adapter() })
        .useFn(() => new Hooked())
        .mount(
          new Router('/only').get('/', () => ({})),
          new Router('/other').get('/', () => ({})),
        ) as WebApplication
      await app.bootstrap()

      expect((await app.request('/only')).headers.get('x-hooked')).toBe('yes')
      expect((await app.request('/other')).headers.get('x-hooked')).toBeNull()
    })

    it('builds a useFn middleware once', async () => {
      const building = new Building()
      app = createWebApplication({ adapter: adapter() })
        .useFn(() => building)
        .mount(new Router('/built').get('/', () => ({}))) as WebApplication
      await app.bootstrap()

      expect((await app.request('/built')).headers.get('x-built')).toBe('yes')
      expect(building.calls).toBe(1)
      expect(() => building.seen!.server.mount(new Router('/late'))).toThrow(/^Cannot call "server\.mount" here/)
    })

    it('refuses use and useFn from a context kept past the slot', async () => {
      const keeper = new Keeper()
      app = createWebApplication({ adapter: adapter() }).useFn(() => keeper)
      await app.bootstrap()

      expect(() => keeper.context!.server.use(stamp('x-late'))).toThrow(/^Cannot call "server\.use" here/)
      expect(() => keeper.context!.server.useFn(() => stamp('x-late'))).toThrow(/^Cannot call "server\.useFn" here/)
    })

    // The slot closes on every way out of it: a plugin that kept its context cannot mount after a later one failed.
    it('closes the slot when a later plugin fails', async () => {
      const keeper = new Keeper()
      app = createWebApplication({ adapter: adapter() })
        .useFn(() => keeper)
        .useFn(() => {
          throw new Error('boom')
        })

      await expect(app.bootstrap()).rejects.toThrow('boom')
      expect(() => keeper.context!.server.mount(new Router('/late'))).toThrow(/^Cannot call "server\.mount" here/)
      app = undefined
    })
  })

  describe('app.mount outside a plugin slot', () => {
    const late = () => new Router('/late').get('/', () => ({}))

    it('lets a middleware factory mount', async () => {
      app = createWebApplication({ adapter: adapter() }).useFn(context => {
        context.server.mount(late())
        return (_ctx: IContext, next: () => void) => next()
      })
      await app.bootstrap()

      expect((await app.request('/late')).status).toBe(200)
    })

    it('refuses it from a context kept past the slot', async () => {
      const keeper = new Keeper()
      app = createWebApplication({ adapter: adapter() }).useFn(() => keeper)
      await app.bootstrap()

      expect(() => keeper.context!.server.mount(late())).toThrow(/^Cannot call "server\.mount" here/)
    })
  })

  describe('on a router', () => {
    it('nests what it mounts under the router, behind its guards', async () => {
      const admin = new Router('/admin')
        .guards([TokenGuard])
        .useFn(() => new Nester())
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
      const bound = new Router('/admin-ops').useFn(() => new Nester()).get('/', () => ({}))

      app = createWebApplication({ adapter: adapter() }).listener('admin', l => l.mount(bound)) as WebApplication
      await app.bootstrap()

      expect((await app.listeners.get('admin')!.request('/admin-ops/jobs')).status).toBe(200)
      expect((await app.request('/admin-ops/jobs')).status).toBe(404)
    })

    it("nests what the router's own factory mounts", async () => {
      const host = new Router('/host')
        .useFn(({ server }) => {
          server.mount(new Router('/direct').get('/', () => ({ direct: true })))
          return new Nester()
        })
        .get('/', () => ({}))

      app = createWebApplication({ adapter: adapter() }).mount(host) as WebApplication
      await app.bootstrap()

      expect((await app.request('/host/direct')).status).toBe(200)
      expect((await app.request('/host/jobs')).status).toBe(200)
    })

    it("runs use middleware in front of the router's routes alone, nested groups included", async () => {
      const scoped = new Router('/scoped')
        .useFn(() => new Stamping('x-scoped'))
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

    it('matches a path relative to the router', async () => {
      const relative = new Router('/rel')
        .useFn(() => new Stamping('x-rel', ['/jobs', 'tasks']))
        .get('/jobs', () => ({}))
        .get('/tasks', () => ({}))
        .get('/other', () => ({}))

      app = createWebApplication({ adapter: adapter() }).mount(relative) as WebApplication
      await app.bootstrap()

      expect((await app.request('/rel/jobs')).headers.get('x-rel')).toBe('yes')
      expect((await app.request('/rel/tasks')).headers.get('x-rel')).toBe('yes')
      expect((await app.request('/rel/other')).headers.get('x-rel')).toBeNull()
    })

    // One router nested under two parents is one plugin resolution, with a relative path that starts at a different
    // place in each group.
    it('rebases under each parent a router is nested in', async () => {
      const child = new Router('/child')
        .useFn(() => new Stamping('x-child', '/x'))
        .get('/x', () => ({}))
        .get('/y', () => ({}))

      app = createWebApplication({ adapter: adapter() }).mount(
        new Router('/a').mount(child),
        new Router('/b').mount(child),
      ) as WebApplication
      await app.bootstrap()

      expect((await app.request('/a/child/x')).headers.get('x-child')).toBe('yes')
      expect((await app.request('/b/child/x')).headers.get('x-child')).toBe('yes')
      expect((await app.request('/a/child/y')).headers.get('x-child')).toBeNull()
    })

    it("builds a router's useFn middleware once", async () => {
      const building = new Building()
      const built = new Router('/built')
        .useFn(() => building)
        .get('/', () => ({}))
        .group('/child', child => child.get('/', () => ({})))

      app = createWebApplication({ adapter: adapter() }).mount(built) as WebApplication
      await app.bootstrap()

      expect((await app.request('/built')).headers.get('x-built')).toBe('yes')
      expect((await app.request('/built/child')).headers.get('x-built')).toBe('yes')
      expect(building.calls).toBe(1)
      expect(() => building.seen!.server.mount(new Router('/late'))).toThrow(/^Cannot call "server\.mount" here/)
    })

    it('nests a router mounted twice once', async () => {
      const fresh = new Router('/fresh').get('/', () => ({ fresh: true }))
      const declared = new Router('/declared').get('/', () => ({ declared: true }))

      class Twice implements HTTPPlugin {
        register({ server }: HTTPSetupContext): void {
          server.mount(fresh, fresh, declared)
        }
      }

      const host = new Router('/twice').mount(declared).useFn(() => new Twice())

      app = createWebApplication({ adapter: adapter() }).mount(host) as WebApplication
      await app.bootstrap()

      expect((await app.request('/twice/fresh')).status).toBe(200)
      expect((await app.request('/twice/declared')).status).toBe(200)
    })

    // What a plugin mounts is kept by the application, never written into the router: a router whose plugin mounts a
    // new router each time would otherwise carry both into the second application, and fail there on a duplicate.
    it('starts from what the router declared in every application', async () => {
      class FreshNester implements HTTPPlugin {
        register({ server }: HTTPSetupContext): void {
          server.mount(new Router('/inner').get('/', () => ({ inner: true })))
        }
      }

      const shared = new Router('/every').useFn(() => new FreshNester())

      for (let run = 0; run < 2; run++) {
        const each = createWebApplication({ adapter: adapter() }).mount(shared) as WebApplication
        await each.bootstrap()
        expect((await each.request('/every/inner')).status).toBe(200)
        await each.close()
      }
    })

    it("resolves the plugins of a router a server's plugin mounted", async () => {
      class Outer implements HTTPPlugin {
        register({ server }: HTTPSetupContext): void {
          server.mount(new Router('/outer-mounted').useFn(() => new Nester()))
        }
      }

      app = createWebApplication({ adapter: adapter() }).useFn(() => new Outer())
      await app.bootstrap()

      expect((await app.request('/outer-mounted/jobs')).status).toBe(200)
    })

    it("closes a router's slot when its plugin fails", async () => {
      const keeper = new Keeper()
      const failing = new Router('/failing')
        .useFn(() => keeper)
        .useFn(() => {
          throw new Error('router boom')
        })
        .get('/', () => ({}))

      app = createWebApplication({ adapter: adapter() }).mount(failing) as WebApplication

      await expect(app.bootstrap()).rejects.toThrow('router boom')
      expect(() => keeper.context!.server.mount(new Router('/late'))).toThrow(/^Cannot call "server\.mount" here/)
      app = undefined
    })

    it('refuses a feature on a router', () => {
      expect(() => new Router('/x').use({ [kFeatureName]: 'probe' } as never)).toThrow(
        /^Cannot register feature "probe" with use\(\.\.\.\): a feature is not a server plugin/,
      )
    })

    // Two plugins can close a loop that no `.mount(...)` call shows. Refused at start-up, naming the loop, rather than
    // walked until the stack runs out.
    it("refuses a loop two routers' plugins close", async () => {
      const a = new Router('/loop-a').get('/', () => ({ a: true }))
      const b = new Router('/loop-b').get('/', () => ({ b: true }))
      a.useFn(() => new Mounter(b))
      b.useFn(() => new Mounter(a))

      app = createWebApplication({ adapter: adapter() }).mount(a) as WebApplication

      await expect(app.bootstrap()).rejects.toThrow(
        /^Cannot nest router "\/loop-a" in itself: "\/loop-a" → "\/loop-b" → "\/loop-a"/,
      )
      app = undefined
    })

    it('refuses a router whose plugin mounts the router itself', async () => {
      const self = new Router('/self').get('/', () => ({ self: true }))
      self.useFn(() => new Mounter(self))

      app = createWebApplication({ adapter: adapter() }).mount(self) as WebApplication

      await expect(app.bootstrap()).rejects.toThrow(/^Cannot nest router "\/self" in itself: "\/self" → "\/self"/)
      app = undefined
    })
  })

  describe('compiled like a mounted router', () => {
    it("denies with the router's own guards", async () => {
      class Guarded implements HTTPPlugin {
        register({ server }: HTTPSetupContext): void {
          server.mount(new Router('/closed').guards([DenyGuard]).get('/', () => ({ ok: true })))
        }
      }

      app = createWebApplication({ adapter: adapter() }).useFn(() => new Guarded())
      await app.bootstrap()

      expect((await app.request('/closed')).status).toBe(403)
    })

    it('runs the global guards', async () => {
      app = createWebApplication({ adapter: adapter() })
        .install(Guards(g => g.global(TokenGuard)))
        .useFn(() => new Metrics())
      await app.bootstrap()

      expect((await app.request('/metrics')).status).toBe(403)
      expect((await app.request('/metrics', { headers: { 'x-token': 'ok' } })).status).toBe(200)
    })

    it('takes part in the start-up check for a protected route with no authentication configured', async () => {
      class Secret implements HTTPPlugin {
        register({ server }: HTTPSetupContext): void {
          server.mount(new Router('/secret').authorize().get('/', () => ({ ok: true })))
        }
      }

      app = createWebApplication({ adapter: adapter() }).useFn(() => new Secret())

      await expect(app.bootstrap()).rejects.toThrow(ErrAuthenticationRequired)
      app = undefined
    })

    // Registered with every other group, after the whole `.use(...)` loop: a plugin written after the one that
    // mounted still sees the route from its `onRoute` hook, which it would not if the route registered in its slot.
    it("registers after every plugin, so a later plugin's onRoute hook still sees it", async () => {
      const seen: string[] = []

      app = createWebApplication({ adapter: adapter() })
        .useFn(() => new Metrics())
        .useFn(() => new Collector(seen))
      await app.bootstrap()

      expect(seen).toContain('/metrics')
    })

    it("installs a mounted router's own plugin in front of its routes only", async () => {
      class Stamped implements HTTPPlugin {
        register({ server }: HTTPSetupContext): void {
          server.mount(
            new Router('/stamped').useFn(marking('x-router-plugin')).get('/', () => ({ stamped: true })),
            new Router('/plain').get('/', () => ({ plain: true })),
          )
        }
      }

      app = createWebApplication({ adapter: adapter() }).useFn(() => new Stamped())
      await app.bootstrap()

      expect((await app.request('/stamped')).headers.get('x-router-plugin')).toBe('yes')
      expect((await app.request('/plain')).headers.get('x-router-plugin')).toBeNull()
    })

    // Each server a router is mounted on registers its plugins in its own scope: once on each, and once in front of
    // the group there.
    it("registers a router's own plugin on each server it is mounted on", async () => {
      let resolved = 0
      const shared = new Router('/shared')
        .useFn(() => {
          resolved++
          return new Marking('x-shared')
        })
        .get('/', () => ({ shared: true }))

      class Sharing implements HTTPPlugin {
        register({ server }: HTTPSetupContext): void {
          server.mount(shared)
        }
      }

      app = createWebApplication({ adapter: adapter() })
        .listener('admin', l => l.useFn(() => new Sharing()))
        .mount(shared) as WebApplication
      await app.bootstrap()

      expect(resolved).toBe(2)
      expect((await app.listeners.get('admin')!.request('/shared')).headers.get('x-shared')).toBe('yes')
      expect((await app.request('/shared')).headers.get('x-shared')).toBe('yes')
    })

    it('flattens nested groups and resolves what the router injected', async () => {
      class Nested implements HTTPPlugin {
        register({ server }: HTTPSetupContext): void {
          server.mount(
            new Router('/outer')
              .inject({ greeter: Greeter })
              .group('/inner', r => r.get('/', (_ctx, deps) => ({ text: deps.greeter.greet() }))),
          )
        }
      }

      app = createWebApplication({ adapter: adapter() }).useFn(() => new Nested())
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

      class Counted implements HTTPPlugin {
        register({ server }: HTTPSetupContext): void {
          server.mount(new Router('/counted').guards([CountingGuard]).get('/', () => ({ ok: true })))
        }
      }

      const ordinary = new Router('/ordinary').guards([CountingGuard])
      ordinary.get('/', () => ({ ok: true }))

      app = createWebApplication({ adapter: adapter() })
        .useFn(() => new Counted())
        .mount(ordinary) as WebApplication
      await app.bootstrap()

      expect((await app.request('/counted')).status).toBe(200)
      expect((await app.request('/ordinary')).status).toBe(200)
      expect(constructions).toBe(1)
    })
  })
})
