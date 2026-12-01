import { describe, expect, it } from 'vitest'

import { ServerOwners } from './server_owners.js'

describe('ServerOwners', () => {
  // One registration per server records the requests no route matched, so they are counted once.
  it('lets the first to claim a server keep it, and refuses every other', () => {
    const owners = new ServerOwners()
    const first = {}
    const second = {}

    expect(owners.claim(undefined, first)).toBe(true)
    expect(owners.claim(undefined, first)).toBe(true)
    expect(owners.claim(undefined, second)).toBe(false)
  })

  it('claims each listener apart from the application server', () => {
    const owners = new ServerOwners()
    const main = {}
    const admin = {}

    expect(owners.claim(undefined, main)).toBe(true)
    expect(owners.claim('admin', admin)).toBe(true)
    expect(owners.claim('admin', main)).toBe(false)
  })
})
