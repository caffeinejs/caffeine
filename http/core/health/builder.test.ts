import { MAX_TIMER_DELAY } from '@caffeinejs/std/duration'
import { afterEach, describe, expect, it } from 'vitest'

import { createWebApplication } from '../../application.js'
import { Health, type WebApplication } from '../../index.js'
import { adapter } from '../../platform/adapter.testkit.js'
import { ErrHealthConfiguration } from './errors.js'

describe('Health() budgets', () => {
  let app: WebApplication | undefined

  afterEach(async () => {
    if (app !== undefined) {
      await app.close()
      app = undefined
    }
  })

  it('refuses an indicator timeout longer than a timer can wait', async () => {
    const booting = createWebApplication({ adapter: adapter() })
      .install(Health(h => h.indicatorTimeout(MAX_TIMER_DELAY + 1)))
      .bootstrap()

    await expect(booting).rejects.toThrow(ErrHealthConfiguration)
    await expect(booting).rejects.toThrow('an indicator timeout of "24d20h31m23.648s" is longer than a timer can wait')
  })

  it('accepts an indicator timeout of exactly the longest a timer can wait', async () => {
    app = createWebApplication({ adapter: adapter() }).install(Health(h => h.indicatorTimeout(MAX_TIMER_DELAY)))

    await expect(app.bootstrap()).resolves.toBeUndefined()
  })

  it('refuses a probe deadline longer than a timer can wait', async () => {
    const booting = createWebApplication({ adapter: adapter() })
      .install(Health(h => h.probeDeadline(MAX_TIMER_DELAY + 1)))
      .bootstrap()

    await expect(booting).rejects.toThrow(ErrHealthConfiguration)
    await expect(booting).rejects.toThrow('a probe deadline of "24d20h31m23.648s" is longer than a timer can wait')
  })

  it('accepts a probe deadline of exactly the longest a timer can wait', async () => {
    app = createWebApplication({ adapter: adapter() }).install(Health(h => h.probeDeadline(MAX_TIMER_DELAY)))

    await expect(app.bootstrap()).resolves.toBeUndefined()
  })
})
