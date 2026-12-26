import { describe, expect, it, vi } from 'vitest'

import { holderIDs } from './holder.js'

const host = vi.hoisted(() => ({ name: '' }))

vi.mock('node:os', () => ({ hostname: () => host.name }))

// The id without its random part.
function nameOf(id: string): string {
  return id.slice(0, id.lastIndexOf(':'))
}

describe('holderIDs', () => {
  it('keeps only letters, digits, dots, underscores and hyphens of the host name', () => {
    host.name = 'büro:7.local'

    expect(nameOf(holderIDs(undefined)())).toBe(`b-ro-7.local:${process.pid}`)
  })

  it('cuts the host name at 63 characters', () => {
    host.name = 'a'.repeat(64)

    expect(nameOf(holderIDs(undefined)())).toBe(`${'a'.repeat(63)}:${process.pid}`)
  })

  it('reads the host name once, when the backend is created', () => {
    host.name = 'first'
    const newHolderID = holderIDs(undefined)
    host.name = 'second'

    expect([newHolderID(), newHolderID()].map(nameOf)).toEqual([`first:${process.pid}`, `first:${process.pid}`])
  })
})
