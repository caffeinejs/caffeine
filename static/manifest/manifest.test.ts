import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'

import { afterEach, beforeEach, describe, expect, it } from 'vitest'

import {
  ErrStaticManifest,
  MANIFEST_FILE,
  VARIANT_DIRECTORY,
  matchesAny,
  parseManifest,
  pathRule,
  pathServed,
} from './manifest.js'
import { readManifest } from './read.js'

const committed = fileURLToPath(new URL('../_tests/_testdata/manifest', import.meta.url))

describe('readManifest', () => {
  let root: string

  beforeEach(async () => {
    root = await mkdtemp(join(tmpdir(), 'caffeine-manifest-'))
  })

  afterEach(async () => {
    await rm(root, { recursive: true, force: true })
  })

  async function refusal(manifest: string | undefined): Promise<ErrStaticManifest> {
    if (manifest !== undefined) {
      await writeFile(join(root, MANIFEST_FILE), manifest)
    }

    const err = await readManifest(root).catch((err: unknown) => err)

    expect(err).toBeInstanceOf(ErrStaticManifest)
    expect((err as ErrStaticManifest).code).toBe('ERR_STATIC_MANIFEST')

    return err as ErrStaticManifest
  }

  const firstLine = (err: Error) => err.message.split('\n')[0]

  it('reads the files a build listed, with their variants', async () => {
    const manifest = await readManifest(committed)

    expect(manifest.version).toBe(1)
    expect(Object.keys(manifest.files)).toEqual(['assets/app.js', 'favicon.svg'])
    expect(manifest.files['assets/app.js']!.variants.br).toEqual({
      hash: '3AaMjvOZO8KpKL/ledZHabZeRWKB93lFQCovYxMqhg4=',
      path: '.static-variants/app.js.a172cedcae47474b.dc068c8ef3993bc2.br',
      size: 512,
    })
    expect(manifest.files['favicon.svg']!.variants).toEqual({})
  })

  // A deployment that forgot the build step must say which step, not answer every request with a 404.
  it('names the missing manifest and the two ways to get one', async () => {
    const err = await refusal(undefined)

    expect(firstLine(err)).toBe(`Cannot serve "${root}": ${MANIFEST_FILE} is missing`)
    expect(err.message).toContain('Run buildStatic({ root }) from @caffeinejs/static/build after the front-end build')
    expect(err.message).toContain("Use mode: 'scan' in development")
  })

  it('refuses a manifest that is no JSON', async () => {
    expect(firstLine(await refusal('{ "version": 1,'))).toBe(
      `Cannot serve "${root}": ${MANIFEST_FILE} is not valid JSON`,
    )
  })

  // Not missing, so rebuilding is not the fix: the message must not send the reader looking for a lost file.
  it('tells a manifest it cannot read from a missing one', async () => {
    await mkdir(join(root, MANIFEST_FILE))

    expect(firstLine(await refusal(undefined))).toBe(`Cannot serve "${root}": ${MANIFEST_FILE} cannot be read`)
  })

  // A truncated or hand-edited manifest fails at start-up, naming what is wrong, instead of as a TypeError on the
  // first request that reaches the broken part.
  it.each([
    ['an array', '[]', `${MANIFEST_FILE} does not hold an object`],
    ['null', 'null', `${MANIFEST_FILE} does not hold an object`],
    ['no version', JSON.stringify({ files: {} }), '"version" is not a number'],
    ['files that are a list', JSON.stringify({ version: 1, files: [] }), '"files" is not an object'],
  ])('refuses a document that is %s', async (_case, manifest, detail) => {
    expect(firstLine(await refusal(manifest))).toBe(`Cannot serve "${root}": ${detail}`)
  })

  // A manifest a later build wrote may mean things this server would misread.
  it('refuses a version it does not read', async () => {
    expect(firstLine(await refusal(JSON.stringify({ version: 2, files: {} })))).toBe(
      `Cannot serve "${root}": ${MANIFEST_FILE} is version 2, and this server reads version 1`,
    )
  })

  const file = {
    hash: 'rNsTc9F2GTnLXaozMiIymFKVgUZKkK+uOZJ+eu+O3UY=',
    lastModified: '2026-11-01T10:00:00.000Z',
    size: 97,
    type: 'image/svg+xml',
    variants: {},
  }

  it.each([
    ['a field left out', { 'a.svg': { ...file, hash: undefined } }, '"files.a.svg.hash" is not a base64 SHA-256'],
    ['a negative size', { 'a.svg': { ...file, size: -1 } }, '"files.a.svg.size" is not a number'],
    [
      'a time that is no time',
      { 'a.svg': { ...file, lastModified: 'yesterday' } },
      '"files.a.svg.lastModified" is not an ISO 8601 time',
    ],
    ['a path out of the root', { '../a.svg': file }, '"files.../a.svg" is not a relative path under the root'],
    [':x.svg', { ':x.svg': file }, '":x.svg" holds ":", which the router reads as a parameter'],
    ['a path not in Unicode NFC', { 'cafe\u0301.svg': file }, '"cafe\u0301.svg" is not in Unicode NFC'],
    [
      'a type that would break the header',
      { 'a.svg': { ...file, type: 'image/svg+xml\r\nx-injected: 1' } },
      '"files.a.svg.type" is not a header value',
    ],
    ['a file that is not an object', { 'a.svg': 'a.svg' }, '"files.a.svg" is not an object'],
    ['an empty type', { 'a.svg': { ...file, type: '' } }, '"files.a.svg.type" is not a string'],
    ['variants that are a list', { 'a.svg': { ...file, variants: [] } }, '"files.a.svg.variants" is not an object'],
    [
      'a variant that is not an object',
      { 'a.svg': { ...file, variants: { br: 'a.svg.br' } } },
      '"files.a.svg.variants.br" is not an object',
    ],
    [
      'an encoding it does not read',
      { 'a.svg': { ...file, variants: { deflate: {} } } },
      '"files.a.svg.variants.deflate" is not an encoding this server reads',
    ],
    [
      'a variant out of the root',
      { 'a.svg': { ...file, variants: { br: { hash: file.hash, path: '/etc/passwd', size: 1 } } } },
      '"files.a.svg.variants.br.path" is not ".static-variants/a.svg.acdb1373d1761939.acdb1373d1761939.br", the path the build writes it at',
    ],
    // A variant's bytes are sent as the file's: a hand-written manifest must not publish `.env` through one.
    [
      'a variant that points at a dotfile',
      { 'a.svg': { ...file, variants: { gzip: { hash: file.hash, path: '.env', size: 1 } } } },
      '"files.a.svg.variants.gzip.path" is not ".static-variants/a.svg.acdb1373d1761939.acdb1373d1761939.gz", the path the build writes it at',
    ],
    // Named by its file's hash and its own, a variant at another path is a file of the site, or another file's.
    [
      'a variant at a file of the site',
      { 'a.svg': { ...file, variants: { br: { hash: file.hash, path: 'a.svg.br', size: 1 } } } },
      '"files.a.svg.variants.br.path" is not ".static-variants/a.svg.acdb1373d1761939.acdb1373d1761939.br", the path the build writes it at',
    ],
    [
      'a zstd variant at a file of the site',
      { 'a.svg': { ...file, variants: { zstd: { hash: file.hash, path: 'a.svg.zst', size: 1 } } } },
      '"files.a.svg.variants.zstd.path" is not ".static-variants/a.svg.acdb1373d1761939.acdb1373d1761939.zst", the path the build writes it at',
    ],
    // Bytes that do hash as listed, built for another file: sent as this one's, they would answer with that file.
    [
      "another file's variant",
      {
        'a.svg': {
          ...file,
          variants: {
            br: {
              hash: '3AaMjvOZO8KpKL/ledZHabZeRWKB93lFQCovYxMqhg4=',
              path: '.static-variants/app.js.a172cedcae47474b.dc068c8ef3993bc2.br',
              size: 1,
            },
          },
        },
      },
      '"files.a.svg.variants.br.path" is not ".static-variants/a.svg.acdb1373d1761939.dc068c8ef3993bc2.br", the path the build writes it at',
    ],
    // Named like this file, but by another file's bytes: an index.html of another directory.
    [
      'a variant of another file of the same name',
      {
        'a.svg': {
          ...file,
          variants: {
            br: {
              hash: '3AaMjvOZO8KpKL/ledZHabZeRWKB93lFQCovYxMqhg4=',
              path: '.static-variants/a.svg.e3b0c44298fc1c14.dc068c8ef3993bc2.br',
              size: 1,
            },
          },
        },
      },
      '"files.a.svg.variants.br.path" is not ".static-variants/a.svg.acdb1373d1761939.dc068c8ef3993bc2.br", the path the build writes it at',
    ],
  ])('refuses %s, naming the field', async (_case, files, detail) => {
    expect(firstLine(await refusal(JSON.stringify({ version: 1, files })))).toBe(`Cannot serve "${root}": ${detail}`)
  })

  // The build's own directory is never a file of the site, under any dotfile policy.
  it('refuses a file under .static-variants', async () => {
    expect(
      firstLine(await refusal(JSON.stringify({ version: 1, files: { '.static-variants/sample.txt': file } }))),
    ).toBe(`Cannot serve "${root}": "files..static-variants/sample.txt" is under the build's own .static-variants/`)
    expect(() =>
      parseManifest(JSON.stringify({ version: 1, files: { '.static-variants/sample.txt': file } }), root, true),
    ).toThrow(ErrStaticManifest)
  })

  it("may list a dotfile, which the mount's policy decides", async () => {
    await writeFile(join(root, MANIFEST_FILE), JSON.stringify({ version: 1, files: { '.env': file } }))

    expect(Object.keys((await readManifest(root)).files)).toEqual(['.env'])
  })
})

