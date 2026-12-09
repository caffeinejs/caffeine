import { $t } from '@caffeinejs/application/schema'
import { KiB } from '@caffeinejs/std/bytes'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'

import { createWebApplication } from '../../application.js'
import { adapter } from '../../platform/adapter.testkit.js'
import { Router } from '../routing/programmatic/programmatic.js'
import { multipart, multipartBody } from './multipart.js'
import { encode, field, file, type RawPart } from './multipart.testkit.js'

/**
 * What the multipart RFCs (RFC 7578, RFC 2046, RFC 8187) and the HTTP semantics RFC ask of a server that reads
 * `multipart/form-data` bodies, one `describe` per section, each `it` naming the requirement it checks. The last two
 * sections are where the server is stricter than the RFCs, and where it reads names as browsers write them.
 */

const B = 'rfc-boundary'
const TYPE = `multipart/form-data; boundary=${B}`
const ENCODER = new TextEncoder()

/** The entries of `form` as plain data: a field its value, a file its name, type and bytes. */
async function entries(form: FormData): Promise<unknown[]> {
  const out: unknown[] = []
  for (const [name, value] of form.entries() as Iterable<[string, string | File]>) {
    out.push(
      value instanceof File
        ? [name, { filename: value.name, type: value.type, bytes: [...new Uint8Array(await value.arrayBuffer())] }]
        : [name, value],
    )
  }
  return out
}

const strict = new Router('/strict').use(multipart(m => m.maxFieldSize(16)))
strict.post('/').handler(async ctx => entries(await multipartBody(ctx).formData()))

const app = createWebApplication({ adapter: adapter() })
  .use(multipart())
  .mount(
    new Router('/form').post('/').handler(async ctx => entries(await multipartBody(ctx).formData())),
    new Router('/parts').post('/').handler(async ctx => {
      const out: unknown[] = []
      for await (const part of multipartBody(ctx).parts()) {
        out.push(
          part.kind === 'field'
            ? { kind: part.kind, name: part.name, type: part.type, value: part.value }
            : { kind: part.kind, name: part.name, type: part.type, filename: part.filename },
        )
        if (part.kind === 'file') {
          await part.stream.cancel()
        }
      }
      return out
    }),
    new Router('/small')
      .post('/')
      .bodyLimit(1 * KiB)
      .handler(async ctx => entries(await multipartBody(ctx).formData())),
    new Router('/parsed')
      .post('/')
      .schema({ body: $t.Object({ a: $t.String() }) })
      .handler(ctx => ctx.req.body()),
    strict,
  )

beforeAll(() => app.bootstrap())
afterAll(() => app.close())

function post(path: string, body: Uint8Array | string, type: string = TYPE): Promise<Response> {
  return app.request(path, {
    method: 'POST',
    headers: { 'content-type': type },
    body: typeof body === 'string' ? ENCODER.encode(body) : body,
  })
}

/** What `/form` read of `parts`. */
async function read(parts: readonly RawPart[], boundary = B, type = TYPE): Promise<unknown> {
  const res = await post('/form', encode(parts, boundary), type)
  expect(res.status).toBe(200)
  return res.json()
}

async function status(path: string, body: Uint8Array | string, type?: string): Promise<number> {
  return (await post(path, body, type)).status
}

const cd = (params: string) => `Content-Disposition: form-data; ${params}`
const raw = (headers: string[], body: string): RawPart => ({ headers, body })

describe('RFC 7578 §4.1 the boundary parameter', () => {
  it('reads the body with the boundary its Content-Type names', async () => {
    expect(await read([field('a', '--other\r\n--rfc-boundar')])).toEqual([['a', '--other\r\n--rfc-boundar']])
  })

  it('refuses a Content-Type that names no boundary with a 400', async () => {
    expect(await status('/form', encode([field('a', '1')], B), 'multipart/form-data')).toBe(400)
  })

  it('reads a quoted boundary', async () => {
    expect(await read([field('a', '1')], 'a b c', 'multipart/form-data; boundary="a b c"')).toEqual([['a', '1']])
  })
})

