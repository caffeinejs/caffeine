import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import {
  cp,
  mkdir,
  mkdtemp,
  readFile,
  readdir,
  rename,
  rm,
  stat,
  symlink,
  truncate,
  utimes,
  writeFile,
} from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { brotliDecompressSync, constants, gunzipSync, zstdDecompressSync } from 'node:zlib'

import { afterEach, beforeEach, describe, expect, it } from 'vitest'

import {
  base64URL,
  ErrStaticManifest,
  MANIFEST_FILE,
  VARIANT_DIRECTORY,
  type Encoding,
  type ManifestFile,
  type ManifestVariant,
  type StaticManifest,
  variantPath,
} from '../manifest/manifest.js'
import { readManifest } from '../manifest/read.js'
import { ErrStaticBuild } from '../scan/errors.js'
import { buildStatic } from './build.js'

const SPA = fileURLToPath(new URL('../_tests/_testdata/spa', import.meta.url))

/** `length` bytes no coder shrinks, the same every run. */
function noise(length: number): Buffer {
  const bytes = Buffer.alloc(length)
  let state = 0x2545f491

  for (let i = 0; i < length; i++) {
    state ^= state << 13
    state ^= state >>> 17
    state ^= state << 5
    bytes[i] = state & 0xff
  }

  return bytes
}

/** `length` bytes of the four letters `abcd`, the same every run: a stream a coder shrinks only by looking far back. */
function letters(length: number): Buffer {
  const bytes = Buffer.alloc(length)
  let state = 1

  for (let i = 0; i < length; i++) {
    state = (state * 1103515245 + 12345) >>> 0
    bytes[i] = 97 + ((state >>> 16) % 4)
  }

  return bytes
}