describe('strict manifest grammar', () => {
  const file = {
    hash: '47DEQpj8HBSa+/TImW+5JCeuQeRkm5NMpJWZG3hSuFU=',
    lastModified: '2026-11-18T07:30:00Z',
    type: 'text/plain',
    size: 0,
    variants: {},
  }

  it.each(['2026-11-18T07:30:00', '2026-11-18T07:30:00.001Z', '2026-02-30T07:30:00Z'])(
    'requires the timestamp emitted by the writer in a strict manifest (%s)',
    lastModified => {
      const text = JSON.stringify({ version: 1, files: { 'a.txt': { ...file, lastModified } } })
      expect(() => parseManifest(text, 'release', true)).toThrow('UTC timestamp to the second')
      expect(parseManifest(text, 'legacy').files['a.txt']?.lastModified).toBe(lastModified)
    },
  )

  it('requires distinct UTF-8 encodings for identity keys in a strict manifest', () => {
    const invalid = JSON.stringify({ version: 1, files: { ['\ud800']: file, '\ufffd': file } })
    expect(() => parseManifest(invalid, 'release', true)).toThrow('ill-formed Unicode')
    expect(Object.keys(parseManifest(invalid, 'legacy').files)).toHaveLength(2)

    const valid = JSON.stringify({ version: 1, files: { '📁/a': file } })
    expect(parseManifest(valid, 'release', true).files['📁/a']).toEqual(file)
  })

  it('reserves the manifest filename in a strict manifest', () => {
    const text = JSON.stringify({ version: 1, files: { [MANIFEST_FILE]: file } })
    expect(() => parseManifest(text, 'release', true)).toThrow('reserved for the release manifest')
  })

  it.each([
    ['the files inventory', { version: 1 }],
    ['an identity timestamp', { version: 1, files: { 'a.txt': { ...file, lastModified: undefined } } }],
    [
      'a stored variant path',
      { version: 1, files: { 'a.txt': { ...file, variants: { gzip: { size: 0, hash: file.hash } } } } },
    ],
  ])('rejects a strict manifest missing %s', (_field, manifest) => {
    expect(() => parseManifest(JSON.stringify(manifest), 'release', true)).toThrow(
      expect.objectContaining({ code: 'ERR_STATIC_MANIFEST' }),
    )
  })
})

