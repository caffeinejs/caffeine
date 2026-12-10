import { runInNewContext } from 'node:vm'

import { Byte, KiB, MiB } from '@caffeinejs/std/bytes'
import { describe, expect, it } from 'vitest'

import { on } from '../../platform/runtime.testkit.js'
import { ErrHTTPBadRequest, ErrHTTPContentTooLarge } from '../error/http.js'
import { MultipartBody, type MultipartFile, type MultipartLimits, type MultipartPart } from './body.js'
import {
  ErrMultipartBodyBuffered,
  ErrMultipartLimit,
  ErrMultipartMalformed,
  ErrMultipartPartSkipped,
} from './errors.js'
import { chunked, encode, field, file, type RawPart } from './multipart.testkit.js'

const BOUNDARY = 'boundary'
const LIMITS: MultipartLimits = { maxFileSize: undefined, maxFieldSize: 1 * MiB, maxFiles: 100, maxFields: 1000 }

/** A body over `parts`, its source cut in chunks of `size` bytes. */
function bodyOf(parts: readonly RawPart[], options: { size?: number; limits?: Partial<MultipartLimits> } = {}) {
  const source = chunked(encode(parts, BOUNDARY), options.size ?? 1 * MiB)
  return { body: new MultipartBody(source.stream, BOUNDARY, { ...LIMITS, ...options.limits }), source }
}

/**
 * A source that hands `chunks` over, then holds open until `release(...rest)`, which hands `rest` over and ends it:
 * `held` resolves once it is waiting.
 */
function latched(...chunks: Uint8Array[]) {
  let release!: (...rest: Uint8Array[]) => void
  let waiting!: () => void
  const released = new Promise<Uint8Array[]>(resolve => (release = (...rest) => resolve(rest)))
  const held = new Promise<void>(resolve => (waiting = resolve))
  const queue = [...chunks]
  let ending = false

  const stream = new ReadableStream<Uint8Array>(
    {
      async pull(controller) {
        const next = queue.shift()
        if (next !== undefined) {
          controller.enqueue(next)
          return
        }
        if (!ending) {
          waiting()
          queue.push(...(await released))
          ending = true
          const rest = queue.shift()
          if (rest !== undefined) {
            controller.enqueue(rest)
            return
          }
        }
        controller.close()
      },
    },
    { highWaterMark: 0 },
  )
  return { stream, held, release }
}

/** A source that hands `bytes` over, then fails with `error`. */
function failing(bytes: Uint8Array, error: unknown): ReadableStream<Uint8Array> {
  let sent = false
  return new ReadableStream<Uint8Array>(
    {
      pull(controller) {
        if (sent) {
          controller.error(error)
          return
        }
        sent = true
        controller.enqueue(bytes)
      },
    },
    { highWaterMark: 0 },
  )
}

const bytesOf = async (stream: ReadableStream<Uint8Array>) => new Uint8Array(await new Response(stream).arrayBuffer())
const text = (value: string) => new TextEncoder().encode(value)

/** Every part as plain data, each file read whole. */
async function read(parts: AsyncIterable<MultipartPart>) {
  const out: unknown[] = []
  for await (const part of parts) {
    out.push(
      part.kind === 'field'
        ? part
        : {
            kind: part.kind,
            name: part.name,
            filename: part.filename,
            type: part.type,
            bytes: await bytesOf(part.stream),
          },
    )
  }
  return out
}

/** What `promise` rejects with. */
async function rejection(promise: Promise<unknown>): Promise<unknown> {
  try {
    await promise
  } catch (err) {
    return err
  }
  throw new Error('expected a rejection')
}

const FORM = [
  field('title', 'Hello'),
  file('doc', 'a.txt', 'file bytes', 'text/plain'),
  { headers: ['Content-Disposition: form-data; name="note"', 'Content-Type: text/markdown'], body: '# hi' },
  file('img', 'b.png', new Uint8Array([0, 13, 10, 255]), 'image/png'),
]

const FORM_READ = [
  { kind: 'field', name: 'title', value: 'Hello', type: 'text/plain' },
  { kind: 'file', name: 'doc', filename: 'a.txt', type: 'text/plain', bytes: text('file bytes') },
  { kind: 'field', name: 'note', value: '# hi', type: 'text/markdown' },
  { kind: 'file', name: 'img', filename: 'b.png', type: 'image/png', bytes: new Uint8Array([0, 13, 10, 255]) },
]