describe('RFC 7578 §4.2 Content-Disposition', () => {
  it('refuses a part without one with a 400', async () => {
    expect(await status('/form', encode([raw(['Content-Type: text/plain'], 'v')], B))).toBe(400)
  })

  it('refuses a disposition other than form-data with a 400', async () => {
    expect(await status('/form', encode([raw(['Content-Disposition: attachment; name="a"'], 'v')], B))).toBe(400)
  })

  it('refuses a part without a name with a 400', async () => {
    expect(await status('/form', encode([raw([cd('filename="a.txt"')], 'v')], B))).toBe(400)
  })

  it('reads a part with a filename as a file and one without as a field', async () => {
    expect(await read([field('a', '1'), file('f', 'f.txt', 'x', 'application/octet-stream')])).toEqual([
      ['a', '1'],
      ['f', { filename: 'f.txt', type: 'application/octet-stream', bytes: [0x78] }],
    ])
  })

  it('keeps one file name of a filename, its path dropped', async () => {
    expect(await read([file('f', 'C:\\Users\\me\\a.txt', 'x', 'application/octet-stream')])).toEqual([
      ['f', { filename: 'a.txt', type: 'application/octet-stream', bytes: [0x78] }],
    ])
  })
})

describe('RFC 7578 §4.3 several files for one field', () => {
  it('delivers both parts of one name, in order', async () => {
    expect(
      await read([
        file('docs', '1.txt', 'a', 'application/octet-stream'),
        file('docs', '2.txt', 'b', 'application/octet-stream'),
      ]),
    ).toEqual([
      ['docs', { filename: '1.txt', type: 'application/octet-stream', bytes: [0x61] }],
      ['docs', { filename: '2.txt', type: 'application/octet-stream', bytes: [0x62] }],
    ])
  })
})

describe('RFC 7578 §4.4 Content-Type of a part', () => {
  it('is text/plain when a part declares none, and is kept when it declares one', async () => {
    const res = await post(
      '/parts',
      encode([field('a', '1'), raw([cd('name="b"'), 'Content-Type: text/markdown'], '#')], B),
    )

    expect(await res.json()).toEqual([
      { kind: 'field', name: 'a', type: 'text/plain', value: '1' },
      { kind: 'field', name: 'b', type: 'text/markdown', value: '#' },
    ])
  })
})

// Fetch overrides RFC 7578 §4.5 and §4.6: a text entry is UTF-8, as `Request.formData()` reads it.
describe('Fetch: a text entry decodes as UTF-8, whatever its charset or _charset_', () => {
  it('decodes a field as UTF-8 even when its part names another charset', async () => {
    const part = { headers: [cd('name="a"'), 'Content-Type: text/plain; charset=iso-8859-1'], body: 'é' }

    expect(await read([part])).toEqual([['a', 'é']])
  })

  it('reads _charset_ as an ordinary field, the fields after it still UTF-8', async () => {
    expect(await read([field('_charset_', 'iso-8859-1'), field('b', 'é')])).toEqual([
      ['_charset_', 'iso-8859-1'],
      ['b', 'é'],
    ])
  })
})

describe('RFC 7578 §4.7 Content-Transfer-Encoding', () => {
  it('ignores the header: every octet value from 0 to 255 arrives as sent', async () => {
    const bytes = Uint8Array.from({ length: 256 }, (_, i) => i)
    const part = {
      headers: [
        cd('name="f"; filename="all.bin"'),
        'Content-Type: application/octet-stream',
        'Content-Transfer-Encoding: base64',
      ],
      body: bytes,
    }

    expect(await read([part])).toEqual([
      ['f', { filename: 'all.bin', type: 'application/octet-stream', bytes: [...bytes] }],
    ])
  })
})

describe('RFC 7578 §4.8 other header fields', () => {
  it('ignores them', async () => {
    expect(await read([raw(['X-Trace: 1', cd('name="a"'), 'Content-Language: en'], '1')])).toEqual([['a', '1']])
  })
})

describe('RFC 7578 §5.1 non-ASCII names', () => {
  it('reads a UTF-8 name and filename', async () => {
    expect(await read([file('pièce', 'résumé.txt', 'x', 'application/octet-stream')])).toEqual([
      ['pièce', { filename: 'résumé.txt', type: 'application/octet-stream', bytes: [0x78] }],
    ])
  })
})

describe('RFC 7578 §5.2 the order of parts', () => {
  it('delivers the parts as sent', async () => {
    expect(await read([field('z', '1'), field('a', '2'), field('m', '3')])).toEqual([
      ['z', '1'],
      ['a', '2'],
      ['m', '3'],
    ])
  })
})

