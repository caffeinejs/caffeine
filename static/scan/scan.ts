import { createHash } from 'node:crypto'
import { constants, type Dirent } from 'node:fs'
import { open, readdir, stat } from 'node:fs/promises'
import { join, posix, relative, sep } from 'node:path'

import { Second } from '@caffeinejs/std/duration'

import { contentTypeOf } from '../content_type.js'
import {
  covers,
  nameProblem,
  pathRule,
  type DotfilePolicy,
  type ManifestFile,
  validContentTypeHeader,
} from '../manifest/manifest.js'
import { ErrStaticBuild } from './errors.js'

/** What the scan reads besides the fixed rules. */
export interface ScanOptions {
  /** Which paths with a segment starting with `.` are kept. `'deny'` reads as `'ignore'`. Default `'well-known'`. */
  readonly dotfiles?: DotfilePolicy
  /** Globs on root-relative paths, matched after the fixed rules. */
  readonly exclude?: readonly string[]
  /** Extension (`'.xyz'`) or root-relative path to content type, over the built-in table. */
  readonly types?: Readonly<Record<string, string>>
}

/** Why the scan left a file out. A `variant` is one the build keeps in its own directory, `.static-variants/`. */
export type SkipReason = 'dotfile' | 'manifest' | 'variant' | 'symlink' | 'not-a-file' | 'excluded'

/** A file the scan left out, and the rule that did. */
export interface SkippedFile {
  readonly path: string
  readonly reason: SkipReason
}

/** A file the scan keeps: its root-relative POSIX path and how it is typed. */
export interface ScannedFile {
  readonly path: string
  readonly type: string
  readonly compressible: boolean
}

/** What a scan found under a root, each list sorted by path. */
export interface ScanResult {
  readonly files: readonly ScannedFile[]
  readonly skipped: readonly SkippedFile[]
}

/**
 * Walks `root` and decides, file by file, what is served.
 *
 * Fixed rules first: a symlink or anything else that is not a regular file is skipped; a file in the build's own
 * `.static-variants/` is skipped as a `variant`; a path with a segment starting with `.` is skipped as a dotfile unless
 * `dotfiles` keeps it; the manifest is skipped. Then the names: one holding a character the router or a URL reads
 * as syntax, a control character, or not in Unicode NFC fails the scan. Then `exclude`, which matches segments starting with `.` too, and skips every file under a directory it names. Then the type: a file nothing types fails the scan. Every file a rule drops is in `skipped`.
 *
 * @throws {@link ErrStaticBuild} naming the files a name or a type refuses, or a root that cannot be read
 */
export async function scan(root: string, options: ScanOptions = {}): Promise<ScanResult> {
  const { dotfiles = 'well-known', exclude = [], types = {} } = options
  let entries: Dirent[]

  try {
    entries = await readdir(root, { recursive: true, withFileTypes: true })
  } catch {
    throw new ErrStaticBuild(root, 'the root does not exist or cannot be read', 'Build the front end before this step')
  }

  const listed = entries
    .filter(entry => !entry.isDirectory())
    .map(entry => ({ entry, path: relative(root, join(entry.parentPath, entry.name)).split(sep).join('/') }))
    .toSorted((a, b) => (a.path < b.path ? -1 : 1))

  const files: ScannedFile[] = []
  const skipped: SkippedFile[] = []
  const misnamed: string[] = []
  const untyped: string[] = []
  const invalidTypes: string[] = []

  for (const { entry, path } of listed) {
    const reason = fixedRule(entry, path, dotfiles)

    if (reason !== undefined) {
      skipped.push({ path, reason })
      continue
    }

    const problem = nameProblem(path)

    if (problem !== undefined) {
      misnamed.push(problem)
      continue
    }

    if (covers(path, exclude)) {
      skipped.push({ path, reason: 'excluded' })
      continue
    }

    const type = contentTypeOf(path, types)

    if (type === undefined) {
      untyped.push(path)
      continue
    }

    if (!validContentTypeHeader(type.type)) {
      invalidTypes.push(path)
      continue
    }

    files.push({ path, ...type })
  }

  if (misnamed.length > 0) {
    throw new ErrStaticBuild(root, listOf(misnamed), 'Rename the file: its name is both its path on disk and its URL')
  }

  if (untyped.length > 0) {
    throw untypedError(root, untyped)
  }

  if (invalidTypes.length > 0) {
    throw new ErrStaticBuild(
      root,
      `invalid Content-Type for ${listOf(invalidTypes)}`,
      'Supply a valid content type in types',
    )
  }

  return { files, skipped }
}

/**
 * Describes the file at `path` under `root` as a manifest entry with no variant: size, SHA-256, `lastModified`
 * floored to the second, and `type`. The file is read as a stream, so its size is not bounded by a buffer's.
 */
export async function readFileEntry(root: string, path: string, type: string): Promise<ManifestFile> {
  const absolute = join(root, path)
  const { mtimeMs } = await stat(absolute)
  const { hash, size } = await hashFile(absolute)

  return { hash, lastModified: isoSecond(mtimeMs), size, type, variants: {} }
}

/** Base64 SHA-256 and size of the file at `path`, read as a stream and opened without following a symlink. */
export async function hashFile(path: string): Promise<{ hash: string; size: number }> {
  const hash = createHash('sha256')
  let size = 0

  // Undefined where a platform has no `O_NOFOLLOW`, which `|` reads as 0.
  const handle = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW)

  // The stream closes the handle when it ends or fails.
  for await (const chunk of handle.createReadStream()) {
    hash.update(chunk as Buffer)
    size += (chunk as Buffer).byteLength
  }

  return { hash: hash.digest('base64'), size }
}

function fixedRule(entry: Dirent, path: string, dotfiles: DotfilePolicy): SkipReason | undefined {
  if (entry.isSymbolicLink()) {
    return 'symlink'
  }

  if (!entry.isFile()) {
    return 'not-a-file'
  }

  return pathRule(path, dotfiles)
}

function untypedError(root: string, paths: readonly string[]): ErrStaticBuild {
  const byExtension = Map.groupBy(paths, path => posix.extname(path).toLowerCase())
  const details: string[] = []
  const keys: string[] = []

  for (const [ext, group] of byExtension) {
    if (ext === '') {
      for (const path of group) {
        details.push(`no content type for "${path}", which has no extension`)
        keys.push(`'${path}'`)
      }
    } else {
      const count = group.length === 1 ? '1 file' : `${group.length} files`
      details.push(`no content type for "${ext}" (${count}, such as "${group[0]}")`)
      keys.push(`'${ext}'`)
    }
  }

  return new ErrStaticBuild(
    root,
    listOf(details),
    `Add the type to types: { ${keys.map(key => `${key}: '...'`).join(', ')} }`,
    'Add the file to exclude',
  )
}

/** Up to five problems in one line, and how many more there are. */
function listOf(problems: readonly string[]): string {
  const shown = problems.slice(0, 5).join('; ')

  return problems.length > 5 ? `${shown}; and ${problems.length - 5} more` : shown
}

export function isoSecond(mtimeMs: number): string {
  return new Date(Math.floor(mtimeMs / Second) * Second).toISOString().replace('.000Z', 'Z')
}
