import { describe, expect, it } from 'vitest'

import { boundaryOf, parsePartHead } from './_headers.js'
import { ErrMultipartMalformed } from './errors.js'

const ENCODER = new TextEncoder()

/** One part's header block, its lines joined by CRLF. */
function head(...lines: string[]): Uint8Array {
  return ENCODER.encode(lines.join('\r\n'))
}

/** The message of the `ErrMultipartMalformed` that `fn` throws. */
function refusal(fn: () => unknown): string {
  try {
    fn()
  } catch (err) {
    expect(err).toBeInstanceOf(ErrMultipartMalformed)
    expect((err as ErrMultipartMalformed).code).toBe('ERR_MULTIPART_MALFORMED')
    return (err as Error).message
  }
  throw new Error('expected a throw')
}

const reason = (text: string) => `Cannot read the multipart body: ${text}`

describe('boundaryOf', () => {
  it('reads a plain boundary', () => {
    expect(boundaryOf('multipart/form-data; boundary=abc')).toBe('abc')
  })

  it('reads a quoted boundary, its space included', () => {
    expect(boundaryOf('multipart/form-data; boundary="a b"')).toBe('a b')
  })

  it('reads the parameter name in any case', () => {
    expect(boundaryOf('multipart/form-data; Boundary=abc')).toBe('abc')
    expect(boundaryOf('multipart/form-data; BOUNDARY=abc')).toBe('abc')
  })

  it('reads the boundary among other parameters, before and after it', () => {
    expect(boundaryOf('multipart/form-data; charset=utf-8; boundary=abc; x=y')).toBe('abc')
  })

  it('takes a boundary of 70 characters and refuses one of 71', () => {
    expect(boundaryOf(`multipart/form-data; boundary=${'a'.repeat(70)}`)).toBe('a'.repeat(70))
    expect(refusal(() => boundaryOf(`multipart/form-data; boundary=${'a'.repeat(71)}`))).toBe(
      reason('its boundary is not one RFC 2046 allows'),
    )
  })

  it('refuses an empty boundary', () => {
    expect(refusal(() => boundaryOf('multipart/form-data; boundary=""'))).toBe(
      reason('its boundary is not one RFC 2046 allows'),
    )
  })

  it('refuses a boundary that ends in a space', () => {
    expect(refusal(() => boundaryOf('multipart/form-data; boundary="ab "'))).toBe(
      reason('its boundary is not one RFC 2046 allows'),
    )
  })

  it('refuses a character outside bchars', () => {
    expect(refusal(() => boundaryOf('multipart/form-data; boundary="a<b"'))).toBe(
      reason('its boundary is not one RFC 2046 allows'),
    )
  })

  it('refuses a Content-Type that names no boundary', () => {
    expect(refusal(() => boundaryOf('multipart/form-data'))).toBe(reason('its Content-Type names no boundary'))
  })

  it('refuses a repeated boundary', () => {
    expect(refusal(() => boundaryOf('multipart/form-data; boundary=a; boundary=b'))).toBe(
      reason('its Content-Type is malformed'),
    )
  })

  // RFC 9110 §5.6.4: a backslash in a quoted string escapes the character after it.
  it('reads the boundary after a parameter whose quoted value escapes a quote', () => {
    expect(boundaryOf('multipart/form-data; note="say \\"hi\\""; boundary=abc')).toBe('abc')
  })

  it('reads a quoted-pair in a quoted boundary as the character it escapes', () => {
    expect(boundaryOf('multipart/form-data; boundary="a\\bc"')).toBe('abc')
  })

  it('refuses a quoted string whose closing quote is escaped', () => {
    expect(refusal(() => boundaryOf('multipart/form-data; note="a\\"; boundary=abc'))).toBe(
      reason('its Content-Type is malformed'),
    )
  })
})

