import {
  FeatureBuilder,
  kFeatureName,
  newConfiguration,
  type Feature,
  type FeatureConfigureKit,
  type FeatureConfigurer,
} from '@caffeinejs/application'
import type { ConfigSnapshot, InferConfig } from '@caffeinejs/application/config'
import { EnvConfigSource } from '@caffeinejs/application/config/env'
import { InlineConfigSource } from '@caffeinejs/application/config/inline'
import { $t, type InferSchema } from '@caffeinejs/application/schema'
import { CaffeineIoC, contextKey, type ContextKey, ContextStorage, type ExecutionContext, token } from '@caffeinejs/di'
import { describe, it, expect, expectTypeOf } from 'vitest'

import { createWebApplication } from './application.js'
import { type HTTPPlugin, Router, type HTTPPluginConfigurer, type IContext } from './index.js'
import { adapter } from './platform/adapter.testkit.js'

// A sentinel the feature's configurer binds into the container so a test can prove the feature rode
// the same `bootstrap()` path as the built-in auth/authz services.
const kProbe = token<Record<string, unknown>>(Symbol('probe-sentinel'))

class ProbeBuilder<C = unknown> extends FeatureBuilder<C> {
  readonly [kFeatureName] = 'probe'

  #broker: string | undefined

  capture(broker: string): this {
    this.#broker = broker
    return this
  }

  protected override configure(kit: FeatureConfigureKit<C>): Promise<void> {
    const broker = this.#broker
    kit.container.bind(kProbe, t => t.toValue({ broker }))
    return Promise.resolve()
  }
}

function probe<C = unknown>(configure?: FeatureConfigurer<ProbeBuilder<C>, C>): Feature<C> {
  return new ProbeBuilder<C>(configure as never)
}

describe('WebApplication.install()', () => {
  it('installs the feature and rides the bootstrap path into the container', async () => {
    const container = new CaffeineIoC()
    const app = createWebApplication({ adapter: adapter(), container }).install(probe(t => t.capture('localhost:9092')))

    await app.bootstrap()

    expect(app.container.getOptional(kProbe)).toEqual({ broker: 'localhost:9092' })
  })

  it('does not add methods to the builder', () => {
    const app = createWebApplication({ adapter: adapter() }).install(probe())
    // @ts-expect-error features no longer contribute methods
    const missing: unknown = app.probe
    expect(missing).toBeUndefined()
  })

  it('flows the config type to features configured after construction', async () => {
    const container = new CaffeineIoC()
    const schema = $t.Object({ nothing: $t.String({ default: '' }) })
    const conf = newConfiguration(schema).source(new EnvConfigSource()).build().config

    const app = createWebApplication({ adapter: adapter(), container, config: conf }).install(
      probe(t => t.capture('after-config:9092')),
    )

    await app.bootstrap()

    expect(app.container.getOptional(kProbe)).toEqual({ broker: 'after-config:9092' })
  })

  it('types a feature configured after construction against the constructor-supplied config', () => {
    const schema = $t.Object({ app: $t.Object({ server: $t.Object({ host: $t.String(), port: $t.Number() }) }) })
    const conf = newConfiguration(schema).source(new EnvConfigSource()).build().config

    const app = createWebApplication({ adapter: adapter(), config: conf })
      .install(probe())
      .server(({ config }) => ({ listen: config.app.server }))

    expect(typeof app.bootstrap).toBe('function')
  })
})