describe('MultipartBody.parts()', () => {
  it('yields the fields and files in the order sent, a file with its exact bytes', async () => {
    expect(await read(bodyOf(FORM).body.parts())).toEqual(FORM_READ)
  })

  it('reads the same parts from 1-byte chunks as from one chunk', async () => {
    expect(await read(bodyOf(FORM, { size: 1 }).body.parts())).toEqual(FORM_READ)
  })

  it('reads a file to its end under 1-byte chunks', async () => {
    const bytes = new Uint8Array(4 * KiB).map((_, i) => i % 251)
    const [part] = await bodyOf([file('f', 'f.bin', bytes)], { size: 1 })
      .body.parts()
      .next()
      .then(r => [r.value])

    expect(await bytesOf((part as { stream: ReadableStream<Uint8Array> }).stream)).toEqual(bytes)
  })

  it('reads the source only as the parts and the file are read', async () => {
    const { body, source } = bodyOf([file('f', 'f.bin', new Uint8Array(1 * MiB))], { size: 16 * KiB })
    expect(source.pulls()).toBe(0)

    const parts = body.parts()
    expect(source.pulls()).toBe(0)

    const first = await parts.next()
    expect(source.pulls()).toBe(1)

    const reader = (first.value as { stream: ReadableStream<Uint8Array> }).stream.getReader()
    await reader.read()
    expect(source.pulls()).toBe(1)

    await reader.read()
    expect(source.pulls()).toBe(2)
    await reader.cancel()
  })

  // A handler that saves a file as it streams must not see it end when the line after it breaks the body.
  it('fails a streamed file whose delimiter line is malformed', async () => {
    const bytes = text(
      `--${BOUNDARY}\r\nContent-Disposition: form-data; name="f"; filename="f.txt"\r\n\r\nhello\r\n--${BOUNDARY}X`,
    )
    const body = new MultipartBody(chunked(bytes, 1 * MiB).stream, BOUNDARY, LIMITS)
    const first = (await body.parts().next()).value as { stream: ReadableStream<Uint8Array> }

    const err = await rejection(bytesOf(first.stream))
    expect(err).toBeInstanceOf(ErrMultipartMalformed)
    expect((err as ErrMultipartMalformed).code).toBe('ERR_MULTIPART_MALFORMED')
  })

  it('skips a file not read when the next part is asked for, and fails its stream if read later', async () => {
    const parts = bodyOf([file('a', 'a.txt', 'aaa'), file('b', 'b.txt', 'bbb')]).body.parts()

    const first = (await parts.next()).value as { stream: ReadableStream<Uint8Array> }
    const second = (await parts.next()).value as { name: string; stream: ReadableStream<Uint8Array> }

    expect(second.name).toBe('b')
    expect(await bytesOf(second.stream)).toEqual(text('bbb'))
    const err = await rejection(bytesOf(first.stream))
    expect(err).toBeInstanceOf(ErrMultipartPartSkipped)
    expect((err as ErrMultipartPartSkipped).code).toBe('ERR_MULTIPART_PART_SKIPPED')
  })

  it('skips a file whose stream was cancelled silently', async () => {
    const parts = bodyOf([file('a', 'a.txt', 'aaa'), file('b', 'b.txt', 'bbb')]).body.parts()

    const first = (await parts.next()).value as { stream: ReadableStream<Uint8Array> }
    await first.stream.cancel()
    const second = (await parts.next()).value as { name: string; stream: ReadableStream<Uint8Array> }

    expect(second.name).toBe('b')
    expect(await bytesOf(second.stream)).toEqual(text('bbb'))
  })

  it('skips the rest of a file cancelled while its stream waits on the source', async () => {
    const bytes = encode([file('f', 'f.bin', 'x'.repeat(32)), field('after', 'ok')], BOUNDARY)
    const cut = bytes.indexOf(0x78) + 4
    const source = latched(bytes.subarray(0, cut))
    // The file is exactly at the limit: the bytes skipped count towards it, and pass.
    const parts = new MultipartBody(source.stream, BOUNDARY, { ...LIMITS, maxFileSize: 32 }).parts()

    const reader = ((await parts.next()).value as { stream: ReadableStream<Uint8Array> }).stream.getReader()
    expect((await reader.read()).value).toEqual(text('xxxx'))
    const waiting = reader.read()
    await source.held
    await reader.cancel()
    expect(await waiting).toEqual({ done: true, value: undefined })

    // The consumer is busy elsewhere as the rest arrives: every step after the source's read runs before it asks again.
    source.release(bytes.subarray(cut))
    await new Promise(resolve => setImmediate(resolve))
    expect((await parts.next()).value).toEqual({ kind: 'field', name: 'after', value: 'ok', type: 'text/plain' })
  })

  it('serves a next part asked for while a cancelled file still waits on the source', async () => {
    const bytes = encode([file('f', 'f.bin', 'x'.repeat(32)), field('after', 'ok')], BOUNDARY)
    const cut = bytes.indexOf(0x78) + 4
    const source = latched(bytes.subarray(0, cut))
    const parts = new MultipartBody(source.stream, BOUNDARY, { ...LIMITS, maxFileSize: 32 * Byte }).parts()

    const reader = ((await parts.next()).value as { stream: ReadableStream<Uint8Array> }).stream.getReader()
    expect((await reader.read()).value).toEqual(text('xxxx'))
    const waiting = reader.read()
    await source.held
    await reader.cancel()
    expect(await waiting).toEqual({ done: true, value: undefined })

    const next = parts.next()
    source.release(bytes.subarray(cut))
    expect((await next).value).toEqual({ kind: 'field', name: 'after', value: 'ok', type: 'text/plain' })
  })

  it('ends the pass only once the source has ended', async () => {
    const source = latched(encode([field('a', '1')], BOUNDARY))
    const parts = new MultipartBody(source.stream, BOUNDARY, LIMITS).parts()

    expect((await parts.next()).value).toEqual({ kind: 'field', name: 'a', value: '1', type: 'text/plain' })

    let settled = false
    const last = parts.next().then(result => {
      settled = true
      return result
    })
    await source.held
    expect(settled).toBe(false)

    source.release()
    expect(await last).toEqual({ done: true, value: undefined })
  })

  it('drops an epilogue sent after the closing delimiter, and ends the pass once the source has ended', async () => {
    const source = latched(encode([field('a', '1')], BOUNDARY))
    const parts = new MultipartBody(source.stream, BOUNDARY, LIMITS).parts()

    expect((await parts.next()).value).toEqual({ kind: 'field', name: 'a', value: '1', type: 'text/plain' })

    const last = parts.next()
    await source.held
    source.release(text(`--${BOUNDARY}\r\nContent-Disposition: form-data; name="b"\r\n\r\n2\r\n--${BOUNDARY}--\r\n`))
    expect(await last).toEqual({ done: true, value: undefined })
  })

  it('never cancels a source read whole', async () => {
    const { body, source } = bodyOf(FORM)
    await read(body.parts())

    expect(source.cancelled()).toBe(false)
  })

  it('retries the source once a reader that held it lets it go', async () => {
    const source = chunked(encode([field('a', '1')], BOUNDARY), 1 * MiB).stream
    const held = source.getReader()
    const body = new MultipartBody(source, BOUNDARY, LIMITS)

    await expect(body.parts().next()).rejects.toBeInstanceOf(TypeError)
    held.releaseLock()

    const next = await body.parts().next()
    expect(next).toEqual({ done: false, value: { kind: 'field', name: 'a', value: '1', type: 'text/plain' } })
  })
})

