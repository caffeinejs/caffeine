import { fc, it } from '@fast-check/vitest'
import { describe, expect } from 'vitest'

import { fileName } from '../attachment/file_name.js'
import { parsePartHead } from './_headers.js'
import { ErrMultipartMalformed } from './errors.js'

const ENCODER = new TextEncoder()
const ESCAPES = /%(?:22|0d|0a)/i

const text = fc.string({ unit: 'grapheme' }).map(value => value.toWellFormed())

// A name that holds one of the three escapes a browser writes would read back as the characters they stand for.
function plain(value: string): void {
  fc.pre(!ESCAPES.test(value))
}

/** A name written in a quoted string as a browser writes it (WHATWG). */
function escape(value: string): string {
  return value.replaceAll('"', '%22').replaceAll('\r', '%0D').replaceAll('\n', '%0A')
}

/** `encodeURIComponent` down to RFC 8187 `attr-char`. */
function extended(value: string): string {
  return encodeURIComponent(value).replace(/['()*]/g, char => `%${char.codePointAt(0)!.toString(16).toUpperCase()}`)
}

function head(line: string): Uint8Array {
  return ENCODER.encode(line)
}

describe('parsePartHead (property)', () => {
  it.prop([text])('reads back any name a browser writes', name => {
    plain(name)
    expect(parsePartHead(head(`Content-Disposition: form-data; name="${escape(name)}"`)).name).toBe(name)
  })

  it.prop([text])('reads back any file name a browser writes', filename => {
    plain(filename)
    fc.pre(fileName(filename) === filename)
    const parsed = parsePartHead(head(`Content-Disposition: form-data; name="f"; filename="${escape(filename)}"`))

    expect(parsed.filename).toBe(filename)
  })

  it.prop([text])("reads back any file name written as filename*=UTF-8''", filename => {
    fc.pre(fileName(filename) === filename)
    const parsed = parsePartHead(
      head(`Content-Disposition: form-data; name="f"; filename*=UTF-8''${extended(filename)}`),
    )

    expect(parsed.filename).toBe(filename)
  })

  it.prop([fc.uint8Array({ maxLength: 512 })])('returns or throws ErrMultipartMalformed for any bytes', bytes => {
    try {
      parsePartHead(bytes)
    } catch (err) {
      expect(err).toBeInstanceOf(ErrMultipartMalformed)
    }
  })
})