describe('WebApplication.use()', () => {
  it('hands a plugin the slot of the request frame, so code outside a hook finds the request being served', async () => {
    let seen = false
    let storage: ContextStorage | undefined
    const app = createWebApplication({ adapter: adapter() })
      .use(({ server, container }) => {
        const key = server.contextKey
        const store = container.get(ContextStorage)
        storage = store
        server.onRequest(ctx => {
          seen = store.getStore()?.get(key) === ctx
        })
      })
      .mount(new Router('/x').get('/', () => 'ok'))

    try {
      await app.bootstrap()
      await app.request('/x')
      expect(seen).toBe(true)
      expect(storage?.getStore()).toBe(undefined)
    } finally {
      await app.close()
    }
  })

  // Timers Node arms during a request, its keep-alive timer among them, keep the request's frame: a frame that still
  // held the request would keep its body and its response alive with them.
  it('finds the request from a waitUntil task after the answer, until the task settles', async () => {
    const held = Promise.withResolvers<void>()
    let served: IContext | undefined
    let seen: IContext | undefined
    let frame: ExecutionContext | undefined
    let task: Promise<void> | undefined
    const { app, slot } = framed(
      new Router('/x').get('/', ctx => {
        served = ctx
        task = (async () => {
          await held.promise
          seen = slot.store.getStore()?.get(slot.key)
          frame = slot.store.getStore()
        })()
        ctx.server.waitUntil!(task)
        return 'ok'
      }),
    )

    try {
      await app.bootstrap()
      await app.request('/x')
      held.resolve()
      await task
      await turn()

      expect(seen).toBe(served)
      expect(frame!.get(slot.key)).toBe(undefined)
    } finally {
      await app.close()
    }
  })

  it('keeps the request for every continuation until its last waitUntil task settles, a rejected one included', async () => {
    const first = Promise.withResolvers<void>()
    const second = Promise.withResolvers<void>()
    const sibling = Promise.withResolvers<void>()
    let served: IContext | undefined
    let siblingSeen: IContext | undefined
    let frame: ExecutionContext | undefined
    let rejected: Promise<void> | undefined
    let fulfilled: Promise<void> | undefined
    let unregistered: Promise<void> | undefined
    const { app, slot } = framed(
      new Router('/x').get('/', ctx => {
        served = ctx
        frame = slot.store.getStore()
        rejected = (async () => {
          await first.promise
          throw new Error('task failed')
        })()
        fulfilled = (async () => {
          await second.promise
        })()
        unregistered = (async () => {
          await sibling.promise
          siblingSeen = slot.store.getStore()?.get(slot.key)
        })()
        // The task registered last settles first: the request stays for the one still running.
        ctx.server.waitUntil!(fulfilled)
        ctx.server.waitUntil!(rejected)
        return 'ok'
      }),
    )

    try {
      await app.bootstrap()
      await app.request('/x')
      first.resolve()
      await rejected!.catch(() => undefined)
      await turn()

      expect(frame!.get(slot.key)).toBe(served)
      sibling.resolve()
      await unregistered
      expect(siblingSeen).toBe(served)

      second.resolve()
      await fulfilled
      await turn()

      expect(frame!.get(slot.key)).toBe(undefined)
    } finally {
      await app.close()
    }
  })

  it('keeps the request while its answer still streams, though its only waitUntil task has settled', async () => {
    const gate = Promise.withResolvers<void>()
    let served: IContext | undefined
    let frame: ExecutionContext | undefined
    let task: Promise<void> | undefined
    const { app, slot } = framed(
      new Router('/x').get('/', ctx => {
        served = ctx
        frame = slot.store.getStore()
        task = Promise.resolve()
        ctx.server.waitUntil!(task)
        return new ReadableStream<Uint8Array>({
          start: controller => controller.enqueue(new Uint8Array(0)),
          async pull(controller) {
            await gate.promise
            controller.enqueue(new TextEncoder().encode('ok'))
            controller.close()
          },
        })
      }),
    )

    try {
      await app.bootstrap()
      const res = await app.request('/x')
      await task
      await turn()

      expect(frame!.get(slot.key)).toBe(served)

      gate.resolve()
      expect(await res.text()).toBe('ok')
      await turn()

      expect(frame!.get(slot.key)).toBe(undefined)
    } finally {
      gate.resolve()
      await app.close()
    }
  })

  it('finds no request in a frame the request opened once its answer has left', async () => {
    let frame: ExecutionContext | undefined
    const { app, slot } = framed(
      new Router('/x').get('/', () => {
        frame = slot.store.getStore()
        return 'ok'
      }),
    )

    try {
      await app.bootstrap()
      await app.request('/x')
      await turn()

      expect(frame).not.toBe(undefined)
      expect(frame!.get(slot.key)).toBe(undefined)
    } finally {
      await app.close()
    }
  })

  // Setting a slot again copies the slots set after it, never the request's, which sits below every other.
  it('finds no request after release in a frame made by setting a slot again', async () => {
    const kA = contextKey<number>('a')
    const kB = contextKey<number>('b')
    let nested: ExecutionContext | undefined
    const { app, slot } = framed(
      new Router('/x').get('/', () => {
        nested = slot.store.getStore()!.with(kA, 1).with(kB, 2).with(kA, 3)
        return 'ok'
      }),
    )

    try {
      await app.bootstrap()
      await app.request('/x')
      await turn()

      expect(nested!.get(slot.key)).toBe(undefined)
      expect(nested!.get(kB)).toBe(2)
    } finally {
      await app.close()
    }
  })

  it('runs a plugin once per place', async () => {
    let registered = 0
    const counting: HTTPPlugin = () => {
      registered++
    }
    const shared = new Router('/r').use(counting).get('/', () => 'r')
    const app = createWebApplication({ adapter: adapter() }).mount(
      new Router('/a').mount(shared),
      new Router('/b').mount(shared),
    )

    try {
      await app.bootstrap()
      expect(registered).toBe(2)
    } finally {
      await app.close()
    }
  })
})

