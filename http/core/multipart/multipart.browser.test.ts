import { MiB } from '@caffeinejs/std/bytes'
import { describe, expect, inject, it } from 'vitest'

const origins = inject('multipartOrigins')

interface Entry {
  name: string
  value?: string
  filename?: string
  type?: string
  size?: number
  sha256?: string
}

async function sha256(bytes: Uint8Array<ArrayBuffer>): Promise<string> {
  const digest = new Uint8Array(await crypto.subtle.digest('SHA-256', bytes))
  return Array.from(digest, byte => byte.toString(16).padStart(2, '0')).join('')
}

// getRandomValues takes at most 64 KiB at a time.
function random(length: number): Uint8Array<ArrayBuffer> {
  const bytes = new Uint8Array(length)

  for (let at = 0; at < length; at += 65_536) {
    crypto.getRandomValues(bytes.subarray(at, at + 65_536))
  }

  return bytes
}

async function fileEntry(name: string, filename: string, type: string, bytes: Uint8Array<ArrayBuffer>): Promise<Entry> {
  return { name, filename, type, size: bytes.byteLength, sha256: await sha256(bytes) }
}

const text = (value: string) => new TextEncoder().encode(value) as Uint8Array<ArrayBuffer>

describe.each([
  ['HTTP/1.1', origins.http1],
  ['HTTP/2', origins.http2],
])('multipart() from a browser over %s', (_, origin) => {
  function post(path: string, form: FormData): Promise<Response> {
    return fetch(origin + path, { method: 'POST', body: form })
  }

  /** The form a page builds, and what the server is expected to read from it. */
  async function sent(): Promise<{ form: FormData; expected: Entry[] }> {
    const every = Uint8Array.from({ length: 256 }, (_, index) => index)
    const large = random(3 * MiB)
    const form = new FormData()

    form.append('title', 'Olá "mundo"\r\nsecond line')
    form.append('na"me', 'v')
    form.append('doc', new File(['file text'], 'café "1".txt', { type: 'text/plain' }))
    form.append('bin', new File([every], 'bytes.bin', { type: 'application/octet-stream' }))
    form.append('empty', new File([], 'empty.txt'))
    form.append('path', new File(['p'], 'C:\\dir\\a.txt', { type: 'text/plain' }))
    form.append('many', new File(['a'], 'a.txt', { type: 'text/plain' }))
    form.append('many', new File(['b'], 'b.txt', { type: 'text/plain' }))
    form.append('large', new File([large], 'large.bin', { type: 'application/octet-stream' }))

    // A browser writes a line break in a field as CRLF, and a quote in a name as %22.
    const expected: Entry[] = [
      { name: 'title', value: 'Olá "mundo"\r\nsecond line' },
      { name: 'na"me', value: 'v' },
      await fileEntry('doc', 'café "1".txt', 'text/plain', text('file text')),
      await fileEntry('bin', 'bytes.bin', 'application/octet-stream', every),
      // A browser types a file that has no type as application/octet-stream.
      await fileEntry('empty', 'empty.txt', 'application/octet-stream', new Uint8Array(0)),
      // One file name, never a path.
      await fileEntry('path', 'a.txt', 'text/plain', text('p')),
      await fileEntry('many', 'a.txt', 'text/plain', text('a')),
      await fileEntry('many', 'b.txt', 'text/plain', text('b')),
      await fileEntry('large', 'large.bin', 'application/octet-stream', large),
    ]

    return { form, expected }
  }

  it('reads the fields and files a browser sends, whole, with formData()', async () => {
    const { form, expected } = await sent()
    const res = await post('/form', form)

    expect(res.status).toBe(200)

    // formData() keeps a file's media type: its parameters are the runtime's to drop.
    const read = (await res.json()) as Entry[]
    expect(read.map(entry => ({ ...entry, type: entry.type?.split(';')[0] }))).toEqual(expected)
  })

  it('reads the same upload part by part with parts()', async () => {
    const { form, expected } = await sent()
    const res = await post('/parts', form)

    expect(res.status).toBe(200)
    expect(await res.json()).toEqual(expected)
  })

  it('reads a file whose type escapes a quote in a parameter', async () => {
    const type = 'text/plain; x="a\\"b"'
    const form = new FormData()
    form.append('doc', new File(['x'], 'x.txt', { type }))
    const res = await post('/parts', form)

    expect(res.status).toBe(200)
    expect(await res.json()).toEqual([await fileEntry('doc', 'x.txt', type, text('x'))])
  })

  it('answers 413 to a file over maxFileSize, and the page reads the answer', async () => {
    const form = new FormData()
    form.append('big', new File([random(8 * MiB)], 'big.bin', { type: 'application/octet-stream' }))
    const res = await post('/parts', form)

    expect(res.status).toBe(413)
    expect(((await res.json()) as { status: number }).status).toBe(413)
  })

  it('answers a route that refuses the upload before reading it, and the page reads the answer', async () => {
    const form = new FormData()
    form.append('big', new File([random(8 * MiB)], 'big.bin', { type: 'application/octet-stream' }))
    const res = await post('/refuse', form)

    expect(res.status).toBe(401)
    expect(((await res.json()) as { status: number }).status).toBe(401)
  })
})
