import { KiB, MiB } from '@caffeinejs/std/bytes'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'

import { send, startBunFixture, type BunFixture } from '../compress/compress.testkit.js'
import { mediaTypeEssence } from '../error/serializer.js'
import { encode, field, file } from './multipart.testkit.js'

/** `multipart()` under Bun: the fixture serves the built package with the Bun adapter. */

const B = 'bun-boundary'
const HEADERS = { 'content-type': `multipart/form-data; boundary=${B}` }

let fixture: BunFixture
let origin: string

beforeAll(async () => {
  fixture = await startBunFixture(new URL('./_testdata/multipart.ts', import.meta.url))
  origin = fixture.origin
}, 30_000)

afterAll(() => fixture?.stop())

/** `bytes` as `count` chunks, sent chunked. */
function chunks(bytes: Uint8Array, count: number): Uint8Array[] {
  const size = Math.ceil(bytes.byteLength / count)
  return Array.from({ length: count }, (_, i) => bytes.subarray(i * size, (i + 1) * size))
}

describe('multipart() under Bun', { timeout: 30_000 }, () => {
  // Bun's File writes `text/plain` as `text/plain;charset=utf-8`: the media type is what is compared.
  it('reads a field and a file back', async () => {
    const res = await send(origin, '/form', {
      headers: HEADERS,
      body: encode([field('title', 'Hello'), file('doc', 'a.txt', 'file text', 'text/plain')], B),
    })
    const read = JSON.parse(res.body.toString()) as {
      fields: Record<string, string>
      files: { name: string; filename: string; type: string; size: number }[]
    }

    expect(res.status).toBe(200)
    expect(read.fields).toEqual({ title: 'Hello' })
    expect(read.files.map(f => ({ ...f, type: mediaTypeEssence(f.type) }))).toEqual([
      { name: 'doc', filename: 'a.txt', type: 'text/plain', size: 9 },
    ])
  })

  it('streams a 16 MiB file sent as several chunks, every byte read', async () => {
    const bytes = new Uint8Array(16 * MiB).map((_, i) => (i * 7) % 256)
    let sum = 0
    for (const byte of bytes) {
      sum = (sum + byte) % 2 ** 32
    }

    const res = await send(origin, '/stream', {
      headers: HEADERS,
      body: chunks(encode([file('f', 'f.bin', bytes)], B), 64),
    })

    expect(res.status).toBe(200)
    expect(JSON.parse(res.body.toString())).toEqual({ size: 16 * MiB, sum })
  })

  // A browser form with a hidden `_charset_` field, its text sent as UTF-8.
  it("decodes fields as Bun's own formData() does, after _charset_=windows-1252", async () => {
    const parts = [
      field('_charset_', 'windows-1252'),
      field('caption', 'café'),
      {
        headers: ['Content-Disposition: form-data; name="latin"', 'Content-Type: text/plain; charset=iso-8859-1'],
        body: 'é',
      },
    ]
    const read = async (path: string) =>
      JSON.parse((await send(origin, path, { headers: HEADERS, body: encode(parts, B) })).body.toString()) as unknown

    const fields = await read('/fields')
    expect(fields).toEqual([
      ['_charset_', 'windows-1252'],
      ['caption', 'café'],
      ['latin', 'é'],
    ])
    expect(fields).toEqual(await read('/native'))
  })

  it('answers a 2 KiB body sent as several chunks over a 1 KiB limit with a 413', async () => {
    const res = await send(origin, '/small', {
      headers: HEADERS,
      body: chunks(encode([field('a', 'x'.repeat(2 * KiB))], B), 4),
    })

    expect(res.status).toBe(413)
  })
})
