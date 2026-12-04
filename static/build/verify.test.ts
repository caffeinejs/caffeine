import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { mkdir, mkdtemp, readFile, rename, rm, stat, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { buffer } from 'node:stream/consumers'
import { brotliCompressSync, constants, createZstdCompress, gzipSync, zstdCompressSync } from 'node:zlib'

import { afterEach, beforeEach, describe, expect, it } from 'vitest'

import { MANIFEST_FILE, type Encoding, type StaticManifest, variantPath } from '../manifest/manifest.js'
import { buildStatic } from './build.js'
import { verifyStatic } from './verify.js'

describe('verifyStatic', () => {
  const contents = 'x'.repeat(8192)
  let root: string
  let manifest: StaticManifest

  beforeEach(async () => {
    root = await mkdtemp(join(tmpdir(), 'caffeine-verify-'))
    await writeFile(join(root, 'app.js'), contents)
    await buildStatic({ root })
    manifest = JSON.parse(await readFile(join(root, MANIFEST_FILE), 'utf8'))
  })

  afterEach(async () => {
    await rm(root, { recursive: true, force: true })
  })

  it('checks all stored representations without rewriting the staged release', async () => {
    const identity = manifest.files['app.js']!
    const variants = Object.values(identity.variants)
    const paths = [MANIFEST_FILE, 'app.js', ...variants.map(v => v.path)]
    const mtimes = () => Promise.all(paths.map(async path => (await stat(join(root, path))).mtimeMs))
    const before = await mtimes()

    await expect(verifyStatic({ root })).resolves.toEqual({
      files: 1,
      variants: 3,
      bytes: identity.size + variants.reduce((sum, variant) => sum + variant.size, 0),
    })
    expect(await mtimes()).toEqual(before)
  })

  async function replaceVariant(encoding: Encoding, encoded: Buffer): Promise<string> {
    const identity = manifest.files['app.js']!
    const hash = createHash('sha256').update(encoded).digest('base64')
    const path = variantPath('app.js', identity.hash, hash, encoding)
    const variant = { hash, path, size: encoded.byteLength }

    await writeFile(join(root, path), encoded)
    await writeFile(
      join(root, MANIFEST_FILE),
      JSON.stringify({
        ...manifest,
        files: { 'app.js': { ...identity, variants: { [encoding]: variant } } },
      }),
    )

    return path
  }

  for (const encoding of ['br', 'gzip', 'zstd'] as const) {
    const encode = { br: brotliCompressSync, gzip: gzipSync, zstd: zstdCompressSync }[encoding]

    it(`rejects a valid, correctly hashed ${encoding} encoding of another same-size identity`, async () => {
      const path = await replaceVariant(encoding, encode('y'.repeat(contents.length)))
      const check = verifyStatic({ root })

      await expect(check).rejects.toThrow(path)
      await expect(check).rejects.toThrow("does not decode to the identity's length and SHA-256")
    })

    it(`stops excess ${encoding} output at the declared identity length`, async () => {
      await replaceVariant(encoding, encode(contents.repeat(10)))
      await expect(verifyStatic({ root })).rejects.toThrow(`more than the identity's ${contents.length} bytes`)
    })

    it(`rejects trailing bytes outside the complete ${encoding} representation`, async () => {
      const encoded = Buffer.concat([encode(contents), Buffer.alloc(1)])
      const path = await replaceVariant(encoding, encoded)
      const check = verifyStatic({ root })

      await expect(check).rejects.toThrow(path)
      await expect(check).rejects.toThrow('trailing bytes')
    })

    it(`rejects a truncated ${encoding} stream even when the stored digest is correct`, async () => {
      await replaceVariant(encoding, encode(contents).subarray(0, -4))
      await expect(verifyStatic({ root })).rejects.toThrow(`cannot be decoded as ${encoding}`)
    })
  }

  it('rejects a zstd variant whose window is over 8 MiB, which a browser cannot decode', async () => {
    // Two writes leave the size unknown to the coder, so the window stays at 2^24.
    const coder = createZstdCompress({ params: { [constants.ZSTD_c_windowLog]: 24 } })
    const frame = buffer(coder)
    coder.write(contents.slice(0, 1))
    coder.end(contents.slice(1))
    const path = await replaceVariant('zstd', await frame)
    const check = verifyStatic({ root })

    await expect(check).rejects.toThrow(path)
    await expect(check).rejects.toThrow('cannot be decoded as zstd')
  })

  it('refuses a file of another length than the manifest declares', async () => {
    await writeFile(join(root, 'app.js'), contents.slice(1))
    await expect(verifyStatic({ root })).rejects.toThrow('"app.js" has 8191 bytes, the manifest declares 8192 bytes')

    await writeFile(join(root, 'app.js'), contents + 'x')
    await expect(verifyStatic({ root })).rejects.toThrow('"app.js" exceeds its declared size of 8192 bytes')
  })

  // The manifest names paths under the root, but a symlinked directory on the way would read bytes from elsewhere.
  it('refuses a file whose directory resolves outside the root', async () => {
    const outside = await mkdtemp(join(tmpdir(), 'caffeine-verify-outside-'))

    try {
      await mkdir(join(root, 'assets'))
      await writeFile(join(root, 'assets', 'a.js'), 'a')
      await buildStatic({ root })
      await rename(join(root, 'assets'), join(outside, 'assets'))
      await symlink(join(outside, 'assets'), join(root, 'assets'))

      await expect(verifyStatic({ root })).rejects.toThrow('"assets/a.js" resolves outside the root')
    } finally {
      await rm(outside, { recursive: true, force: true })
    }
  })

  it('never follows a symlink in place of a listed file', async () => {
    await rename(join(root, 'app.js'), join(root, 'app.real'))
    await symlink(join(root, 'app.real'), join(root, 'app.js'))

    // An open with O_NOFOLLOW fails; where the platform has none, the lstat before it refuses the link.
    await expect(verifyStatic({ root })).rejects.toMatchObject({
      code: 'ERR_STATIC_MANIFEST',
      message: expect.stringMatching(/"app\.js" (cannot be read|is not a regular file)/),
    })
  })

  // Opening a FIFO without O_NONBLOCK waits for a writer that never comes.
  it.skipIf(process.platform === 'win32')(
    'refuses a FIFO in place of a listed file without waiting on it',
    async () => {
      await rm(join(root, 'app.js'))
      execFileSync('mkfifo', [join(root, 'app.js')])

      await expect(verifyStatic({ root })).rejects.toThrow('"app.js" is not a regular file')
    },
  )

  it('refuses a manifest that is not UTF-8', async () => {
    await writeFile(join(root, MANIFEST_FILE), Buffer.from([0x7b, 0xff, 0x7d]))

    await expect(verifyStatic({ root })).rejects.toThrow(`"${MANIFEST_FILE}" is not valid UTF-8`)
  })

  it('refuses a root that is not a readable directory', async () => {
    await expect(verifyStatic({ root: join(root, 'app.js') })).rejects.toThrow('the root is not a directory')
    await expect(verifyStatic({ root: join(root, 'missing') })).rejects.toThrow('the root cannot be read')
  })

  // A turn of the event loop at a time, so one abort lands while the last file closes. How many turns each step takes
  // varies from run to run, so the sweep runs several times.
  it('rejects with the abort reason whenever the signal aborts before verification settles', async () => {
    for (let sweep = 0; sweep < 5; sweep++) {
      for (let turns = 0; ; turns++) {
        const abort = new AbortController()
        const reason = new Error(`aborted after ${turns} turns`)
        let settled = false
        const check = verifyStatic({ root, signal: abort.signal }).finally(() => {
          settled = true
        })

        for (let i = 0; i < turns; i++) {
          await new Promise(resolve => setImmediate(resolve))
        }

        if (settled) {
          await check
          break
        }

        abort.abort(reason)
        await expect(check).rejects.toBe(reason)
      }
    }
  })

  it('preserves an abort reason before opening a release', async () => {
    const reason = new Error('deployment cancelled')

    await expect(verifyStatic({ root, signal: AbortSignal.abort(reason) })).rejects.toBe(reason)
  })
})
