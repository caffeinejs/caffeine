import { createHash } from 'node:crypto'
import { constants } from 'node:fs'
import { lstat, open, realpath, stat, type FileHandle } from 'node:fs/promises'
import { basename, dirname, isAbsolute, join, relative, sep } from 'node:path'
import { type Transform, Writable } from 'node:stream'
import { pipeline } from 'node:stream/promises'
import { constants as zlib, createBrotliDecompress, createGunzip, createZstdDecompress } from 'node:zlib'

import type { ByteSize } from '@caffeinejs/std/bytes'

import {
  assertStoredHash,
  ErrStaticManifest,
  MANIFEST_FILE,
  parseManifest,
  type Encoding,
  type ManifestFile,
  type ManifestVariant,
} from '../manifest/manifest.js'
import { ZSTD_WINDOW_LOG } from './_compress.js'

export interface VerifyOptions {
  /** The completed release directory. Its contents must stay immutable while verification runs. */
  readonly root: string
  /** Aborting rejects with the signal's reason. */
  readonly signal?: AbortSignal
}

/** Counts each manifest entry and its stored variants, even when entries share a variant file. */
export interface VerifyReport {
  readonly files: number
  readonly variants: number
  /** Stored bytes checked: every identity and every variant it lists. */
  readonly bytes: ByteSize
}

const PASS_ROOT = 'Pass the directory containing the release'
const CHECK_FILE = 'Check the file in the staged release'

/**
 * Verifies the manifest and all listed bytes of a staged directory without writing to it.
 * It also decodes each stored variant and checks the length and SHA-256 of its identity.
 *
 * @throws {@link ErrStaticManifest} when the release fails verification.
 */
export async function verifyStatic({ root, signal }: VerifyOptions): Promise<VerifyReport> {
  signal?.throwIfAborted()
  const real = await realRoot(root)
  const stored = await withStored(root, real, MANIFEST_FILE, signal, handle => handle.readFile({ signal }))
  let text: string

  try {
    text = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(stored)
  } catch {
    throw new ErrStaticManifest(root, `"${MANIFEST_FILE}" is not valid UTF-8`, `Regenerate "${MANIFEST_FILE}" as UTF-8`)
  }

  const manifest = parseManifest(text, root, true)
  const entries = Object.entries(manifest.files)
  let variants = 0
  let bytes = 0

  for (const [path, file] of entries) {
    await verifyStored(root, real, path, file, signal)
    bytes += file.size

    for (const [encoding, variant] of Object.entries(file.variants) as [Encoding, ManifestVariant][]) {
      await verifyStored(root, real, variant.path, variant, signal, chunks =>
        verifyDecoded(chunks, file, encoding, variant, root, signal),
      )
      variants++
      bytes += variant.size
    }
  }

  // The last file closes after its last check.
  signal?.throwIfAborted()
  return { files: entries.length, variants, bytes }
}

/** The real path of `root`, once it is known to be a directory. */
async function realRoot(root: string): Promise<string> {
  let real: string

  try {
    real = await realpath(root)
    if ((await stat(real)).isDirectory()) {
      return real
    }
  } catch {
    throw new ErrStaticManifest(root, 'the root cannot be read', PASS_ROOT)
  }

  throw new ErrStaticManifest(root, 'the root is not a directory', PASS_ROOT)
}

/**
 * Opens `key` as a regular file whose directory resolves inside the root, and closes it once `use` settles. The final
 * component is never followed.
 */
