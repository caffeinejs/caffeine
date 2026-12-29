import { KiB } from '@caffeinejs/std/bytes'
import { afterEach, describe, expect, it, vi } from 'vitest'

import { MultipartParser, type PartSink } from './_parser.js'
import { ErrMultipartLimit, ErrMultipartMalformed } from './errors.js'
import { encode, field } from './multipart.testkit.js'

const ENCODER = new TextEncoder()
const DECODER = new TextDecoder()

interface ReadPart {
  head: string
  body: Uint8Array
}

/** What a parser handed its sink: each part's head and body, whether `onEnd` came, and how many `onData` calls. */
interface Recorded {
  parts: ReadPart[]
  ended: boolean
  dataCalls: number
}

function recorder(): { sink: PartSink; recorded: Recorded } {
  const recorded: Recorded = { parts: [], ended: false, dataCalls: 0 }
  let head = ''
  let chunks: Uint8Array[] = []

  const sink: PartSink = {
    onHead(block) {
      head = DECODER.decode(block)
      chunks = []
    },
    onData(chunk) {
      if (chunk.byteLength === 0) {
        throw new Error('onData was handed an empty chunk')
      }
      recorded.dataCalls++
      chunks.push(chunk.slice())
    },
    onPartEnd() {
      recorded.parts.push({ head, body: join(chunks) })
    },
    onEnd() {
      recorded.ended = true
    },
  }

  return { sink, recorded }
}

function join(chunks: readonly Uint8Array[]): Uint8Array {
  const bytes = new Uint8Array(chunks.reduce((total, chunk) => total + chunk.byteLength, 0))
  let offset = 0
  for (const chunk of chunks) {
    bytes.set(chunk, offset)
    offset += chunk.byteLength
  }
  return bytes
}

const bytesOf = (value: Uint8Array | string) => (typeof value === 'string' ? ENCODER.encode(value) : value)

/** Parses `body` written whole, or `step` bytes per `write`, then ends it: what the sink was handed. */
function parse(
  body: Uint8Array | string,
  step: number | undefined,
  boundary = 'boundary',
  { sink, recorded } = recorder(),
): Recorded {
  const bytes = bytesOf(body)
  const parser = new MultipartParser(boundary, sink)

  if (step === undefined) {
    parser.write(bytes)
  } else {
    for (let at = 0; at < bytes.byteLength; at += step) {
      parser.write(bytes.subarray(at, at + step))
    }
  }
  parser.end()

  return recorded
}

/** What `parse` throws, with what the sink was handed before the throw left in `recording`. */
function failure(body: Uint8Array | string, step: number | undefined, recording = recorder()): unknown {
  try {
    parse(body, step, 'boundary', recording)
  } catch (err) {
    return err
  }
  throw new Error('expected a throw')
}

const part = (head: string, body: Uint8Array | string): ReadPart => ({ head, body: bytesOf(body) })
const disposition = (name: string) => `Content-Disposition: form-data; name="${name}"`

