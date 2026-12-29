import { randomBytes } from 'node:crypto'
import { constants as fs } from 'node:fs'
import { lstat, mkdir, open, readdir, rename, rm, writeFile } from 'node:fs/promises'
import { availableParallelism } from 'node:os'
import { dirname, join, resolve } from 'node:path'

import type { Duration } from '@caffeinejs/std/duration'

import {
  MANIFEST_FILE,
  MANIFEST_VERSION,
  type DotfilePolicy,
  type Encoding,
  type ManifestFile,
  type ManifestVariant,
  type StaticManifest,
  parseManifest,
  VARIANT_DIRECTORY,
  variantPath,
  variantStem,
} from '../manifest/manifest.js'
import { ErrStaticBuild } from '../scan/errors.js'
import { hashFile, readFileEntry, scan, type SkippedFile } from '../scan/scan.js'
import { KEPT_RATIO, SMALLEST_COMPRESSED, compressFile } from './_compress.js'

/** {@link buildStatic}'s options. */
export interface BuildOptions {
  /** The directory to read, written in place. A relative one is resolved against the working directory. */
  readonly root: string
  /**
   * Which paths with a segment starting with `.` are listed. Defaults to `'well-known'`; `'deny'` reads as `'ignore'`.
   */
  readonly dotfiles?: DotfilePolicy
  /** Globs of root-relative paths to leave out, such as `['assets/*.map']`. Defaults to `[]`. */
  readonly exclude?: readonly string[]
  /** Whether to write the `br`, `gzip` and `zstd` variants. Defaults to `true`. */
  readonly compress?: boolean
  /**
   * Content types over the built-in table, keyed by extension (`'.xyz'`) or by root-relative path. Defaults to `{}`.
   */
  readonly types?: Readonly<Record<string, string>>
}

/** What {@link buildStatic} did. */
export interface BuildReport {
  /** Files in the manifest. */
  readonly files: number
  /** Variants in the manifest, written or reused. */
  readonly variants: number
  /** Of {@link BuildReport.variants}, those kept from the previous build. */
  readonly reused: number
  /** Bytes of the files in the manifest, uncompressed. */
  readonly bytes: number
  /** Bytes each coding's variants save over the files they stand for. */
  readonly saved: Readonly<Record<Encoding, number>>
  /** Files a rule left out, each with the rule. */
  readonly skipped: readonly SkippedFile[]
  readonly duration: Duration
}

const ENCODINGS: readonly Encoding[] = ['br', 'gzip', 'zstd']

/** A variant the build keeps: named by its file's name, the hashes of its file and its own, and its coding. */
const STORED = /^[a-z0-9_-][a-z0-9._-]{0,63}\.[0-9a-f]{16}\.[0-9a-f]{16}\.(?:br|gz|zst)$/

/** A temporary a build writes before renaming it into place, or leaves behind when it is stopped. */
const TEMPORARY = /^\.[0-9a-f]{12}\.tmp$/

/**
 * Writes the `static.manifest.json` a mount serves from at the root, and compressed variants of its files. Run one
 * build of a root at a time: each can remove what the other is writing.
 *
 * @throws {@link ErrStaticBuild} when a file has no content type or a name the router would read as syntax, or the root
 *   cannot be read
 */
export async function buildStatic(options: BuildOptions): Promise<BuildReport> {
  const started = performance.now()
  const root = resolve(options.root)
  const { files, skipped } = await scan(root, options)
  const store = await variantDirectory(root)
  const previous = await previousVariants(root)
  // Keyed by the site's paths, "__proto__" among them.
  const entries: Record<string, ManifestFile> = Object.create(null)
  const saved: Record<Encoding, number> = { br: 0, gzip: 0, zstd: 0 }
  let variants = 0
  let reused = 0
  let bytes = 0

  await eachLimited(files, availableParallelism(), async file => {
    const entry = await readFileEntry(root, file.path, file.type)
    const written: Partial<Record<Encoding, ManifestVariant>> = {}

    if (options.compress !== false && file.compressible && entry.size >= SMALLEST_COMPRESSED) {
      const before = previous.get(reuseKey(file.path, entry.hash))

      for (const encoding of ENCODINGS) {
        const kept = await onDisk(root, before?.[encoding])

        if (kept !== undefined) {
          written[encoding] = kept
          saved[encoding] += entry.size - kept.size
          variants++
          reused++
          continue
        }

        const variant = await writeAtomically(
          store,
          temporary => compressFile(join(root, file.path), temporary, encoding, entry.size),
          compressed =>
            compressed.size > entry.size * KEPT_RATIO
              ? undefined
              : variantPath(file.path, entry.hash, compressed.hash, encoding),
        )

        if (variant !== undefined) {
          written[encoding] = { ...variant.written, path: variant.path }
          saved[encoding] += entry.size - variant.written.size
          variants++
        }
      }
    }

    entries[file.path] = { ...entry, variants: written }
    bytes += entry.size
  })

  const manifest: StaticManifest = { files: entries, version: MANIFEST_VERSION }
  await writeAtomically(
    store,
    temporary => writeFile(temporary, `${JSON.stringify(sorted(manifest), null, 2)}\n`, { flag: 'wx' }),
    () => MANIFEST_FILE,
  )

  // Only once the manifest no longer lists them. A build stopped here leaves them for the next one to remove.
  const listed = new Set(Object.values(entries).flatMap(entry => Object.values(entry.variants).map(v => v.path)))

  for (const entry of await readdir(store, { withFileTypes: true })) {
    const path = `${VARIANT_DIRECTORY}/${entry.name}`

    if (entry.isFile() && ((STORED.test(entry.name) && !listed.has(path)) || TEMPORARY.test(entry.name))) {
      await rm(join(root, path), { force: true })
    }
  }

  return { files: files.length, variants, reused, bytes, saved, skipped, duration: performance.now() - started }
}

