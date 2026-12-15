import { Millisecond, Second } from '@caffeinejs/std/duration'
import { describe, expect, it, onTestFinished, vi } from 'vitest'

import type { HTTPCacheEntry, HTTPCacheStore, HTTPCacheTagVersions } from './store.js'

const entry = (payload: string | Uint8Array, extra?: Partial<HTTPCacheEntry>): HTTPCacheEntry => ({
  payload,
  statusCode: 200,
  headers: {},
  ...extra,
})

/** The versions `store` holds of `tags` now: what a response produced from here on is put under. */
export async function versionsOf(store: HTTPCacheStore, ...tags: string[]): Promise<HTTPCacheTagVersions> {
  return (await store.get('versions-of', { tags })).versions
}

/**
 * The clock of a store that reads `Date.now()`: moves `Date` forward by `ms`. `Date` alone is faked, from the first
 * call in a case until the case ends.
 */
export function elapseDate(ms: number): void {
  if (!vi.isFakeTimers()) {
    vi.useFakeTimers({ toFake: ['Date'] })
    onTestFinished(() => {
      vi.useRealTimers()
    })
  }
  vi.setSystemTime(Date.now() + ms)
}

/**
 * What every {@link HTTPCacheStore} owes the HTTP cache, stated once. `factory` hands back a store nothing
 * else writes to, so a case never reads another one's entries. `elapse` moves the store's clock forward by `ms`:
 * {@link elapseDate} for a store in this process.
 */