describe('RFC 8187 §3.2 filename*', () => {
  const ext = (params: string) => ({
    headers: [cd(`name="f"; ${params}`), 'Content-Type: application/octet-stream'],
    body: 'x',
  })
  const named = (filename: string) => [['f', { filename, type: 'application/octet-stream', bytes: [0x78] }]]

  it('names the file from a UTF-8 extended value, over filename', async () => {
    expect(await read([ext(`filename="fallback.txt"; filename*=UTF-8''%E2%82%AC%20rates.txt`)])).toEqual(
      named('€ rates.txt'),
    )
  })

  it('leaves filename for another charset, or bytes that are not UTF-8', async () => {
    expect(await read([ext(`filename="x.txt"; filename*=iso-8859-1''%E9.txt`)])).toEqual(named('x.txt'))
    expect(await read([ext(`filename="x.txt"; filename*=UTF-8''%C3`)])).toEqual(named('x.txt'))
  })
})

describe('RFC 2046 §5.1.1 the boundary', () => {
  const boundaryType = (b: string) => `multipart/form-data; boundary="${b}"`

  it.each([
    ['1 character', 'b'],
    ['70 characters', 'b'.repeat(70)],
    ..."'()+_,-./:=?".split('').map(char => [`the bchars punctuation "${char}"`, `a${char}b`]),
    ['a space inside', 'a b'],
  ])('takes a boundary of %s', async (_, boundary) => {
    expect(await read([field('a', '1')], boundary, boundaryType(boundary))).toEqual([['a', '1']])
  })

  it.each([
    ['0 characters', ''],
    ['71 characters', 'b'.repeat(71)],
    ['a trailing space', 'ab '],
    ['a character outside bchars', 'a<b'],
  ])('refuses a boundary of %s with a 400', async (_, boundary) => {
    expect(await status('/form', encode([field('a', '1')], 'x'), boundaryType(boundary))).toBe(400)
  })
})

describe('RFC 2046 §5.1.1 delimiters', () => {
  it('does not count the CRLF before a delimiter as part of the body', async () => {
    expect(await read([field('a', 'value')])).toEqual([['a', 'value']])
  })

  it('reads a part whose delimiter follows its headers at once as an empty value', async () => {
    const body = `--${B}\r\n${cd('name="a"')}\r\n\r\n--${B}\r\n${cd('name="b"')}\r\n\r\n2\r\n--${B}--\r\n`

    expect(await (await post('/form', body)).json()).toEqual([
      ['a', ''],
      ['b', '2'],
    ])
  })

  it('keeps the CRLF a body ends in', async () => {
    expect(await read([field('a', 'line\r\n')])).toEqual([['a', 'line\r\n']])
  })

  it('reads a delimiter only at the start of a line', async () => {
    expect(await read([field('a', `x--${B} y`)])).toEqual([['a', `x--${B} y`]])
  })

  it('accepts padding after a delimiter', async () => {
    const body = `--${B} \t\r\n${cd('name="a"')}\r\n\r\n1\r\n--${B}-- \r\n`

    expect(await (await post('/form', body)).json()).toEqual([['a', '1']])
  })

  it('ignores the preamble and the epilogue', async () => {
    const body = encode([field('a', '1')], B, { preamble: 'This is a preamble.', epilogue: 'This is an epilogue.' })

    expect(await (await post('/form', body)).json()).toEqual([['a', '1']])
  })

  it('refuses a body with no closing delimiter with a 400', async () => {
    expect(await status('/form', `--${B}\r\n${cd('name="a"')}\r\n\r\n1\r\n--${B}\r\n`)).toBe(400)
  })

  it('refuses a line that starts with the delimiter and carries more with a 400', async () => {
    expect(await status('/form', `--${B}x\r\n${cd('name="a"')}\r\n\r\n1\r\n--${B}--\r\n`)).toBe(400)
  })

  // `close-delimiter transport-padding [CRLF epilogue]`: nothing but padding shares the closing delimiter's line.
  it('refuses text after the closing delimiter on its line with a 400', async () => {
    const res = await post('/form', `--${B}\r\n${cd('name="a"')}\r\n\r\n1\r\n--${B}--junk\r\n`)

    expect(res.status).toBe(400)
    expect(((await res.json()) as { code: string }).code).toBe('ERR_MULTIPART_MALFORMED')
  })

  it('accepts padding and an epilogue after the closing delimiter, or the end of the body right after it', async () => {
    const padded = `--${B}\r\n${cd('name="a"')}\r\n\r\n1\r\n--${B}-- \t\r\nAn epilogue.\r\n--${B}--x`
    const bare = `--${B}\r\n${cd('name="a"')}\r\n\r\n1\r\n--${B}--`

    expect(await (await post('/form', padded)).json()).toEqual([['a', '1']])
    expect(await (await post('/form', bare)).json()).toEqual([['a', '1']])
  })
})

