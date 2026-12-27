import { CaffeineIoC, contextKey, ErrNoResolutionForKey, ErrOutOfScope, Scopes, token } from '@caffeinejs/di'
import { afterEach, describe, expect, it, vi } from 'vitest'

import { createWebApplication, type WebApplication } from './application.js'
import type { IContext } from './context.js'
import { ErrConfiguration } from './core/error/common.js'
import { hookPlugin, type HookBatch } from './core/lifecycle/batch.js'
import { findMyWayMatcher } from './core/matcher/find_my_way.js'
import { Router } from './core/routing/programmatic/programmatic.js'
import { adapter } from './platform/adapter.testkit.js'
import type { HTTPPlugin, HTTPSetupContext } from './plugin.js'
import { PluginSlot, type SlotIdentity } from './plugin_slot.js'

const kit = {} as HTTPSetupContext
const noop = (): void => undefined

describe('PluginSlot', () => {
  // A hook added after the slot closed would never be installed: refused so the plugin finds out.
  it('refuses a hook outside the slot', () => {
    expect(() => new PluginSlot().onRequest(() => undefined)).toThrow(ErrConfiguration)
  })

  // The slot itself is open for the whole place, but a plugin is added through the entry that runs: one added while
  // none runs would belong to no entry, so it is refused.
  it('refuses a plugin added to the slot while no entry runs', async () => {
    const slot = new PluginSlot()
    let refused: unknown

    await slot.resolve([hookPlugin('onRequest', noop)], { ...kit, server: slot }, 'here', () => {
      try {
        slot.use(noop)
      } catch (err) {
        refused = err
      }
    })

    expect(refused).toBeInstanceOf(ErrConfiguration)
    expect((refused as ErrConfiguration).code).toBe('ERR_CONFIGURATION')
  })

  it('adds a hook to the batch of the entry that is running', async () => {
    const slot = new PluginSlot()
    const hook = (): void => undefined

    const batches: HookBatch[] = []
    await slot.resolve([hookPlugin('onBeforeHandler', hook)], { ...kit, server: slot }, 'here', batch =>
      batches.push(batch),
    )

    expect(batches.map(batch => batch.request.onBeforeHandler)).toEqual([[hook]])
  })

  // Every request hook but `onBeforeValidation`, `onBeforeSerialization`, `onSend` and `onError` has one function type: a
  // method wired to another point would still compile.
  it('adds each hook at the point its method names', async () => {
    const slot = new PluginSlot()
    const hooks = {
      onRequest: () => undefined,
      onBeforeValidation: () => undefined,
      onBeforeHandler: () => undefined,
      onBeforeSerialization: () => undefined,
      onSend: () => undefined,
      onResponse: () => undefined,
      onError: () => undefined,
      onRequestAborted: () => undefined,
      onRequestEnd: () => undefined,
      onRoute: () => undefined,
      onReady: () => undefined,
      onListen: () => undefined,
      onBeforeClose: () => undefined,
      onClose: () => undefined,
    }

    const batches: HookBatch[] = []
    await slot.resolve(
      [
        ({ server }: HTTPSetupContext) => {
          server
            .onRequest(hooks.onRequest)
            .onBeforeValidation(hooks.onBeforeValidation)
            .onBeforeHandler(hooks.onBeforeHandler)
            .onBeforeSerialization(hooks.onBeforeSerialization)
            .onSend(hooks.onSend)
            .onResponse(hooks.onResponse)
            .onError(hooks.onError)
            .onRequestAborted(hooks.onRequestAborted)
            .onRequestEnd(hooks.onRequestEnd)
            .onRoute(hooks.onRoute)
            .onReady(hooks.onReady)
            .onListen(hooks.onListen)
            .onBeforeClose(hooks.onBeforeClose)
            .onClose(hooks.onClose)
        },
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
      onListen: batches[0]!.onListen,
      onBeforeClose: batches[0]!.onBeforeClose,
      onClose: batches[0]!.onClose,
    }).toEqual({
      request: {
        onRequest: [hooks.onRequest],
        onBeforeValidation: [hooks.onBeforeValidation],
        onBeforeHandler: [hooks.onBeforeHandler],
        onBeforeSerialization: [hooks.onBeforeSerialization],
        onSend: [hooks.onSend],
        onResponse: [hooks.onResponse],
        onError: [hooks.onError],
        onRequestAborted: [hooks.onRequestAborted],
        onRequestEnd: [hooks.onRequestEnd],
      },
      onRoute: [hooks.onRoute],
      onReady: [hooks.onReady],
      onListen: [hooks.onListen],
      onBeforeClose: [hooks.onBeforeClose],
      onClose: [hooks.onClose],
    })
  })

  // Each entry's server is open for its own start-up alone: one kept by an earlier entry is refused during a later
  // one's, though the slot is still open.
  it("refuses an earlier plugin's server while a later plugin registers", async () => {
    const slot = new PluginSlot()
    let kept: HTTPSetupContext['server'] | undefined

    const outcome = await slot
      .resolve(
        [
          ({ server }: HTTPSetupContext) => {
            kept = server
          },
          () => void kept!.mount(),
        ],
        { ...kit, server: slot },
        'here',
        noop,
      )
      .catch((err: unknown) => err)

    expect(outcome).toBeInstanceOf(ErrConfiguration)
    expect((outcome as ErrConfiguration).code).toBe('ERR_CONFIGURATION')
  })

  it.each<[string, (slot: PluginSlot) => unknown]>([
    ['bodyParser', slot => slot.bodyParser('a/b', noop)],
    ['removeBodyParser', slot => slot.removeBodyParser('a/b')],
    ['removeAllBodyParsers', slot => slot.removeAllBodyParsers()],
  ])('refuses %s outside the slot', (_name, call) => {
    expect(() => call(new PluginSlot())).toThrow(ErrConfiguration)
  })

  it('records a body parser call in the batch of the entry that is running', async () => {
    const slot = new PluginSlot()

    const batches: HookBatch[] = []
    await slot.resolve(
      [
        ({ server }: HTTPSetupContext) => {
          server.bodyParser('a/b', noop, { body: 'stream' })
          server.removeAllBodyParsers()
        },
      ],
      { ...kit, server: slot },
      'here',
      batch => batches.push(batch),
    )

    expect(batches.map(batch => batch.parsers)).toEqual([
      [{ kind: 'add', type: 'a/b', parser: noop, body: 'stream' }, { kind: 'removeAll' }],
    ])
  })

  it.each<[string, (server: HTTPSetupContext['server']) => unknown]>([
    ['bodyParser', server => server.bodyParser('a/b', noop)],
    ['removeBodyParser', server => server.removeBodyParser('a/b')],
    ['removeAllBodyParsers', server => server.removeAllBodyParsers()],
  ])("refuses %s on an earlier plugin's server while a later plugin registers", async (_name, call) => {
    const slot = new PluginSlot()
    let kept: HTTPSetupContext['server'] | undefined

    const outcome = await slot
      .resolve(
        [
          ({ server }: HTTPSetupContext) => {
            kept = server
          },
          () => void call(kept!),
        ],
        { ...kit, server: slot },
        'here',
        noop,
      )
      .catch((err: unknown) => err)

    expect(outcome).toBeInstanceOf(ErrConfiguration)
    expect((outcome as ErrConfiguration).code).toBe('ERR_CONFIGURATION')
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
    expect(() => new PluginSlot().basePath).toThrow(ErrConfiguration)
  })
})

