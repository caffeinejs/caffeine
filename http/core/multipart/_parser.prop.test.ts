import { fc, it } from '@fast-check/vitest'
import { describe, expect } from 'vitest'

import { MultipartParser, type PartSink } from './_parser.js'
import { ErrMultipartLimit, ErrMultipartMalformed } from './errors.js'
import { encode, type RawPart } from './multipart.testkit.js'

const ENCODER = new TextEncoder()
const DECODER = new TextDecoder()
const BCHARS = "0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz'()+_,-./:=? "

interface Outcome {
  parts: { head: string; body: number[] }[]
  ended: boolean
  /** The data bytes the sink was handed. */
  received: number
  error?: unknown
}

/** Writes `bytes` cut at `cuts`, then ends: what the sink was handed, and what was thrown. */
function run(bytes: Uint8Array, cuts: readonly number[], boundary: string): Outcome {
  const outcome: Outcome = { parts: [], ended: false, received: 0 }
  let head = ''
  let body: number[] = []
  const sink: PartSink = {
    onHead(block) {
      head = DECODER.decode(block)
      body = []
    },
    onData(chunk) {
      outcome.received += chunk.byteLength
      body.push(...chunk)
    },
    onPartEnd() {
      outcome.parts.push({ head, body })
    },
    onEnd() {
      outcome.ended = true
    },
  }

  const parser = new MultipartParser(boundary, sink)
  const points = [...new Set(cuts.map(cut => cut % (bytes.byteLength + 1)))].toSorted((a, b) => a - b)
  try {
    let from = 0
    for (const point of [...points, bytes.byteLength]) {
      parser.write(bytes.subarray(from, point))
      from = point
    }
    parser.end()
  } catch (err) {
    outcome.error = err
  }
  return outcome
}

// Whether a body may be sent between the CRLF that ends its headers and the delimiter after it: RFC 2046 §5.1.1 keeps
// the delimiter out of the part, that CRLF included, as the delimiter may follow the headers at once.
function encapsulates(body: Uint8Array, delimiter: Uint8Array): boolean {
  return Buffer.concat([Buffer.from('\r\n'), body]).indexOf(delimiter) === -1
}

const boundary = fc
  .array(fc.constantFrom(...BCHARS.split('')), { minLength: 1, maxLength: 70 })
  .map(chars => chars.join(''))
  .filter(value => !value.endsWith(' '))

const name = fc.string({ unit: fc.constantFrom(...'abcdefghij0123456789_-'.split('')), minLength: 1, maxLength: 8 })

const cuts = fc.array(fc.nat())

function parts(bodies: fc.Arbitrary<Uint8Array>): fc.Arbitrary<RawPart[]> {
  return fc.array(
    fc.record({ name, body: bodies }).map(({ name: n, body }) => ({
      headers: [`Content-Disposition: form-data; name="${n}"`],
      body,
    })),
    { maxLength: 6 },
  )
}

const expected = (raw: readonly RawPart[]) =>
  raw.map(part => ({ head: part.headers.join('\r\n'), body: [...(part.body as Uint8Array)] }))

describe('MultipartParser (property)', () => {
  it.prop([parts(fc.uint8Array({ maxLength: 64 })), boundary, cuts])(
    'reads any body the same whatever the chunks',
    (raw, b, at) => {
      const bytes = encode(raw, b)
      const whole = run(bytes, [], b)
      const split = run(bytes, at, b)

      expect(split.parts).toEqual(whole.parts)
      expect(split.ended).toBe(whole.ended)
      expect((split.error as Error | undefined)?.message).toBe((whole.error as Error | undefined)?.message)
    },
  )

  it.prop([parts(fc.uint8Array()), boundary, cuts])('reads back every part an encoder wrote', (raw, b, at) => {
    const delimiter = ENCODER.encode(`\r\n--${b}`)
    fc.pre(raw.every(part => encapsulates(part.body as Uint8Array, delimiter)))

    const read = run(encode(raw, b), at, b)

    expect(read.error).toBe(undefined)
    expect(read.parts).toEqual(expected(raw))
    expect(read.ended).toBe(true)
  })

  it.prop([boundary.chain(b => fc.tuple(fc.constant(b), parts(lookalikes(b)), cuts))])(
    'reads back bodies made of pieces of the delimiter',
    ([b, raw, at]) => {
      const delimiter = ENCODER.encode(`\r\n--${b}`)
      fc.pre(raw.every(part => encapsulates(part.body as Uint8Array, delimiter)))

      const read = run(encode(raw, b), at, b)

      expect(read.error).toBe(undefined)
      expect(read.parts).toEqual(expected(raw))
    },
  )

  it.prop([fc.uint8Array(), cuts])(
    'returns or refuses any bytes, never handing on more than it was given',
    (bytes, at) => {
      const read = run(bytes, at, 'b')

      expectRefusal(read.error)
      expect(read.received).toBeLessThanOrEqual(bytes.byteLength)
    },
  )

  it.prop([parts(fc.uint8Array({ maxLength: 32 })), fc.nat(), fc.integer({ min: 0, max: 255 }), cuts])(
    'returns or refuses an encoded body with any one byte replaced',
    (raw, where, value, at) => {
      const bytes = encode(raw, 'b')
      bytes[where % bytes.byteLength] = value
      const read = run(bytes, at, 'b')

      expectRefusal(read.error)
      expect(read.received).toBeLessThanOrEqual(bytes.byteLength)
    },
  )
})

// Bodies built from every proper prefix of the delimiter, CR, LF and `-`.
function lookalikes(b: string): fc.Arbitrary<Uint8Array> {
  const delimiter = `\r\n--${b}`
  const pieces = [...Array.from({ length: delimiter.length }, (_, i) => delimiter.slice(0, i)), '\r', '\n', '-']

  return fc.array(fc.constantFrom(...pieces), { maxLength: 12 }).map(chosen => ENCODER.encode(chosen.join('')))
}

function expectRefusal(error: unknown): void {
  if (error !== undefined) {
    expect(error instanceof ErrMultipartMalformed || error instanceof ErrMultipartLimit).toBe(true)
  }
}
