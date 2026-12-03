import { createApplication, newConfiguration, type Application } from '@caffeinejs/application'
import { ErrConfigValidation } from '@caffeinejs/application/config'
import { InlineConfigSource } from '@caffeinejs/application/config/inline'
import { $t, type InferSchema } from '@caffeinejs/application/schema'
import { CaffeineIoC } from '@caffeinejs/di'
import { Byte, MiB } from '@caffeinejs/std/bytes'
import { Hour, Minute, Second } from '@caffeinejs/std/duration'
import { afterEach, describe, expect, it } from 'vitest'

import { Idempotency } from '../feature.js'
import { IdempotencyService } from '../idempotency.js'
import { DEFAULT_IDEMPOTENCY_OPTIONS } from '../options.js'
import { MemoryIdempotencyStore } from '../store/memory/memory.js'
import { IdempotencyConfigSchema } from './idempotency.js'

const opened: Application[] = []

afterEach(async () => {
  for (const app of opened.splice(0)) {
    await app.close()
  }
})

const appConfigSchema = $t.Object(
  { app: $t.Object({ idempotency: $t.Object(IdempotencyConfigSchema.properties, { default: {} }) }, { default: {} }) },
  { default: {} },
)

type AppConfig = InferSchema<typeof appConfigSchema>

/** Boots an application whose configuration tree carries the given idempotency block, and answers the service. */
async function newService(tree: Record<string, unknown>): Promise<IdempotencyService> {
  const conf = newConfiguration(appConfigSchema)
    .source(new InlineConfigSource({ app: { idempotency: tree } }))
    .build().config

  const app = createApplication({ container: new CaffeineIoC({ decorators: false }), config: conf }).install(
    Idempotency<AppConfig>((i, { config }) => i.store(new MemoryIdempotencyStore()).config(config.app.idempotency)),
  )
  opened.push(app)
  await app.bootstrap()

  return app.container.get(IdempotencyService)
}

describe('idempotency configuration', () => {
  it('reads every setting out of the configuration tree, decoded', async () => {
    const service = await newService({
      ttl: '2h',
      lockTtl: '45s',
      maxLockHold: '10m',
      retryAfter: '3s',
      storeTimeout: '4s',
      maxOutcomeSize: '2mb',
    })

    expect(service.options).toEqual({
      ttl: 2 * Hour,
      lockTTL: 45 * Second,
      maxLockHold: 10 * Minute,
      retryAfter: 3 * Second,
      storeTimeout: 4 * Second,
      maxOutcomeSize: 2 * MiB,
    })
  })

  it('reads a size given as a bare count of bytes', async () => {
    const service = await newService({ maxOutcomeSize: '2048' })

    expect(service.options.maxOutcomeSize).toBe(2048 * Byte)
  })

  it('keeps the defaults for an empty block', async () => {
    const service = await newService({})

    expect(service.options).toEqual(DEFAULT_IDEMPOTENCY_OPTIONS)
  })

  // A bare number names no unit: read as duration text it was a lease of 0, which lapses as it is granted.
  it('refuses a duration the tree gives as a bare number', async () => {
    const booting = newService({ lockTtl: '30000' })

    await expect(booting).rejects.toThrow(ErrConfigValidation)
    await expect(booting).rejects.toThrow('app.idempotency.lockTtl')
  })
})
