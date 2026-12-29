import { randomUUID } from 'node:crypto'

import type { HTTPCacheTagVersions } from './store.js'

// The tag markers of the stores that keep one per tag: an entry records the marker each of its tags had, and holds
// while every one of them is unchanged. Each store reads and writes markers with its own client.

/**
 * Whether each tag an entry `recorded` still has the marker it recorded; `read` answers the tags `versions` does not
 * hold.
 */
export async function markersHold(
  recorded: Readonly<Record<string, string>> | undefined,
  versions: HTTPCacheTagVersions,
  read: (tags: string[]) => Promise<(string | undefined)[]>,
): Promise<boolean> {
  if (recorded === undefined) {
    return true
  }

  let current = versions
  const unnamed = Object.keys(recorded).filter(tag => !versions.has(tag))
  if (unnamed.length > 0) {
    const more = await read(unnamed)
    current = new Map([...versions, ...unnamed.map((tag, i) => [tag, more[i]] as const)])
  }

  return Object.keys(recorded).every(tag => recorded[tag] === current.get(tag))
}

// What starts a marker a `put` created. One an eviction wrote is a UUID, which never starts with it.
const PUT_MARKER = 'p:'

/**
 * The markers a write records, or `undefined` when one of its tags may have been evicted since its version was read.
 */
export async function markersFor(
  versions: HTTPCacheTagVersions,
  create: (tag: string, marker: string) => Promise<string | undefined>,
): Promise<Record<string, string> | undefined> {
  const markers = await Promise.all(
    Array.from(versions, async ([tag, version]): Promise<[string, string] | undefined> => {
      if (version !== undefined) {
        return [tag, version]
      }

      // `create` writes only while the tag has no marker. It answers the one the tag has then, or `undefined` to leave
      // the write out.
      const current = await create(tag, PUT_MARKER + randomUUID())

      // A marker no `put` created may be an eviction's, made since the version was read.
      return current?.startsWith(PUT_MARKER) ? [tag, current] : undefined
    }),
  )

  return markers.includes(undefined) ? undefined : Object.fromEntries(markers as [string, string][])
}