describe('parsePartHead', () => {
  it('reads a field', () => {
    expect(parsePartHead(head('Content-Disposition: form-data; name="title"'))).toEqual({
      name: 'title',
      filename: undefined,
      type: 'text/plain',
    })
  })

  it('reads a file and its Content-Type as sent', () => {
    expect(
      parsePartHead(
        head('Content-Disposition: form-data; name="doc"; filename="a.csv"', 'Content-Type:  text/csv; charset=UTF-8 '),
      ),
    ).toEqual({ name: 'doc', filename: 'a.csv', type: 'text/csv; charset=UTF-8' })
  })

  it('reads filename="" as a file named ""', () => {
    expect(parsePartHead(head('Content-Disposition: form-data; name="doc"; filename=""')).filename).toBe('')
  })

  it("names the file from filename*=UTF-8'' alone", () => {
    const parsed = parsePartHead(head(`Content-Disposition: form-data; name="doc"; filename*=UTF-8''%E2%82%AC.txt`))

    expect(parsed.filename).toBe('€.txt')
  })

  it('prefers filename* to filename', () => {
    const parsed = parsePartHead(
      head(`Content-Disposition: form-data; name="doc"; filename="x.txt"; filename*=utf-8'en'%E2%82%AC.txt`),
    )

    expect(parsed.filename).toBe('€.txt')
  })

  it('leaves a filename* in another charset unread', () => {
    const disposition = `Content-Disposition: form-data; name="doc"; filename*=iso-8859-1''%E9.txt`

    expect(parsePartHead(head(`${disposition}; filename="x.txt"`)).filename).toBe('x.txt')
    expect(parsePartHead(head(disposition)).filename).toBe('')
  })

  it('leaves a filename* whose bytes are not UTF-8 unread', () => {
    const disposition = `Content-Disposition: form-data; name="doc"; filename*=UTF-8''%FF`

    expect(parsePartHead(head(`${disposition}; filename="x.txt"`)).filename).toBe('x.txt')
    expect(parsePartHead(head(disposition)).filename).toBe('')
  })

  it('does not read name*', () => {
    expect(refusal(() => parsePartHead(head(`Content-Disposition: form-data; name*=UTF-8''a`)))).toBe(
      reason('a part has no name'),
    )
  })

  it('reads header names in any case', () => {
    expect(
      parsePartHead(head('CONTENT-DISPOSITION: form-data; NAME="a"; FileName="b"', 'content-TYPE: image/png')),
    ).toEqual({ name: 'a', filename: 'b', type: 'image/png' })
  })

  it('ignores unknown headers and Content-Transfer-Encoding', () => {
    expect(
      parsePartHead(
        head('X-Trace: 1', 'Content-Disposition: form-data; name="a"', 'Content-Transfer-Encoding: base64', 'X-Other:'),
      ),
    ).toEqual({ name: 'a', filename: undefined, type: 'text/plain' })
  })

  it('reads a UTF-8 name and filename', () => {
    const parsed = parsePartHead(head('Content-Disposition: form-data; name="título"; filename="résumé.pdf"'))

    expect(parsed.name).toBe('título')
    expect(parsed.filename).toBe('résumé.pdf')
  })

  it('decodes %22, %0D and %0A in either case, and leaves every other escape as written', () => {
    expect(parsePartHead(head('Content-Disposition: form-data; name="a%22b%0D%0ac"')).name).toBe('a"b\r\nc')
    expect(parsePartHead(head('Content-Disposition: form-data; name="%41%2"')).name).toBe('%41%2')
    expect(parsePartHead(head('Content-Disposition: form-data; name="f"; filename="q%22.txt"')).filename).toBe('q".txt')
  })

  it('reads a backslash as an ordinary character', () => {
    expect(parsePartHead(head('Content-Disposition: form-data; name="k\\"')).name).toBe('k\\')
  })

  it('keeps one file name of a filename, never a path', () => {
    const filename = (value: string) =>
      parsePartHead(head(`Content-Disposition: form-data; name="f"; filename="${value}"`)).filename

    expect(filename('C:\\dir\\a.txt')).toBe('a.txt')
    expect(filename('../../x')).toBe('x')
    expect(filename('..')).toBe('')
  })

  it('reads __proto__ as a name like any other', () => {
    expect(parsePartHead(head('Content-Disposition: form-data; name="__proto__"')).name).toBe('__proto__')
  })

  it.each([
    ['a line with no colon', ['Content-Disposition form-data; name="a"']],
    ['a line with an empty name', ['Content-Disposition: form-data; name="a"', ': x']],
    ['a name that is not a token', ['Content Disposition: form-data; name="a"']],
    ['a line folded with a space', ['Content-Disposition: form-data;', ' name="a"']],
    ['a line folded with a tab', ['Content-Disposition: form-data;', '\tname="a"']],
    ['a line holding a bare LF', ['Content-Disposition: form-data; name="a"\nX: y']],
  ])('refuses %s as not a header line', (_, lines) => {
    expect(refusal(() => parsePartHead(head(...lines)))).toBe(reason('a part header is not a header line'))
  })

  it.each([
    ['Content-Disposition', ['Content-Disposition: form-data; name="a"', 'content-disposition: form-data; name="b"']],
    ['Content-Type', ['Content-Disposition: form-data; name="a"', 'Content-Type: text/plain', 'Content-Type: a/b']],
  ])('refuses a repeated %s', (_, lines) => {
    expect(refusal(() => parsePartHead(head(...lines)))).toBe(reason('a part repeats a header'))
  })

  it('refuses a part with no Content-Disposition', () => {
    expect(refusal(() => parsePartHead(head()))).toBe(reason('a part has no Content-Disposition'))
    expect(refusal(() => parsePartHead(head('Content-Type: text/plain')))).toBe(
      reason('a part has no Content-Disposition'),
    )
  })

  it('refuses a disposition other than form-data', () => {
    expect(refusal(() => parsePartHead(head('Content-Disposition: attachment; name="a"')))).toBe(
      reason('a part is not form-data'),
    )
  })

  it('refuses a part with no name', () => {
    expect(refusal(() => parsePartHead(head('Content-Disposition: form-data; filename="a.txt"')))).toBe(
      reason('a part has no name'),
    )
  })

  it.each([
    ['text after a closing quote', 'Content-Disposition: form-data; name="a"x'],
    ['a space beside "="', 'Content-Disposition: form-data; name = "a"'],
    ['a space after "="', 'Content-Disposition: form-data; name= "a"'],
    ['a quote escaped with a backslash', 'Content-Disposition: form-data; name="f"; filename="a\\"b.txt"'],
    ['an unterminated quoted string', 'Content-Disposition: form-data; name="a'],
    ['a parameter with no "="', 'Content-Disposition: form-data; name'],
    ['an empty parameter name', 'Content-Disposition: form-data; ="a"'],
    ['a repeated parameter', 'Content-Disposition: form-data; name="a"; NAME="b"'],
  ])('refuses %s in Content-Disposition', (_, line) => {
    expect(refusal(() => parsePartHead(head(line)))).toBe(reason('a part header is malformed'))
  })

  it('refuses a Content-Type whose parameters do not parse', () => {
    expect(
      refusal(() =>
        parsePartHead(head('Content-Disposition: form-data; name="a"', 'Content-Type: text/plain; charset')),
      ),
    ).toBe(reason('a part header is malformed'))
  })

  // A browser sends a File's type as the page wrote it, a quoted-pair included.
  it('accepts a part Content-Type whose quoted parameter escapes a quote, kept as sent', () => {
    const type = parsePartHead(
      head('Content-Disposition: form-data; name="a"', 'Content-Type: text/plain; x="a\\"b"'),
    ).type

    expect(type).toBe('text/plain; x="a\\"b"')
  })

  it('refuses a part Content-Type whose quoted string never closes', () => {
    expect(
      refusal(() =>
        parsePartHead(head('Content-Disposition: form-data; name="a"', 'Content-Type: text/plain; x="a\\"')),
      ),
    ).toBe(reason('a part header is malformed'))
  })

  it('accepts a trailing ";"', () => {
    expect(parsePartHead(head('Content-Disposition: form-data; name="a";')).name).toBe('a')
  })
})