describe('mount while the server registers its routes', () => {
  function identity(): SlotIdentity {
    return {
      name: undefined,
      basePath: '',
      matcher: findMyWayMatcher,
      address: () => undefined,
      contextKey: contextKey<IContext>('test'),
    }
  }

  it('hands the routers over while the server registers its routes', () => {
    const slot = new PluginSlot('/r')
    const server = identity()
    slot.forServer(server)
    const late = vi.fn()
    server.late = late
    const router = new Router('/x')

    slot.mount(router)

    expect(late).toHaveBeenCalledTimes(1)
    expect(late).toHaveBeenCalledWith(slot, [router])
    expect(slot.mounted).toEqual([])
  })

  it("mounts through a plugin's own server after the plugin returned, while the server registers", async () => {
    const slot = new PluginSlot()
    const server = identity()
    slot.forServer(server)
    let kept: HTTPSetupContext['server'] | undefined
    await slot.resolve(
      [
        ({ server }: HTTPSetupContext) => {
          kept = server
        },
      ],
      { ...kit, server: slot },
      'here',
      noop,
    )
    const late = vi.fn()
    server.late = late
    const router = new Router('/x')

    kept!.mount(router)

    expect(late).toHaveBeenCalledWith(slot, [router])
  })

  it('refuses a mount once registration ended', async () => {
    const slot = new PluginSlot()
    const server = identity()
    slot.forServer(server)
    let kept: HTTPSetupContext['server'] | undefined
    await slot.resolve(
      [
        ({ server }: HTTPSetupContext) => {
          kept = server
        },
      ],
      { ...kit, server: slot },
      'here',
      noop,
    )
    server.late = vi.fn()
    server.late = undefined

    let outcome: unknown
    try {
      kept!.mount(new Router('/x'))
    } catch (err) {
      outcome = err
    }

    expect(outcome).toBeInstanceOf(ErrConfiguration)
    expect((outcome as ErrConfiguration).code).toBe('ERR_CONFIGURATION')
  })
})

