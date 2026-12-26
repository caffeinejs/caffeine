import { AsyncLocalStorage } from 'node:async_hooks'

import { createApplication } from '@caffeinejs/application'
import { CaffeineIoC, ErrNoContextStorage, type ExecutionContext } from '@caffeinejs/di'
import { describe, expect, it } from 'vitest'

import { IdempotencyContext } from './context.js'
import { IdempotencyService, type IdempotentExecution } from './idempotency.js'
import { MemoryIdempotencyStore } from './store/memory/memory.js'

describe('IdempotencyContext', () => {
  it('reads the execution of the run the code is inside, and nothing outside it', async () => {
    const storage = new AsyncLocalStorage<ExecutionContext>()
    const service = new IdempotencyService(new MemoryIdempotencyStore(), {}, { storage })
    const context = new IdempotencyContext(storage)
    let given: IdempotentExecution | undefined
    let read: IdempotentExecution | undefined

    await service.run('k1', async execution => {
      given = execution
      await Promise.resolve()
      read = context.execution
      return 'v'
    })

    expect(read).toBe(given)
    expect(read?.key).toBe('k1')
    expect(context.execution).toBe(undefined)
  })

  it('stays unbound when no instance is installed, so a forgotten Idempotency() fails start-up', async () => {
    const app = createApplication({ container: new CaffeineIoC() })

    await app.bootstrap()

    expect(app.container.has(IdempotencyContext)).toBe(false)
    await app.close()
  })

  it('throws ErrNoContextStorage without a storage', () => {
    expect(() => new IdempotencyContext().execution).toThrow(ErrNoContextStorage)
  })
})