/** The build's own directory of variants under `root`, made when it is not there. */
async function variantDirectory(root: string): Promise<string> {
  const store = join(root, VARIANT_DIRECTORY)
  const stats = await lstat(store).catch(() => undefined)

  if (stats === undefined) {
    await mkdir(store)
  } else if (!stats.isDirectory()) {
    // A link would have the build write, and remove, wherever it points.
    throw new ErrStaticBuild(
      root,
      `"${VARIANT_DIRECTORY}" is not a directory, and the build keeps the variants there`,
      `Rename "${VARIANT_DIRECTORY}", or move it out of the root`,
    )
  }

  return store
}

/**
 * Has `write` write a temporary file in `directory`, then renames it to the root-relative path `destination` returns,
 * or removes it.
 */
async function writeAtomically<T>(
  directory: string,
  write: (temporary: string) => Promise<T>,
  destination: (written: T) => string | undefined,
): Promise<{ written: T; path: string } | undefined> {
  // Named as `TEMPORARY` matches it: the next build removes one a stopped build left.
  const temporary = join(directory, `.${randomBytes(6).toString('hex')}.tmp`)

  try {
    const written = await write(temporary)
    const path = destination(written)

    if (path !== undefined) {
      await rename(temporary, join(dirname(directory), path))
      return { written, path }
    }
  } catch (err) {
    await rm(temporary, { force: true })
    throw err
  }

  await rm(temporary, { force: true })
  return undefined
}

/** A copy of `value` whose object keys are in sorted order at every depth, so the JSON is the same every build. */
function sorted(value: unknown): unknown {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    return value
  }

  return Object.fromEntries(
    Object.keys(value)
      // By code unit, not by locale: two builds on two machines write the same bytes.
      .toSorted((a, b) => Number(a > b) - Number(a < b))
      .map(key => [key, sorted((value as Record<string, unknown>)[key])]),
  )
}

/** The key a file's variants are kept by from one build to the next. */
function reuseKey(path: string, hash: string): string {
  // The whole hash too: the stem holds only the start of it.
  return `${variantStem(path, hash)} ${hash}`
}

/** The variants the manifest at `root` lists, by {@link reuseKey}; none when it cannot be read. */
async function previousVariants(root: string): Promise<Map<string, ManifestFile['variants']>> {
  let manifest: StaticManifest

  try {
    // Not followed, as the scan does not, and O_NONBLOCK so a FIFO in its place does not hang the open.
    const handle = await open(join(root, MANIFEST_FILE), fs.O_RDONLY | fs.O_NOFOLLOW | fs.O_NONBLOCK)

    try {
      if (!(await handle.stat()).isFile()) {
        return new Map()
      }

      manifest = parseManifest(await handle.readFile('utf8'), root)
    } finally {
      await handle.close()
    }
  } catch {
    return new Map()
  }

  const variants = new Map<string, ManifestFile['variants']>()

  // A file of the same bytes the build does not compress, such as an archive, lists none.
  for (const [path, file] of Object.entries(manifest.files)) {
    const key = reuseKey(path, file.hash)

    variants.set(key, { ...file.variants, ...variants.get(key) })
  }

  return variants
}

/** A copy of `variant` when its file is still a regular file of the listed size and SHA-256, else `undefined`. */
async function onDisk(root: string, variant: ManifestVariant | undefined): Promise<ManifestVariant | undefined> {
  if (variant === undefined) {
    return undefined
  }

  const path = join(root, variant.path)
  const stats = await lstat(path).catch(() => undefined)

  if (stats?.isFile() !== true || stats.size !== variant.size) {
    return undefined
  }

  // A variant damaged at the same size fails verifyStatic, which sends it to a rebuild: that rebuild writes it again.
  const stored = await hashFile(path).catch(() => undefined)

  // Copied field by field: a hand-edited manifest's extra fields must not reach the new one.
  return stored?.hash === variant.hash && stored.size === variant.size
    ? { hash: variant.hash, path: variant.path, size: variant.size }
    : undefined
}

/**
 * Calls `each` on every item, at most `limit` at once; once a call rejects, it waits for those under way and rejects
 * with the first reason.
 */
async function eachLimited<T>(items: readonly T[], limit: number, each: (item: T) => Promise<void>): Promise<void> {
  let next = 0
  const failures: unknown[] = []

  const worker = async () => {
    while (failures.length === 0 && next < items.length) {
      const item = items[next++]!

      try {
        await each(item)
      } catch (err) {
        failures.push(err)
      }
    }
  }

  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, worker))

  if (failures.length > 0) {
    throw failures[0]
  }
}
