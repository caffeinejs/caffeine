import { $i, CaffeineIoC, contextKey, Scopes, token, type Provider } from '@caffeinejs/di'
import { afterEach, describe, expect, it } from 'vitest'

import { createWebApplication, type WebApplication } from './application.js'
import type { IContext } from './context.js'
import { ErrConfiguration } from './core/error/common.js'
import { HookRegistration, type HookBatch } from './core/lifecycle/batch.js'
import { findMyWayMatcher } from './core/matcher/find_my_way.js'
import type { MiddlewareFn } from './core/middleware/middleware.js'
import { useEntry } from './core/middleware/use_list.js'
import { Router } from './core/routing/programmatic/programmatic.js'
import { adapter } from './platform/adapter.testkit.js'
import type { HTTPPlugin, HTTPPluginFactory, HTTPSetupContext } from './plugin.js'
import { PluginSlot } from './plugin_slot.js'

const kit = {} as HTTPSetupContext
const noop = (): void => undefined

describe('PluginSlot', () => {
  // A hook added after the slot closed would never be installed: refused so the plugin finds out.
  it('refuses a hook outside the slot', () => {
    expect(() => new PluginSlot().onRequest(() => undefined)).toThrow(ErrConfiguration)
  })

  it('adds a hook to the batch of the entry that is running', async () => {
    const slot = new PluginSlot()
    const hook = (): void => undefined

    const batches: HookBatch[] = []
    await slot.resolve(
      [useEntry(undefined, new HookRegistration('onBeforeHandler', hook), undefined, false)],
      { ...kit, server: slot },
      'here',
      batch => batches.push(batch),
    )

    expect(batches.map(batch => batch.request.onBeforeHandler)).toEqual([[hook]])
  })

  // Every request hook but `onSend` and `onError` has one function type: a method wired to another point would still
  // compile.
  it('adds each hook at the point its method names', async () => {
    const slot = new PluginSlot()
    const hooks = {
      onRequest: () => undefined,
      onBeforeHandler: () => undefined,
      onSend: () => undefined,
      onResponse: () => undefined,
      onError: () => undefined,
      onRequestAborted: () => undefined,
      onRequestEnd: () => undefined,
      onRoute: () => undefined,
      onReady: () => undefined,
      onClose: () => undefined,
    }

    const batches: HookBatch[] = []
    await slot.resolve(
      [
        useEntry(
          undefined,
          ({ server }: HTTPSetupContext) => {
            server
              .onRequest(hooks.onRequest)
              .onBeforeHandler(hooks.onBeforeHandler)
              .onSend(hooks.onSend)
              .onResponse(hooks.onResponse)
              .onError(hooks.onError)
              .onRequestAborted(hooks.onRequestAborted)
              .onRequestEnd(hooks.onRequestEnd)
              .onRoute(hooks.onRoute)
              .onReady(hooks.onReady)
              .onClose(hooks.onClose)
          },
          undefined,
          true,
        ),
      ],
      { ...kit, server: slot },
      'here',
      batch => batches.push(batch),
    )

    expect(batches).toHaveLength(1)
    expect({
      request: batches[0]!.request,
      onRoute: batches[0]!.onRoute,
      onReady: batches[0]!.onReady,
      onClose: batches[0]!.onClose,
    }).toEqual({
      request: {
        onRequest: [hooks.onRequest],
        onBeforeHandler: [hooks.onBeforeHandler],
        onSend: [hooks.onSend],
        onResponse: [hooks.onResponse],
        onError: [hooks.onError],
        onRequestAborted: [hooks.onRequestAborted],
        onRequestEnd: [hooks.onRequestEnd],
      },
      onRoute: [hooks.onRoute],
      onReady: [hooks.onReady],
      onClose: [hooks.onClose],
    })
  })

  // A useFn factory hands back a middleware, a plugin or nothing: anything else is refused at start-up, naming where.
  it('refuses a useFn factory that returns something else, naming where', async () => {
    const slot = new PluginSlot()

    const outcome = await slot
      .resolve([useEntry(undefined, () => 42, undefined, true)], kit, 'on listener "admin"', noop)
      .catch((err: unknown) => err)

    expect((outcome as Error).message.split('\n')[0]).toBe(
      'Cannot use what the useFn factory returned on listener "admin": it returned a number, not a middleware, a plugin or nothing',
    )
  })

  // Each entry's server is open for its own start-up alone: one kept by an earlier entry is refused during a later
  // one's, though the slot is still open.
  it("refuses an earlier plugin's server while a later plugin registers", async () => {
    const slot = new PluginSlot()
    let kept: HTTPSetupContext['server'] | undefined

    const outcome = await slot
      .resolve(
        [
          useEntry(
            undefined,
            ({ server }: HTTPSetupContext) => {
              kept = server
            },
            undefined,
            true,
          ),
          useEntry(undefined, { register: () => void kept!.mount() }, undefined, false),
        ],
        { ...kit, server: slot },
        'here',
        noop,
      )
      .catch((err: unknown) => err)

    expect((outcome as Error).message.split('\n')[0]).toBe(
      'Cannot call "server.mount" here: a plugin\'s server operations are open only while it registers',
    )
  })

  // The identity is the server's, set before the slot opens; the prefix is the slot's own.
  it("reports its server's identity and its own prefix", () => {
    const slot = new PluginSlot('/r')
    slot.forServer({
      name: 'admin',
      basePath: '/api',
      matcher: findMyWayMatcher,
      address: () => undefined,
      contextKey: contextKey<IContext>('test'),
    })

    expect({ name: slot.name, basePath: slot.basePath, prefix: slot.prefix, address: slot.address }).toEqual({
      name: 'admin',
      basePath: '/api',
      prefix: '/r',
      address: undefined,
    })
  })

  it('refuses to report a server before it belongs to one', () => {
    expect(() => new PluginSlot().basePath).toThrow(
      'Cannot read the server of a plugin slot: the slot belongs to no server yet',
    )
  })
})