describe('plugin copies', () => {
  let registered = 0

  const counted: HTTPPlugin = () => {
    registered++
  }

  // Nothing claims to be alone: two routers may each want the same plugin.
  it('allows one plugin on each of two routers', async () => {
    const app = createWebApplication({ adapter: adapter() })
      .mount(new Router('/a').use(counted).get('/', () => 'a'))
      .mount(new Router('/b').use(counted).get('/', () => 'b'))

    try {
      await app.bootstrap()
      expect(await (await app.request('/b')).text()).toBe('b')
    } finally {
      await app.close()
    }
  })

  // Registering a plugin twice is the user's to decide: both register, and nothing reconciles them.
  it('registers a plugin used twice in one scope once each time', async () => {
    registered = 0
    const app = createWebApplication({ adapter: adapter() }).use(counted).use(counted)

    try {
      await app.bootstrap()
      expect(registered).toBe(2)
    } finally {
      await app.close()
    }
  })
})

describe('configure callback typing', () => {
  const schema = $t.Object({ name: $t.String({ default: 'app' }) })
  type AppConfig = InferSchema<typeof schema>

  class PlainBuilder<C = unknown> extends FeatureBuilder<C> {
    readonly [kFeatureName] = 'plain-probe'
  }

  function plain<C = unknown>(configure?: FeatureConfigurer<PlainBuilder<C>, C>): Feature<C> {
    return new PlainBuilder<C>(configure as never)
  }

  class PluginSideBuilder {}

  function pluginSide<C = unknown>(configure: HTTPPluginConfigurer<PluginSideBuilder, C>): HTTPPlugin<C> {
    return context => {
      configure(new PluginSideBuilder(), context)
    }
  }

  // Each call shape must reach the application's configuration type rather than fall back to `unknown` — a
  // feature through its `FeatureConfigureKit` on `.install(...)`, a plugin's builder through its
  // `HTTPSetupContext` on `.use(...)`.
  it('types the callback against the application configuration, on either registration', () => {
    const conf = newConfiguration(schema).source(new InlineConfigSource({})).build().config

    createWebApplication({ adapter: adapter(), config: conf })
      .install(plain((_b, kit) => expectTypeOf(kit.config).toEqualTypeOf<ConfigSnapshot<AppConfig>>()))
      .use(pluginSide((_b, context) => expectTypeOf(context.config).toEqualTypeOf<ConfigSnapshot<AppConfig>>()))
  })
})

/** An application serving `routes`, whose plugin hands out the slot of the request frame and the storage carrying it. */
function framed(routes: Router<any, any, any, any, any>) {
  const slot = {} as { key: ContextKey<IContext>; store: ContextStorage }
  const app = createWebApplication({ adapter: adapter() })
    .use(({ server, container }) => {
      slot.key = server.contextKey
      slot.store = container.get(ContextStorage)
    })
    .mount(routes)
  return { app, slot }
}

/** One turn of the event loop: what settles on a later microtask than the one awaited has run by then. */
function turn(): Promise<void> {
  return new Promise(resolve => setImmediate(resolve))
}