describe('MultipartBody.formData()', () => {
  it('holds the fields and the files, a name sent twice in order', async () => {
    const { body } = bodyOf([
      field('tag', 'one'),
      file('doc', 'a.pdf', new Uint8Array([1, 2, 3]), 'application/pdf'),
      field('tag', 'two'),
    ])
    const form = await body.formData()

    expect(form.getAll('tag')).toEqual(['one', 'two'])
    const doc = form.get('doc') as File
    expect(doc).toBeInstanceOf(File)
    expect(doc.name).toBe('a.pdf')
    expect(doc.type).toBe('application/pdf')
    expect(doc.size).toBe(3)
    expect(new Uint8Array(await doc.arrayBuffer())).toEqual(new Uint8Array([1, 2, 3]))
  })

  it.each([
    ['one chunk', undefined],
    ['7-byte chunks', 7],
    ['1-byte chunks', 1],
  ])('holds a file with its exact bytes, with the body in %s', async (_, size) => {
    const bytes = new Uint8Array(2 * KiB).map((_byte, i) => (i % 5 === 0 ? 0x0d : i % 5 === 1 ? 0x0a : i % 251))
    const { body } = bodyOf([field('a', '1'), file('f', 'f.bin', bytes, 'application/x-bin'), field('b', '2')], {
      size,
    })
    const form = await body.formData()

    const doc = form.get('f') as File
    expect(doc.name).toBe('f.bin')
    expect(doc.size).toBe(bytes.byteLength)
    expect(new Uint8Array(await doc.arrayBuffer())).toEqual(bytes)
    expect([...form.keys()]).toEqual(['a', 'f', 'b'])
    expect(form.get('b')).toBe('2')
    // The same entry, compared by what it holds: Bun's `FormData.get()` hands out a new `File` on every call.
    const picked = await body.file('f')
    expect(picked?.name).toBe('f.bin')
    expect(new Uint8Array(await picked!.arrayBuffer())).toEqual(bytes)
  })

  it('reads an empty form', async () => {
    expect([...(await bodyOf([]).body.formData()).entries()]).toEqual([])
  })

  it('returns the same promise on every call', () => {
    const { body } = bodyOf(FORM)

    expect(body.formData()).toBe(body.formData())
  })
})

