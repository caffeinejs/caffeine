import { fc, it } from '@fast-check/vitest'
import { describe, expect } from 'vitest'

import { ErrFetchyInvalidFormBody } from './errors.js'
import { MediaTypes } from './media_types.js'
import {
  FormRequestBodyConverter,
  JSONRequestBodyConverter,
  MultipartRequestBodyConverter,
} from './request_body_converter.js'

// A key that is neither `__proto__` nor an integer index, which an object reorders: the same pairs then read in the
// same order whether they sit in an object, a Map or an array.
const key = fc.string({ maxLength: 6 }).map(text => `k${text}`)
const scalar = fc.oneof(fc.string(), fc.integer(), fc.boolean(), fc.constant(null), fc.constant(undefined))
const bytes = fc.uint8Array({ maxLength: 16 })

function nonNullEntries(pairs: [string, unknown][]): [string, string][] {
  return pairs.filter(([, v]) => v !== null && v !== undefined).map(([k, v]) => [k, String(v)])
}

describe('JSONRequestBodyConverter (property)', () => {
  // A server parses what the converter sends, so every JSON value has to come back as the value that was sent. The
  // values are those JSON can carry: `-0` reads back as `0`, so it is normalized away before the property runs.
  it.prop([fc.jsonValue().map(value => JSON.parse(JSON.stringify(value)) as unknown)])(
    'sends every non-string JSON value as JSON, a string as written and null as no body',
    value => {
      const body = JSONRequestBodyConverter.convert(value)

      if (value === null) {
        expect(body).toBe(null)
      } else if (typeof value === 'string') {
        expect(body).toBe(value)
        expect(JSONRequestBodyConverter.contentType?.(value)).toBe(undefined)
      } else {
        expect(JSON.parse(body as string)).toEqual(value)
        expect(JSONRequestBodyConverter.contentType?.(value)).toBe(MediaTypes.JSON)
      }
    },
  )
})

describe('FormRequestBodyConverter (property)', () => {
  // The four shapes of a form are one API: a caller who switches from an object to a Map must not change what is sent.
  it.prop([fc.uniqueArray(fc.tuple(key, scalar), { selector: pair => pair[0] })])(
    'encodes an object, a Map, pairs and a URLSearchParams of one form the same',
    pairs => {
      const expected = nonNullEntries(pairs)
      const bodies = [
        FormRequestBodyConverter.convert(Object.fromEntries(pairs)),
        FormRequestBodyConverter.convert(new Map(pairs)),
        FormRequestBodyConverter.convert(pairs),
        FormRequestBodyConverter.convert(new URLSearchParams(expected)),
      ]

      for (const body of bodies) {
        expect(body).toBe(bodies[0])
      }

      expect([...new URLSearchParams(bodies[0] as string)]).toEqual(expected)
    },
  )

  // A row that is not a pair is a caller's bug. Sending a field the caller never wrote, or failing with a bare TypeError,
  // hides it.
  it.prop([
    fc.array(fc.tuple(fc.string(), fc.string()), { minLength: 1, maxLength: 4 }),
    fc.oneof(
      fc.string(),
      fc.integer(),
      fc.constant(null),
      fc.array(fc.string(), { minLength: 3, maxLength: 3 }),
      fc.array(fc.string(), { maxLength: 1 }),
    ),
    fc.nat(),
  ])('refuses pairs holding any row that is not a [key, value] pair', (pairs, row, position) => {
    const rows: unknown[] = [...pairs]
    rows.splice(position % (pairs.length + 1), 0, row)

    let error: unknown

    try {
      FormRequestBodyConverter.convert(rows)
    } catch (thrown) {
      error = thrown
    }

    expect(error).toBeInstanceOf(ErrFetchyInvalidFormBody)
    expect((error as ErrFetchyInvalidFormBody).code).toBe('ERR_FETCHY_INVALID_FORM_BODY')
  })
})

describe('MultipartRequestBodyConverter (property)', () => {
  const element = fc.oneof(
    scalar,
    bytes.map(content => new Blob([content])),
  )
  const part = fc.oneof(element, fc.array(element, { maxLength: 4 }))

  // `@Part()` documents one part per value, so a part that is dropped, merged or sent as `[object Object]` corrupts the
  // upload without an error.
  it.prop([fc.uniqueArray(fc.tuple(key, part), { selector: pair => pair[0] })])(
    'makes one part per value',
    async pairs => {
      const expected: [string, string | number[]][] = []

      for (const [name, value] of pairs) {
        for (const item of Array.isArray(value) ? value : [value]) {
          if (item === null || item === undefined) {
            continue
          }

          expected.push([name, item instanceof Blob ? [...new Uint8Array(await item.arrayBuffer())] : String(item)])
        }
      }

      // The FormData type `Request.formData()` returns, whose entries are typed `string | File`.
      const form = MultipartRequestBodyConverter.convert(Object.fromEntries(pairs)) as Awaited<
        ReturnType<Request['formData']>
      >
      const actual: [string, string | number[]][] = []

      for (const [name, entry] of form.entries()) {
        if (typeof entry === 'string') {
          actual.push([name, entry])
        } else {
          expect(entry.name).toBe('blob')
          actual.push([name, [...new Uint8Array(await entry.arrayBuffer())]])
        }
      }

      expect(actual).toEqual(expected)
    },
  )
})
