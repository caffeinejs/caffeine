import { createApplication, newConfiguration } from '@caffeinejs/application'
import { InlineConfigSource } from '@caffeinejs/application/config/inline'
import { $t, type InferSchema } from '@caffeinejs/application/schema'
import { CaffeineIoC } from '@caffeinejs/di'
import { formatDuration, MAX_TIMER_DELAY } from '@caffeinejs/std/duration'
import { afterEach, describe, expect, it } from 'vitest'

import { DistLockConfigSchema } from './_spectypes/index.js'
import { MemoryLockBackend } from './backend/memory/index.js'
import type { DistLockBuilder } from './builder.js'
import { ErrDistLockConfiguration } from './errors.js'
import { DistributedLock } from './plugin.js'

const opened: Array<() => Promise<unknown>> = []

afterEach(async () => {
  for (const close of opened.splice(0)) {
    await close()
  }
})

const appConfigSchema = $t.Object(
  { app: $t.Object({ distlock: $t.Object(DistLockConfigSchema.properties, { default: {} }) }, { default: {} }) },
  { default: {} },
)

type AppConfig = InferSchema<typeof appConfigSchema>

/** Builds an application that installs distributed locking with the given fluent settings. */
function newApp(configure: (d: DistLockBuilder<AppConfig>) => void) {
  const conf = newConfiguration(appConfigSchema).source(new InlineConfigSource({})).build().config

  return createApplication({ container: new CaffeineIoC({ decorators: false }), config: conf }).install(
    DistributedLock<AppConfig>(d => configure(d.backend(new MemoryLockBackend()))),
  )
}

describe('distlock builder', () => {
  // A timer longer than the range fires after 1 ms, so a retry delay past it turns every pause into a spin.
  it('refuses a retryDelay longer than a timer can wait', async () => {
    const booting = newApp(d => d.retryDelay(MAX_TIMER_DELAY + 1)).bootstrap()

    await expect(booting).rejects.toBeInstanceOf(ErrDistLockConfiguration)
    await expect(booting).rejects.toThrow(
      `Cannot install distributed locking: retry delay "${formatDuration(MAX_TIMER_DELAY + 1)}" is longer than a timer can wait ("${formatDuration(MAX_TIMER_DELAY)}")`,
    )
  })

  it('accepts a retryDelay of exactly what a timer can wait', async () => {
    const app = newApp(d => d.retryDelay(MAX_TIMER_DELAY))

    await expect(app.bootstrap()).resolves.toBeUndefined()
    opened.push(() => app.close())
  })
})