describe('MultipartBody.file() and files()', () => {
  const PARTS = [field('title', 'x'), file('a', 'a.txt', 'A'), file('b', 'b.txt', 'B')]

  it('finds the first file, and the first under a name wherever it was sent', async () => {
    const { body } = bodyOf(PARTS)

    expect((await body.file())?.name).toBe('a.txt')
    expect((await body.file('b'))?.name).toBe('b.txt')
  })

  it('finds two named files asked for together, the second sent first', async () => {
    const { body } = bodyOf([file('b', 'b.txt', 'B'), file('a', 'a.txt', 'A')])
    const [a, b] = await Promise.all([body.file('a'), body.file('b')])

    expect(a?.name).toBe('a.txt')
    expect(b?.name).toBe('b.txt')
  })

  it('is undefined for a name sent as no file', async () => {
    const { body } = bodyOf(PARTS)

    expect(await body.file('missing')).toBe(undefined)
    expect(await body.file('title')).toBe(undefined)
  })

  it('lists every file in order', async () => {
    expect((await bodyOf(PARTS).body.files()).map(f => f.name)).toEqual(['a.txt', 'b.txt'])
  })
})

// A source in another realm, such as a `vm` context, hands over byte arrays its own `Uint8Array` built.
describe('MultipartBody bytes from another realm', () => {
  /** `bytes` copied into a `Uint8Array` of a new realm. */
  function foreignBytes(bytes: Uint8Array): Uint8Array {
    const foreign = runInNewContext('new Uint8Array(n)', { n: bytes.length }) as Uint8Array
    foreign.set(bytes)
    return foreign
  }

  function foreignBody(): MultipartBody {
    const bytes = foreignBytes(encode([file('doc', 'a.txt', 'file text', 'text/plain')], BOUNDARY))
    const source = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(bytes)
        controller.close()
      },
    })
    return new MultipartBody(source, BOUNDARY, LIMITS)
  }

  it('keeps a file whose bytes come from another realm in formData()', async () => {
    const doc = (await foreignBody().formData()).get('doc') as File

    expect(doc.size).toBe(9)
    expect(await doc.text()).toBe('file text')
  })

  it('streams a file whose bytes come from another realm through parts()', { timeout: 2000 }, async () => {
    const { value: part } = await foreignBody().parts().next()

    expect(part?.kind).toBe('file')
    expect(new TextDecoder().decode(await bytesOf((part as MultipartFile).stream))).toBe('file text')
  })
})

describe('MultipartBody read two ways', () => {
  it('leaves formData() the parts parts() did not read', async () => {
    const { body } = bodyOf([field('a', '1'), field('b', '2'), field('c', '3')])
    for await (const part of body.parts()) {
      expect(part.name).toBe('a')
      break
    }

    expect([...(await body.formData()).keys()]).toEqual(['b', 'c'])
  })

  it('ends a parts() iterator asked for after formData() at once', async () => {
    const { body } = bodyOf([field('a', '1')])
    await body.formData()

    expect(await body.parts().next()).toEqual({ done: true, value: undefined })
  })

  it('serves a next() made before formData() its part first', async () => {
    const { body } = bodyOf([field('a', '1'), field('b', '2')])
    const first = body.parts().next()
    const form = body.formData()

    expect((await first).value).toEqual({ kind: 'field', name: 'a', value: '1', type: 'text/plain' })
    expect([...(await form).keys()]).toEqual(['b'])
  })

  // A `for await` left with `break` returns its iterator.
  it('ends a parts() iterator once it is returned, and leaves formData() the parts it did not read', async () => {
    const { body } = bodyOf([field('a', '1'), field('b', '2')])
    const parts = body.parts()
    await parts.next()

    expect(await parts.return!()).toEqual({ done: true, value: undefined })
    expect(await parts.next()).toEqual({ done: true, value: undefined })
    expect([...(await body.formData()).keys()]).toEqual(['b'])
  })
})

