import type { Dirent } from 'node:fs'
import { lstat, opendir } from 'node:fs/promises'
import { join } from 'node:path'

import type { IContext } from '@caffeinejs/http'
import type { ByteSize } from '@caffeinejs/std/bytes'

import { contentTypeOf } from './content_type.js'
import { nameProblem, pathServed, type DotfilePolicy, type ManifestFile } from './manifest/manifest.js'
import { isoSecond } from './scan/scan.js'
import { writeCacheControl } from './serve.js'

/** One directory as a listing shows it: what the mount serves directly in it, each list sorted by name. */
export interface DirectoryListing {
  /**
   * The directory under the mount's prefix, not percent-encoded: `''` at the prefix, else ending in `/`, such as
   * `'docs/api/'`.
   */
  readonly path: string
  /**
   * Subdirectory names. On a manifest or scan mount, those holding a file the mount serves; on a live mount, those
   * the mount's rules do not hide, empty ones included.
   */
  readonly directories: readonly string[]
  readonly files: readonly ListedFile[]
  /**
   * Whether entries were left out: a listing holds at most 1000. A manifest or scan mount keeps the first by name; a
   * live mount keeps the first the directory yields, and stops reading after 10000 entries, kept or not, so it is
   * `true` once that many are read, even when the listing holds every entry it would show.
   */
  readonly truncated: boolean
}

/** One file in a {@link DirectoryListing}. */
export interface ListedFile {
  readonly name: string
  readonly size: ByteSize
  /** The `Content-Type` the file is served with. */
  readonly type: string
  /** ISO 8601, to the second. */
  readonly lastModified: string
}

/**
 * Writes a listing in a format of your own, such as Markdown. Names come from the file system: escape them for the
 * format you write, since a file name can hold markup.
 */
export interface ListingRenderer {
  /** `Content-Type` of what `render` returns, such as `'text/markdown; charset=utf-8'`. */
  readonly type: string
  render(listing: DirectoryListing): string
}

/** The most entries, directories and files together, one listing holds. */
export const LISTING_LIMIT = 1000

/** The most directory entries a live listing reads, kept or not. */
export const LISTING_READ_LIMIT = 10 * LISTING_LIMIT

/** The renderer `listing: true` stands for: the listing as JSON. */
export const JSON_LISTING: ListingRenderer = Object.freeze({
  type: 'application/json; charset=utf-8',
  render: (listing: DirectoryListing) => JSON.stringify(listing),
})

/** What a listing reads of a file, as a manifest entry holds it. */
type FileFacts = Pick<ManifestFile, 'type' | 'size' | 'lastModified'>

/**
 * Listings of every directory that holds one of `files` (path → facts), at any depth and `''` included, but those
 * holding a file named `index`, keyed by {@link DirectoryListing.path}.
 */
export function manifestListings(
  files: Iterable<readonly [string, FileFacts]>,
  index: string | false,
): Map<string, DirectoryListing> {
  const directories = new Map<string, { directories: Set<string>; files: ListedFile[] }>()
  const at = (path: string) => {
    let entry = directories.get(path)
    if (entry === undefined) {
      entry = { directories: new Set(), files: [] }
      directories.set(path, entry)
    }
    return entry
  }
  const indexed = new Set<string>()

  // The mount's root is a directory even when the mount serves nothing in it.
  at('')

  for (const [path, facts] of files) {
    const segments = path.split('/')
    const name = segments.pop()!

    // Every ancestor holds the next one down: `''` holds `a`, `a/` holds `b`.
    for (let i = 0; i < segments.length; i++) {
      at(
        segments
          .slice(0, i)
          .map(segment => `${segment}/`)
          .join(''),
      ).directories.add(segments[i]!)
    }

    const directory = segments.map(segment => `${segment}/`).join('')
    at(directory).files.push({ name, size: facts.size, type: facts.type, lastModified: facts.lastModified })

    if (index !== false && name === index) {
      indexed.add(directory)
    }
  }

  const listings = new Map<string, DirectoryListing>()

  for (const [path, entry] of directories) {
    if (!indexed.has(path)) {
      listings.set(path, limited(path, [...entry.directories], entry.files, false))
    }
  }

  return listings
}