describe('what use() resolves at start-up', () => {
  let app: WebApplication<any, any, any> | undefined
  const trace: string[] = []

  afterEach(async () => {
    await app?.close()
    app = undefined
    trace.length = 0
  })

  const step = (name: string) => (): void => void trace.push(name)
  const closing =
    (name: string): HTTPPlugin =>
    ({ server }) => {
      server.onClose(step(name))
    }
  const hooking =
    (name: string): HTTPPlugin =>
    ({ server }) => {
      server.onRequest(step(name))
    }
  const pong = () => new Router('/m').get('/', () => 'm')

  const stamp: HTTPPlugin = ({ server }) => {
    server.onRequest(ctx => void ctx.header('x-stamp', 'plugin'))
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

  it('resolves a plugin by key', async () => {
    const kStamp = token<HTTPPlugin>('stamp')
    const a = newApp(container => container.bind(kStamp, b => b.toValue(stamp))).use(kStamp)
    await a.bootstrap()

    expect((await a.request('/x')).headers.get('x-stamp')).toBe('plugin')
  })

  // A key is resolved by the container, whose own error says what is missing: the plugin adds no error of its own.
  it("fails start-up with the container's error for a key bound to nothing", async () => {
    const outcome = await newApp()
      .use(token<HTTPPlugin>('unbound'))
      .bootstrap()
      .then(
        () => undefined,
        (err: unknown) => err,
      )

    expect(outcome).toBeInstanceOf(ErrNoResolutionForKey)
    expect((outcome as ErrNoResolutionForKey).code).toBe('ERR_NO_RESOLUTION_FOR_KEY')
  })

  it("fails start-up with the container's error for a key bound per request", async () => {
    const kRequest = token<HTTPPlugin>('per-request')
    const outcome = await newApp(container =>
      container.bind(kRequest, b => b.toFactory(() => stamp).lifetime(Scopes.REQUEST)),
    )
      .use(kRequest)
      .bootstrap()
      .then(
        () => undefined,
        (err: unknown) => err,
      )

    expect(outcome).toBeInstanceOf(ErrOutOfScope)
  })

  // Plugins used one through another nest 16 deep below the entry the server lists: the 17th level is refused.
  it('runs plugins nested 16 deep and refuses a 17th level', async () => {
    let deepest = 0
    const chain =
      (levels: number, at = 0): HTTPPlugin =>
      ({ server }) => {
        deepest = at
        if (at < levels) {
          server.use(chain(levels, at + 1))
        }
      }

    const deep = newApp().use(chain(16))
    await deep.bootstrap()
    await deep.close()
    expect(deepest).toBe(16)

    const outcome = await newApp()
      .use(chain(17))
      .bootstrap()
      .then(
        () => undefined,
        (err: unknown) => err,
      )
    expect(outcome).toBeInstanceOf(ErrConfiguration)
    expect((outcome as ErrConfiguration).code).toBe('ERR_CONFIGURATION')
  })

  it('refuses a plugin that uses itself', async () => {
    const self: HTTPPlugin = ({ server }) => {
      server.use(self)
    }
    const outcome = await newApp()
      .use(self)
      .bootstrap()
      .then(
        () => undefined,
        (err: unknown) => err,
      )

    expect(outcome).toBeInstanceOf(ErrConfiguration)
    expect((outcome as ErrConfiguration).code).toBe('ERR_CONFIGURATION')
  })

  it('lets a plugin mount a router', async () => {
    const a = newApp().use(({ server }) => {
      server.mount(pong())
    })
    await a.bootstrap()

    const res = await a.request('/m')
    expect({ status: res.status, text: await res.text() }).toEqual({ status: 200, text: 'm' })
  })

  it('resolves a nested use(plugin) at its position', async () => {
    const a = newApp().use(({ server }) => {
      server.onRequest(step('a'))
      server.use(hooking('inner'))
      server.onRequest(step('b'))
    })
    await a.bootstrap()

    await a.request('/x')
    expect(trace).toEqual(['a', 'inner', 'b'])
  })

  it('keeps the onClose of an entry that fails partway', async () => {
    let closed = 0
    const a = newApp().use(({ server }) => {
      server.onClose(() => {
        closed++
      })
      throw new Error('boom')
    })

    await expect(a.bootstrap()).rejects.toThrow('boom')
    await a.close()

    expect(closed).toBe(1)
  })

  // What a failed start-up leaves to close holds the order a normal close runs, a nested plugin's hooks at its position.
  it('runs onClose in the same order after a failed start-up as after a normal close', async () => {
    const parent: HTTPPlugin = ({ server }) => {
      server.onClose(step('A'))
      server.use(closing('B'))
      server.onClose(step('C'))
    }
    const ok = newApp().use(parent)
    await ok.bootstrap()
    await ok.close()
    expect(trace).toEqual(['A', 'B', 'C'])
    trace.length = 0

    const failing = newApp()
      .use(parent)
      .use(() => {
        throw new Error('boom')
      })
    await expect(failing.bootstrap()).rejects.toThrow('boom')
    await failing.close()

    expect(trace).toEqual(['A', 'B', 'C'])
  })

  it("runs a parent's onClose around a nested plugin that fails", async () => {
    const a = newApp().use(({ server }) => {
      server.onClose(step('A'))
      server.use(({ server: inner }) => {
        inner.onClose(step('B'))
        throw new Error('boom')
      })
      server.onClose(step('C'))
    })

    await expect(a.bootstrap()).rejects.toThrow('boom')
    await a.close()

    expect(trace).toEqual(['A', 'B', 'C'])
  })
})