describe.each([
  ['written whole', undefined],
  ['written one byte per write', 1],
])('MultipartParser, %s', (_, step) => {
  it('reads one field, its delimiter at offset 0', () => {
    const read = parse(encode([field('a', 'value')], 'boundary'), step)

    expect(read.parts).toEqual([part(disposition('a'), 'value')])
    expect(read.ended).toBe(true)
  })

  it('reads two parts in order', () => {
    const read = parse(encode([field('a', '1'), field('b', '2')], 'boundary'), step)

    expect(read.parts).toEqual([part(disposition('a'), '1'), part(disposition('b'), '2')])
  })

  it('reads a file holding CR, LF and dashes as data', () => {
    const bytes = new Uint8Array([0x00, 0x0d, 0x0a, 0x2d, 0x2d, 0xff])
    const read = parse(encode([{ headers: [disposition('f')], body: bytes }], 'boundary'), step)

    expect(read.parts).toEqual([part(disposition('f'), bytes)])
  })

  it('reads an empty part body', () => {
    expect(parse(encode([field('a', '')], 'boundary'), step).parts).toEqual([part(disposition('a'), '')])
  })

  // RFC 2046 §5.1.1: `body-part := MIME-part-headers [CRLF *OCTET]`, so the delimiter may follow the headers at once.
  it('reads a part with no body section, its delimiter right after the empty line, as an empty body', () => {
    const body = `--boundary\r\n${disposition('a')}\r\n\r\n--boundary\r\n${disposition('b')}\r\n\r\n2\r\n--boundary--\r\n`
    const read = parse(body, step)

    expect(read.parts).toEqual([part(disposition('a'), ''), part(disposition('b'), '2')])
    expect(read.ended).toBe(true)
  })

  it('reads a body that starts with part of a delimiter as data, the empty line not part of it', () => {
    const body = `--boundary\r\n${disposition('a')}\r\n\r\n--boundX\r\n--boundary--\r\n`

    expect(parse(body, step).parts).toEqual([part(disposition('a'), '--boundX')])
  })

  it('reads a part with no header line as an empty head', () => {
    expect(parse(encode([{ headers: [], body: 'x' }], 'boundary'), step).parts).toEqual([part('', 'x')])
  })

  it('keeps a bare CR or LF in a head as part of it: only CRLF CRLF ends the head', () => {
    const head = 'X-A: 1\r\rX-B: 2\n\nX-C: 3\r\n\n'

    expect(parse(encode([{ headers: [head], body: 'x' }], 'boundary'), step).parts).toEqual([part(head, 'x')])
  })

  it('drops a preamble before the first delimiter, one holding part of a delimiter included', () => {
    const read = parse(encode([field('a', '1')], 'boundary', { preamble: 'ignore me\r\n--boundar' }), step)

    expect(read.parts).toEqual([part(disposition('a'), '1')])
  })

  it('ignores an epilogue after the closing delimiter, even one that looks like another part', () => {
    const epilogue = `--boundary\r\n${disposition('b')}\r\n\r\n2\r\n--boundary--\r\n`
    const read = parse(encode([field('a', '1')], 'boundary', { epilogue }), step)

    expect(read.parts).toEqual([part(disposition('a'), '1')])
    expect(read.ended).toBe(true)
  })

  it('accepts padding after a delimiter and after the closing delimiter', () => {
    const body = `--boundary \t\r\n${disposition('a')}\r\n\r\n1\r\n--boundary\t \r\n${disposition('b')}\r\n\r\n2\r\n--boundary-- \t\r\n`

    expect(parse(body, step).parts).toEqual([part(disposition('a'), '1'), part(disposition('b'), '2')])
  })

  it('keeps the CRLF a body ends in', () => {
    expect(parse(encode([field('a', 'a\r\n')], 'boundary'), step).parts).toEqual([part(disposition('a'), 'a\r\n')])
  })

  it.each([
    ['the boundary in the middle of a line', 'x--boundary y'],
    ['a delimiter cut short', 'a\r\n--boundX'],
    ['a delimiter after a bare LF', 'a\n--boundary'],
    ['a CR before the CRLF of a delimiter', 'a\r'],
  ])('reads %s as data', (_, value) => {
    expect(parse(encode([field('a', value)], 'boundary'), step).parts).toEqual([part(disposition('a'), value)])
  })

  it('reads zero parts from a lone closing delimiter', () => {
    const read = parse('--boundary--\r\n', step)

    expect(read.parts).toEqual([])
    expect(read.ended).toBe(true)
  })

  it('takes a head of exactly 16 KiB and refuses one byte more', () => {
    const exact = 'X'.repeat(16 * KiB)

    expect(parse(encode([{ headers: [exact], body: 'v' }], 'boundary'), step).parts).toEqual([part(exact, 'v')])

    const err = failure(encode([{ headers: [`${exact}Y`], body: 'v' }], 'boundary'), step)
    expect(err).toBeInstanceOf(ErrMultipartLimit)
    expect((err as ErrMultipartLimit).limit).toBe('partHeaders')
    expect((err as ErrMultipartLimit).message).toBe('The headers of a part in the multipart body are larger than 16kb')
  })

  it.each([
    [
      'a body with no closing delimiter',
      `--boundary\r\n${disposition('a')}\r\n\r\nx`,
      'it ends before its closing boundary',
    ],
    ['a delimiter followed by other text', '--boundaryX\r\n', 'a boundary line carries more than the boundary'],
    ['padding followed by a dash', '--boundary -\r\n', 'a boundary line carries more than the boundary'],
    ['a CR not followed by LF', '--boundary\rX', 'a boundary line carries more than the boundary'],
    ['nothing but a preamble', 'just a preamble\r\n', 'it ends before its closing boundary'],
  ])('refuses %s', (_, body, reason) => {
    const err = failure(body, step)

    expect(err).toBeInstanceOf(ErrMultipartMalformed)
    expect((err as Error).message).toBe(`Cannot read the multipart body: ${reason}`)
  })

  // RFC 2046 §5.1.1: `close-delimiter transport-padding [CRLF epilogue]`.
  it.each([
    ['the end of input', ''],
    ['padding, then the end of input', ' \t'],
    ['CRLF', '\r\n'],
    ['padding, CRLF and an epilogue', ' \r\nepilogue text'],
  ])('accepts a closing delimiter followed by %s', (_, rest) => {
    const read = parse(`--boundary\r\n${disposition('a')}\r\n\r\n1\r\n--boundary--${rest}`, step)

    expect(read.parts).toEqual([part(disposition('a'), '1')])
    expect(read.ended).toBe(true)
  })

  it.each([
    ['text', 'x', 'a boundary line carries more than the boundary'],
    ['padding, then text', ' x', 'a boundary line carries more than the boundary'],
    ['a bare LF', '\n', 'a boundary line carries more than the boundary'],
    ['a CR followed by text', '\rx', 'a boundary line carries more than the boundary'],
    ['a CR at the end of input', '\r', 'it ends inside its closing boundary line'],
  ])('refuses a closing delimiter followed by %s on its line', (_, rest, reason) => {
    const recording = recorder()
    const err = failure(`--boundary\r\n${disposition('a')}\r\n\r\n1\r\n--boundary--${rest}`, step, recording)

    expect(err).toBeInstanceOf(ErrMultipartMalformed)
    expect((err as Error).message).toBe(`Cannot read the multipart body: ${reason}`)
    expect(recording.recorded.ended).toBe(false)
  })
})

