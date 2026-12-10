import { Byte } from '@caffeinejs/std/bytes'
import sjson from 'secure-json-parse'
import { describe, expect, it, vi } from 'vitest'

import { ErrHTTPBadRequest, ErrHTTPContentTooLarge, ErrHTTPUnsupportedMediaType } from '../error/http.js'
import { mediaTypeEssence } from '../error/serializer.js'
import {
  declaredOver,
  ErrRequestBodyConsumed,
  ErrRequestBodyDiscarded,
  isBodyLimit,
  limitStream,
  parsedMediaType,
  parseBody,
  readLimited,
  refusableBody,
} from './body.js'

const encode = (text: string) => new TextEncoder().encode(text)

function streamOf(chunks: Uint8Array[], onCancel?: () => void): ReadableStream<Uint8Array> {
  let index = 0
  return new ReadableStream<Uint8Array>({
    pull(controller) {
      if (index < chunks.length) {
        controller.enqueue(chunks[index++])
      } else {
        controller.close()
      }
    },
    cancel() {
      onCancel?.()
    },
  })
}

async function drain(stream: ReadableStream<Uint8Array>): Promise<Uint8Array> {
  return readLimited(stream, Number.MAX_SAFE_INTEGER)
}

describe('parsedMediaType', () => {
  it('takes the essence mediaTypeEssence reads, parameters and case aside', () => {
    expect(parsedMediaType(mediaTypeEssence('Application/JSON; charset=utf-8'))).toBe('application/json')
  })

  it.each(['text/plain', 'application/x-www-form-urlencoded'])('parses %s', type => {
    expect(parsedMediaType(type)).toBe(type)
  })

  it.each(['application/xml', 'nonsense', 'application/jsonp'])('answers 415 for %s', type => {
    let caught: unknown
    try {
      parsedMediaType(type)
    } catch (err) {
      caught = err
    }

    expect(caught).toBeInstanceOf(ErrHTTPUnsupportedMediaType)
    expect((caught as ErrHTTPUnsupportedMediaType).statusCode).toBe(415)
  })
})

describe('parseBody', () => {
  const json = (text: string) => () => parseBody('application/json', encode(text))

  it('parses valid JSON', () => {
    expect(json('{"a":1}')()).toEqual({ a: 1 })
  })

  it('answers 400 for an empty JSON body', () => {
    expect(() => parseBody('application/json', new Uint8Array(0))).toThrow(ErrHTTPBadRequest)
    expect(() => parseBody('application/json', new Uint8Array(0))).toThrow(
      /^The request body is empty, but its Content-Type is application\/json$/,
    )
  })

  it('answers 400 without echoing the invalid body', () => {
    let caught: unknown
    try {
      json('{a')()
    } catch (err) {
      caught = err
    }

    expect(caught).toBeInstanceOf(ErrHTTPBadRequest)
    expect((caught as ErrHTTPBadRequest).statusCode).toBe(400)
    expect((caught as ErrHTTPBadRequest).message).not.toContain('{a')
  })

  it.each([
    ['__proto__', '{"__proto__":{}}'],
    ['an escaped __proto__', '{"\\u005f_proto__":{}}'],
    ['constructor.prototype', '{"constructor":{"prototype":{}}}'],
  ])('answers 400 for a body holding %s', (_name, text) => {
    expect(json(text)).toThrow(ErrHTTPBadRequest)
  })

  it('returns text as a string', () => {
    expect(parseBody('text/plain', encode('hello'))).toBe('hello')
  })

  it('reads a form as a query string, into an object that inherits nothing', () => {
    const result = parseBody('application/x-www-form-urlencoded', encode('a=1&a=2&b&c=x+y'))

    expect(result).toEqual({ a: ['1', '2'], b: '', c: 'x y' })
    expect('toString' in (result as object)).toBe(false)
  })
})