describe('buildStatic', () => {
  let root: string

  beforeEach(async () => {
    root = await mkdtemp(join(tmpdir(), 'caffeine-build-'))
    await cp(SPA, root, { recursive: true })
  })

  afterEach(async () => {
    await rm(root, { recursive: true, force: true })
  })

  it('writes every variant into its own directory, named by their hash, and lists them in the manifest', async () => {
    const report = await buildStatic({ root })
    const { files } = await readManifest(root)
    const script = files['assets/app-eZr2sdaR.js']!

    expect(Object.keys(files)).toEqual([
      'assets/app-eZr2sdaR.js',
      'assets/style-A1b2C3d4.css',
      'favicon.svg',
      'index.html',
    ])
    expect(script.variants.br!.path).toBe(
      variantPath('assets/app-eZr2sdaR.js', script.hash, script.variants.br!.hash, 'br'),
    )
    expect(script.variants.gzip!.path).toBe(
      variantPath('assets/app-eZr2sdaR.js', script.hash, script.variants.gzip!.hash, 'gzip'),
    )
    expect(script.variants.zstd!.path).toBe(
      variantPath('assets/app-eZr2sdaR.js', script.hash, script.variants.zstd!.hash, 'zstd'),
    )
    expect(script.variants.zstd!.path.endsWith('.zst')).toBe(true)
    expect(script.variants.br!.path).toMatch(/^\.static-variants\/app-ezr2sdar\.js\.[0-9a-f]{16}\.[0-9a-f]{16}\.br$/)

    const original = await readFile(join(root, 'assets/app-eZr2sdaR.js'))
    expect(brotliDecompressSync(await readFile(join(root, script.variants.br!.path)))).toEqual(original)
    expect(gunzipSync(await readFile(join(root, script.variants.gzip!.path)))).toEqual(original)
    expect(zstdDecompressSync(await readFile(join(root, script.variants.zstd!.path)))).toEqual(original)
    expect(report.files).toBe(4)
    expect(report.variants).toBe(9)
    expect(report.reused).toBe(0)
    expect((await stored(root)).toSorted()).toEqual(listed(files).toSorted())
  })

  // Below 1 KiB a compressed copy saves less than the headers of the request that asks for it.
  it('writes no variant for a file under 1 KiB, and every one for one of 1 KiB', async () => {
    await writeFile(join(root, 'small.txt'), 'a'.repeat(1023))
    await writeFile(join(root, 'large.txt'), 'a'.repeat(1024))

    await buildStatic({ root })
    const { files } = await readManifest(root)

    expect(files['favicon.svg']!.variants).toEqual({})
    expect(files['small.txt']!.variants).toEqual({})
    expect(Object.keys(files['large.txt']!.variants)).toEqual(['br', 'gzip', 'zstd'])
  })

  it('writes no variant with compress false, and removes those of an earlier build', async () => {
    expect((await buildStatic({ root })).variants).toBe(9)

    const report = await buildStatic({ root, compress: false })
    const { files } = await readManifest(root)

    expect(report.variants).toBe(0)
    expect(Object.values(files).map(file => file.variants)).toEqual([{}, {}, {}, {}])
    expect(await stored(root)).toEqual([])
  })

  // A variant saving under 5% would cost a second file and a second ETag for nothing.
  it('keeps no variant that saves less than 5%', async () => {
    await writeFile(join(root, 'random.txt'), noise(2048))

    const report = await buildStatic({ root })
    const { files } = await readManifest(root)

    expect(files['random.txt']!.variants).toEqual({})
    expect(report.variants).toBe(9)
    expect((await stored(root)).toSorted()).toEqual(listed(files).toSorted())
  })

  // A deployment that builds twice must not change every ETag, nor a CDN cache with them.
  it('writes the same bytes when built twice in place', async () => {
    await buildStatic({ root })
    const first = await snapshot(root)

    const report = await buildStatic({ root })

    expect(await snapshot(root)).toEqual(first)
    expect(report.skipped.filter(({ reason }) => reason === 'variant')).toHaveLength(9)
    expect(report.skipped.filter(({ reason }) => reason === 'manifest')).toHaveLength(1)
  })

  it('names a variant after its file in lowercase ASCII, so a file system that ignores case or normalizes Unicode reads no two as one', async () => {
    const names = ['Ünïcode Name.TXT', `${'l'.repeat(100)}.txt`, '.notes.txt', 'a😀b.txt']

    for (const name of names) {
      await writeFile(join(root, name), 'a'.repeat(1024))
    }

    await buildStatic({ root, dotfiles: 'allow' })
    const { files } = await readManifest(root)
    const stem = (name: string) => files[name]!.variants.br!.path.split('.').slice(0, -3).join('.')

    expect(stem(names[0]!)).toBe(`${VARIANT_DIRECTORY}/_n_code_name.txt`)
    expect(stem(names[1]!)).toBe(`${VARIANT_DIRECTORY}/${'l'.repeat(64)}`)
    expect(stem(names[2]!)).toBe(`${VARIANT_DIRECTORY}/_notes.txt`)
    expect(stem(names[3]!)).toBe(`${VARIANT_DIRECTORY}/a_b.txt`)

    await buildStatic({ root, compress: false, dotfiles: 'allow' })
    expect(await readdir(join(root, VARIANT_DIRECTORY))).toEqual([])
  })

  it('keeps the variants of a file renamed only in case', async () => {
    await writeFile(join(root, 'Notes.txt'), 'a'.repeat(1024))
    await buildStatic({ root })
    await rename(join(root, 'Notes.txt'), join(root, 'notes.txt'))

    const report = await buildStatic({ root })
    const { files } = await readManifest(root)

    // The 9 variants of the site's own files, and the 3 of notes.txt under its new name.
    expect(report.reused).toBe(12)
    expect((await stored(root)).toSorted()).toEqual(listed(files).toSorted())
  })

  // A variant's name starts with its file's: kept under the old one, it would be listed at a path the manifest refuses.
  it('compresses again a file renamed with the same bytes, under its new name', async () => {
    await writeFile(join(root, 'notes.txt'), 'a'.repeat(1024))
    await buildStatic({ root })
    await rename(join(root, 'notes.txt'), join(root, 'guide.txt'))

    const report = await buildStatic({ root })
    const { files } = await readManifest(root)

    expect(files['guide.txt']!.variants.gzip!.path.startsWith(`${VARIANT_DIRECTORY}/guide.txt.`)).toBe(true)
    expect(report.reused).toBe(9)
  })

  // A name holds only the start of a hash: the variants of other bytes may sit under the name this file's would take.
  it('compresses again a file whose hash starts like the one the previous manifest lists, and differs after', async () => {
    await writeFile(join(root, 'notes.txt'), 'before '.repeat(400))
    await buildStatic({ root })
    const now = 'after '.repeat(400)
    await writeFile(join(root, 'notes.txt'), now)

    // The previous manifest lists the old bytes' variants under a hash whose first 8 bytes are the new file's.
    const digest = createHash('sha256').update(now).digest()
    digest[31]! ^= 1
    const lookalike = digest.toString('base64')
    const manifest = JSON.parse(await readFile(join(root, MANIFEST_FILE), 'utf8')) as StaticManifest
    const old = manifest.files['notes.txt']!
    const variants: Partial<Record<Encoding, ManifestVariant>> = {}

    for (const [encoding, variant] of Object.entries(old.variants) as [Encoding, ManifestVariant][]) {
      const path = variantPath('notes.txt', lookalike, variant.hash, encoding)
      await rename(join(root, variant.path), join(root, path))
      variants[encoding] = { ...variant, path }
    }

    const files = { ...manifest.files, 'notes.txt': { ...old, hash: lookalike, variants } }
    await writeFile(join(root, MANIFEST_FILE), JSON.stringify({ ...manifest, files }))

    const report = await buildStatic({ root })
    const rebuilt = (await readManifest(root)).files['notes.txt']!

    expect(gunzipSync(await readFile(join(root, rebuilt.variants.gzip!.path))).toString()).toBe(now)
    expect(report.reused).toBe(9)
  })

  // A rebuild in place keeps what it finds: only a build from scratch shows that every coder writes the same bytes.
  it('writes the same variants and manifest when built twice from scratch', async () => {
    await buildStatic({ root })
    const first = await snapshot(root)
    await rm(join(root, VARIANT_DIRECTORY), { recursive: true })
    await rm(join(root, MANIFEST_FILE))

    const report = await buildStatic({ root })

    expect(report.reused).toBe(0)
    expect(await snapshot(root)).toEqual(first)
  })

  // A rebuild of a tree nobody touched must cost reads, not compression.
  it('keeps every variant of an unchanged tree on a rebuild, writing none of them again', async () => {
    await buildStatic({ root })
    const paths = await stored(root)
    const mtimes = async () => Promise.all(paths.map(async path => (await stat(join(root, path))).mtimeMs))
    const before = await mtimes()

    const report = await buildStatic({ root })

    expect(report.reused).toBe(9)
    expect(report.reused).toBe(report.variants)
    expect(await mtimes()).toEqual(before)
  })

  it('compresses a changed file again and removes its old variants', async () => {
    await writeFile(join(root, 'manual.txt'), 'manual '.repeat(400))
    await buildStatic({ root })
    const old = listed({ 'manual.txt': (await readManifest(root)).files['manual.txt']! })
    await writeFile(join(root, 'manual.txt'), 'other '.repeat(400))

    const report = await buildStatic({ root })
    const { files } = await readManifest(root)
    const variants = files['manual.txt']!.variants

    expect(report.reused).toBe(9)
    expect(old).toHaveLength(3)
    for (const path of old) {
      expect(await stored(root)).not.toContain(path)
    }
    expect((await stored(root)).toSorted()).toEqual(listed(files).toSorted())
    expect(gunzipSync(await readFile(join(root, variants.gzip!.path))).toString()).toBe('other '.repeat(400))
    expect(zstdDecompressSync(await readFile(join(root, variants.zstd!.path))).toString()).toBe('other '.repeat(400))
  })

  it('writes again a variant removed or cut short since the last build', async () => {
    await buildStatic({ root })
    const first = await readFile(join(root, MANIFEST_FILE))
    const script = (await readManifest(root)).files['assets/app-eZr2sdaR.js']!
    const original = await readFile(join(root, 'assets/app-eZr2sdaR.js'))
    await rm(join(root, script.variants.br!.path))
    await truncate(join(root, script.variants.zstd!.path), 1)

    const report = await buildStatic({ root })

    expect(report.reused).toBe(7)
    expect(brotliDecompressSync(await readFile(join(root, script.variants.br!.path)))).toEqual(original)
    expect(zstdDecompressSync(await readFile(join(root, script.variants.zstd!.path)))).toEqual(original)
    expect(await readFile(join(root, MANIFEST_FILE))).toEqual(first)
  })

  // verifyStatic sends a damaged variant to a rebuild: the rebuild must not keep it because its size still matches.
  it('writes again a variant damaged without a change of size', async () => {
    await buildStatic({ root })
    const script = (await readManifest(root)).files['assets/app-eZr2sdaR.js']!
    const original = await readFile(join(root, 'assets/app-eZr2sdaR.js'))
    const gzip = join(root, script.variants.gzip!.path)
    const damaged = await readFile(gzip)
    damaged[damaged.length - 1]! ^= 0xff
    await writeFile(gzip, damaged)

    const report = await buildStatic({ root })

    expect(report.reused).toBe(8)
    expect(gunzipSync(await readFile(gzip))).toEqual(original)
  })

  it('compresses every file when the previous manifest cannot be read', async () => {
    await buildStatic({ root })
    await writeFile(join(root, MANIFEST_FILE), 'not json')

    const report = await buildStatic({ root })

    expect(report.reused).toBe(0)
    expect(report.variants).toBe(9)
  })

  // A copy the build does not compress, such as an archive of the same bytes, must not hide the text file's variants.
  it('keeps the variants of a file whose bytes a file without variants shares', async () => {
    await writeFile(join(root, 'manual.txt'), 'manual '.repeat(400))
    await writeFile(join(root, 'manual.zip'), 'manual '.repeat(400))
    await buildStatic({ root })

    const report = await buildStatic({ root })

    expect(report.reused).toBe(12)
    expect(report.reused).toBe(report.variants)
  })

  // The scan leaves a link in the manifest's place out: the build must not read through it either.
  it('reuses nothing from a manifest that is a symlink', async () => {
    const outside = await mkdtemp(join(tmpdir(), 'caffeine-outside-'))

    try {
      await buildStatic({ root })
      await cp(join(root, MANIFEST_FILE), join(outside, MANIFEST_FILE))
      await rm(join(root, MANIFEST_FILE))
      await symlink(join(outside, MANIFEST_FILE), join(root, MANIFEST_FILE))

      const report = await buildStatic({ root })

      expect(report.reused).toBe(0)
      expect(report.variants).toBe(9)
    } finally {
      await rm(outside, { recursive: true, force: true })
    }
  })

  // Opening a FIFO for reading waits for a writer that never comes.
  it('reuses nothing from a FIFO in the manifest place, and does not wait on it', async () => {
    await buildStatic({ root })
    await rm(join(root, MANIFEST_FILE))
    execFileSync('mkfifo', [join(root, MANIFEST_FILE)])

    const report = await buildStatic({ root })

    expect(report.reused).toBe(0)
    expect(report.variants).toBe(9)
  })

  // RFC 9659 caps the window at 8 MiB: a level-22 frame over a larger file asks a decoder for more memory than it
  // offers.
  it('keeps the zstd window within the 8 MiB every decoder takes', { timeout: 60_000 }, async () => {
    const big = letters(9 * 1024 * 1024)
    await writeFile(join(root, 'big.txt'), big)

    await buildStatic({ root })
    const variant = (await readManifest(root)).files['big.txt']!.variants.zstd!

    expect(
      zstdDecompressSync(await readFile(join(root, variant.path)), {
        params: { [constants.ZSTD_d_windowLogMax]: 23 },
      }),
    ).toEqual(big)
  })

  // The variants are the build's own: a rebuild must neither keep a deleted file's nor publish them as files.
  it('removes the variants of a file deleted since the last build', async () => {
    await writeFile(join(root, 'manual.txt'), 'manual '.repeat(400))
    await buildStatic({ root })
    const before = listed((await readManifest(root)).files)
    await rm(join(root, 'manual.txt'))

    const report = await buildStatic({ root })
    const { files } = await readManifest(root)

    expect(Object.keys(files).filter(path => path.startsWith('manual'))).toEqual([])
    expect((await stored(root)).toSorted()).toEqual(listed(files).toSorted())
    expect(listed(files)).toHaveLength(before.length - 3)
    expect(report.files).toBe(4)
  })

  // Two files of the same bytes share their variants: deleting one must not take the other's away.
  it('keeps the variants a deleted file shared with a file still there', async () => {
    await mkdir(join(root, 'a'))
    await mkdir(join(root, 'b'))
    await writeFile(join(root, 'a/manual.txt'), 'manual '.repeat(400))
    await writeFile(join(root, 'b/manual.txt'), 'manual '.repeat(400))
    await buildStatic({ root })
    const built = (await readManifest(root)).files
    expect(built['a/manual.txt']!.variants.gzip!.path).toBe(built['b/manual.txt']!.variants.gzip!.path)
    await rm(join(root, 'a/manual.txt'))

    await buildStatic({ root })
    const copy = (await readManifest(root)).files['b/manual.txt']!

    expect(gunzipSync(await readFile(join(root, copy.variants.gzip!.path))).toString()).toBe('manual '.repeat(400))
  })

  // The build writes nothing beside a file of the site, so an archive there is the site's to serve.
  it('serves an archive beside a file it compresses as a file of its own, and leaves it as it was', async () => {
    await writeFile(join(root, 'manual.txt'), 'manual '.repeat(400))
    await writeFile(join(root, 'manual.txt.gz'), 'an archive of its own')

    await buildStatic({ root })
    const { files } = await readManifest(root)

    expect(Object.keys(files).filter(path => path.startsWith('manual'))).toEqual(['manual.txt', 'manual.txt.gz'])
    expect(files['manual.txt.gz']!.type).toBe('application/gzip')
    expect(Object.keys(files['manual.txt']!.variants)).toEqual(['br', 'gzip', 'zstd'])
    expect(await readFile(join(root, 'manual.txt.gz'), 'utf8')).toBe('an archive of its own')
  })

  // A build stopped between two variants must leave the site as the last manifest describes it, and the next build of
  // either input must succeed.
  it('leaves the previous manifest and its variants whole when stopped before its own manifest', async () => {
    const first = 'first '.repeat(400)
    const second = 'second '.repeat(400)
    const originalTime = 1_700_000_000.99975
    await writeFile(join(root, 'manual.txt'), first)
    await utimes(join(root, 'manual.txt'), originalTime, originalTime)
    await buildStatic({ root })
    const previous = await readFile(join(root, MANIFEST_FILE))
    // Where the second input's gzip variant goes, a directory: the build stops there, its brotli variant written.
    const blocked = (await variantsOf(second)).gzip!.path
    await mkdir(join(root, blocked))
    await writeFile(join(root, 'manual.txt'), second)

    await expect(buildStatic({ root })).rejects.toThrow()

    expect(await readFile(join(root, MANIFEST_FILE))).toEqual(previous)
    const kept = (await readManifest(root)).files['manual.txt']!.variants
    expect(brotliDecompressSync(await readFile(join(root, kept.br!.path))).toString()).toBe(first)
    expect(gunzipSync(await readFile(join(root, kept.gzip!.path))).toString()).toBe(first)

    await rm(join(root, blocked), { recursive: true })
    await writeFile(join(root, 'manual.txt'), first)
    // The input as it was, its time included: the manifest records the second it changed in.
    await utimes(join(root, 'manual.txt'), originalTime, originalTime)
    await buildStatic({ root })
    expect(await readFile(join(root, MANIFEST_FILE))).toEqual(previous)

    await writeFile(join(root, 'manual.txt'), second)
    await buildStatic({ root })
    const rebuilt = (await readManifest(root)).files['manual.txt']!.variants
    expect(gunzipSync(await readFile(join(root, rebuilt.gzip!.path))).toString()).toBe(second)
  })

  // A build that fails mid-write must leave nothing the next build reads as a file of the site.
  it('leaves no temporary behind when its manifest cannot be written, and the next build succeeds', async () => {
    await mkdir(join(root, MANIFEST_FILE))

    await expect(buildStatic({ root })).rejects.toThrow()
    expect((await readdir(join(root, VARIANT_DIRECTORY))).filter(name => name.endsWith('.tmp'))).toEqual([])

    await rm(join(root, MANIFEST_FILE), { recursive: true })
    await buildStatic({ root })
    expect(Object.keys((await readManifest(root)).files)).toHaveLength(4)
  })

  // A build killed outright leaves its temporaries, and a deleted file's variants may still be there: both are the
  // build's, and only those are.
  it('removes the temporaries and the variants no manifest lists, and nothing else of its directory', async () => {
    await mkdir(join(root, VARIANT_DIRECTORY))
    await writeFile(join(root, VARIANT_DIRECTORY, '.0123456789ab.tmp'), 'cut short')
    const gone = createHash('sha256').update('gone').digest('base64')
    const unlisted = variantPath('gone.txt', gone, gone, 'br')
    await writeFile(join(root, unlisted), 'gone')
    await writeFile(join(root, VARIANT_DIRECTORY, 'notes.txt'), 'notes of its own')

    const report = await buildStatic({ root })
    const { files } = await readManifest(root)

    expect((await stored(root)).toSorted()).toEqual(listed(files).toSorted())
    expect(await readFile(join(root, VARIANT_DIRECTORY, 'notes.txt'), 'utf8')).toBe('notes of its own')
    expect(report.skipped).toContainEqual({ path: `${VARIANT_DIRECTORY}/notes.txt`, reason: 'variant' })
  })

  // A manifest from before variants were named after their file: its variants are left, and the rebuild succeeds.
  it('rebuilds over a manifest that lists a variant under its old name, and leaves that file', async () => {
    await buildStatic({ root })
    const manifest = JSON.parse(await readFile(join(root, MANIFEST_FILE), 'utf8')) as StaticManifest
    const script = manifest.files['assets/app-eZr2sdaR.js']!
    const br = script.variants.br!
    const old = `${VARIANT_DIRECTORY}/${base64URL(script.hash)}.${base64URL(br.hash)}.br`
    const bytes = await readFile(join(root, br.path))
    await rename(join(root, br.path), join(root, old))
    await writeFile(
      join(root, MANIFEST_FILE),
      JSON.stringify({
        ...manifest,
        files: {
          ...manifest.files,
          'assets/app-eZr2sdaR.js': { ...script, variants: { ...script.variants, br: { ...br, path: old } } },
        },
      }),
    )
    await expect(readManifest(root)).rejects.toThrow(ErrStaticManifest)

    const report = await buildStatic({ root })
    const rebuilt = (await readManifest(root)).files['assets/app-eZr2sdaR.js']!

    expect(report.reused).toBe(0)
    expect(rebuilt.variants.br!.path).toBe(variantPath('assets/app-eZr2sdaR.js', script.hash, br.hash, 'br'))
    expect(await readFile(join(root, old))).toEqual(bytes)
  })

  // A link would have the build write, and remove, wherever it points.
  it('refuses a symlink where it keeps its variants, and writes nothing through it', async () => {
    const outside = await mkdtemp(join(tmpdir(), 'caffeine-outside-'))

    try {
      await writeFile(join(outside, 'notes.txt'), 'notes of its own')
      await symlink(outside, join(root, VARIANT_DIRECTORY))

      const err = await buildStatic({ root }).catch((err: unknown) => err)

      expect(err).toBeInstanceOf(ErrStaticBuild)
      expect((err as Error).message.split('\n')[0]).toBe(
        `Cannot build static files from "${root}": "${VARIANT_DIRECTORY}" is not a directory, and the build keeps the variants there`,
      )
      expect(await readdir(outside)).toEqual(['notes.txt'])
      expect((await readdir(root)).includes(MANIFEST_FILE)).toBe(false)
    } finally {
      await rm(outside, { recursive: true, force: true })
    }
  })

  it('refuses a file where it keeps its variants, and leaves it', async () => {
    await writeFile(join(root, VARIANT_DIRECTORY), 'notes of its own')

    await expect(buildStatic({ root })).rejects.toThrow(ErrStaticBuild)
    expect(await readFile(join(root, VARIANT_DIRECTORY), 'utf8')).toBe('notes of its own')
  })

  // A path is the site's text: written as a key, "__proto__" must stay a file, not set the manifest's prototype.
  it('lists a typed file named __proto__ in the report and the manifest', async () => {
    await writeFile(join(root, '__proto__'), 'proto')

    const report = await buildStatic({ root, types: { ['__proto__']: 'text/plain' } })
    const { files } = await readManifest(root)

    expect(report.files).toBe(5)
    expect(Object.hasOwn(files, '__proto__')).toBe(true)
    expect(files['__proto__']!.size).toBe(5)
  })

  it("lists a dotfile under 'allow', typed by its path", async () => {
    await writeFile(join(root, '.env'), 'KEY=value')

    await buildStatic({ root, dotfiles: 'allow', types: { '.env': 'text/plain; charset=utf-8' } })
    const { files } = await readManifest(root)

    expect(files['.env']!.type).toBe('text/plain; charset=utf-8')
  })

  // Node reads no file past 2 GiB into one buffer; one large video must not stop the whole build. Sparse, so it
  // takes no disk.
  it('lists a file of 2 GiB, hashing it as it is read', { timeout: 60_000 }, async () => {
    const video = join(root, 'video.mp4')
    await writeFile(video, '')
    await truncate(video, 2 ** 31)

    await buildStatic({ root })
    const file = (await readManifest(root)).files['video.mp4']!

    expect(file.size).toBe(2 ** 31)
    expect(file.hash).toBe(
      createHash('sha256')
        .update(Buffer.alloc(2 ** 30))
        .update(Buffer.alloc(2 ** 30))
        .digest('base64'),
    )
  })

  it.each(['', 'text/plain\ninvalid', 'text/plain; name=漢'])(
    'refuses a content type it cannot publish (%j)',
    async type => {
      await writeFile(join(root, 'data.txt'), 'x')

      await expect(buildStatic({ root, types: { '.txt': type } })).rejects.toThrow(ErrStaticBuild)
      expect((await readdir(root)).includes(MANIFEST_FILE)).toBe(false)
    },
  )

  it('refuses a tree with a file nothing types and writes no manifest', async () => {
    await writeFile(join(root, 'data.xyz'), 'x')

    await expect(buildStatic({ root })).rejects.toThrow(ErrStaticBuild)
    expect((await readdir(root)).includes(MANIFEST_FILE)).toBe(false)
  })
})

