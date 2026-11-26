import { describe, expect, it } from 'vitest'

import { noop } from './noop.js'

describe('noop()', () => {
  // A verb decorator replaces the body it stands in. Should one run, it returns nothing and reads none of its arguments.
  it('returns undefined, whatever it is given', () => {
    expect(noop()).toBe(undefined)
    expect(noop('1', { id: 1 })).toBe(undefined)
  })
})
