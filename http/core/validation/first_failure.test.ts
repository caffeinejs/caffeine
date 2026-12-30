import type { StandardSchemaV1 } from '@standard-schema/spec'
import { describe, expect, it } from 'vitest'
import { z } from 'zod'

import { stopAtFirstFailure } from './first_failure.js'

const fields = Object.fromEntries(Array.from({ length: 30 }, (_, i) => [`f${i}`, z.string()]))
const list = z.array(z.object(fields))
const empty = (count: number) => Array.from({ length: count }, () => ({}))

function pathsOf(schema: StandardSchemaV1, value: unknown): unknown[] | undefined {
  const result = stopAtFirstFailure(schema)!['~standard'].validate(value) as StandardSchemaV1.Result<unknown>
  return result.issues?.map(issue => issue.path)
}

describe('stopAtFirstFailure', () => {
  // Fails when a Zod release no longer honours the flag this relies on.
  it.each<[string, StandardSchemaV1, unknown, unknown[]]>([
    ['a list of objects', list, empty(1000), [0, 'f0']],
    ['a compiled schema', z.compile(list), empty(1000), [0, 'f0']],
    ['a list inside an object', z.object({ items: list }), { items: empty(1000) }, ['items', 0, 'f0']],
  ])('reports the first issue of %s, however many its items break', (_, schema, value, path) => {
    expect(pathsOf(schema, value)).toEqual([path])
  })

  // What a long list costs is the items validated, not the issues kept.
  it('validates no item after the first that fails', () => {
    const visited: unknown[] = []
    const item = z.preprocess(value => {
      visited.push(value)
      return value
    }, z.number())

    expect(pathsOf(z.array(item), [1, 'a', 'b', 'c'])).toEqual([[1]])
    expect(visited).toEqual([1, 'a'])
  })

  it('gives a valid value as the schema does', () => {
    const schema = z.object({ page: z.number().default(1), note: z.string().transform(text => text.length) })

    expect(stopAtFirstFailure(schema)!['~standard'].validate({ note: 'abc', extra: true })).toEqual({
      value: { page: 1, note: 3 },
    })
  })

  it('has none for a Zod schema with no method to parse with, as one built from zod/v4/core', () => {
    expect(stopAtFirstFailure({ '~standard': { version: 1, vendor: 'zod', validate: value => ({ value }) } })).toBe(
      undefined,
    )
  })

  it('has none for a schema of another library that parses as Zod does', () => {
    const other = {
      '~standard': { version: 1, vendor: 'test', validate: (value: unknown) => ({ value }) },
      safeParse: () => ({ success: true, data: 'other' }),
      safeParseAsync: async () => ({ success: true, data: 'other' }),
    } as const

    expect(stopAtFirstFailure(other)).toBe(undefined)
  })
})
