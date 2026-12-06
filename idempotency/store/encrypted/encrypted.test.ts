import { Day } from '@caffeinejs/std/duration'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { IdempotencyService } from '../../idempotency.js'
import type { IdempotencyStore } from '../../store.js'
import { idempotencyStoreContract } from '../../testing/testing.js'
import { MemoryIdempotencyStore } from '../memory/memory.js'
import { EncryptedIdempotencyStore } from './encrypted.js'

const A = 'a'.repeat(32)
const B = 'b'.repeat(32)
const KEY = 'f'.repeat(64)
const payload = new TextEncoder().encode('{"receipt":"r-123"}')

async function codeOf(work: () => unknown): Promise<string | undefined> {
  try {
    await work()
  } catch (error) {
    return (error as { code?: string }).code
  }

  return undefined
}

/** Stores `outcome` as the completed record of `key` through `store`. */
async function completed(store: IdempotencyStore, outcome: Uint8Array, key = KEY): Promise<void> {
  const lease = { key, owner: 'first' }
  await store.acquire({ ...lease, fingerprint: '', lockTTL: 1 * Day })
  expect(await store.complete(lease, outcome, 1 * Day)).toBe(true)
}

/** The outcome of the completed record of `key`, as a duplicate finds it through `store`. */
async function found(store: IdempotencyStore, key = KEY): Promise<Uint8Array> {
  const result = await store.acquire({ key, owner: 'second', fingerprint: '', lockTTL: 1 * Day })
  if (result.state !== 'completed') {
    throw new Error(`expected a completed record, found ${result.state}`)
  }

  return result.outcome
}

/** What the inner store holds for an outcome sealed with `secrets`. */
async function sealed(secrets: string[], outcome: Uint8Array = payload): Promise<Uint8Array> {
  const inner = new MemoryIdempotencyStore()
  await completed(new EncryptedIdempotencyStore(inner, secrets), outcome)
  return found(inner)
}

/** Opens `bytes`, kept by the inner store under `key`, with `secrets`. */
async function open(bytes: Uint8Array, secrets: string[], key = KEY): Promise<Uint8Array> {
  const inner = new MemoryIdempotencyStore()
  await completed(inner, bytes, key)
  return found(new EncryptedIdempotencyStore(inner, secrets), key)
}

describe('EncryptedIdempotencyStore contract', () => {
  beforeEach(() => {
    vi.useFakeTimers({ toFake: ['Date'] })
  })

  afterEach(() => {
    vi.useRealTimers()
  })

  for (const c of idempotencyStoreContract(() => ({
    store: new EncryptedIdempotencyStore(new MemoryIdempotencyStore(), [A]),
    elapse: async d => {
      vi.setSystemTime(Date.now() + d)
    },
  }))) {
    it(c.name, () => c.run())
  }
})

describe('EncryptedIdempotencyStore', () => {
  it('opens what it sealed, as a plain Uint8Array', async () => {
    const opened = await open(await sealed([A]), [A])

    expect(opened).toEqual(payload)
    expect(Buffer.isBuffer(opened)).toBe(false)
  })

  it('leaves the payload out of the bytes the inner store holds', async () => {
    expect(Buffer.from(await sealed([A])).includes(Buffer.from(payload))).toBe(false)
  })

  it('refuses a sealed record moved to another record key', async () => {
    const bytes = await sealed([A])

    expect(await codeOf(() => open(bytes, [A], 'e'.repeat(64)))).toBe('ERR_IDEMPOTENCY_RECORD_UNREADABLE')
  })

  it('refuses a sealed record with one ciphertext bit flipped', async () => {
    const bytes = await sealed([A])
    bytes[14]! ^= 0x01

    expect(await codeOf(() => open(bytes, [A]))).toBe('ERR_IDEMPOTENCY_RECORD_UNREADABLE')
  })

  it('opens a record sealed with an older secret kept after the new one, and seals with the new one', async () => {
    expect(await open(await sealed([A]), [B, A])).toEqual(payload)
    expect(await open(await sealed([B, A]), [B])).toEqual(payload)
  })

  it('refuses a record no secret opens', async () => {
    const bytes = await sealed([A])

    expect(await codeOf(() => open(bytes, [B]))).toBe('ERR_IDEMPOTENCY_RECORD_UNREADABLE')
  })

  // Trusted, plain text written straight to the table would be replayed as an outcome.
  it('refuses a plain record', async () => {
    const plain = new Uint8Array(64).fill(0x01)

    expect(await codeOf(() => open(plain, [A]))).toBe('ERR_IDEMPOTENCY_RECORD_UNREADABLE')
  })

  it('refuses a sealed record too short to hold an IV and a tag', async () => {
    expect(await codeOf(() => open(new Uint8Array([0x02, 0x01, 0x02]), [A]))).toBe('ERR_IDEMPOTENCY_RECORD_UNREADABLE')
  })

  for (const [label, secrets] of [
    ['an empty list of secrets', []],
    ['a secret of 31 characters', ['x'.repeat(31)]],
    ['a secret of 31 bytes', [new Uint8Array(31)]],
  ] as const) {
    it(`refuses ${label} as it is constructed`, async () => {
      expect(await codeOf(() => new EncryptedIdempotencyStore(new MemoryIdempotencyStore(), secrets))).toBe(
        'ERR_IDEMPOTENCY_CONFIGURATION',
      )
    })
  }
})

describe('IdempotencyService on an EncryptedIdempotencyStore', () => {
  class RecordingStore extends MemoryIdempotencyStore {
    readonly written: Uint8Array[] = []

    override complete(...args: Parameters<MemoryIdempotencyStore['complete']>): Promise<boolean> {
      this.written.push(args[1])
      return super.complete(...args)
    }
  }

  let inner: RecordingStore
  const services: IdempotencyService[] = []

  beforeEach(() => {
    inner = new RecordingStore()
  })

  afterEach(() => {
    for (const service of services.splice(0)) {
      service.onDestroy()
    }
  })

  function serviceWith(secret: string): IdempotencyService {
    const service = new IdempotencyService(new EncryptedIdempotencyStore(inner, [secret]))
    services.push(service)
    return service
  }

  it('replays a value and a stored failure through a service, with neither in the stored bytes', async () => {
    const service = serviceWith(A)
    const value = vi.fn(async () => ({ card: '4242-secret-value' }))
    const failure = vi.fn(async () => {
      throw new Error('declined for secret-customer')
    })

    await service.run('k1', value)
    await service.run('k2', failure).catch(() => undefined)

    expect(await service.run('k1', value)).toEqual({ value: { card: '4242-secret-value' }, replayed: true })
    expect(await codeOf(() => service.run('k2', failure))).toBe('ERR_IDEMPOTENT_OPERATION_FAILED')
    expect([value.mock.calls.length, failure.mock.calls.length]).toEqual([1, 1])
    expect(inner.written).toHaveLength(2)
    for (const bytes of inner.written) {
      expect(Buffer.from(bytes).includes('secret')).toBe(false)
    }
  })

  it('refuses to replay under another secret, and runs nothing', async () => {
    const fn = vi.fn(async () => 'v')
    await serviceWith(A).run('k1', fn)

    expect(await codeOf(() => serviceWith(B).run('k1', fn))).toBe('ERR_IDEMPOTENCY_RECORD_UNREADABLE')
    expect(fn).toHaveBeenCalledTimes(1)
  })
})