// The secure parser is the oracle: parseBody must refuse what it refuses and return what it returns, so no body can
// reach a handler with a key that poisons a prototype.
describe('parseBody parses JSON as secure-json-parse does', () => {
  // Every character as a \uXXXX escape, in lower- or upper-case hex.
  const escaped = (key: string, upper = false) =>
    key.replaceAll(/./g, char => {
      const hex = char.charCodeAt(0).toString(16).padStart(4, '0')
      return `\\u${upper ? hex.toUpperCase() : hex}`
    })
  const BOM = String.fromCharCode(0xfeff)
  const bytes = (...values: number[]) => new Uint8Array(values)

  type Outcome = { value: unknown } | 'refused'

  function outcomeOf(parse: () => unknown, refusal: new (...args: never[]) => Error): Outcome {
    try {
      return { value: parse() }
    } catch (err) {
      if (err instanceof refusal) {
        return 'refused'
      }
      throw err
    }
  }

  const cases: [verdict: 'accepts' | 'refuses', name: string, body: Uint8Array][] = [
    // A __proto__ key.
    ['refuses', '__proto__', encode('{"__proto__":{}}')],
    ['refuses', '__proto__ holding a primitive', encode('{"__proto__":1}')],
    ['refuses', '__proto__ with space before the colon', encode('{"__proto__" \n:{"x":1}}')],
    ['refuses', '__proto__ nested in an array', encode('{"a":[1,{"__proto__":{"x":1}}]}')],
    ['refuses', '__proto__ nested in objects', encode('{"a":{"b":{"__proto__":null}}}')],
    ['refuses', '__proto__ in a top-level array', encode('[{"__proto__":{}}]')],
    ['refuses', '__proto__ with every character escaped', encode(`{"${escaped('__proto__')}":{}}`)],
    ['refuses', '__proto__ with every character escaped in upper hex', encode(`{"${escaped('__proto__', true)}":{}}`)],
    ['refuses', '__proto__ with its first underscore escaped', encode(`{"${escaped('_')}_proto__":{}}`)],
    ['refuses', '__proto__ with its last underscore escaped', encode(`{"__proto_${escaped('_')}":{}}`)],
    ['refuses', '__proto__ with only its letters escaped', encode(`{"__${escaped('proto')}__":{}}`)],
    ['refuses', '__proto__ with one letter escaped', encode(`{"__pr${escaped('o')}to__":{}}`)],
    // A constructor key holding prototype.
    ['refuses', 'constructor.prototype', encode('{"constructor":{"prototype":{}}}')],
    ['refuses', 'constructor.prototype holding null', encode('{"constructor":{"prototype":null}}')],
    ['refuses', 'constructor.prototype holding a primitive', encode('{"constructor":{"prototype":1}}')],
    ['refuses', 'constructor.prototype nested', encode('{"a":[{"constructor":{"x":1,"prototype":{}}}]}')],
    ['refuses', 'constructor escaped, prototype plain', encode(`{"${escaped('constructor')}":{"prototype":{}}}`)],
    ['refuses', 'constructor plain, prototype escaped', encode(`{"constructor":{"${escaped('prototype')}":{}}}`)],
    [
      'refuses',
      'constructor and prototype escaped in upper hex',
      encode(`{"${escaped('constructor', true)}":{"${escaped('prototype', true)}":{}}}`),
    ],
    ['refuses', 'prototype with one letter escaped', encode(`{"constructor":{"${escaped('p')}rototype":{}}}`)],
    // A constructor key that holds no prototype.
    ['accepts', 'constructor holding a number', encode('{"constructor":1}')],
    ['accepts', 'constructor holding a string', encode('{"constructor":"Pet"}')],
    ['accepts', 'constructor holding null', encode('{"constructor":null}')],
    ['accepts', 'constructor holding an empty object', encode('{"constructor":{}}')],
    ['accepts', 'constructor holding an array', encode('{"constructor":[1,2]}')],
    ['accepts', 'constructor holding other keys', encode('{"constructor":{"name":"Pet","arity":1}}')],
    ['accepts', 'constructor nested', encode('{"a":[{"constructor":{"constructor":{}}}]}')],
    ['accepts', 'constructor escaped, holding other keys', encode(`{"${escaped('constructor')}":{"name":"Pet"}}`)],
    ['accepts', 'prototype outside a constructor', encode('{"prototype":{"a":1}}')],
    // proto in strings, never as a forbidden key.
    ['accepts', 'proto inside a string value', encode('{"a":"prototype of the proto"}')],
    ['accepts', '__proto__ as a string value', encode('{"a":"__proto__"}')],
    ['accepts', '__proto__ followed by a colon inside a value', encode('{"a":"\\"__proto__\\": 1"}')],
    ['accepts', '__proto__ in an array of strings', encode('["__proto__","constructor","prototype"]')],
    ['accepts', 'an escaped __proto__ as a string value', encode(`{"a":"${escaped('__proto__')}"}`)],
    ['accepts', 'a key that contains proto', encode('{"protocol":"https","__proto":1,"proto__":2}')],
    ['accepts', '__Proto__ spelled with an escaped capital', encode(`{"__${escaped('P')}roto__":{}}`)],
    // Plain escapes, which spell no letter.
    ['accepts', 'a newline and a tab escaped', encode(String.raw`{"a":"line\nbreak\ttab"}`)],
    ['accepts', 'an escaped quote and backslash', encode(String.raw`{"a":"say \"hi\" \\ there"}`)],
    ['accepts', 'every short escape', encode(String.raw`{"a":"\" \\ \/ \b \f \n \r \t"}`)],
    ['accepts', 'an escaped backslash before u0070', encode(String.raw`{"\\u0070":"\\u0070"}`)],
    ['accepts', 'a \\u escape of a non-letter', encode(`{"a":"${escaped('é€😀')}"}`)],
    // A byte order mark: the decoder strips the first, the secure parser strips one more.
    ['accepts', 'a leading BOM', encode(`${BOM}{"a":1}`)],
    ['accepts', 'two leading BOMs', encode(`${BOM}${BOM}{"a":1}`)],
    ['refuses', 'three leading BOMs', encode(`${BOM}${BOM}${BOM}{"a":1}`)],
    ['refuses', 'two leading BOMs before __proto__', encode(`${BOM}${BOM}{"__proto__":{}}`)],
    ['refuses', 'a BOM after the value', encode(`{"a":1}${BOM}`)],
    ['accepts', 'a BOM inside a string', encode(`{"a":"${BOM}"}`)],
    // Bytes that are not UTF-8: the decoder replaces them with U+FFFD.
    ['accepts', 'invalid UTF-8 inside a string', bytes(0x7b, 0x22, 0x61, 0x22, 0x3a, 0x22, 0xff, 0xc3, 0x22, 0x7d)],
    ['accepts', 'invalid UTF-8 in a key', bytes(0x7b, 0x22, 0xc0, 0xaf, 0x22, 0x3a, 0x31, 0x7d)],
    ['refuses', 'invalid UTF-8 outside a string', bytes(0x7b, 0xff, 0x7d)],
    ['refuses', 'a lone BOM', bytes(0xef, 0xbb, 0xbf)],
    // Malformed JSON.
    ['refuses', 'an unquoted key', encode('{a:1}')],
    ['refuses', 'a trailing comma', encode('{"a":1,}')],
    ['refuses', 'text after the value', encode('{"a":1}x')],
    ['refuses', 'a cut-off __proto__', encode('{"__proto__":')],
    ['refuses', 'a cut-off string', encode('{"a":"b')],
    ['refuses', 'an upper-case \\U escape', encode(String.raw`{"\U005f_proto__":{}}`)],
    ['refuses', 'a short \\u escape', encode(String.raw`{"a":"\u00"}`)],
    ['refuses', 'an unknown escape', encode(String.raw`{"a":"\x41"}`)],
    ['refuses', 'single quotes', encode("{'a':1}")],
    ['refuses', 'a leading zero', encode('01')],
    ['refuses', 'NaN', encode('NaN')],
    // Top-level primitives and the empty body.
    ['accepts', 'a number', encode('42')],
    ['accepts', 'a string', encode('"proto"')],
    ['accepts', 'true', encode('true')],
    ['accepts', 'null', encode('null')],
    ['accepts', 'an escaped string', encode(`"${escaped('p')}"`)],
    ['accepts', 'an empty array', encode(' [] ')],
    ['refuses', 'an empty body', new Uint8Array(0)],
    ['refuses', 'a body of whitespace', encode(' \n\t ')],
  ]

  it.each(cases)('%s %s', (verdict, _name, body) => {
    const expected = outcomeOf(
      () =>
        sjson.parse(new TextDecoder().decode(body), undefined, { protoAction: 'error', constructorAction: 'error' }),
      SyntaxError,
    )

    // Not toStrictEqual: it compares each object's own `constructor` key as if it were its class.
    expect(outcomeOf(() => parseBody('application/json', body), ErrHTTPBadRequest)).toEqual(expected)
    expect(expected === 'refused' ? 'refuses' : 'accepts').toBe(verdict)
  })
})

