import { afterEach, beforeEach, it, vi } from 'vitest'

import { idempotencyStoreContract } from '../../testing/testing.js'
import { MemoryIdempotencyStore } from './memory.js'

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['Date'] })
})

afterEach(() => {
  vi.useRealTimers()
})

for (const c of idempotencyStoreContract(() => ({
  store: new MemoryIdempotencyStore(),
  elapse: async d => {
    vi.setSystemTime(Date.now() + d)
  },
}))) {
  it(c.name, () => c.run())
}