async function withStored<T>(
  root: string,
  real: string,
  key: string,
  signal: AbortSignal | undefined,
  use: (handle: FileHandle) => Promise<T>,
): Promise<T> {
  signal?.throwIfAborted()
  const failure = (detail: string) => new ErrStaticManifest(root, `"${key}" ${detail}`, CHECK_FILE)
  let handle: FileHandle | undefined

  try {
    const parent = await realpath(join(real, dirname(key)))
    const fromRoot = relative(real, parent)
    if (isAbsolute(fromRoot) || fromRoot === '..' || fromRoot.startsWith('..' + sep)) {
      throw failure('resolves outside the root')
    }

    const file = join(parent, basename(key))
    // Where O_NOFOLLOW is unavailable, the immutable tree permits checking the final component before opening it.
    if (!constants.O_NOFOLLOW && !(await lstat(file)).isFile()) {
      throw failure('is not a regular file')
    }
    // O_NONBLOCK keeps a FIFO from hanging the open before fstat can reject it.
    handle = await open(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
    if (!(await handle.stat()).isFile()) {
      throw failure('is not a regular file')
    }

    return await use(handle)
  } catch (err) {
    signal?.throwIfAborted()
    if (err instanceof ErrStaticManifest) {
      throw err
    }
    throw failure('cannot be read')
  } finally {
    await handle?.close()
  }
}

/** Reads `key` to its end, checking its length and SHA-256; `decode`, when given, consumes the checked chunks. */
async function verifyStored(
  root: string,
  real: string,
  key: string,
  expected: Pick<ManifestVariant, 'hash' | 'size'>,
  signal: AbortSignal | undefined,
  decode?: (chunks: AsyncIterable<Uint8Array>) => Promise<void>,
): Promise<void> {
  await withStored(root, real, key, signal, async handle => {
    let verified = false

    async function* chunks(): AsyncGenerator<Uint8Array> {
      const hash = createHash('sha256')
      let size = 0

      for await (const chunk of handle.createReadStream({ autoClose: false }) as AsyncIterable<Buffer>) {
        signal?.throwIfAborted()
        size += chunk.byteLength

        if (size > expected.size) {
          throw new ErrStaticManifest(
            root,
            `"${key}" exceeds its declared size of ${expected.size} bytes`,
            `Restore "${key}" from the build output`,
          )
        }

        hash.update(chunk)
        yield chunk
      }

      if (size !== expected.size) {
        throw new ErrStaticManifest(
          root,
          `"${key}" has ${size} bytes, the manifest declares ${expected.size} bytes`,
          `Restore "${key}" from the build output`,
        )
      }

      assertStoredHash(root, key, hash.digest('base64'), expected.hash)
      verified = true
    }

    if (decode) {
      await decode(chunks())
    } else {
      for await (const _chunk of chunks()) {
        // Reading through EOF verifies both the length and the digest.
      }
    }

    if (!verified) {
      throw new ErrStaticManifest(root, `"${key}" was not read to its end`, CHECK_FILE)
    }
  })
}

async function verifyDecoded(
  chunks: AsyncIterable<Uint8Array>,
  identity: ManifestFile,
  encoding: Encoding,
  variant: ManifestVariant,
  root: string,
  signal?: AbortSignal,
): Promise<void> {
  const problem = (detail: string) =>
    new ErrStaticManifest(root, `"${variant.path}" ${detail}`, 'Rebuild the release with buildStatic({ root })')
  const hash = createHash('sha256')
  let size = 0
  const sink = new Writable({
    write(chunk: Buffer, _encoding, callback) {
      size += chunk.byteLength

      if (size > identity.size) {
        callback(problem(`decodes to more than the identity's ${identity.size} bytes`))
        return
      }

      hash.update(chunk)
      callback()
    },
  })

  let decoder: Transform & { readonly bytesWritten: number }

  switch (encoding) {
    case 'br':
      decoder = createBrotliDecompress()
      break
    case 'gzip':
      decoder = createGunzip()
      break
    case 'zstd':
      decoder = createZstdDecompress({ params: { [zlib.ZSTD_d_windowLogMax]: ZSTD_WINDOW_LOG } })
      break
  }

  try {
    await pipeline(chunks, decoder, sink, { signal })
  } catch (err) {
    signal?.throwIfAborted()
    if (err instanceof ErrStaticManifest) {
      throw err
    }

    throw problem(`cannot be decoded as ${encoding}`)
  }

  if (decoder.bytesWritten !== variant.size) {
    throw problem(`contains trailing bytes after the ${encoding} representation`)
  }

  if (size !== identity.size || hash.digest('base64') !== identity.hash) {
    throw problem("does not decode to the identity's length and SHA-256")
  }
}
