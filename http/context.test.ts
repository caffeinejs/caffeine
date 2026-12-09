import { describe, expect, it, vi } from 'vitest'

import { ErrWaitUntilClosed, kHTTPContext } from './context.js'

describe('kHTTPContext', () => {
  // A package that loads its own copy of this one still injects the binding the application made.
  it('is one token across loaded copies of the package', async () => {
    vi.resetModules()
    const copy = await import('./context.js')

    expect(copy.ErrWaitUntilClosed).not.toBe(ErrWaitUntilClosed)
    expect(copy.kHTTPContext).toBe(kHTTPContext)
  })
})
