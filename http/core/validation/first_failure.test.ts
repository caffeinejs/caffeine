import type { StandardSchemaV1 } from '@standard-schema/spec'
import { describe, expect, it } from 'vitest'
import { z } from 'zod'
import * as mini from 'zod/mini'
import { z as z3 } from 'zod/v3'
import { $ZodString, type $ZodCatchCtx } from 'zod/v4/core'

import { stopAtFirstFailure } from './first_failure.js'

const fields = Object.fromEntries(Array.from({ length: 30 }, (_, i) => [`f${i}`, z.string()]))
const list = z.array(z.object(fields))
const wrong = Object.fromEntries(Object.keys(fields).map(name => [name, 1]))
const empty = (count: number) => Array.from({ length: count }, () => ({}))

const Category = z.object({
  get children() {
    return z.array(Category)
  },
})

// Drops each item an issue names.
function dropBroken(ctx: $ZodCatchCtx): number[] {
  const broken = new Set(ctx.error.issues.map(issue => issue.path![0]))
  return (ctx.value as number[]).filter((_, i) => !broken.has(i))
}

const lenient = z.array(z.number()).catch(dropBroken)
const mixed = Array.from({ length: 600 }, (_, i) => (i % 2 === 0 ? i : 'x'))
const numbers = mixed.filter(item => item !== 'x')

const line = z.object({ kind: z.literal('line'), sku: z.string().min(1) }).transform(line => ({ ...line, seen: true }))
const lines = Array.from({ length: 300 }, (_, i) => ({ kind: 'line', sku: i === 0 ? '' : `${i}` }))

// Reads every item, so it throws for one that is missing.
function listedOnce(lines: readonly { sku: string }[], ctx: z.RefinementCtx): void {
  const skus = new Set<string>()
  for (const { sku } of lines) {
    if (skus.has(sku)) {
      ctx.addIssue(`${sku} is listed twice`)
    }
    skus.add(sku)
  }
}

// As a route validates its body: by the schema itself when there is nothing in its place.
function validate(schema: StandardSchemaV1, value: unknown) {
  const validateBody = stopAtFirstFailure(schema)
  return validateBody === undefined ? schema['~standard'].validate(value) : validateBody(value)
}

function pathsOf(schema: StandardSchemaV1, value: unknown): unknown[] | undefined {
  const result = validate(schema, value) as StandardSchemaV1.Result<unknown>
  return result.issues?.map(issue => issue.path)
}

