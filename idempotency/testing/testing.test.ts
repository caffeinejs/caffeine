import { AssertionError } from 'node:assert'

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import type {
  IdempotencyAcquireResult,
  IdempotencyClaim,
  IdempotencyCompleteOptions,
  IdempotencyLease,
  IdempotencyStore,
} from '../store.js'
import { MemoryIdempotencyStore } from '../store/memory/memory.js'
import { idempotencyStoreContract, type IdempotencyStoreContractCase } from './testing.js'

class AlwaysAcquiresStore extends MemoryIdempotencyStore {
  override async acquire(claim: IdempotencyClaim): Promise<IdempotencyAcquireResult> {
    await super.acquire(claim)
    return { state: 'acquired' }
  }
}

class IgnoresOwnerStore implements IdempotencyStore {
  readonly #inner = new MemoryIdempotencyStore()
  readonly #owners = new Map<string, string>()

  async acquire(claim: IdempotencyClaim): Promise<IdempotencyAcquireResult> {
    const result = await this.#inner.acquire(claim)
    if (result.state === 'acquired') {
      this.#owners.set(claim.key, claim.owner)
    }
    return result
  }

  extend(lease: IdempotencyLease, lockTTL: number) {
    return this.#inner.extend(lease, lockTTL)
  }

  async complete(lease: IdempotencyLease, outcome: Uint8Array, ttl: number, options?: IdempotencyCompleteOptions) {
    const owner = this.#owners.get(lease.key)
    return this.#inner.complete(owner === undefined ? lease : { key: lease.key, owner }, outcome, ttl, options)
  }

  release(lease: IdempotencyLease) {
    return this.#inner.release(lease)
  }
}

const casesFor = (store: () => IdempotencyStore): IdempotencyStoreContractCase[] =>
  idempotencyStoreContract(() => ({
    store: store(),
    elapse: async d => {
      vi.setSystemTime(Date.now() + d)
    },
  }))

const named = (cases: IdempotencyStoreContractCase[], name: string): IdempotencyStoreContractCase => {
  const found = cases.filter(c => c.name === name)
  if (found.length !== 1) {
    throw new Error(`Expected one case named "${name}", found ${found.length}`)
  }
  return found[0]!
}

describe('idempotencyStoreContract', () => {
  beforeEach(() => {
    vi.useFakeTimers({ toFake: ['Date'] })
  })

  afterEach(() => {
    vi.useRealTimers()
  })

  it('passes every case on the memory store', async () => {
    const cases = casesFor(() => new MemoryIdempotencyStore())

    expect(cases.length).toBe(15)
    for (const c of cases) {
      await expect(c.run(), c.name).resolves.toBeUndefined()
    }
  })

  it('rejects the in-flight case on a store that never answers in-flight', async () => {
    const c = named(
      casesFor(() => new AlwaysAcquiresStore()),
      'answers in-flight with the first fingerprint while the lease lives',
    )

    await expect(c.run()).rejects.toBeInstanceOf(AssertionError)
  })

  it('rejects the simultaneous-acquire case on a store that gives every caller the lease', async () => {
    const c = named(
      casesFor(() => new AlwaysAcquiresStore()),
      'gives one of many simultaneous acquires the lease',
    )

    await expect(c.run()).rejects.toBeInstanceOf(AssertionError)
  })

  it('rejects the owner case on a store whose complete ignores the owner', async () => {
    const c = named(
      casesFor(() => new IgnoresOwnerStore()),
      'refuses complete, extend and release from another owner',
    )

    await expect(c.run()).rejects.toBeInstanceOf(AssertionError)
  })
})
