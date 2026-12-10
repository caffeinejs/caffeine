import { describe, expect, it } from 'vitest'

import { on, RUNTIME } from './runtime.testkit.js'

describe('on()', () => {
  // A test limited to several runtimes names them in any order: each one it names runs it.
  it('holds on the running runtime for any set that names it, whatever its place in the set', () => {
    expect([on(RUNTIME), on('node', 'bun'), on('bun', 'node')]).toEqual([true, true, true])
  })

  it('does not hold for a set that leaves the running runtime out', () => {
    expect([on(RUNTIME === 'bun' ? 'node' : 'bun'), on()]).toEqual([false, false])
  })
})