describe('stopAtFirstFailure', () => {
  // Fails when a Zod release no longer honours the flag this relies on.
  it.each<[string, StandardSchemaV1, unknown, unknown[]]>([
    ['a list of objects', list, empty(1000), [0, 'f0']],
    ['a compiled schema', z.compile(list), empty(1000), [0, 'f0']],
    ['a schema of zod/mini', mini.array(mini.object({ id: mini.string() })), empty(1000), [0, 'id']],
    ['a list inside an object', z.object({ items: list }), { items: empty(1000) }, ['items', 0, 'f0']],
    ['a short list of wide objects', list, Array(20).fill(wrong), [0, 'f0']],
    [
      'a list beside a constant catch',
      z.object({ page: z.number().catch(1), list }),
      { list: empty(1000) },
      ['list', 0, 'f0'],
    ],
    [
      'a list beside an enum that reads as a catch',
      z.object({ kind: z.enum({ type: 'catch', other: 'other' }), list }),
      { kind: 'catch', list: empty(1000) },
      ['list', 0, 'f0'],
    ],
    [
      'a list with rules of length',
      z.array(z.object({ ...fields, f0: z.string().min(1) })).max(5000),
      empty(1000),
      [0, 'f0'],
    ],
    [
      'a list of objects with a transformed field',
      z.array(z.object({ ...fields, at: z.string().transform(Number) })),
      empty(1000),
      [0, 'f0'],
    ],
  ])('reports the first issue of %s, however many its items break', (_, schema, value, path) => {
    expect(pathsOf(schema, value)).toEqual([path])
  })

  // What a long list costs is the items validated, not the issues kept.
  it('validates no item after the first that fails', () => {
    const visited: unknown[] = []
    const item = z.custom(value => {
      visited.push(value)
      return typeof value === 'number'
    })

    expect(pathsOf(z.array(item), [1, 'a', ...Array(600).fill('b')])).toEqual([[1]])
    expect(visited).toEqual([1, 'a'])
  })

  it.each([
    [500, 500],
    [501, 1],
  ])('reports, for a list of %i wrong items, %i issues', (size, reported) => {
    expect(pathsOf(z.array(z.string()), Array(size).fill(1))).toHaveLength(reported)
  })

  // With the two fields themselves, a list of 498 makes 500 values.
  it.each([
    [498, 2],
    [499, 1],
  ])('counts a binary value as one: beside a list of %i, 2 missing fields give %i issues', (size, reported) => {
    const upload = z.object({
      file: z.instanceof(Uint8Array),
      list: z.array(z.number()),
      name: z.string(),
      at: z.string(),
    })

    expect(pathsOf(upload, { file: new Uint8Array(1000), list: Array(size).fill(0) })).toHaveLength(reported)
  })

  it.each<[string, (inner: unknown) => unknown]>([
    ['objects', inner => ({ inner })],
    ['lists', inner => [inner]],
  ])('takes %s nested far deeper than the stack', (_, wrap) => {
    let deep: unknown = 1
    for (let i = 0; i < 100_000; i++) {
      deep = wrap(deep)
    }

    expect(pathsOf(z.object({ name: z.string() }), { deep })).toEqual([['name']])
  })

  it('gives a large valid value as the schema does', () => {
    const schema = z.object({
      page: z.number().default(1),
      note: z.string().transform(text => text.length),
      items: z.array(z.number()),
    })

    expect(validate(schema, { note: 'abc', items: numbers.concat(numbers), extra: true })).toEqual({
      value: { page: 1, note: 3, items: numbers.concat(numbers) },
    })
  })

  // What it returns may depend on every issue, and is the value of a request that passes.
  it.each<[string, StandardSchemaV1, unknown, unknown]>([
    ['at the top', lenient, mixed, numbers],
    ['in an object', z.object({ items: lenient }), { items: mixed }, { items: numbers }],
    ['in a lazy schema', z.object({ items: z.lazy(() => lenient) }), { items: mixed }, { items: numbers }],
    ['in a union', z.union([z.string(), lenient]), mixed, numbers],
    [
      'in a field named as a default is',
      z.object({ defaultValue: lenient }),
      { defaultValue: mixed },
      { defaultValue: numbers },
    ],
    [
      'beside a field named _zod',
      z.object({ _zod: z.string(), items: lenient }),
      { _zod: 'x', items: mixed },
      { _zod: 'x', items: numbers },
    ],
    ['through a rest parameter', z.array(z.number()).catch((...args) => dropBroken(...args)), mixed, numbers],
  ])('shows every issue to a catch that reads them, %s', (_, schema, value, kept) => {
    expect(validate(schema, value)).toEqual({ value: kept })
  })

  // Zod runs these rules on what it read before it stopped: a rule with a `when`, and the rules of a list that ends at an
  // item whose own rule kept its transform from running.
  it.each<[string, StandardSchemaV1, unknown]>([
    ['transformed items', z.array(line).superRefine(listedOnce), lines],
    ['transformed items made read-only', z.array(line.readonly()).superRefine(listedOnce), lines],
    ['a union of transformed items', z.array(z.discriminatedUnion('kind', [line])).superRefine(listedOnce), lines],
    [
      'transformed items, in an object with the rule',
      z.object({ lines: z.array(line) }).refine(({ lines }) => new Set(lines.map(line => line.sku)).size === 300),
      { lines },
    ],
    [
      'items, with a rule that runs on a condition',
      z.array(z.object({ id: z.number(), sku: z.string() })).superRefine(listedOnce, {
        when: ({ value }) => (value as { id: unknown }[]).every(item => typeof item.id === 'number'),
      }),
      Array.from({ length: 501 }, (_, id) => ({ id, sku: id === 0 ? 0 : `${id}` })),
    ],
    [
      'a list between two fields, with a rule on them that runs on a condition',
      z
        .object({ password: z.string(), tags: z.array(z.number()), again: z.string() })
        .refine(({ password, again }) => password === again, {
          when: ({ value }) => typeof (value as { password: unknown }).password === 'string',
        }),
      { password: 'secret', tags: ['x', ...numbers, ...numbers], again: 'secret' },
    ],
    [
      'what follows a transformed item of a tuple',
      z.tuple([z.string().min(1).transform(Number)], z.number()).refine(all => all.length === 601),
      ['', ...numbers, ...numbers],
    ],
  ])('gives the issues the schema does for a list with a rule: %s', async (_, schema, value) => {
    expect(await validate(schema, value)).toEqual(await schema['~standard'].validate(value))
  })

  it('calls a function that throws as often as the schema does', async () => {
    const thrown = new Error('transform failed')
    let calls = 0
    const note = z.string().transform((): string => {
      calls++
      throw thrown
    })
    const schema = z.object({ note, items: z.array(z.number()) })
    const value = { note: 'abc', items: [...numbers, ...numbers] }

    await expect(schema['~standard'].validate(value)).rejects.toBe(thrown)
    const own = calls
    await expect(validate(schema, value)).rejects.toBe(thrown)
    expect(calls - own).toBe(own)
  })

  // Calling one is for a request to do: it may not be ready at start-up, or may never end.
  it.each<[string, (call: () => void) => StandardSchemaV1]>([
    ['a default', call => z.object({ id: z.string().default(() => (call(), 'x')) })],
    ['z.lazy', call => z.object({ id: z.lazy(() => (call(), z.string())) })],
    [
      'a getter',
      call =>
        z.object({
          get id() {
            call()
            return z.string()
          },
        }),
    ],
  ])('does not call the function of %s', (_, schemaOf) => {
    let calls = 0
    const schema = schemaOf(() => void calls++)
    stopAtFirstFailure(schema)

    expect(calls).toBe(0)
  })

  it.each<[string, StandardSchemaV1]>([
    ['one built from zod/v4/core, which has no method to parse with', new $ZodString({ type: 'string' })],
    ['one of Zod 3, which cannot be asked to stop', z3.array(z3.string())],
    [
      'one of another library that parses as Zod does',
      {
        '~standard': { version: 1, vendor: 'test', validate: (value: unknown) => ({ value }) },
        safeParse: () => ({ success: true, data: 'other' }),
        safeParseAsync: async () => ({ success: true, data: 'other' }),
      } as StandardSchemaV1,
    ],
    ['one that refers to itself by a getter', Category],
    ['one with z.lazy', z.object({ list: z.lazy(() => list) })],
    [
      'one whose definition gives its fields by a getter',
      new z.ZodObject({
        type: 'object',
        get shape() {
          return fields
        },
      }),
    ],
  ])('has none for a schema it cannot stop: %s', (_, schema) => {
    expect(stopAtFirstFailure(schema)).toBe(undefined)
  })
})
