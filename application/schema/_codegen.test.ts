import { type TSchema, TypeBoxError } from '@sinclair/typebox'
import { Value } from '@sinclair/typebox/value'
import { describe, expect, it } from 'vitest'

import { compileConvert, compileDefault, convertValue } from './_codegen.js'
import { $t } from './t.js'

describe('compileConvert', () => {
  it('converts an object in place and returns it, as a validator hands on the value it was given', () => {
    const input = { n: '2' }

    const output = compileConvert($t.Object({ n: $t.Integer() }))(input)

    expect(output).toBe(input)
    expect(input).toStrictEqual({ n: 2 })
  })

  it('returns a new array, and wraps a lone value where an array is declared', () => {
    const convert = compileConvert($t.Array($t.Integer()))
    const input = ['1']

    expect(convert('3')).toStrictEqual([3])
    expect(convert(input)).not.toBe(input)
    expect(convert(input)).toStrictEqual([1])
  })

  it('keeps a value one variant of a union already accepts', () => {
    expect(compileConvert($t.Union([$t.String(), $t.Number()]))('7')).toBe('7')
  })

  it('converts a nullable field from text', () => {
    const convert = compileConvert($t.Nullable($t.Integer()))

    expect(convert('null')).toBe(null)
    expect(convert('2')).toBe(2)
  })

  // TypeBox reads integer text without a radix, so a client's hex reads as a number there too.
  it('reads hex text as an integer, as TypeBox does', () => {
    expect(compileConvert($t.Integer())('0x1A')).toBe(26)
  })

  it('converts a date as TypeBox does', () => {
    const output = compileConvert($t.Date())('1970-01-02')

    expect(output).toStrictEqual(Value.Convert($t.Date(), '1970-01-02'))
    expect((output as Date).getTime()).toBe(86_400_000)
  })

  it('converts a recursive schema, which TypeBox follows through its references', () => {
    const Node = $t.Recursive(self => $t.Object({ n: $t.Integer(), child: $t.Optional(self) }))

    expect(compileConvert(Node)({ n: '1', child: { n: '2' } })).toStrictEqual({ n: 1, child: { n: 2 } })
  })

  // A property name is written into the generated code: one that could end its string must not change the code.
  // U+2028 ends a line, and so a string literal, in older JavaScript: built from its code, so no editor or formatter drops it.
  it.each(['"', '\\', String.fromCharCode(0x2028), '*/', '${x}', "'"])('converts under a property named %j', name => {
    const convert = compileConvert($t.Object({ [name]: $t.Integer() }))

    expect(convert({ [name]: '1' })).toStrictEqual({ [name]: 1 })
  })

  it('converts a value under a key named __proto__ without touching Object.prototype', () => {
    const input = JSON.parse('{"__proto__":{"x":"1"}}') as object

    compileConvert($t.Object({ ['__proto__']: $t.Object({ x: $t.Integer() }) }))(input)

    expect(Object.getOwnPropertyDescriptor(input, '__proto__')?.value).toStrictEqual({ x: 1 })
    expect(({} as Record<string, unknown>).x).toBe(undefined)
  })

  // TypeBox picks a union's variant with its interpreted check, which tests a pattern on a value that is not text.
  it('keeps a value a union variant accepts as TypeBox checks it', () => {
    expect(compileConvert($t.Union([$t.String(), $t.RegExp(/^1$/)]))(1)).toBe(1)
  })

  it('throws as TypeBox does on a value it cannot write to', () => {
    const convert = compileConvert($t.Object({ n: $t.Integer() }))

    expect(() => convert(Object.freeze({ n: '2' }))).toThrow(TypeError)
    expect(() => Value.Convert($t.Object({ n: $t.Integer() }), Object.freeze({ n: '2' }))).toThrow(TypeError)
  })

  it.each([
    ['a bigint', $t.BigInt(), '7', 7n],
    ['undefined', $t.Undefined(), 'undefined', undefined],
  ])('converts text to %s as TypeBox does', (_kind, schema, input, expected) => {
    expect(compileConvert(schema)(input)).toBe(expected)
  })

  it('converts text to a symbol described by it, as TypeBox does', () => {
    const output = compileConvert($t.Symbol())('tag')

    expect(typeof output).toBe('symbol')
    expect((output as symbol).description).toBe('tag')
  })

  // What a query, a path or a header brings is text: each kind reads it as TypeBox reads it.
  it.each([
    ['a number from numeric text', $t.Number(), '1.5', 1.5],
    ['a number from true', $t.Number(), 'true', 1],
    ['a number from false', $t.Number(), 'false', 0],
    ['no number from other text', $t.Number(), 'x', 'x'],
    ['an integer from true', $t.Integer(), 'true', 1],
    ['an integer from false', $t.Integer(), 'FALSE', 0],
    ['an integer from true itself', $t.Integer(), true, 1],
    ['an integer from false itself', $t.Integer(), false, 0],
    ['an integer from padded text', $t.Integer(), ' 3 ', 3],
    ['an integer from negative zero', $t.Integer(), '-0', -0],
    ['no integer from empty text', $t.Integer(), '', ''],
    ['an integer from no number', $t.Integer(), 'x', 'x'],
    ['a boolean from true', $t.Boolean(), 'true', true],
    ['a boolean from 0', $t.Boolean(), '0', false],
    ['no boolean from other text', $t.Boolean(), 'yes', 'yes'],
    ['text from a number', $t.String(), 7, '7'],
    ['null from NULL', $t.Null(), 'NULL', null],
  ])('converts to %s, as TypeBox does', (_case, schema, input, expected) => {
    expect(compileConvert(schema)(input)).toBe(expected)
    expect(Value.Convert(schema, input)).toBe(expected)
  })

  it.each([
    ['1e3', 1000],
    ['1.0', 1],
    ['0b11', 3],
    ['0o17', 15],
    ['9007199254740991', 9_007_199_254_740_991],
  ])('reads whole-number text %j as the integer it spells', (input, expected) => {
    expect(compileConvert($t.Integer())(input)).toBe(expected)
  })

  it.each([1.9, '1.9', '5e-1', '9007199254740993', '-9007199254740993', '1e21'])(
    'leaves %j, which no safe integer holds, as it came, for the check to refuse',
    input => {
      expect(compileConvert($t.Integer())(input)).toBe(input)
    },
  )

  it.each([
    ['a record', $t.Record($t.String(), $t.Integer()), { a: '1e3', b: 1.9 }, { a: 1000, b: 1.9 }],
    ['a tuple', $t.Tuple([$t.Integer(), $t.Integer()]), ['1e3', 1.9, 'x'], [1000, 1.9, 'x']],
    [
      'an intersection',
      $t.Intersect([$t.Object({ a: $t.Integer() }), $t.Object({ b: $t.Integer() })]),
      { a: '1e3', b: 1.9 },
      { a: 1000, b: 1.9 },
    ],
  ])('converts the integers inside %s by the same rule', (_kind, schema, input, expected) => {
    expect(compileConvert(schema)(input)).toStrictEqual(expected)
  })

  it.each([
    [
      'a recursive schema',
      $t.Recursive(self => $t.Object({ n: $t.Integer(), child: $t.Optional(self) })),
      { n: '1e3', child: { n: 1.9 } },
      { n: 1000, child: { n: 1.9 } },
    ],
    [
      'a module',
      $t.Module({ Id: $t.Integer(), Pair: $t.Object({ a: $t.Ref('Id'), b: $t.Ref('Id') }) }).Import('Pair'),
      { a: '1e3', b: 1.9 },
      { a: 1000, b: 1.9 },
    ],
  ])('converts the integers %s refers to by the same rule', (_kind, schema, input, expected) => {
    expect(compileConvert(schema)(input)).toStrictEqual(expected)
  })

  it('leaves the items of a tuple that declares none as they are', () => {
    expect(compileConvert($t.Tuple([]))(['1'])).toStrictEqual(['1'])
  })

  it('converts a record value under a key named __proto__ without touching a prototype', () => {
    const input = JSON.parse('{"__proto__":"1"}') as object

    const output = compileConvert($t.Record($t.String(), $t.Integer()))(input) as object

    expect(Object.getOwnPropertyDescriptor(output, '__proto__')?.value).toBe(1)
    expect(Object.getPrototypeOf(output)).toBe(Object.prototype)
  })

  it('converts a symbol to its description where text is declared, and keeps one with none, as TypeBox does', () => {
    const convert = compileConvert($t.String())
    const anonymous = Symbol()

    expect(convert(Symbol('tag'))).toBe('tag')
    expect(convert(anonymous)).toBe(anonymous)
  })

  // `$t` builds neither, but a TypeBox schema can hold them; TypeBox then leaves the value as it is.
  it.each([
    ['a literal whose constant is no text, number or boolean', { ...$t.Literal('x'), const: null }],
    ['a union with no variant', { ...$t.Union([$t.String(), $t.Number()]), anyOf: [] }],
  ])('leaves a value as it is under %s, as TypeBox does', (_case, schema) => {
    expect(compileConvert(schema as TSchema)('1')).toBe('1')
    expect(Value.Convert(schema as TSchema, '1')).toBe('1')
  })

  // An annotation is the schema author's own data, which nothing compiled here reads.
  it('compiles a schema whose annotation refers to itself', () => {
    const note: Record<string, unknown> = {}
    note.self = note

    expect(compileConvert($t.Object({ a: $t.Integer() }, { note }))({ a: '1' })).toStrictEqual({ a: 1 })
  })
})