describe('readLimited', () => {
  it('reads a stream of exactly the limit', async () => {
    expect(await readLimited(streamOf([encode('abc'), encode('de')]), 5 * Byte)).toEqual(encode('abcde'))
  })

  it('rejects with 413 one byte over the limit and cancels the source', async () => {
    let cancelled = false
    const source = streamOf([encode('abc'), encode('def')], () => {
      cancelled = true
    })

    const rejection = await readLimited(source, 5 * Byte).then(
      () => undefined,
      (err: unknown) => err,
    )

    expect(rejection).toBeInstanceOf(ErrHTTPContentTooLarge)
    expect((rejection as ErrHTTPContentTooLarge).statusCode).toBe(413)
    expect(cancelled).toBe(true)
  })

  // A branch of a tee settles its cancel only once the other branch is cancelled too.
  it('rejects with 413 past the limit without waiting for the source to settle its cancel', async () => {
    const source = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(encode('abcdef'))
      },
      cancel: () => new Promise<void>(() => undefined),
    })

    await expect(readLimited(source, 5 * Byte)).rejects.toBeInstanceOf(ErrHTTPContentTooLarge)
  })

  // The client left while its body was still coming: the read lets the body go rather than wait on it.
  it('rejects with 400, and cancels and lets go of the source with the reason, once the signal aborts', async () => {
    let reason: unknown
    let pulled!: () => void
    const reading = new Promise<void>(resolve => (pulled = resolve))
    const source = new ReadableStream<Uint8Array>(
      {
        pull: () => pulled(),
        cancel: cause => {
          reason = cause
        },
      },
      { highWaterMark: 0 },
    )
    const client = new AbortController()
    const gone = new Error('client left')

    const read = readLimited(source, 5 * Byte, client.signal)
    await reading
    client.abort(gone)

    await expect(read).rejects.toMatchObject({ statusCode: 400 })
    expect(reason).toBe(gone)
    expect(source.locked).toBe(false)
  })

  // The client left before the engine asked for its body: nothing of it is read.
  it('rejects with 400, reading nothing, and lets go of the source when the signal has already aborted', async () => {
    let reason: unknown
    let pulled = false
    const source = new ReadableStream<Uint8Array>(
      {
        pull: () => {
          pulled = true
        },
        cancel: cause => {
          reason = cause
        },
      },
      { highWaterMark: 0 },
    )
    const gone = new Error('client left')

    await expect(readLimited(source, 5 * Byte, AbortSignal.abort(gone))).rejects.toMatchObject({ statusCode: 400 })
    expect(pulled).toBe(false)
    expect(reason).toBe(gone)
    expect(source.locked).toBe(false)
  })

  it('reads null as empty', async () => {
    expect(await readLimited(null, 5 * Byte)).toEqual(new Uint8Array(0))
  })

  // The client left part-way: its request, not the server, is at fault.
  it('rejects with 400 when the stream fails part-way', async () => {
    let sent = false
    const source = new ReadableStream<Uint8Array>({
      pull(controller) {
        if (sent) {
          controller.error(new TypeError('terminated'))
        } else {
          sent = true
          controller.enqueue(encode('ab'))
        }
      },
    })

    await expect(readLimited(source, 10 * Byte)).rejects.toMatchObject({ statusCode: 400 })
  })

  it('reads a multi-byte character split across chunks back whole', async () => {
    const bytes = await readLimited(streamOf([new Uint8Array([0xc3]), new Uint8Array([0xa9])]), 10 * Byte)

    expect(new TextDecoder().decode(bytes)).toBe('é')
  })
})

