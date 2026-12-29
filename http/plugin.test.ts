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
import { CaffeineIoC, token } from '@caffeinejs/di'
import { describe, it, expect, expectTypeOf } from 'vitest'

import { createWebApplication } from './application.js'
import { type HTTPPlugin, Router, type HTTPPluginConfigurer } from './index.js'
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
