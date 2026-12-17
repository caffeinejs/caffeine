import { describe, expect, it } from 'vitest'

import { ErrConflictingResolvers } from '../errors.js'

describe('error messages', () => {
  it('prints each solution under one bullet', () => {
    // The strings once carried their own dash and rendered as `  - - Keep only one of them`.
    const err = new ErrConflictingResolvers(Symbol('first'), Symbol('second'))

    const bullets = err.message.split('\n').filter(line => line.startsWith('  - '))

    expect(bullets).toHaveLength(2)
    expect(bullets.some(line => line.startsWith('  - - '))).toBe(false)
  })
})