describe('pathRule', () => {
  it('keeps .static-variants and its files out under allow', () => {
    expect(pathRule(VARIANT_DIRECTORY, 'allow')).toBe('variant')
    expect(pathRule(`${VARIANT_DIRECTORY}/a.br`, 'allow')).toBe('variant')
  })
})

describe('matchesAny', () => {
  it('matches a dot segment', () => {
    expect(matchesAny('secret/.env', ['secret/**'])).toBe(true)
    expect(matchesAny('.env', ['**'])).toBe(true)
    expect(matchesAny('.env', ['.env'])).toBe(true)
    expect(matchesAny('.env', ['*.txt'])).toBe(false)
  })

  it('matches a dot segment inside a group, and keeps a set that refuses a dot', () => {
    expect(matchesAny('.well-known/.note.txt', ['{.well-known,public}/*.txt'])).toBe(true)
    expect(matchesAny('.env', ['[!.]*'])).toBe(false)
    expect(matchesAny('env', ['[!.]*'])).toBe(true)
  })

  it('matches a literal dot segment and a wildcard over a dotfile in one glob', () => {
    expect(matchesAny('.well-known/.note.txt', ['.well-known/*.txt'])).toBe(true)
    expect(matchesAny('a/.note.txt', ['.well-known/*.txt'])).toBe(false)
  })

  it('matches nothing when there is no glob', () => {
    expect(matchesAny('a', [])).toBe(false)
  })

  it('reads a set as a set, a leading ] included, and does not throw on an unclosed one', () => {
    expect(matchesAny('.env', ['[^.]*'])).toBe(false)
    expect(matchesAny('.env', ['[.]env'])).toBe(true)
    expect(matchesAny(']x', ['[]]x'])).toBe(true)
    expect(matchesAny('.a', ['[].]a'])).toBe(true)
    expect(() => matchesAny('a', ['[a'])).not.toThrow()
  })

  it('matches a dot segment through an extglob group', () => {
    expect(matchesAny('.env', ['@(.env|x)'])).toBe(true)
  })

  it('reads a dot that starts a pattern of an extglob group as starting the segment', () => {
    expect(matchesAny('.outer/.env', ['*/@(x|.env)'])).toBe(true)
    expect(matchesAny('.outer/.env', ['*/@(x|.txt)'])).toBe(false)
  })

  it('keeps a dot in a set inside a segment literal', () => {
    expect(matchesAny('.a/x.y', ['*/x[.]y'])).toBe(true)
    expect(matchesAny('.a/xzy', ['*/x[.]y'])).toBe(false)
  })
})

describe('pathServed', () => {
  it('hides everything under a directory a glob names', () => {
    const rules = { dotfiles: 'well-known', exclude: ['secret'] } as const

    expect(pathServed('secret', rules)).toBe('hide')
    expect(pathServed('secret/a/x.txt', rules)).toBe('hide')
    expect(pathServed('secrets.txt', rules)).toBe('serve')
  })

  it('hides the files a glob names but not the directory holding them', () => {
    const rules = { dotfiles: 'well-known', exclude: ['secret/**'] } as const

    expect(pathServed('secret', rules)).toBe('serve')
    expect(pathServed('secret/x.txt', rules)).toBe('hide')
  })

  it("denies a dotfile under 'deny'", () => {
    expect(pathServed('.git/config.txt', { dotfiles: 'deny', exclude: [] })).toBe('deny')
  })
})
