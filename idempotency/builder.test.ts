import { createApplication, type Application } from '@caffeinejs/application'
import { CaffeineIoC, ErrScopeMismatch, Scopes, token } from '@caffeinejs/di'
import { afterEach, describe, expect, it } from 'vitest'

import { Idempotency } from './feature.js'
import { IdempotencyService } from './idempotency.js'
import type { IdempotencyStore } from './store.js'
import { MemoryIdempotencyStore } from './store/memory/memory.js'

const opened: Application[] = []

afterEach(async () => {
  for (const app of opened.splice(0)) {
    await app.close()
  }
})

describe('IdempotencyBuilder.store given a key', () => {
  // The store is a declared dependency of the service, so start-up orders it whatever the order of the bindings.
  it('starts an async component that needs the service when the store is async and bound after it', async () => {
    class Warmup {
      constructor(readonly service: IdempotencyService) {}
    }
    const kStore = token<IdempotencyStore>('test:idempotency-store')
    const container = new CaffeineIoC({ decorators: false })
    container.bind(Warmup, t =>
      t.toAsyncFactory(async (service: IdempotencyService) => new Warmup(service), [IdempotencyService]),
    )
    container.bind(kStore, t => t.toAsyncFactory(async () => new MemoryIdempotencyStore()))
    const app = createApplication({ container }).install(Idempotency(i => i.store(kStore)))
    opened.push(app)

    await app.bootstrap()

    expect(container.get(Warmup).service).toBe(container.get(IdempotencyService))
  })

  // Held by a singleton for the life of the process, it would be neither rebuilt nor released.
  it('refuses to start with a transient store', async () => {
    const kStore = token<IdempotencyStore>('test:idempotency-store')
    const container = new CaffeineIoC({ decorators: false })
    container.bind(kStore, t => t.toFunction(() => new MemoryIdempotencyStore()).lifetime(Scopes.TRANSIENT))
    const app = createApplication({ container }).install(Idempotency(i => i.store(kStore)))

    await expect(app.bootstrap()).rejects.toBeInstanceOf(ErrScopeMismatch)
  })
})
