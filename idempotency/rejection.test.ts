import { runInNewContext } from 'node:vm'

import { describe, expect, it } from 'vitest'

import { handled } from './rejection.js'
import { rejects, unhandledDuring } from './unhandled.testkit.js'

describe('handled', () => {
  it('returns the value it was given', () => {
    const value = { id: 1 }

    expect(handled(value)).toBe(value)
    expect(handled('k1')).toBe('k1')
  })

  it('leaves no rejection unhandled for a rejected Promise', async () => {
    expect(await unhandledDuring(() => void handled(rejects()))).toEqual([])
  })

  // A Promise made in another realm, such as a `node:vm` context, is no instance of this realm's Promise.
  it('leaves no rejection unhandled for a Promise from another realm', async () => {
    const foreign = () => runInNewContext("Promise.reject(new Error('lookup failed'))") as unknown

    expect(await unhandledDuring(() => void handled(foreign()))).toEqual([])
  })
})
