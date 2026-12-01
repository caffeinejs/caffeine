import { subscribe, unsubscribe } from 'node:diagnostics_channel'

import { newNoopLogger } from '@caffeinejs/application/logger'
import { describe, expect, it, vi } from 'vitest'

import { recordKey } from './_key.js'
import { IDEMPOTENCY_CHANNELS, IdempotencyEvents } from './events.js'
import { IdempotencyService } from './idempotency.js'
import { MemoryIdempotencyStore } from './store/memory/memory.js'

describe('IdempotencyService events', () => {
  it('hands a listener and a channel subscriber the same exact payload', async () => {
    const service = new IdempotencyService(new MemoryIdempotencyStore())
    const listener = vi.fn()
    const subscriber = vi.fn()
    service.events.on('acquired', listener)
    subscribe(IDEMPOTENCY_CHANNELS.acquired, subscriber)

    try {
      await service.run('k1', async () => 'v', { scope: 'tenant-a' })
    } finally {
      unsubscribe(IDEMPOTENCY_CHANNELS.acquired, subscriber)
    }

    const expected = { key: 'k1', keyHash: recordKey(['tenant-a'], 'k1'), scope: ['tenant-a'] }
    expect(listener.mock.calls).toEqual([[expected]])
    expect(subscriber.mock.calls.map(([message]) => message)).toEqual([expected])
  })

  it('reports a completion with its outcome kind, size and whether it was transactional', async () => {
    const service = new IdempotencyService(new MemoryIdempotencyStore())
    const completed = vi.fn()
    service.events.on('completed', completed)

    await service.run('k1', async () => 'v')

    expect(completed.mock.calls[0]![0]).toMatchObject({ outcome: 'value', transactional: false })
    expect(completed.mock.calls[0]![0].size).toBe(5)
  })

  it('keeps a throwing listener from failing the operation', async () => {
    const service = new IdempotencyService(new MemoryIdempotencyStore())
    service.events.on('acquired', () => {
      throw new Error('listener bug')
    })

    expect(await service.run('k1', async () => 'v')).toEqual({ value: 'v', replayed: false })
  })

  it('logs the first rejection of an async listener for an event once, and drops the rest', async () => {
    const logger = newNoopLogger()
    const warn = vi.spyOn(logger, 'warn')
    const events = new IdempotencyEvents(logger)
    events.on('released', async () => {
      throw new Error('listener bug')
    })
    const base = { key: 'k1', keyHash: 'h', scope: [] }

    events.emit('released', base)
    events.emit('released', base)
    await new Promise(resolve => setImmediate(resolve))

    expect(warn).toHaveBeenCalledTimes(1)
    expect(warn.mock.calls[0]![0]).toMatchObject({ event: 'released' })
  })
})
