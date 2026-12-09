import { fc, it } from '@fast-check/vitest'
import type { TSchema } from '@sinclair/typebox'
import { Value } from '@sinclair/typebox/value'
import { describe, expect } from 'vitest'

import { compileConvert, compileDefault } from './_codegen.js'
import { $t } from './t.js'

// Names a schema declares and a value holds, those an object inherits among them. Not `constructor`: `toStrictEqual`
// compares two objects' `constructor`, so one holding NaN or an array never equals even itself.
const key = fc.constantFrom('a', 'b', 'toString', 'valueOf', 'a/b', 'q"k')

// What conversion reads: numeric text, the words it knows, and values of every type.
const scalar = fc.oneof(
  fc.constantFrom(
    '7',
    '1.9',
    '-0',
    ' 3 ',
    '0x1A',
    '1e3',
    'true',
    'FALSE',
    '1',
    '0',
    'null',
    'NULL',
    'undefined',
    'x',
    '',
  ),
  fc.constantFrom(0, 1, -0, 2.5, Number.NaN, true, false, null, undefined),
  fc.string({ maxLength: 4 }),
  fc.double(),
)

const { value } = fc.letrec<{ value: unknown }>(tie => ({
  value: fc.oneof(
    { maxDepth: 3 },
    scalar,
    fc.array(tie('value'), { maxLength: 3 }),
    fc.dictionary(key, tie('value'), { maxKeys: 4 }),
  ),
}))

// Every kind compiled in place or handed to TypeBox but `Date`, whose conversion TypeBox does itself here, and whose
// invalid dates never compare equal.
function schemas(withDefaults: boolean): fc.Arbitrary<TSchema> {
  const { schema } = fc.letrec<{ schema: TSchema; node: TSchema }>(tie => ({
    node: fc.oneof(
      { maxDepth: 3 },
      fc.constantFrom<TSchema>($t.String(), $t.Number(), $t.Integer(), $t.Boolean(), $t.Null(), $t.Unknown()),
      fc.oneof(fc.string({ maxLength: 3 }), fc.integer({ min: -2, max: 2 }), fc.boolean()).map(c => $t.Literal(c)),
      tie('schema').map(s => $t.Array(s)),
      tie('schema').map(s => $t.Nullable(s)),
      fc.array(tie('schema'), { minLength: 1, maxLength: 3 }).map(variants => $t.Union(variants)),
      fc
        .record({
          properties: fc.dictionary(key, fc.tuple(tie('schema'), fc.boolean()), { maxKeys: 3 }),
          closed: fc.boolean(),
          extra: fc.option(tie('schema'), { nil: undefined }),
        })
        .map(({ properties, closed, extra }) =>
          $t.Object(
            Object.fromEntries(
              Object.entries(properties).map(([name, [property, optional]]) => [
                name,
                optional ? $t.Optional(property) : property,
              ]),
            ),
            { additionalProperties: closed ? false : (extra ?? true) },
          ),
        ),
      tie('schema').map(s => $t.Record($t.String(), s)),
      fc.array(tie('schema'), { minLength: 1, maxLength: 2 }).map(items => $t.Tuple(items)),
      fc
        .tuple(fc.dictionary(key, tie('schema'), { maxKeys: 2 }), fc.dictionary(key, tie('schema'), { maxKeys: 2 }))
        .map(([left, right]) => $t.Intersect([$t.Object(left), $t.Object(right)])),
    ),
    schema: withDefaults
      ? fc
          .tuple(tie('node'), fc.boolean(), value)
          .map(([node, defaulted, fallback]) => (defaulted ? { ...node, default: fallback } : node))
      : tie('node'),
  }))

  return schema
}

// What a pass ends in: the value, or the class of what it threw. TypeBox throws on some values, such as a union handed
// a function an object inherits, and the compiled pass must throw there too.
function outcome(pass: (input: unknown) => unknown, input: unknown): { value: unknown } | { thrown: unknown } {
  try {
    return { value: pass(structuredClone(input)) }
  } catch (err) {
    return { thrown: (err as object).constructor }
  }
}

describe('compileConvert (property)', () => {
  // The compiled pass stands in for TypeBox's: a value it converts otherwise reaches the check as something else.
  it.prop([schemas(false), value])('converts every value as Value.Convert does', (schema, input) => {
    expect(outcome(compileConvert(schema), input)).toStrictEqual(outcome(v => Value.Convert(schema, v), input))
  })
})

describe('compileDefault (property)', () => {
  it.prop([schemas(true), value])('fills defaults as Value.Default does', (schema, input) => {
    expect(outcome(compileDefault(schema), input)).toStrictEqual(outcome(v => Value.Default(schema, v), input))
  })
})
