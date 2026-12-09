import { describe, expect, it } from 'vitest'

import { compileArgsWith } from './parameters.js'

const noBase = () => () => undefined

describe('compileArgsWith', () => {
  // A pick that throws after an asynchronous one rejected must not leave that rejection unobserved: Node reports it
  // as unhandled, and by default ends the process.
  // The picks after the one that threw never run: the handler will not, and a pick can start work, such as reading
  // the body.
  it('rejects, rather than throws, when a pick throws after an asynchronous pick that rejected, and runs no pick after it', async () => {
    const early = new Error('early')
    const late = new Error('late')
    let afterRan = false
    const args = compileArgsWith<undefined, undefined>(
      [
        { type: 'early', async: true, picker: () => Promise.reject(early) },
        {
          type: 'late',
          picker: () => {
            throw late
          },
        },
        {
          type: 'after',
          picker: () => {
            afterRan = true
          },
        },
      ],
      noBase,
    )

    let result: unknown
    expect(() => {
      result = args(undefined, undefined)
    }).not.toThrow()
    await expect(result).rejects.toBe(early)
    expect(afterRan).toBe(false)
  })
})