describe('limitStream', () => {
  it('fails with 413 once more than the limit has passed', async () => {
    const rejection = await drain(limitStream(streamOf([encode('abcdef'), encode('ghijk')]), 10 * Byte)).then(
      () => undefined,
      (err: unknown) => err,
    )

    expect(rejection).toBeInstanceOf(ErrHTTPContentTooLarge)
    expect((rejection as ErrHTTPContentTooLarge).statusCode).toBe(413)
  })

  it('reads a stream of exactly the limit whole', async () => {
    expect(await drain(limitStream(streamOf([encode('abcdef'), encode('ghij')]), 10 * Byte))).toEqual(
      encode('abcdefghij'),
    )
  })

  it('reads null as empty', async () => {
    expect(await drain(limitStream(null, 10 * Byte))).toEqual(new Uint8Array(0))
  })
})

describe('refusableBody', () => {
  /** A source the test drives: what it was cancelled with, and the controller that feeds or fails it. */
  function source(): {
    stream: ReadableStream<Uint8Array>
    controller: () => ReadableStreamDefaultController<Uint8Array>
    cancelled: ReturnType<typeof vi.fn>
  } {
    let held: ReadableStreamDefaultController<Uint8Array>
    const cancelled = vi.fn()
    const stream = new ReadableStream<Uint8Array>({ start: controller => void (held = controller), cancel: cancelled })
    return { stream, controller: () => held, cancelled }
  }

  const rejection = (read: Promise<unknown>) =>
    read.then(
      () => undefined,
      (err: unknown) => err,
    )

  it("calls refuse, then cancels the source with the reader's reason, when its reader cancels", async () => {
    const src = source()
    const refuse = vi.fn()
    const reason = new Error('reader left')
    let refusedAtCancel: number | undefined
    src.cancelled.mockImplementation(() => void (refusedAtCancel = refuse.mock.calls.length))

    await refusableBody(src.stream, 'POST /b', () => false, refuse)
      .getReader()
      .cancel(reason)

    expect(refuse).toHaveBeenCalledTimes(1)
    expect(refusedAtCancel).toBe(1)
    expect(src.cancelled).toHaveBeenCalledTimes(1)
    expect(src.cancelled.mock.calls[0][0]).toBe(reason)
  })

  it('calls refuse as soon as its reader cancels', () => {
    const src = source()
    const refuse = vi.fn()
    const stream = refusableBody(src.stream, 'POST /b', () => false, refuse)

    void stream.cancel(new Error('reader left'))

    expect(refuse).toHaveBeenCalledTimes(1)
  })

  it('calls refuse when a limit under it cuts the body', async () => {
    const src = source()
    const refuse = vi.fn()
    src.controller().enqueue(new Uint8Array(8))

    const failure = await rejection(
      drain(refusableBody(limitStream(src.stream, 4 * Byte), 'POST /b', () => false, refuse)),
    )

    expect(failure).toBeInstanceOf(ErrHTTPContentTooLarge)
    expect(refuse).toHaveBeenCalledTimes(1)
  })

  it('calls refuse when what it reads refuses the body, as a decoder does with a malformed coding', async () => {
    const src = source()
    const refuse = vi.fn()
    const malformed = new ErrHTTPBadRequest('The request body is not valid gzip')
    src.controller().error(malformed)

    const failure = await rejection(
      refusableBody(src.stream, 'POST /b', () => false, refuse)
        .getReader()
        .read(),
    )

    expect(failure).toBe(malformed)
    expect(refuse).toHaveBeenCalledTimes(1)
  })

  it('leaves the body unrefused when the client leaves', async () => {
    const src = source()
    const refuse = vi.fn()
    src.controller().error(new Error('socket closed'))

    await rejection(
      refusableBody(src.stream, 'POST /b', () => false, refuse)
        .getReader()
        .read(),
    )

    expect(refuse).not.toHaveBeenCalled()
  })

  it('releases its source once read to the end', async () => {
    const src = source()
    src.controller().enqueue(new Uint8Array(3))
    src.controller().close()

    await drain(refusableBody(src.stream, 'POST /b', () => false, vi.fn()))

    expect(src.stream.locked).toBe(false)
  })

  it('releases its source once the source fails', async () => {
    const src = source()
    src.controller().error(new Error('socket closed'))

    await rejection(drain(refusableBody(src.stream, 'POST /b', () => false, vi.fn())))

    expect(src.stream.locked).toBe(false)
  })

  it('passes a source failure through before the answer', async () => {
    const src = source()
    const failed = new Error('socket closed')
    src.controller().error(failed)

    expect(
      await rejection(
        refusableBody(src.stream, 'POST /b', () => false, vi.fn())
          .getReader()
          .read(),
      ),
    ).toBe(failed)
  })

  it('fails with ErrRequestBodyDiscarded once answered', async () => {
    const src = source()
    src.controller().error(new Error('socket closed'))

    const failure = await rejection(
      refusableBody(src.stream, 'POST /b', () => true, vi.fn())
        .getReader()
        .read(),
    )

    expect(failure).toBeInstanceOf(ErrRequestBodyDiscarded)
    expect((failure as ErrRequestBodyDiscarded).code).toBe('ERR_REQUEST_BODY_DISCARDED')
  })

  it('keeps a Caffeine error once answered', async () => {
    const src = source()
    const tooLarge = new ErrHTTPContentTooLarge()
    src.controller().error(tooLarge)

    expect(
      await rejection(
        refusableBody(src.stream, 'POST /b', () => true, vi.fn())
          .getReader()
          .read(),
      ),
    ).toBe(tooLarge)
  })
})