describe('what use() resolves at start-up', () => {
  let app: WebApplication<any, any, any> | undefined
  const trace: string[] = []
  let constructions = 0
  let registrations = 0

  afterEach(async () => {
    await app?.close()
    app = undefined
    trace.length = 0
    constructions = 0
    registrations = 0
  })

  const step = (name: string) => (): void => void trace.push(name)
  const mw =
    (name: string): MiddlewareFn =>
    (_ctx, next) => {
      trace.push(name)
      next()
    }
  const closing = (name: string): HTTPPlugin => ({ register: ({ server }) => void server.onClose(step(name)) })
  const hooking = (name: string): HTTPPlugin => ({
    register({ server }) {
      server.onRequest(step(name))
    },
  })
  const pong = () => new Router('/m').get('/', () => 'm')

  class Stamp {
    register({ server }: HTTPSetupContext): void {
      server.onRequest(ctx => void ctx.header('x-stamp', 'class'))
    }
  }

  class Counted {
    constructor() {
      constructions++
    }

    register(): void {
      registrations++
    }
  }

  class Tag {}

  class Watching {
    constructor(readonly tag: Provider<Tag>) {}

    register(): void {
      registrations++
    }
  }

  class Bare {
    readonly value = 1
  }

  class Both {
    register({ server }: HTTPSetupContext): void {
      server.onRoute(route => void trace.push(route.url))
    }

    handle(ctx: IContext, next: () => void): void {
      ctx.header('x-handled', '1')
      next()
    }
  }

  class Mounter {
    register({ server }: HTTPSetupContext): void {
      server.mount(pong())
    }
  }

  function newApp(configure: (container: CaffeineIoC) => void = () => {}): WebApplication<any, any, any> {
    const container = new CaffeineIoC()
    configure(container)
    const created = createWebApplication({ adapter: adapter(), container }).mount(
      new Router('/x').get('/', () => 'x'),
      new Router('/a').get('/', () => 'a'),
      new Router('/b').get('/', () => 'b'),
    )
    app = created
    return created
  }

  async function firstLine(booting: Promise<unknown>): Promise<string> {
    const outcome = await booting.then(
      () => undefined,
      (err: unknown) => err,
    )
    return (outcome as Error).message.split('\n')[0]!
  }

  it('resolves a plugin class through the container and runs its register', async () => {
    const a = newApp(container => container.bind(Stamp, t => t.toClass(Stamp))).use(Stamp)
    await a.bootstrap()

    expect((await a.request('/x')).headers.get('x-stamp')).toBe('class')
  })

  // An editor implementing `HTTPPlugin` writes `register` as a field: used by class, it still registers.
  it('resolves a plugin class whose register is a field', async () => {
    class FieldStamp {
      register = ({ server }: HTTPSetupContext): void => {
        server.onRequest(ctx => void ctx.header('x-stamp', 'field'))
      }
    }
    const a = newApp(container => container.bind(FieldStamp, t => t.toClass(FieldStamp))).use(FieldStamp)
    await a.bootstrap()

    const res = await a.request('/x')
    expect({ status: res.status, stamp: res.headers.get('x-stamp') }).toEqual({ status: 200, stamp: 'field' })
  })

  // A parameter whose name starts with "class" is still a function's parameter. Built at run time, so its source keeps
  // the arrow as written, without the parentheses a compiler may add.
  it('runs an arrow function whose parameter is named like a class as a middleware', async () => {
    // oxlint-disable-next-line no-implied-eval -- a compiled arrow's source no longer shows how it was written
    const arrow = Function("return classification => classification.body('classified')")() as MiddlewareFn
    const a = newApp().use(arrow)
    await a.bootstrap()

    const res = await a.request('/x')
    expect({ status: res.status, text: await res.text() }).toEqual({ status: 200, text: 'classified' })
  })

  // A middleware may write `handle` as a field too: bound per request, it is still resolved per request.
  it('resolves a request-scoped middleware whose handle is a field per request', async () => {
    let built = 0
    class FieldAudit {
      readonly id = ++built
      handle = (ctx: IContext, next: () => void): void => {
        ctx.header('x-audit', String(this.id))
        next()
      }
    }
    const kAudit = token<FieldAudit>('field-audit')
    const a = newApp(container => container.bind(kAudit, t => t.toClass(FieldAudit).lifetime(Scopes.REQUEST))).use(
      kAudit,
    )
    await a.bootstrap()

    const first = await a.request('/x')
    const second = await a.request('/x')
    expect([first.headers.get('x-audit'), second.headers.get('x-audit')]).toEqual(['1', '2'])
    expect([first.status, second.status]).toEqual([200, 200])
  })

  it('registers a singleton whose register is a field and whose dependency is request-scoped', async () => {
    class FieldWatching {
      constructor(readonly tag: Provider<Tag>) {}

      register = (): void => {
        registrations++
      }
    }
    const a = newApp(container => {
      container.bind(Tag, t => t.toSelf().lifetime(Scopes.REQUEST))
      container.bind(FieldWatching, t => t.toSelf([$i.provide(Tag)]))
    }).use(FieldWatching)
    await a.bootstrap()

    expect(registrations).toBe(1)
  })

  // A singleton made by a factory has no class to read: it is built once all the same, and read at start-up.
  it('runs register of a singleton bound by token to a factory whose dependency is request-scoped', async () => {
    const kWatching = token<HTTPPlugin & { tag: Provider<Tag> }>('watching')
    const a = newApp(container => {
      container.bind(Tag, t => t.toSelf().lifetime(Scopes.REQUEST))
      container.bind(kWatching, t =>
        t.toFunction(
          (tag: Provider<Tag>) => ({
            tag,
            register: (): void => {
              registrations++
            },
          }),
          [$i.provide(Tag)],
        ),
      )
    }).use(kWatching)
    await a.bootstrap()

    expect(registrations).toBe(1)
  })

  // A singleton is built once, so one with a handle method and a request-scoped dependency is read at start-up too.
  it('runs both members of a singleton whose register is a field, handle a method and dependency request-scoped', async () => {
    class FieldBoth {
      constructor(readonly tag: Provider<Tag>) {}

      register = (): void => {
        registrations++
      }

      handle(ctx: IContext, next: () => void): void {
        ctx.header('x-both', '1')
        next()
      }
    }
    const a = newApp(container => {
      container.bind(Tag, t => t.toSelf().lifetime(Scopes.REQUEST))
      container.bind(FieldBoth, t => t.toSelf([$i.provide(Tag)]))
    }).use(FieldBoth)
    await a.bootstrap()

    const res = await a.request('/x')
    expect({ registrations, both: res.headers.get('x-both') }).toEqual({ registrations: 1, both: '1' })
  })

  it('resolves a plugin by key', async () => {
    const kStamp = token<Stamp>('stamp')
    const a = newApp(container => container.bind(kStamp, t => t.toClass(Stamp))).use(kStamp)
    await a.bootstrap()

    expect((await a.request('/x')).headers.get('x-stamp')).toBe('class')
  })

  it('registers a singleton once per place on one instance', async () => {
    const shared = new Router('/r').use(Counted).get('/', () => 'r')
    const a = newApp(container => container.bind(Counted, t => t.toClass(Counted).lifetime(Scopes.SINGLETON))).mount(
      new Router('/one').mount(shared),
      new Router('/two').mount(shared),
    )
    await a.bootstrap()

    expect({ constructions, registrations }).toEqual({ constructions: 1, registrations: 2 })
  })

  it('builds a transient once per place', async () => {
    const shared = new Router('/r').use(Counted).get('/', () => 'r')
    const a = newApp(container => container.bind(Counted, t => t.toClass(Counted).lifetime(Scopes.TRANSIENT))).mount(
      new Router('/one').mount(shared),
      new Router('/two').mount(shared),
    )
    await a.bootstrap()

    expect({ constructions, registrations }).toEqual({ constructions: 2, registrations: 2 })
  })

  it('refuses a request-scoped plugin class at start-up', async () => {
    const a = newApp(container => container.bind(Counted, t => t.toClass(Counted).lifetime(Scopes.REQUEST))).use(
      Counted,
    )

    expect(await firstLine(a.bootstrap())).toBe(
      'Cannot run "register" of class "Counted" on the application\'s own server: it is bound per request, and a plugin registers once at start-up',
    )
  })

  it('resolves a singleton plugin whose dependency is request-scoped', async () => {
    const a = newApp(container => {
      container.bind(Tag, t => t.toSelf().lifetime(Scopes.REQUEST))
      container.bind(Watching, t => t.toSelf([$i.provide(Tag)]))
    }).use(Watching)
    await a.bootstrap()

    expect(registrations).toBe(1)
  })

  it('refuses a resolved value with neither member', async () => {
    const kBare = token<Bare>('bare')
    const a = newApp(container => container.bind(kBare, t => t.toClass(Bare))).use(kBare as never)

    expect(await firstLine(a.bootstrap())).toBe(
      'Cannot use key "bare" on the application\'s own server: it has neither "handle" nor "register"',
    )
  })

  it('runs both parts of a class with handle and register', async () => {
    const a = newApp(container => container.bind(Both, t => t.toClass(Both))).use(Both)
    await a.bootstrap()

    expect(trace).toEqual(['/x', '/a', '/b'])
    expect((await a.request('/x')).headers.get('x-handled')).toBe('1')
  })

  it('applies a path to the middleware a useFn factory returns, not to what it registered', async () => {
    const a = newApp().useFn('/a', ({ server }) => {
      server.onRequest(step('hook'))
      return mw('mw')
    })
    await a.bootstrap()

    await a.request('/b')
    expect(trace).toEqual(['hook'])

    trace.length = 0
    await a.request('/a')
    expect(trace).toEqual(['hook', 'mw'])
  })

  it('refuses at start-up a path that reached a plugin past the compiler', async () => {
    const a = newApp().use('/a', hooking('h') as never)

    expect(await firstLine(a.bootstrap())).toBe(
      'Cannot apply the path "/a" on the application\'s own server: a path applies to a middleware, and what was registered has none of its own',
    )
  })

  it('refuses at start-up a hook point that reached a plugin past the compiler', async () => {
    const message = await newApp()
      .use(hooking('h') as never, { hook: 'onBeforeHandler' })
      .bootstrap()
      .then(
        () => '',
        (err: Error) => err.message,
      )

    expect(message.split('\n')[0]).toBe(
      'Cannot apply the hook point "onBeforeHandler" on the application\'s own server: a hook point applies to a middleware, and what was registered has none of its own',
    )
    expect([
      message.includes(
        'Leave "{ hook }" out: a plugin adds its hooks with the methods named after their points, such as "context.server.onRequest(...)"',
      ),
      message.includes('router mounted at that path'),
    ]).toEqual([true, false])
  })

  it('refuses a plugin that uses itself', async () => {
    const self: HTTPPlugin = {
      register({ server }) {
        server.use(self)
      },
    }
    const message = await newApp()
      .use(self)
      .bootstrap()
      .then(
        () => '',
        (err: Error) => err.message,
      )

    expect(message.split('\n')[0]).toBe(
      'Cannot use a plugin on the application\'s own server: plugins used through "context.server.use(...)" or "context.server.useFn(...)" are nested more than 16 deep',
    )
    expect([
      message.includes(
        'Remove the "context.server.use(...)" or "context.server.useFn(...)" call through which a plugin uses itself, directly or through another',
      ),
      message.includes(
        'Use the plugins one after another from one plugin\'s "register" rather than each from the one before',
      ),
    ]).toEqual([true, true])
  })

  it('refuses a useFn factory that uses itself', async () => {
    const loop: HTTPPluginFactory = ({ server }) => {
      server.useFn(loop)
    }
    const a = newApp().useFn(loop)

    expect(await firstLine(a.bootstrap())).toBe(
      'Cannot use a plugin on the application\'s own server: plugins used through "context.server.use(...)" or "context.server.useFn(...)" are nested more than 16 deep',
    )
  })

  it('lets a plugin mount a router', async () => {
    const a = newApp().use({
      register({ server }) {
        server.mount(pong())
      },
    })
    await a.bootstrap()

    const res = await a.request('/m')
    expect({ status: res.status, text: await res.text() }).toEqual({ status: 200, text: 'm' })
  })

  it('lets a resolved class mount from register', async () => {
    const a = newApp(container => container.bind(Mounter, t => t.toClass(Mounter))).use(Mounter)
    await a.bootstrap()

    const res = await a.request('/m')
    expect({ status: res.status, text: await res.text() }).toEqual({ status: 200, text: 'm' })
  })

  it('resolves a nested use(plugin) at its position', async () => {
    const a = newApp().use({
      register({ server }) {
        server.onRequest(step('a'))
        server.use(hooking('inner'))
        server.onRequest(step('b'))
      },
    })
    await a.bootstrap()

    await a.request('/x')
    expect(trace).toEqual(['a', 'inner', 'b'])
  })

  it('keeps the onClose of an entry that fails partway', async () => {
    let closed = 0
    const a = newApp().use({
      register({ server }) {
        server.onClose(() => {
          closed++
        })
        throw new Error('boom')
      },
    })

    await expect(a.bootstrap()).rejects.toThrow('boom')
    await a.close()

    expect(closed).toBe(1)
  })

  // What a failed start-up leaves to close holds the order a normal close runs, a nested plugin's hooks at its position.
  it('runs onClose in the same order after a failed start-up as after a normal close', async () => {
    const parent: HTTPPlugin = {
      register({ server }) {
        server.onClose(step('A'))
        server.use(closing('B'))
        server.onClose(step('C'))
      },
    }
    const ok = newApp().use(parent)
    await ok.bootstrap()
    await ok.close()
    expect(trace).toEqual(['A', 'B', 'C'])
    trace.length = 0

    const failing = newApp()
      .use(parent)
      .use({
        register() {
          throw new Error('boom')
        },
      })
    await expect(failing.bootstrap()).rejects.toThrow('boom')
    await failing.close()

    expect(trace).toEqual(['A', 'B', 'C'])
  })

  it("runs a parent's onClose around a nested plugin that fails", async () => {
    const a = newApp().use({
      register({ server }) {
        server.onClose(step('A'))
        server.use({
          register({ server: inner }) {
            inner.onClose(step('B'))
            throw new Error('boom')
          },
        })
        server.onClose(step('C'))
      },
    })

    await expect(a.bootstrap()).rejects.toThrow('boom')
    await a.close()

    expect(trace).toEqual(['A', 'B', 'C'])
  })

  it('registers a plugin object that has no prototype', async () => {
    const plugin = Object.assign(Object.create(null) as object, {
      register({ server }: HTTPSetupContext) {
        server.onRequest(ctx => void ctx.header('x-stamp', 'bare'))
      },
    })
    const a = newApp().use(plugin as HTTPPlugin)
    await a.bootstrap()

    const res = await a.request('/x')
    expect(res.headers.get('x-stamp')).toBe('bare')
  })

  // A plugin may build its handler from what `register` is handed: `handle` is read once `register` returns.
  it('runs a handle that register sets', async () => {
    const plugin: HTTPPlugin = {
      register() {
        plugin.handle = (ctx, next) => {
          ctx.header('x-late', 'set')
          next()
        }
      },
    }
    const a = newApp().use(plugin)
    await a.bootstrap()

    const res = await a.request('/x')
    expect({ status: res.status, late: res.headers.get('x-late') }).toEqual({ status: 200, late: 'set' })
  })

  // Used at two places, the plugin registers twice: each place keeps the handle its own `register` set.
  it("runs at each place the handle that place's register set", async () => {
    const plugin: HTTPPlugin = {
      register({ server }) {
        plugin.handle = (ctx, next) => {
          ctx.header('x-scope', server.prefix)
          next()
        }
      },
    }
    const a = createWebApplication({ adapter: adapter() }).mount(
      new Router('/one').use(plugin).get('/', () => 'one'),
      new Router('/two').use(plugin).get('/', () => 'two'),
    )
    app = a
    await a.bootstrap()

    const one = await a.request('/one')
    const two = await a.request('/two')
    expect([one.headers.get('x-scope'), two.headers.get('x-scope')]).toEqual(['/one', '/two'])
  })

  // A `handle` getter may depend on what `register` builds: it is not read before `register` runs.
  it('reads a handle getter only once register has run', async () => {
    let built: MiddlewareFn | undefined
    const plugin = {
      register(): void {
        built = (ctx, next) => {
          ctx.header('x-late', 'getter')
          next()
        }
      },
      get handle(): MiddlewareFn {
        if (built === undefined) {
          throw new Error('handle read before register')
        }
        return built
      },
    }
    const a = newApp().use(plugin)
    await a.bootstrap()

    const res = await a.request('/x')
    expect({ status: res.status, late: res.headers.get('x-late') }).toEqual({ status: 200, late: 'getter' })
  })

  it('names every path of a path list it refuses', async () => {
    const a = newApp().use(['/a', '/b'], hooking('h') as never)

    expect(await firstLine(a.bootstrap())).toBe(
      'Cannot apply the path ["/a","/b"] on the application\'s own server: a path applies to a middleware, and what was registered has none of its own',
    )
  })
})