// Fetch decodes every text entry as UTF-8, whatever charset its part or a `_charset_` field names: the bytes a browser
// sends for a form are UTF-8, and `Request.formData()` reads them so.
describe('MultipartBody charsets', () => {
  const latin1 = (name: string): RawPart => ({
    headers: [`Content-Disposition: form-data; name="${name}"`, 'Content-Type: text/plain; charset=iso-8859-1'],
    body: 'café',
  })

  it('decodes a field as UTF-8 whatever charset its part declares', async () => {
    const { body } = bodyOf([latin1('a')])

    expect((await body.formData()).get('a')).toBe('café')
  })

  it('keeps _charset_ as an ordinary field, the fields after it still UTF-8', async () => {
    const { body } = bodyOf([field('_charset_', 'windows-1252'), field('caption', 'café')])
    const parts = await read(body.parts())

    expect(parts).toEqual([
      { kind: 'field', name: '_charset_', value: 'windows-1252', type: 'text/plain' },
      { kind: 'field', name: 'caption', value: 'café', type: 'text/plain' },
    ])
  })

  it('replaces bytes that are not UTF-8 with U+FFFD and keeps a BOM', async () => {
    const { body } = bodyOf([
      { headers: ['Content-Disposition: form-data; name="a"'], body: new Uint8Array([0x63, 0xe9, 0x21]) },
      field('b', '\uFEFFx'),
    ])
    const form = await body.formData()

    expect(form.get('a')).toBe('c\uFFFD!')
    expect(form.get('b')).toBe('\uFEFFx')
  })

  // Held on Bun: its `Request.formData()` strips a leading BOM from a field value, where the Fetch multipart parser
  // decodes UTF-8 without BOM handling and keeps U+FEFF.
  it(
    "reads the same fields as the runtime's own Request.formData() on the same bytes",
    { fails: on('bun') },
    async () => {
      const parts = [
        field('_charset_', 'windows-1252'),
        field('caption', 'café'),
        latin1('latin'),
        { headers: ['Content-Disposition: form-data; name="bad"'], body: new Uint8Array([0xff, 0xfe, 0x41]) },
        field('bom', '\uFEFFx'),
        {
          headers: ['Content-Disposition: form-data; name="unknown"', 'Content-Type: text/plain; charset=x-unknown'],
          body: 'v',
        },
      ]
      const native = await new Request('http://localhost/', {
        method: 'POST',
        headers: { 'content-type': `multipart/form-data; boundary=${BOUNDARY}` },
        body: encode(parts, BOUNDARY),
      }).formData()

      expect([...(await bodyOf(parts).body.formData()).entries()]).toEqual([...native.entries()])
    },
  )
})