describe('convertValue', () => {
  // TypeBox shares one list of the schemas met, so a reference reaches one met beside it.
  it('follows a reference to a schema met earlier in the same value', () => {
    const schema = $t.Object({ first: $t.Integer({ $id: 'Id' }), second: $t.Ref('Id') })

    expect(convertValue(schema, { first: '1e3', second: '2e3' })).toStrictEqual({ first: 1000, second: 2000 })
  })

  it('fails with the error of TypeBox, which names the reference, when a value never reached its schema', () => {
    const schema = $t.Object({ first: $t.Optional($t.Integer({ $id: 'Id' })), second: $t.Ref('Id') })

    expect(() => convertValue(schema, { second: '2' })).toThrow(TypeBoxError)
  })

  it('keeps the names of one schema from another, so each reference reaches the schema beside it', () => {
    const numbers = $t.Object({ first: $t.Integer({ $id: 'Id' }), second: $t.Ref('Id') })
    const texts = $t.Object({ first: $t.String({ $id: 'Id' }), second: $t.Ref('Id') })

    expect(convertValue(numbers, { first: '1', second: '2' })).toStrictEqual({ first: 1, second: 2 })
    expect(convertValue(texts, { first: 1, second: 2 })).toStrictEqual({ first: '1', second: '2' })
  })
})