describe('MultipartParser', () => {
  afterEach(() => {
    vi.unstubAllGlobals()
  })

  // The parser names `Buffer` by its import from `node:buffer`, never the global some runtimes do not define.
  it('finds a delimiter split at any byte with no global Buffer', () => {
    vi.stubGlobal('Buffer', undefined)
    const file = new Uint8Array(256).map((_, i) => i)
    const bytes = encode([field('a', 'value'), { headers: [disposition('f')], body: file }], 'boundary')

    for (let cut = 1; cut < bytes.byteLength; cut++) {
      const { sink, recorded } = recorder()
      const parser = new MultipartParser('boundary', sink)
      parser.write(bytes.subarray(0, cut))
      parser.write(bytes.subarray(cut))
      parser.end()

      expect(recorded.parts).toEqual([part(disposition('a'), 'value'), part(disposition('f'), file)])
      expect(recorded.ended).toBe(true)
    }
  })

  // A part ends only once the line after its delimiter is known good: a consumer never sees a part end the body refuses.
  it('ends no part on a delimiter whose line is malformed', () => {
    const { sink, recorded } = recorder()
    const parser = new MultipartParser('boundary', sink)

    expect(() => parser.write(ENCODER.encode(`--boundary\r\n${disposition('a')}\r\n\r\nvalue\r\n--boundaryX`))).toThrow(
      ErrMultipartMalformed,
    )
    expect(recorded.parts).toEqual([])
  })

  it('ends the last part only once its closing line is read', () => {
    const { sink, recorded } = recorder()
    const parser = new MultipartParser('boundary', sink)

    parser.write(ENCODER.encode(`--boundary\r\n${disposition('a')}\r\n\r\nvalue\r\n--boundary--`))
    expect(recorded.parts).toEqual([])

    parser.write(ENCODER.encode('\r\n'))
    expect(recorded.parts).toEqual([part(disposition('a'), 'value')])
    expect(recorded.ended).toBe(true)
  })

  it('ends the last part when the input ends after its closing delimiter', () => {
    const { sink, recorded } = recorder()
    const parser = new MultipartParser('boundary', sink)

    parser.write(ENCODER.encode(`--boundary\r\n${disposition('a')}\r\n\r\nvalue\r\n--boundary--`))
    parser.end()

    expect(recorded.parts).toEqual([part(disposition('a'), 'value')])
    expect(recorded.ended).toBe(true)
  })

  /** `body` written in two, cut at every byte position: what the sink was handed each time. */
  function parseCut(body: Uint8Array | string): Recorded[] {
    const bytes = bytesOf(body)
    return Array.from({ length: bytes.byteLength - 1 }, (_, i) => {
      const { sink, recorded } = recorder()
      const parser = new MultipartParser('boundary', sink)
      parser.write(bytes.subarray(0, i + 1))
      parser.write(bytes.subarray(i + 1))
      parser.end()
      return recorded
    })
  }

  // The head of a part written whole is read in place, one split is gathered: both hand over the same block.
  it.each([
    ['several lines', ['Content-Disposition: form-data; name="a"', 'Content-Type: text/plain']],
    ['a lone CR before the empty line', ['X-A: 1\r']],
    ['a head that is a lone CR', ['\r']],
    ['a lone LF starting it', ['\nX-A: 1']],
    ['a lone LF after its CRLF', ['X-A: 1\r\n\nX-B: 2']],
  ])('reads the head the same whole and cut at every byte: %s', (_, headers) => {
    const body = encode([{ headers, body: 'v' }], 'boundary')
    const expected = [part(headers.join('\r\n'), 'v')]

    expect(parse(body, undefined).parts).toEqual(expected)
    for (const read of parseCut(body)) {
      expect(read.parts).toEqual(expected)
      expect(read.ended).toBe(true)
    }
  })

  it('reads a text body of lines that start like the delimiter but are not it, whole and cut at every byte', () => {
    const text = 'line\r\n--x\r\n-- \r\n--boundar\r\n--boundar y\r\n--\r\n-\r\n--boundarX'
    const body = encode([{ headers: [disposition('f')], body: text }], 'boundary')
    const expected = [part(disposition('f'), text)]

    expect(parse(body, undefined).parts).toEqual(expected)
    for (const read of parseCut(body)) {
      expect(read.parts).toEqual(expected)
    }
  })

  it('hands a body of 100 lines written at once to the sink in one call', () => {
    const lines = Array.from({ length: 100 }, (_, i) => `line ${i}\r\n`).join('')
    const read = parse(encode([field('a', lines)], 'boundary'), undefined)

    expect(read.parts).toEqual([part(disposition('a'), lines)])
    expect(read.dataCalls).toBe(1)
  })
})