describe('RFC 2046 §5.1 part headers', () => {
  it('matches header names in any case', async () => {
    expect(await read([raw(['content-DISPOSITION: form-data; name="a"'], '1')])).toEqual([['a', '1']])
  })

  it('refuses a part with no header, which has no Content-Disposition, with a 400', async () => {
    expect(await status('/form', encode([raw([], '1')], B))).toBe(400)
  })
})

describe('RFC 9110 §8.3 the media type', () => {
  it('matches the media type and the boundary parameter in any case', async () => {
    expect(await read([field('a', '1')], B, `Multipart/Form-Data; BOUNDARY=${B}`)).toEqual([['a', '1']])
  })
})

describe('RFC 9110 §15.5.1, §15.5.14, §15.5.16 the answers', () => {
  it('§15.5.1: answers a malformed body with a 400', async () => {
    expect(await status('/form', `--${B}\r\nnot a header\r\n\r\n1\r\n--${B}--\r\n`)).toBe(400)
  })

  it('§15.5.14: answers a body over the limit, and a part over its limit, with a 413', async () => {
    expect(await status('/small', encode([field('a', 'x'.repeat(2 * KiB))], B))).toBe(413)
    expect(await status('/strict', encode([field('a', 'x'.repeat(17))], B))).toBe(413)
  })

  it('§15.5.16: answers a multipart body on a route that reads none with a 415', async () => {
    expect(await status('/parsed', encode([field('a', '1')], B))).toBe(415)
  })
})

describe('Stricter than the RFCs ask', () => {
  it('refuses a folded part header with a 400, a decision of this server', async () => {
    expect(await status('/form', encode([raw(['Content-Disposition: form-data;', ' name="a"'], '1')], B))).toBe(400)
  })

  it('does not end a line at a bare LF, a decision of this server', async () => {
    expect(await status('/form', `--${B}\r\n${cd('name="a"')}\nX-A: 1\r\n\r\n1\r\n--${B}--\r\n`)).toBe(400)
  })

  it('refuses a repeated Content-Disposition with a 400, a decision of this server', async () => {
    expect(await status('/form', encode([raw([cd('name="a"'), cd('name="b"')], '1')], B))).toBe(400)
  })

  it('refuses \\" in a quoted name with a 400, a decision of this server', async () => {
    expect(await status('/form', encode([raw([cd('name="a\\"b"')], '1')], B))).toBe(400)
  })
})

describe('Interoperability with browsers (WHATWG)', () => {
  it('decodes %22, %0D and %0A in a name', async () => {
    expect(await read([raw([cd('name="a%22b%0D%0Ac"')], '1')])).toEqual([['a"b\r\nc', '1']])
  })

  it('keeps a backslash in a name', async () => {
    expect(await read([raw([cd('name="a\\b"')], '1')])).toEqual([['a\\b', '1']])
  })

  it('reads an empty form as no parts', async () => {
    expect(await (await post('/form', `--${B}--`)).json()).toEqual([])
  })

  it('reads an empty file input as a file named "" of no bytes', async () => {
    expect(await read([file('doc', '', '')])).toEqual([
      ['doc', { filename: '', type: 'application/octet-stream', bytes: [] }],
    ])
  })

  it("reads back equal a body the runtime's own FormData wrote", async () => {
    const bytes = Uint8Array.from({ length: 256 }, (_, i) => i)
    const form = new FormData()
    form.append('title', 'café "quoted"')
    form.append('doc', new File([bytes], 'résumé.pdf', { type: 'application/pdf' }))

    const res = await app.request(new Request('http://localhost/form', { method: 'POST', body: form }))

    expect(res.status).toBe(200)
    expect(await res.json()).toEqual([
      ['title', 'café "quoted"'],
      ['doc', { filename: 'résumé.pdf', type: 'application/pdf', bytes: [...bytes] }],
    ])
  })
})