/**
 * The listing of the directory `path` (`''` or ending in `/`) at real path `real`, already checked: the files and
 * directories in it the rules serve, never a symlink, read one entry at a time up to {@link LISTING_READ_LIMIT}.
 */
export async function readListing(
  real: string,
  path: string,
  rules: { readonly dotfiles: DotfilePolicy; readonly exclude: readonly string[] },
): Promise<DirectoryListing> {
  const directories: string[] = []
  const files: ListedFile[] = []
  let read = 0
  let truncated = false

  const dir = await opendir(real)

  try {
    for (;;) {
      // The budget is checked before the next entry is read, so no more than it is ever read.
      if (read === LISTING_READ_LIMIT) {
        truncated = true
        break
      }

      const entry = await dir.read()

      if (entry === null) {
        break
      }

      read++

      const kind = keptKind(entry, path, rules)

      if (kind === undefined) {
        continue
      }

      // A kept entry past the limit: the listing is full.
      if (directories.length + files.length === LISTING_LIMIT) {
        truncated = true
        break
      }

      if (kind === 'directory') {
        directories.push(entry.name)
        continue
      }

      // One at a time: a large directory never queues a stat per entry at once.
      const file = await listedFile(real, path, entry.name)

      if (file !== undefined) {
        files.push(file)
      }
    }
  } finally {
    await dir.close()
  }

  return limited(path, directories, files, truncated)
}

/** Whether the entry of the directory at `path` is listed, as a file or a directory: never a symlink or a name the rules hide. */
function keptKind(
  entry: Dirent,
  path: string,
  rules: { readonly dotfiles: DotfilePolicy; readonly exclude: readonly string[] },
): 'file' | 'directory' | undefined {
  if (nameProblem(entry.name) !== undefined || pathServed(path + entry.name, rules) !== 'serve') {
    return undefined
  }

  if (entry.isFile()) {
    return 'file'
  }

  return entry.isDirectory() ? 'directory' : undefined
}

/** The file `name` of the directory at `path`, real path `real`, as a listing shows it, or `undefined` once it is gone. */
async function listedFile(real: string, path: string, name: string): Promise<ListedFile | undefined> {
  try {
    const stats = await lstat(join(real, name))

    return stats.isFile()
      ? {
          name,
          size: stats.size,
          type: contentTypeOf(path + name)?.type ?? 'application/octet-stream',
          lastModified: isoSecond(stats.mtimeMs),
        }
      : undefined
  } catch {
    return undefined
  }
}

/** Answers with `listing` written by `renderer`. */
export function sendListing(
  ctx: IContext,
  listing: DirectoryListing,
  renderer: ListingRenderer,
  cacheControl: string,
): IContext {
  return writeCacheControl(
    ctx.header('content-type', renderer.type).header('x-content-type-options', 'nosniff'),
    cacheControl,
  ).body(renderer.render(listing))
}

/** The listing of `path`, each list sorted by name, holding the first {@link LISTING_LIMIT} entries, directories first. */
function limited(
  path: string,
  directories: readonly string[],
  files: readonly ListedFile[],
  truncated: boolean,
): DirectoryListing {
  const sortedDirectories = directories.toSorted(byName)
  const sortedFiles = files.toSorted((a, b) => byName(a.name, b.name))
  const kept = sortedDirectories.slice(0, LISTING_LIMIT)

  return {
    path,
    directories: kept,
    files: sortedFiles.slice(0, LISTING_LIMIT - kept.length),
    truncated: truncated || sortedDirectories.length + sortedFiles.length > LISTING_LIMIT,
  }
}

/** Code-unit order, the same everywhere. */
function byName(a: string, b: string): number {
  if (a < b) {
    return -1
  }

  return a > b ? 1 : 0
}