describe('compileDefault', () => {
  it('merges an object default under the value sent, which wins', () => {
    const schema = $t.Object({ a: $t.Integer(), b: $t.Integer() }, { default: { a: 0, b: 2 } })

    expect(compileDefault(schema)({ a: 1 })).toStrictEqual({ a: 1, b: 2 })
  })

  it('keeps a "__proto__" key sent as data when it merges an object default, so it never becomes the prototype', () => {
    const schema = $t.Object({ a: $t.Integer() }, { default: { a: 0 } })

    const merged = compileDefault(schema)(JSON.parse('{"__proto__":{"admin":true}}')) as Record<string, unknown>

    expect(Object.getPrototypeOf(merged)).toBe(Object.prototype)
    expect(merged.admin).toBe(undefined)
    expect(Object.getOwnPropertyDescriptor(merged, '__proto__')).toStrictEqual({
      value: { admin: true },
      writable: true,
      enumerable: true,
      configurable: true,
    })
  })

  it('fills a missing property from its default, a copy each time', () => {
    const fill = compileDefault($t.Object({ tags: $t.Array($t.String(), { default: ['x'] }) }))

    const first = fill({}) as { tags: string[] }
    const second = fill({}) as { tags: string[] }

    expect(first).toStrictEqual({ tags: ['x'] })
    expect(second).toStrictEqual({ tags: ['x'] })
    expect(first.tags).not.toBe(second.tags)
  })

  // A date sent is kept without calling its default; a missing one calls it once.
  it('keeps a date sent and fills a missing one, as TypeBox does', () => {
    let calls = 0
    const fill = compileDefault($t.Date({ default: () => new Date(++calls) }))
    const sent = new Date(5)

    expect(fill(sent)).toBe(sent)
    expect(calls).toBe(0)
    expect(fill(undefined)).toStrictEqual(new Date(1))
    expect(calls).toBe(1)
  })

  // A key the pattern matches takes its value's default, any other the default of `additionalProperties`.
  it('fills a record by its key pattern, and every other key by additionalProperties, as TypeBox does', () => {
    let calls = 0
    const schema = $t.Record($t.Integer(), $t.Integer({ default: 5 }), {
      additionalProperties: $t.Integer({ default: () => ++calls }),
    })

    expect(compileDefault(schema)({ '1': undefined, a: undefined })).toStrictEqual({ '1': 5, a: 1 })
    expect(calls).toBe(1)
    expect(Value.Default(schema, { '1': undefined, a: undefined })).toStrictEqual({ '1': 5, a: 2 })
  })

  it('fills every key of an object that declares none from its additionalProperties default, as TypeBox does', () => {
    const schema = $t.Object({}, { additionalProperties: $t.Integer({ default: 5 }) })

    expect(compileDefault(schema)({ k: undefined, n: 1 })).toStrictEqual({ k: 5, n: 1 })
    expect(Value.Default(schema, { k: undefined, n: 1 })).toStrictEqual({ k: 5, n: 1 })
  })

  // A declared key is never filled from `additionalProperties`, even when it is missing and declares no default.
  it('fills from its additionalProperties default only the keys an object does not declare, as TypeBox does', () => {
    const schema = $t.Object({ k: $t.Optional($t.Integer()) }, { additionalProperties: $t.Integer({ default: 5 }) })

    expect(compileDefault(schema)({ k: undefined, extra: undefined })).toStrictEqual({ k: undefined, extra: 5 })
    expect(Value.Default(schema, { k: undefined, extra: undefined })).toStrictEqual({ k: undefined, extra: 5 })
  })

  // A tuple of no items declares none, so its own default is all there is to fill.
  it('fills an empty tuple from its default, as TypeBox does', () => {
    const schema = $t.Tuple([], { default: [] })

    expect(compileDefault(schema)(undefined)).toStrictEqual([])
    expect(Value.Default(schema, undefined)).toStrictEqual([])
  })

  // A schema holding a reference, recursive or imported from a module, is filled by TypeBox itself: a function default
  // there runs as often as TypeBox runs it, twice for each property it fills.
  it('fills a recursive schema as TypeBox does, below the reference too and a function default twice included', () => {
    const tree = (count: () => number) =>
      $t.Recursive(self => $t.Object({ n: $t.Integer({ default: count }), child: $t.Optional(self) }))
    let compiled = 0
    let typebox = 0

    const filled = compileDefault(tree(() => ++compiled))({ child: {} })

    expect(filled).toStrictEqual(
      Value.Default(
        tree(() => ++typebox),
        { child: {} },
      ),
    )
    expect(filled).toStrictEqual({ n: 2, child: { n: 4 } })
    expect(compiled).toBe(typebox)
  })

  it('fills a schema imported from a module as TypeBox does, a function default twice included', () => {
    let calls = 0
    const schema = $t.Module({ Item: $t.Object({ n: $t.Integer({ default: () => ++calls }) }) }).Import('Item')

    expect(compileDefault(schema)({})).toStrictEqual({ n: 2 })
    expect(calls).toBe(2)
  })

  it('calls a function default unbound, as TypeBox does', () => {
    const schema = $t.Object({
      n: $t.Integer({
        default: function (this: unknown) {
          return this === undefined ? 1 : 2
        },
      }),
    })

    expect(compileDefault(schema)({})).toStrictEqual({ n: 1 })
    expect(Value.Default(schema, {})).toStrictEqual({ n: 1 })
  })

  it('throws as TypeBox does on a value it cannot write to', () => {
    const schema = $t.Object({ n: $t.Optional($t.Integer({ default: 7 })) })

    expect(() => compileDefault(schema)(Object.freeze({}))).toThrow(TypeError)
    expect(() => Value.Default(schema, Object.freeze({}))).toThrow(TypeError)
  })

  // Every kind a default reaches through calls a function default once, however deep it sits.
  it.each([
    ['a union', (n: TSchema) => $t.Nullable($t.Object({ n })), {}, { n: 1 }],
    ['an intersection', (n: TSchema) => $t.Intersect([$t.Object({ n }), $t.Object({})]), {}, { n: 1 }],
    ['a record', (n: TSchema) => $t.Record($t.String(), $t.Object({ n }, { default: {} })), { k: {} }, { k: { n: 1 } }],
    ['a tuple', (n: TSchema) => $t.Tuple([$t.Object({ n })]), [{}], [{ n: 1 }]],
  ])('calls a function default once inside %s', (_kind, wrap, input, expected) => {
    let calls = 0
    const schema = wrap($t.Integer({ default: () => ++calls }))

    expect(compileDefault(schema)(input)).toStrictEqual(expected)
    expect(calls).toBe(1)
  })
})
