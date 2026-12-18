import { randomUUID } from 'node:crypto'

import type { HTTPCacheTagVersions } from './store.js'

// The tag markers of the stores that keep one per tag: an entry records the marker each of its tags had, and holds
// while every one of them is unchanged. Each store reads and writes markers with its own client.

/**
 * Whether an entry is still current: each tag it `recorded` still has the marker it recorded. `versions` holds the
 * markers a read already has; `read` answers the others, in the order of the tags it is given.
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

/**
 * The markers a write records: each tag's version, and for a tag that had none a new marker, which `create` writes.
 * `create` answers `false` when the tag has a marker already, written since its version was read, maybe by an
 * eviction: the write is then left out, and this answers `undefined`.
 */
export async function markersFor(
  versions: HTTPCacheTagVersions,
  create: (tag: string, marker: string) => Promise<boolean>,
): Promise<Record<string, string> | undefined> {
  const markers = await Promise.all(
    Array.from(versions, async ([tag, version]): Promise<[string, string] | undefined> => {
      if (version !== undefined) {
        return [tag, version]
      }

      const created = randomUUID()

      return (await create(tag, created)) ? [tag, created] : undefined
    }),
  )

  return markers.includes(undefined) ? undefined : Object.fromEntries(markers as [string, string][])
}