describe('MultipartBody limits', () => {
  async function limitOf(parts: RawPart[], limits: Partial<MultipartLimits>): Promise<ErrMultipartLimit> {
    const err = await rejection(bodyOf(parts, { limits }).body.formData())
    expect(err).toBeInstanceOf(ErrMultipartLimit)
    expect((err as ErrMultipartLimit).code).toBe('ERR_MULTIPART_LIMIT')
    expect((err as ErrMultipartLimit).statusCode).toBe(413)
    return err as ErrMultipartLimit
  }

  it('holds a field to maxFieldSize', async () => {
    expect((await bodyOf([field('a', 'x'.repeat(8))], { limits: { maxFieldSize: 8 } }).body.formData()).get('a')).toBe(
      'x'.repeat(8),
    )

    const err = await limitOf([field('a', 'x'.repeat(9))], { maxFieldSize: 8 })
    expect(err.limit).toBe('maxFieldSize')
    expect(err.message).toBe('A field in the multipart body is larger than 8b')
  })

  it('holds a file to maxFileSize', async () => {
    expect((await bodyOf([file('f', 'f', 'x'.repeat(8))], { limits: { maxFileSize: 8 } }).body.files())[0].size).toBe(8)

    const err = await limitOf([file('f', 'f', 'x'.repeat(9))], { maxFileSize: 8 })
    expect(err.limit).toBe('maxFileSize')
    expect(err.message).toBe('A file in the multipart body is larger than 8b')
  })

  it('holds a body to maxFiles', async () => {
    const two = [file('a', 'a', 'A'), file('b', 'b', 'B')]
    expect(await bodyOf(two, { limits: { maxFiles: 2 } }).body.files()).toHaveLength(2)

    const err = await limitOf([...two, file('c', 'c', 'C')], { maxFiles: 2 })
    expect(err.limit).toBe('maxFiles')
    expect(err.message).toBe('The multipart body has more than 2 files')
  })

  it('holds a body to maxFields', async () => {
    const two = [field('a', 'A'), field('b', 'B')]
    expect([...(await bodyOf(two, { limits: { maxFields: 2 } }).body.formData()).keys()]).toEqual(['a', 'b'])

    const err = await limitOf([...two, field('c', 'C')], { maxFields: 2 })
    expect(err.limit).toBe('maxFields')
    expect(err.message).toBe('The multipart body has more than 2 fields')
  })

  it('refuses the first file with maxFiles: 0 and lets the fields before it pass', async () => {
    const parts = bodyOf([field('a', 'A'), file('f', 'f', 'F')], { limits: { maxFiles: 0 } }).body.parts()

    expect((await parts.next()).value).toEqual({ kind: 'field', name: 'a', value: 'A', type: 'text/plain' })
    const err = await rejection(parts.next())
    expect(err).toBeInstanceOf(ErrMultipartLimit)
    expect((err as ErrMultipartLimit).limit).toBe('maxFiles')
  })

  it('refuses a field as its bytes pass maxFieldSize, the rest of the body not yet sent', async () => {
    const head = text(`--${BOUNDARY}\r\nContent-Disposition: form-data; name="a"\r\n\r\n${'x'.repeat(9)}`)
    const source = latched(head)
    const err = await rejection(new MultipartBody(source.stream, BOUNDARY, { ...LIMITS, maxFieldSize: 8 }).formData())

    expect(err).toBeInstanceOf(ErrMultipartLimit)
    expect((err as ErrMultipartLimit).limit).toBe('maxFieldSize')
  })

  it('holds a file skipped in parts() to maxFileSize, as formData() does', async () => {
    const { body, source } = bodyOf([file('big', 'big', 'x'.repeat(64)), field('after', 'ok')], {
      limits: { maxFileSize: 8 },
    })
    const parts = body.parts()

    expect(((await parts.next()).value as { name: string }).name).toBe('big')
    const err = await rejection(parts.next())
    expect(err).toBeInstanceOf(ErrMultipartLimit)
    expect((err as ErrMultipartLimit).limit).toBe('maxFileSize')
    expect(source.cancelled()).toBe(true)
  })

  /** What a handler does with the file `big` before it asks for the next part: the bytes it was handed. */
  const MODES = {
    // Reads the stream to its end, or to its failure.
    read: async (stream: ReadableStream<Uint8Array>) => {
      let received = 0
      const reader = stream.getReader()
      try {
        for (let next = await reader.read(); !next.done; next = await reader.read()) {
          received += next.value.byteLength
        }
      } catch (err) {
        expect(err).toBeInstanceOf(ErrMultipartLimit)
      }
      return received
    },
    skip: () => Promise.resolve(0),
    // Reads one chunk, then cancels: a first chunk already over the limit fails the read instead.
    'cancel part-way': async (stream: ReadableStream<Uint8Array>) => {
      const reader = stream.getReader()
      try {
        const first = await reader.read()
        await reader.cancel()
        return first.value?.byteLength ?? 0
      } catch (err) {
        expect(err).toBeInstanceOf(ErrMultipartLimit)
        return 0
      }
    },
  }
  const CASES = Object.keys(MODES).flatMap(mode =>
    [
      ['one chunk', undefined],
      ['1-byte chunks', 1],
    ].map(([name, size]) => [mode, name, size] as [keyof typeof MODES, string, number | undefined]),
  )

  it.each(CASES)(
    'refuses a file over maxFileSize whether the handler reads it, skips it or cancels it part-way (%s, %s)',
    async (mode, _, size) => {
      const parts = bodyOf([file('big', 'big', 'x'.repeat(64)), field('after', 'ok')], {
        size,
        limits: { maxFileSize: 8 },
      }).body.parts()

      const big = (await parts.next()).value as MultipartPart & { kind: 'file' }
      expect(await MODES[mode](big.stream)).toBeLessThanOrEqual(8)
      const err = await rejection(parts.next())
      expect(err).toBeInstanceOf(ErrMultipartLimit)
      expect((err as ErrMultipartLimit).limit).toBe('maxFileSize')
      expect((err as Error).message).toBe('A file in the multipart body is larger than 8b')
    },
  )

  it.each(CASES)(
    'passes a file of exactly maxFileSize whether read, skipped or cancelled (%s, %s)',
    async (mode, _, size) => {
      const parts = bodyOf([file('big', 'big', 'x'.repeat(8)), field('after', 'ok')], {
        size,
        limits: { maxFileSize: 8 },
      }).body.parts()

      const big = (await parts.next()).value as MultipartPart & { kind: 'file' }
      await MODES[mode](big.stream)
      expect((await parts.next()).value).toEqual({ kind: 'field', name: 'after', value: 'ok', type: 'text/plain' })
    },
  )
})

