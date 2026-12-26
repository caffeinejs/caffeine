import { hostname } from 'node:os'

import { Minute } from '@caffeinejs/std/duration'
import { expect, it } from 'vitest'

import type { DistLockBackend } from './backend.js'
import type { HolderNameOptions } from './holder.js'

const UUID = /[\da-f]{8}(-[\da-f]{4}){3}-[\da-f]{12}/.source

/** Registers the tests of how a backend that makes its holder ids names them. */
export function itNamesItsHolders(
  newBackend: (options?: HolderNameOptions) => DistLockBackend | Promise<DistLockBackend>,
): void {
  async function holderID(options?: HolderNameOptions): Promise<string> {
    const backend = await newBackend(options)

    return (await backend.tryAcquire('k', 1 * Minute))!.holderID
  }

  it('names the host and the process in the holder id', async () => {
    const id = await holderID()
    const random = id.lastIndexOf(':')
    const host = hostname()
      .replace(/[^\w.-]/gu, '-')
      .slice(0, 63)

    expect(id.slice(0, random)).toBe(`${host}:${process.pid}`)
    expect(id.slice(random + 1)).toMatch(new RegExp(`^${UUID}$`))
  })

  it('puts the name it is given in front of the holder id', async () => {
    const id = await holderID({ holderName: () => 'büro 7/αβ😀:x_y.z-1' })

    expect(id).toMatch(new RegExp(`^b-ro-7----:x_y\\.z-1:${UUID}$`))
  })

  it('cuts a name at 100 characters', async () => {
    const id = await holderID({ holderName: () => 'a'.repeat(101) })

    expect(id).toMatch(new RegExp(`^${'a'.repeat(100)}:${UUID}$`))
  })

  it('leaves the random part alone for an empty name', async () => {
    expect(await holderID({ holderName: () => '' })).toMatch(new RegExp(`^${UUID}$`))
  })

  it('gives two locks with one name ids of their own', async () => {
    const backend = await newBackend({ holderName: () => 'billing' })

    const a = (await backend.tryAcquire('a', 1 * Minute))!
    const b = (await backend.tryAcquire('b', 1 * Minute))!

    expect(a.holderID).not.toBe(b.holderID)
  })

  it('rejects with the error of a name function that throws, and takes no key', async () => {
    const boom = new Error('boom')
    let failed = false
    const backend = await newBackend({
      holderName: () => {
        if (failed) {
          return 'x'
        }

        failed = true
        throw boom
      },
    })

    await expect(backend.tryAcquire('k', 1 * Minute)).rejects.toBe(boom)

    expect((await backend.tryAcquire('k', 1 * Minute))?.fencingToken).toBe(1)
  })
}