export function describeHTTPCacheStoreContract(
  name: string,
  factory: () => HTTPCacheStore | Promise<HTTPCacheStore>,
  elapse: (ms: number) => void | Promise<void>,
): void {
  describe(`${name}: HTTPCacheStore contract`, () => {
    it('reads back what was put, field by field', async () => {
      const store = await factory()
      const full: HTTPCacheEntry = {
        payload: '{"id":1}',
        statusCode: 404,
        etag: '"abc"',
        lastModified: 'Mon, 01 Jan 2024 00:00:00 GMT',
        storedAt: 1_700_000_000_000,
        headers: { 'content-type': 'application/json', link: ['</a>; rel="next"', '</b>; rel="prev"'] },
      }

      await store.put('k', full, { ttl: 60 * Second, tags: await versionsOf(store, 'pets', 'all') })

      expect((await store.get('k')).entry).toEqual(full)
      expect((await store.get('k', { tags: ['pets', 'all'] })).entry).toEqual(full)
    })

    it('leaves the optional fields of the entry it replaces behind', async () => {
      const store = await factory()
      await store.put('k', entry('old', { etag: '"old"', lastModified: 'Mon, 01 Jan 2024 00:00:00 GMT' }), {
        ttl: 60 * Second,
      })

      await store.put('k', entry('new'), { ttl: 60 * Second })

      const read = (await store.get('k')).entry
      expect(read?.payload).toBe('new')
      expect(read?.etag).toBeUndefined()
      expect(read?.lastModified).toBeUndefined()
    })

    // A Buffer is what a handler that answers with bytes hands over: it must come back as bytes, and the same
    // ones, including sequences that are not valid UTF-8.
    it('keeps a Buffer payload as the same bytes, and a string payload a string', async () => {
      const store = await factory()
      const bytes = Buffer.from([0x00, 0xff, 0xfe, 0x80, 0xc3, 0x28, 0x0a])

      await store.put('bin', entry(bytes), { ttl: 60 * Second })
      await store.put('text', entry('héllo'), { ttl: 60 * Second })

      const bin = (await store.get('bin')).entry
      expect(Buffer.isBuffer(bin?.payload)).toBe(true)
      expect(Buffer.compare(bin!.payload as Buffer, bytes)).toBe(0)
      expect((await store.get('text')).entry?.payload).toBe('héllo')
    })

    // What the server hands the cache for bytes is a plain Uint8Array, not a Buffer: it must come back as the same
    // bytes too.
    it('keeps a plain Uint8Array payload as the same bytes', async () => {
      const store = await factory()
      const bytes = new Uint8Array([0x00, 0xff, 0xfe, 0x80, 0xc3, 0x28, 0x0a])

      await store.put('plain', entry(bytes), { ttl: 60 * Second })

      const read = (await store.get('plain')).entry
      expect(read?.payload).toBeInstanceOf(Uint8Array)
      expect([...(read!.payload as Uint8Array)]).toEqual([...bytes])
    })

    it('reads an absent key as undefined', async () => {
      const store = await factory()

      expect((await store.get('nothing')).entry).toBeUndefined()
      expect((await store.get('nothing', { tags: ['pets'] })).entry).toBeUndefined()
    })

    it('reads an entry past its ttl as undefined', async () => {
      const store = await factory()
      await store.put('k', entry('v'), { ttl: 10 * Millisecond, tags: await versionsOf(store, 'pets') })

      await elapse(40)

      expect((await store.get('k')).entry).toBeUndefined()
    })

    // A ttl of zero is "do not keep this", never "keep this forever".
    it('stores nothing under a ttl that is not positive', async () => {
      const store = await factory()

      await store.put('zero', entry('v'), { ttl: 0 })
      await store.put('unparsable', entry('v'), { ttl: Number.NaN })
      await store.put('kept', entry('v'), { ttl: 60 * Second })

      expect((await store.get('zero')).entry).toBeUndefined()
      expect((await store.get('unparsable')).entry).toBeUndefined()
      expect((await store.get('kept')).entry?.payload).toBe('v')
    })

    it('hides every entry carrying an evicted tag, and no other', async () => {
      const store = await factory()
      await store.put('pet-1', entry('1'), { ttl: 60 * Second, tags: await versionsOf(store, 'pets') })
      await store.put('pet-2', entry('2'), { ttl: 60 * Second, tags: await versionsOf(store, 'pets') })
      await store.put('owner-1', entry('o'), { ttl: 60 * Second, tags: await versionsOf(store, 'owners') })
      await store.put('plain', entry('p'), { ttl: 60 * Second })

      await store.evictByTag('pets')

      expect((await store.get('pet-1')).entry).toBeUndefined()
      expect((await store.get('pet-2', { tags: ['pets'] })).entry).toBeUndefined()
      expect((await store.get('owner-1')).entry?.payload).toBe('o')
      expect((await store.get('plain')).entry?.payload).toBe('p')
    })

    it('takes an entry with several tags down with any one of them', async () => {
      const store = await factory()
      await store.put('by-a', entry('a'), { ttl: 60 * Second, tags: await versionsOf(store, 'a', 'b') })
      await store.put('by-b', entry('b'), { ttl: 60 * Second, tags: await versionsOf(store, 'a', 'b') })

      await store.evictByTag('a')
      expect((await store.get('by-a')).entry).toBeUndefined()

      await store.put('by-b', entry('b2'), { ttl: 60 * Second, tags: await versionsOf(store, 'a', 'b') })
      await store.evictByTag(['b'])
      expect((await store.get('by-b')).entry).toBeUndefined()
    })

    it('reads an entry put again after an eviction', async () => {
      const store = await factory()
      await store.put('k', entry('before'), { ttl: 60 * Second, tags: await versionsOf(store, 'pets') })
      await store.evictByTag('pets')

      await store.put('k', entry('after'), { ttl: 60 * Second, tags: await versionsOf(store, 'pets') })

      expect((await store.get('k')).entry?.payload).toBe('after')
      expect((await store.get('k', { tags: ['pets'] })).entry?.payload).toBe('after')
    })

    // Every eviction of a tag hides what was stored under it since the last one, not only the first eviction.
    it('hides an entry put again after an eviction once the tag is evicted again', async () => {
      const store = await factory()
      await store.put('k', entry('first'), { ttl: 60 * Second, tags: await versionsOf(store, 'pets') })
      await store.evictByTag('pets')
      await store.put('k', entry('second'), { ttl: 60 * Second, tags: await versionsOf(store, 'pets') })

      await store.evictByTag('pets')

      expect((await store.get('k')).entry).toBeUndefined()
      expect((await store.get('k', { tags: ['pets'] })).entry).toBeUndefined()
    })

    it('evicts several tags at once, and nothing for an empty list or a tag nothing carries', async () => {
      const store = await factory()
      await store.put('a', entry('a'), { ttl: 60 * Second, tags: await versionsOf(store, 'a') })
      await store.put('b', entry('b'), { ttl: 60 * Second, tags: await versionsOf(store, 'b') })
      await store.put('c', entry('c'), { ttl: 60 * Second, tags: await versionsOf(store, 'c') })

      await store.evictByTag([])
      await store.evictByTag('never-used')
      expect((await store.get('a')).entry?.payload).toBe('a')

      await store.evictByTag(['a', 'b'])
      expect((await store.get('a')).entry).toBeUndefined()
      expect((await store.get('b')).entry).toBeUndefined()
      expect((await store.get('c')).entry?.payload).toBe('c')
    })

    it('never touches an entry stored without tags', async () => {
      const store = await factory()
      await store.put('plain', entry('p'), { ttl: 60 * Second })

      await store.evictByTag(['plain', 'pets', 'all'])

      expect((await store.get('plain')).entry?.payload).toBe('p')
    })

    // Naming a tag the entry does not carry, or leaving out one it does, must not change which entry is answered.
    it('answers the same entry whatever tags the read names', async () => {
      const store = await factory()
      await store.put('k', entry('v'), { ttl: 60 * Second, tags: await versionsOf(store, 'pets', 'all') })

      expect((await store.get('k', { tags: ['pets'] })).entry?.payload).toBe('v')
      expect((await store.get('k', { tags: ['unrelated'] })).entry?.payload).toBe('v')
      expect((await store.get('k', { tags: [] })).entry?.payload).toBe('v')

      await store.evictByTag('all')

      expect((await store.get('k', { tags: ['pets'] })).entry).toBeUndefined()
      expect((await store.get('k', { tags: ['unrelated'] })).entry).toBeUndefined()
      expect((await store.get('k')).entry).toBeUndefined()
    })

    // A version the caller did not ask for would put its next entry under a tag it never named.
    it('answers a version for each tag the read names and for no other, whatever became of the entry', async () => {
      const store = await factory()
      const named = async (key: string, tags?: string[]) => [...(await store.get(key, { tags })).versions.keys()]

      expect(await named('k', ['pets', 'other'])).toEqual(['pets', 'other'])

      await store.put('k', entry('v'), { ttl: 60 * Second, tags: await versionsOf(store, 'pets', 'all') })
      expect(await named('k', ['pets'])).toEqual(['pets'])
      expect(await named('k', [])).toEqual([])
      expect(await named('k')).toEqual([])

      await store.evictByTag('all')
      expect(await named('k', ['pets'])).toEqual(['pets'])
    })

    it('has no version of a tag until it is evicted, and reading does not give it one', async () => {
      const store = await factory()

      expect((await versionsOf(store, 'pets')).get('pets')).toBeUndefined()
      expect((await versionsOf(store, 'pets')).get('pets')).toBeUndefined()

      await store.evictByTag('pets')
      expect((await versionsOf(store, 'pets')).get('pets')).toEqual(expect.any(String))
    })

    // What a request produced from data it read before the eviction is as old as that data, however late it is put.
    it.each([
      ['no version yet', 0],
      ['a version', 1],
    ])(
      'never serves what is put under versions read before an eviction, for a tag with %s',
      async (_name, evictions) => {
        const store = await factory()
        for (let i = 0; i < evictions; i++) {
          await store.evictByTag('pets')
        }

        const versions = await versionsOf(store, 'pets', 'all')
        await store.evictByTag('pets')
        await store.put('k', entry('old'), { ttl: 60 * Second, tags: versions })

        expect((await store.get('k')).entry).toBeUndefined()
        expect((await store.get('k', { tags: ['pets', 'all'] })).entry).toBeUndefined()
      },
    )

    it('serves what is put under versions read before the eviction of another tag', async () => {
      const store = await factory()
      const versions = await versionsOf(store, 'pets')
      await store.evictByTag('owners')

      await store.put('k', entry('v'), { ttl: 60 * Second, tags: versions })

      expect((await store.get('k')).entry?.payload).toBe('v')
    })

    // A tag can come from a request, so any text is one.
    it.each(['{x}', 'a b', 'a:b', '\ud800'])('stores and evicts under the tag %j', async tag => {
      const store = await factory()
      await store.put('k', entry('v'), { ttl: 60 * Second, tags: await versionsOf(store, tag) })
      expect((await store.get('k', { tags: [tag] })).entry?.payload).toBe('v')

      await store.evictByTag(tag)

      expect((await store.get('k')).entry).toBeUndefined()
    })

    it('rejects a call whose signal is already aborted, and does nothing for it', async () => {
      const store = await factory()
      await store.put('k', entry('v'), { ttl: 60 * Second, tags: await versionsOf(store, 'pets') })
      const signal = AbortSignal.abort()

      await expect(store.get('k', { signal })).rejects.toThrow()
      await expect(store.put('other', entry('o'), { ttl: 60 * Second, signal })).rejects.toThrow()
      await expect(store.evictByTag('pets', { signal })).rejects.toThrow()

      expect((await store.get('other')).entry).toBeUndefined()
      expect((await store.get('k')).entry?.payload).toBe('v')
    })

    it('takes a signal that is not aborted in its stride', async () => {
      const store = await factory()
      const signal = new AbortController().signal

      await store.put('k', entry('v'), { ttl: 60 * Second, tags: await versionsOf(store, 'pets'), signal })
      expect((await store.get('k', { signal, tags: ['pets'] })).entry?.payload).toBe('v')

      await store.evictByTag('pets', { signal })
      expect((await store.get('k', { signal })).entry).toBeUndefined()
    })

    // Every read the HTTP cache makes carries a signal: a store that answers a signalled read another way than an
    // unsignalled one must still hand bytes back as the same bytes.
    it('keeps a Buffer payload a Buffer, byte for byte, through a read that carries a signal', async () => {
      const store = await factory()
      const signal = new AbortController().signal
      const bytes = Buffer.from([0x00, 0xff, 0xfe, 0x80, 0xc3, 0x28, 0x0a])

      await store.put('bin', entry(bytes), { ttl: 60 * Second, signal })
      const read = (await store.get('bin', { signal })).entry

      expect(Buffer.isBuffer(read?.payload)).toBe(true)
      expect(Buffer.compare(read!.payload as Buffer, bytes)).toBe(0)
    })
  })
}