describe('MultipartBody failures', () => {
  it.each([
    ['one chunk', undefined],
    ['1-byte chunks', 1],
  ])('meets the parts before a failure, then the failure, from %s', async (_, size) => {
    const { body } = bodyOf([field('a', '1'), field('b', '2'), field('c', '3'), { headers: ['X: y'], body: 'v' }], {
      size,
      limits: { maxFields: 100 },
    })
    const parts = body.parts()

    for (const name of ['a', 'b', 'c']) {
      expect(((await parts.next()).value as { name: string }).name).toBe(name)
    }
    const err = await rejection(parts.next())
    expect(err).toBeInstanceOf(ErrMultipartMalformed)
    expect((err as Error).message).toBe('Cannot read the multipart body: a part has no Content-Disposition')
  })

  it('rejects a truncated body with a 400, every later call with the same error, its ended source not cancelled', async () => {
    const bytes = encode([field('a', '1')], BOUNDARY)
    const source = chunked(bytes.subarray(0, bytes.byteLength - 10), 1 * MiB)
    const body = new MultipartBody(source.stream, BOUNDARY, LIMITS)

    const err = await rejection(body.formData())
    expect(err).toBeInstanceOf(ErrMultipartMalformed)
    expect((err as ErrMultipartMalformed).code).toBe('ERR_MULTIPART_MALFORMED')
    expect((err as ErrMultipartMalformed).statusCode).toBe(400)
    expect((err as Error).message).toBe('Cannot read the multipart body: it ends before its closing boundary')
    expect(await rejection(body.file())).toBe(err)
    expect(source.cancelled()).toBe(false)
  })

  it('cancels the source of a body that fails to parse before its end', async () => {
    const { body, source } = bodyOf([{ headers: ['X: y'], body: 'v' }, field('a', 'x'.repeat(64))], { size: 32 })

    expect(await rejection(body.formData())).toBeInstanceOf(ErrMultipartMalformed)
    expect(source.cancelled()).toBe(true)
  })

  it('rejects with the parse failure though cancelling the source fails', async () => {
    const source = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(encode([{ headers: ['X: y'], body: 'v' }], BOUNDARY))
      },
      cancel() {
        throw new Error('cannot cancel')
      },
    })
    const err = await rejection(new MultipartBody(source, BOUNDARY, LIMITS).formData())

    expect(err).toBeInstanceOf(ErrMultipartMalformed)
    expect((err as Error).message).toBe('Cannot read the multipart body: a part has no Content-Disposition')
  })

  it('answers a source that fails with a plain error as a body cut short', async () => {
    const body = new MultipartBody(failing(text(`--${BOUNDARY}\r\n`), new Error('reset')), BOUNDARY, LIMITS)
    const err = await rejection(body.formData())

    expect(err).toBeInstanceOf(ErrHTTPBadRequest)
    expect((err as Error).message).toBe('The request body was cut short')
  })

  it('keeps the error of a source that fails with an HTTP answer', async () => {
    const tooLarge = new ErrHTTPContentTooLarge('The request body is larger than 1 KiB')
    const body = new MultipartBody(failing(text(`--${BOUNDARY}\r\n`), tooLarge), BOUNDARY, LIMITS)

    expect(await rejection(body.formData())).toBe(tooLarge)
  })
})

