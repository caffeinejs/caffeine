import {
  ErrApplicationStarted,
  kFeatureBootstrap,
  kFeatureConfigure,
  kFeatureName,
  type Feature,
  type FeatureConfigureKit,
} from '@caffeinejs/application'
import { CaffeineIoC, token } from '@caffeinejs/di'
import { describe, it, expect } from 'vitest'

import { createWebApplication } from '../application.js'
import { authentication } from '../core/security/security.js'
import { Controller, Get, Authentication, Authorization, Guards, type HTTPPlugin } from '../index.js'
import { adapter } from '../platform/adapter.testkit.js'

/** A plugin that does nothing, where a factory must return one. */
class NoopPlugin implements HTTPPlugin {
  register(): void {}
}

describe('createWebApplication default form', () => {
  it('builds a working app with no adapter factory', async () => {
    @Controller('/default-app')
    class DefaultAppController {
      @Get('/data')
      data() {
        return { ok: true }
      }
    }
    void [DefaultAppController]

    const app = createWebApplication({ adapter: adapter() })
    await app.bootstrap()

    const res = await app.request('/default-app/data')
    expect(res.status).toBe(200)
    expect(await res.json()).toEqual({ ok: true })
  })

  it('uses a container supplied through options', async () => {
    @Controller('/default-app-container')
    class DefaultContainerController {
      @Get('/data')
      data() {
        return { via: 'container' }
      }
    }
    void [DefaultContainerController]

    const container = new CaffeineIoC()
    const app = createWebApplication({ adapter: adapter(), container })
    await app.bootstrap()

    expect(app.container).toBe(container)

    const res = await app.request('/default-app-container/data')
    expect(await res.json()).toEqual({ via: 'container' })
  })

  it('accepts features after the options argument', async () => {
    const kProbe = token<Record<string, unknown>>(Symbol('probe-sentinel'))

    const state: { value: string | undefined } = { value: undefined }

    const probe: Feature = {
      [kFeatureName]: 'probe',
      [kFeatureConfigure](kit: FeatureConfigureKit) {
        state.value = 'hello'
        kit.container.bind(kProbe, t => t.toValue({ value: state.value }))
        return Promise.resolve()
      },
      [kFeatureBootstrap]() {
        return Promise.resolve()
      },
    }

    const app = createWebApplication({ adapter: adapter() }).install(probe)
    await app.bootstrap()

    expect(app.container.getOptional(kProbe)).toEqual({ value: 'hello' })
  })
})

describe('configuring a started web application', () => {
  // The HTTP-only methods are refused the same way the shared ones are: once `bootstrap()` has read the feature
  // list, a server port or an authentication scheme written afterwards would never take effect.
  it('refuses server, authentication, guards and plugin configuration once bootstrap() has run', async () => {
    const app = createWebApplication({ adapter: adapter() })
    await app.bootstrap()

    expect(() => app.server(() => ({}))).toThrow(ErrApplicationStarted)
    expect(() => app.install(Authentication(a => a.default('Bearer'))).use(authentication())).toThrow(
      ErrApplicationStarted,
    )
    expect(() => app.install(Authorization(a => a.requireAuthenticatedByDefault()))).toThrow(ErrApplicationStarted)
    expect(() => app.install(Guards(() => undefined))).toThrow(ErrApplicationStarted)
    expect(() => app.use(new NoopPlugin())).toThrow(ErrApplicationStarted)
  })
})