describe('isBodyLimit', () => {
  it('accepts a whole number of bytes above 0', () => {
    expect(isBodyLimit(1)).toBe(true)
  })

  it.each([0, -1, 1.5, Number.NaN, Number.POSITIVE_INFINITY, '1kb'])('refuses %j', value => {
    expect(isBodyLimit(value)).toBe(false)
  })
})

describe('declaredOver', () => {
  it('is true only for a declared length above the limit', () => {
    expect(declaredOver('11', 10 * Byte)).toBe(true)
    expect(declaredOver('10', 10 * Byte)).toBe(false)
    expect(declaredOver(undefined, 10 * Byte)).toBe(false)
  })
})

describe('ErrRequestBodyConsumed', () => {
  it('carries its code and name, and names the route in its first line', () => {
    const err = new ErrRequestBodyConsumed('POST /pets')

    expect(err.code).toBe('ERR_REQUEST_BODY_CONSUMED')
    expect(err.name).toBe('ErrRequestBodyConsumed')
    expect(err.message.split('\n')[0]).toBe(
      'Cannot read the request body of "POST /pets": something already read it or decoded it',
    )
    // A hook that set an encoding is told how to leave the bytes to the route.
    expect(err.message).toContain('Leave the encoding of the request unset')
  })
})

describe('ErrRequestBodyDiscarded', () => {
  it('carries its code and name, and names the request in its first line', () => {
    const err = new ErrRequestBodyDiscarded('POST /pets/42')

    expect(err.code).toBe('ERR_REQUEST_BODY_DISCARDED')
    expect(err.name).toBe('ErrRequestBodyDiscarded')
    expect(err.message.split('\n')[0]).toBe(
      'Cannot read the request body of "POST /pets/42": the route answered before reading it, and it was dropped',
    )
    expect(err.message).toContain('Read the body stream to its end before answering')
    expect(err.message).toContain("replace @Body('stream') with @Body('buffer')")
    expect(err.message).toContain("replace .body('stream') with .body('buffer')")
  })
})