/** Every file in the build's directory under `root` named as a variant, as a root-relative path. */
async function stored(root: string): Promise<string[]> {
  const names = await readdir(join(root, VARIANT_DIRECTORY))

  return names
    .filter(name => /^[a-z0-9_-][a-z0-9._-]{0,63}\.[0-9a-f]{16}\.[0-9a-f]{16}\.(?:br|gz|zst)$/.test(name))
    .map(name => `${VARIANT_DIRECTORY}/${name}`)
}

/** Every variant path `files` lists, once each. */
function listed(files: StaticManifest['files']): string[] {
  return [...new Set(Object.values(files).flatMap(file => Object.values(file.variants).map(variant => variant.path)))]
}

/** The variants a build writes for a file holding `text`, built in a directory of their own. */
async function variantsOf(text: string): Promise<ManifestFile['variants']> {
  const scratch = await mkdtemp(join(tmpdir(), 'caffeine-variants-'))

  try {
    await writeFile(join(scratch, 'manual.txt'), text)
    await buildStatic({ root: scratch })

    return (await readManifest(scratch)).files['manual.txt']!.variants
  } finally {
    await rm(scratch, { recursive: true, force: true })
  }
}

async function snapshot(root: string): Promise<Record<string, string>> {
  const names = (await readdir(root, { recursive: true, withFileTypes: true })).filter(entry => entry.isFile())

  return Object.fromEntries(
    await Promise.all(
      names.map(async entry => {
        const path = join(entry.parentPath, entry.name)
        return [path, (await readFile(path)).toString('base64')] as const
      }),
    ),
  )
}