describe('MultipartBody.stream() and streams()', () => {
  it('stream() hands the first file with its exact bytes, and leaves the parts after it', async () => {
    const { body } = bodyOf([field('x', 'y'), file('a', 'a.txt', 'A1', 'text/plain'), field('z', 'w')])
    const f = (await body.stream()) as MultipartFile

    expect(f.name).toBe('a')
    expect(f.filename).toBe('a.txt')
    expect(f.type).toBe('text/plain')
    expect(await bytesOf(f.stream)).toEqual(text('A1'))
    expect([...(await body.formData()).entries()]).toEqual([['z', 'w']])
  })

  it('stream(name) skips the files before the named one', async () => {
    const { body } = bodyOf([file('a', 'a.txt', 'A'), file('b', 'b.txt', 'B')])
    const f = (await body.stream('b')) as MultipartFile

    expect(f.name).toBe('b')
    expect(await bytesOf(f.stream)).toEqual(text('B'))
  })

  it('stream(name) is undefined when no file of that name came, the body read to its end', async () => {
    const { body } = bodyOf([file('a', 'a.txt', 'A'), field('b', '1')])

    expect(await body.stream('b')).toBe(undefined)
    expect([...(await body.formData()).keys()]).toEqual([])
  })

  it('streams() yields every file in order, the fields dropped', async () => {
    const { body } = bodyOf([file('a', 'a.txt', 'A'), field('x', 'y'), file('b', 'b.txt', 'B')])
    const read: unknown[] = []
    for await (const f of body.streams()) {
      read.push([f.name, await bytesOf(f.stream)])
    }

    expect(read).toEqual([
      ['a', text('A')],
      ['b', text('B')],
    ])
  })

  it('streams() skips a file not read when the next is asked for, and fails its stream if read later', async () => {
    const files = bodyOf([file('a', 'a.txt', 'aaa'), file('b', 'b.txt', 'bbb')]).body.streams()
    const first = (await files.next()).value as MultipartFile
    const second = (await files.next()).value as MultipartFile

    expect(second.name).toBe('b')
    expect(await bytesOf(second.stream)).toEqual(text('bbb'))
    const err = await rejection(bytesOf(first.stream))
    expect(err).toBeInstanceOf(ErrMultipartPartSkipped)
    expect((err as ErrMultipartPartSkipped).code).toBe('ERR_MULTIPART_PART_SKIPPED')
  })

  it('stream() hands the file once its first bytes arrive, the rest of it still unread', async () => {
    const { body, source } = bodyOf([file('f', 'f.bin', new Uint8Array(1 * MiB))], { size: 16 * KiB })
    const f = (await body.stream()) as MultipartFile
    expect(source.pulls()).toBe(1)

    const reader = f.stream.getReader()
    await reader.read()
    expect(source.pulls()).toBe(1)

    await reader.read()
    expect(source.pulls()).toBe(2)
    await reader.cancel()
  })

  it('streams() reads nothing until iterated, and hands a file once its first bytes arrive', async () => {
    const { body, source } = bodyOf([file('f', 'f.bin', new Uint8Array(1 * MiB))], { size: 16 * KiB })
    const files = body.streams()
    expect(source.pulls()).toBe(0)

    const first = (await files.next()).value as MultipartFile
    expect(source.pulls()).toBe(1)
    await first.stream.cancel()
  })

  it.each<[string, (body: MultipartBody) => Promise<MultipartFile | undefined>]>([
    ['stream()', body => body.stream()],
    ['streams()', async body => (await body.streams().next()).value as MultipartFile | undefined],
  ])('%s hands a file over once its headers arrive, before its bytes', async (_, take) => {
    const bytes = encode([file('a', 'a.txt', 'A1')], BOUNDARY)
    const headersEnd = new TextDecoder().decode(bytes).indexOf('\r\n\r\n') + 4
    const source = latched(bytes.subarray(0, headersEnd))
    const body = new MultipartBody(source.stream, BOUNDARY, LIMITS)

    const f = (await take(body)) as MultipartFile
    expect(f.name).toBe('a')

    const read = bytesOf(f.stream)
    source.release(bytes.subarray(headersEnd))
    expect(await read).toEqual(text('A1'))
  })

  it('stream() and streams() refuse a body formData() has read', async () => {
    const { body } = bodyOf([file('a', 'a.txt', 'A')])
    await body.formData()

    const err = await rejection(body.stream())
    expect(err).toBeInstanceOf(ErrMultipartBodyBuffered)
    expect((err as ErrMultipartBodyBuffered).code).toBe('ERR_MULTIPART_BODY_BUFFERED')
    expect(() => body.streams()).toThrow(ErrMultipartBodyBuffered)
  })

  it('stream() and streams() refuse a body formData() is still reading', async () => {
    const bytes = encode([file('a', 'a.txt', 'A')], BOUNDARY)
    const source = latched(bytes.subarray(0, 10))
    const body = new MultipartBody(source.stream, BOUNDARY, LIMITS)
    const form = body.formData()
    await source.held

    try {
      expect(await rejection(body.stream())).toBeInstanceOf(ErrMultipartBodyBuffered)
      expect(() => body.streams()).toThrow(ErrMultipartBodyBuffered)
    } finally {
      source.release(bytes.subarray(10))
    }
    expect([...(await form).keys()]).toEqual(['a'])
  })

  it.each<[string, () => MultipartBody]>([
    [
      'a truncated body',
      () => {
        const bytes = encode([field('a', '1')], BOUNDARY)
        const source = chunked(bytes.subarray(0, bytes.byteLength - 10), 1 * MiB)
        return new MultipartBody(source.stream, BOUNDARY, LIMITS)
      },
    ],
    [
      'a source another reader holds',
      () => {
        const { body, source } = bodyOf([file('a', 'a.txt', 'A')])
        source.stream.getReader()
        return body
      },
    ],
  ])('stream() and streams() meet the failure of a formData() that failed: %s', async (_, build) => {
    const body = build()
    const err = await rejection(body.formData())

    expect(await rejection(body.stream())).toBe(err)
    let thrown: unknown
    try {
      body.streams()
    } catch (e) {
      thrown = e
    }
    expect(thrown).toBe(err)
  })

  it('streams() refuses the step after formData() is called, before the first file and between two', async () => {
    {
      const { body } = bodyOf([file('a', 'a.txt', 'A'), file('b', 'b.txt', 'B')])
      const files = body.streams()
      await body.formData()

      expect(await rejection(files.next())).toBeInstanceOf(ErrMultipartBodyBuffered)
    }
    {
      const { body } = bodyOf([file('a', 'a.txt', 'A'), file('b', 'b.txt', 'B')])
      const files = body.streams()
      const first = (await files.next()).value as MultipartFile
      await bytesOf(first.stream)
      const form = body.formData()

      expect(await rejection(files.next())).toBeInstanceOf(ErrMultipartBodyBuffered)
      expect([...(await form).keys()]).toEqual(['b'])
    }
  })
})
