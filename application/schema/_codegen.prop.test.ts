import { fc, it } from '@fast-check/vitest'
import type { TSchema } from '@sinclair/typebox'
import { Value } from '@sinclair/typebox/value'
import { describe, expect } from 'vitest'

import { compileConvert, compileDefault, convertValue } from './_codegen.js'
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
function schemas({ defaults, integers }: { defaults: boolean; integers: boolean }): fc.Arbitrary<TSchema> {
  const { schema } = fc.letrec<{ schema: TSchema; node: TSchema }>(tie => ({
    node: fc.oneof(
      { maxDepth: 3 },
      // No integer where TypeBox's conversion is the measure: an integer is not converted as TypeBox converts it.
      fc.constantFrom<TSchema>(
        $t.String(),
        $t.Number(),
        $t.Boolean(),
        $t.Null(),
        $t.Unknown(),
        ...(integers ? [$t.Integer()] : []),
      ),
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
    schema: defaults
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
  it.prop([schemas({ defaults: false, integers: false }), value])(
    'converts every value as Value.Convert does',
    (schema, input) => {
      expect(outcome(compileConvert(schema), input)).toStrictEqual(outcome(v => Value.Convert(schema, v), input))
    },
  )
})

describe('convertValue (property)', () => {
  it.prop([schemas({ defaults: false, integers: false }), value])(
    'converts every value as Value.Convert does',
    (schema, input) => {
      expect(outcome(v => convertValue(schema, v), input)).toStrictEqual(outcome(v => Value.Convert(schema, v), input))
    },
  )

  // Configuration is converted by the one and a request by the other: a schema must not mean two things.
  it.prop([schemas({ defaults: false, integers: true }), value])(
    'converts every value, integers included, as the compiled pass does',
    (schema, input) => {
      expect(outcome(v => convertValue(schema, v), input)).toStrictEqual(outcome(compileConvert(schema), input))
    },
  )

  // A reference is resolved wherever a schema may hold one, and by the check that picks a union's variant.
  const leaf = fc.constantFrom<TSchema>($t.String(), $t.Number(), $t.Boolean(), $t.Null())
  const holder = fc.constantFrom<(self: TSchema, other: TSchema) => TSchema>(
    self => $t.Optional(self),
    self => $t.Array(self),
    self => $t.Nullable(self),
    (self, other) => $t.Union([other, self]),
    self => $t.Record($t.String(), self),
    (self, other) => $t.Tuple([other, self]),
    (self, other) => $t.Intersect([$t.Object({ a: other }), $t.Object({ b: self })]),
  )
  const { node } = fc.letrec<{ node: unknown; child: unknown }>(tie => ({
    node: fc.record({ a: tie('child'), b: tie('child') }),
    child: fc.oneof({ maxDepth: 4 }, scalar, tie('node'), fc.array(tie('child'), { maxLength: 2 })),
  }))

  it.prop([leaf, holder, node])(
    'converts a value of a recursive schema as Value.Convert does',
    (other, hold, input) => {
      const schema = $t.Recursive(self => $t.Object({ a: hold(self, other), b: other }))

      expect(outcome(v => convertValue(schema, v), input)).toStrictEqual(outcome(v => Value.Convert(schema, v), input))
    },
  )

  it.prop([leaf, holder, node])('converts a value of a module as Value.Convert does', (other, hold, input) => {
    const schema = $t
      .Module({
        Other: other,
        Left: $t.Object({ a: hold($t.Ref('Right'), $t.Ref('Other')), b: $t.Ref('Other') }),
        Right: $t.Object({ a: $t.Ref('Other'), b: hold($t.Ref('Left'), $t.Ref('Other')) }),
      })
      .Import('Left')

    expect(outcome(v => convertValue(schema, v), input)).toStrictEqual(outcome(v => Value.Convert(schema, v), input))
  })

  it.prop([fc.array(scalar, { minLength: 1, maxLength: 4 })])(
    'converts every node of a recursive value as it converts an integer alone',
    inputs => {
      const Node = $t.Recursive(self => $t.Object({ n: $t.Integer(), child: $t.Optional(self) }))
      const nest = (values: unknown[]): unknown =>
        values.reduceRight<object | undefined>((child, n) => (child === undefined ? { n } : { n, child }), undefined)

      expect(convertValue(Node, nest(inputs))).toStrictEqual(nest(inputs.map(compileConvert($t.Integer()))))
    },
  )
})

describe('compileConvert of an integer (property)', () => {
  const convert = compileConvert($t.Integer())

  it.prop([fc.maxSafeInteger()])('reads every safe integer back from its text, plain or with an exponent', n => {
    expect(convert(String(n))).toBe(n)
    expect(convert(n.toExponential())).toBe(n)
  })

  // Numbers, and text that spells one: whole or not, and of any size.
  const numeric = fc.oneof(fc.double(), fc.double().map(String), fc.bigInt().map(String), fc.float().map(String))

  it.prop([numeric])('never turns a number, or text that spells one, into another number', input => {
    const output = convert(input)

    if (!Object.is(output, input)) {
      expect(typeof input).toBe('string')
      expect(output).toBe(Number(input))
      expect(Number.isSafeInteger(output)).toBe(true)
    }
  })

  it.prop([scalar])('converts an integer inside a container as it converts it alone', input => {
    const alone = convert(input)

    expect(compileConvert($t.Object({ a: $t.Integer() }))({ a: input })).toStrictEqual({ a: alone })
    expect(compileConvert($t.Array($t.Integer()))([input])).toStrictEqual([alone])
    expect(compileConvert($t.Record($t.String(), $t.Integer()))({ a: input })).toStrictEqual({ a: alone })
    expect(compileConvert($t.Tuple([$t.Integer()]))([input])).toStrictEqual([alone])
    expect(
      compileConvert($t.Intersect([$t.Object({ a: $t.Integer() }), $t.Object({ b: $t.Integer() })]))({
        a: input,
        b: input,
      }),
    ).toStrictEqual({ a: alone, b: alone })
  })
})

describe('compileDefault (property)', () => {
  it.prop([schemas({ defaults: true, integers: true }), value])(
    'fills defaults as Value.Default does',
    (schema, input) => {
      expect(outcome(compileDefault(schema), input)).toStrictEqual(outcome(v => Value.Default(schema, v), input))
    },
  )
})
