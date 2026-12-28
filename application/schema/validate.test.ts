import type { StandardSchemaV1 } from '@standard-schema/spec'
import { describe, expect, it, vi } from 'vitest'
import { z } from 'zod'

import { isStandardSchema, isTypeBoxSchema, schemaVendor, type AnySchema, type InferSchema } from './schema.js'
import { $t } from './t.js'
import {
  compileEncoder,
  compileValidator,
  hasFormat,
  registerFormat,
  toSchemaIssue,
  validateSchema,
} from './validate.js'

describe('schema detection', () => {
  it('tells the two dialects apart', () => {
    const tb = $t.Object({ a: $t.String() })
    const zod = z.object({ a: z.string() })

    expect(isTypeBoxSchema(tb)).toBe(true)
    expect(isStandardSchema(tb)).toBe(false)
    expect(isStandardSchema(zod)).toBe(true)
    expect(isTypeBoxSchema(zod)).toBe(false)
    expect(schemaVendor(tb)).toBe('typebox')
    expect(schemaVendor(zod)).toBe('zod')
  })

  it('rejects non-objects', () => {
    expect(isTypeBoxSchema(null)).toBe(false)
    expect(isStandardSchema('string')).toBe(false)
  })
})

describe('validateSchema with TypeBox', () => {
  const schema = $t.Object({
    host: $t.String({ default: 'localhost' }),
    port: $t.Number({ default: 8080 }),
    debug: $t.Boolean({ default: false }),
  })

  it('applies defaults, coerces, and drops undeclared keys', () => {
    const result = validateSchema(schema, { port: '3000', debug: 'true', extra: 'dropped' })

    expect(result).toEqual({ ok: true, value: { host: 'localhost', port: 3000, debug: true } })
  })

  it('reports dotted paths for nested failures', () => {
    const nested = $t.Object({ server: $t.Object({ port: $t.Number() }) })
    const result = validateSchema(nested, { server: { port: 'nope' } })

    expect(result.ok).toBe(false)
    expect(result.ok === false && result.issues[0].path).toBe('server.port')
  })

  it('never mutates the input', () => {
    const input = { port: '3000' }
    validateSchema(schema, input)

    expect(input).toEqual({ port: '3000' })
  })

  it('reads an exponent, so a configured limit is the number the operator wrote', () => {
    expect(validateSchema($t.Object({ limit: $t.Integer() }), { limit: '1e6' })).toEqual({
      ok: true,
      value: { limit: 1_000_000 },
    })
  })

  it('refuses a fraction where an integer is declared, rather than cut it off', () => {
    const result = validateSchema($t.Object({ limit: $t.Integer() }), { limit: '1.9' })

    expect(result.ok === false && result.issues.map(issue => issue.path)).toEqual(['limit'])
  })

  it('converts and decodes where generating code is forbidden, as on Cloudflare Workers', ({ onTestFinished }) => {
    onTestFinished(() => void vi.unstubAllGlobals())
    vi.stubGlobal('Function', () => {
      throw new EvalError('Code generation from strings disallowed for this context')
    })
    const config = $t.Object({ limit: $t.Integer(), ports: $t.List($t.Integer()) })

    expect(validateSchema(config, { limit: '1e6', ports: '80,443' }, { decode: true })).toEqual({
      ok: true,
      value: { limit: 1_000_000, ports: [80, 443] },
    })
  })
})

describe('validateSchema with a Standard Schema', () => {
  it('runs the library validator, so refinements are honoured', () => {
    const schema = z.object({ email: z.string().refine(v => v.includes('@'), 'must be an email') })

    expect(validateSchema(schema, { email: 'a@b.c' })).toEqual({ ok: true, value: { email: 'a@b.c' } })

    const failure = validateSchema(schema, { email: 'nope' })
    expect(failure.ok).toBe(false)
    expect(failure.ok === false && failure.issues[0]).toEqual({ path: 'email', message: 'must be an email' })
  })

  it('applies the library transform', () => {
    const schema = z.object({ port: z.coerce.number() })

    expect(validateSchema(schema, { port: '3000' })).toEqual({ ok: true, value: { port: 3000 } })
  })

  it('reports an async validator as an issue rather than returning a Promise', () => {
    const asyncSchema = {
      '~standard': {
        version: 1 as const,
        vendor: 'test',
        validate: () => Promise.resolve({ value: {} }),
      },
    }

    const result = validateSchema(asyncSchema, {})
    expect(result.ok).toBe(false)
    expect(result.ok === false && result.issues[0].message).toMatch(/Async schema validation is not supported/)
  })
})

// `Value.Default` walks the value, so a block the input omits is never built from its children's defaults and
// fails as a missing required property. Materializing creates the declared node first — structure only, so a
// wrong value still fails exactly as it did.
describe('validateSchema with materialize', () => {
  it('builds a block the input omits entirely from its field defaults', () => {
    const schema = $t.Object({
      server: $t.Object({ host: $t.String({ default: '0.0.0.0' }), port: $t.Number({ default: 9999 }) }),
    })

    expect(validateSchema(schema, {}).ok).toBe(false)
    expect(validateSchema(schema, {}, { materialize: true })).toEqual({
      ok: true,
      value: { server: { host: '0.0.0.0', port: 9999 } },
    })
  })

  it('builds every level, not only the outermost', () => {
    const schema = $t.Object({
      auth: $t.Object({ github: $t.Object({ clientId: $t.String({ default: '' }) }) }),
    })

    expect(validateSchema(schema, {}, { materialize: true })).toEqual({
      ok: true,
      value: { auth: { github: { clientId: '' } } },
    })
  })

  it('leaves an optional block absent, because the author said optional', () => {
    const schema = $t.Object({ tracing: $t.Optional($t.Object({ sampleRate: $t.Number({ default: 1 }) })) })

    expect(validateSchema(schema, {}, { materialize: true })).toEqual({ ok: true, value: {} })
  })

  // The point of creating structure and not content: nothing here can invent a value nobody supplied.
  it('still fails a required field that has no default, naming the field rather than the block', () => {
    const schema = $t.Object({ auth: $t.Object({ clientId: $t.String() }) })

    const result = validateSchema(schema, {}, { materialize: true })

    expect(result.ok).toBe(false)
    expect(result.ok === false && result.issues[0].path).toBe('auth.clientId')
  })

  it('still fails a value of the wrong type', () => {
    const schema = $t.Object({ server: $t.Object({ port: $t.Number({ default: 9999 }) }) })

    expect(validateSchema(schema, { server: { port: 'abc' } }, { materialize: true }).ok).toBe(false)
  })

  it('seeds an absent block from its own default, so an object-level default still wins', () => {
    const schema = $t.Object({
      server: $t.Object({ port: $t.Number({ default: 9999 }) }, { default: { port: 8080 } }),
    })

    expect(validateSchema(schema, {}, { materialize: true })).toEqual({ ok: true, value: { server: { port: 8080 } } })
  })

  it('does not invent keys for a record, which declares none', () => {
    const schema = $t.Object({ counts: $t.Record($t.String(), $t.Integer(), { default: {} }) })

    expect(validateSchema(schema, {}, { materialize: true })).toEqual({ ok: true, value: { counts: {} } })
  })

  it('leaves a non-object where an object was declared, so the type error is still reported', () => {
    const schema = $t.Object({ server: $t.Object({ port: $t.Number({ default: 1 }) }) })

    const result = validateSchema(schema, { server: 'nope' }, { materialize: true })

    expect(result.ok).toBe(false)
    expect(result.ok === false && result.issues[0].path).toBe('server')
  })

  it('terminates on a self-referencing schema', () => {
    const node = $t.Recursive(self => $t.Object({ name: $t.String({ default: 'n' }), child: $t.Optional(self) }))

    expect(validateSchema($t.Object({ root: node }), {}, { materialize: true })).toEqual({
      ok: true,
      value: { root: { name: 'n' } },
    })
  })
})

// What a caller of the Standard Schema interface does: validate, then read `value` or `issues`.
function run<S extends AnySchema>(schema: S, input: unknown) {
  return compileValidator(schema)['~standard'].validate(input) as StandardSchemaV1.Result<InferSchema<S>>
}

describe('compileValidator with TypeBox', () => {
  const Query = $t.Object({ timeout: $t.Duration(), tags: $t.Optional($t.List($t.String())), page: $t.Integer() })

  it('converts, checks and decodes, so the caller gets the value its type promises', () => {
    expect(run(Query, { timeout: '5s', tags: 'a,b', page: '2' })).toEqual({
      value: { timeout: 5000, tags: ['a', 'b'], page: 2 },
    })
  })

  it('refuses a fraction where an integer is declared, rather than cut it off', () => {
    const { issues } = run($t.Object({ quantity: $t.Integer() }), { quantity: 1.9 })

    expect(issues?.map(issue => [issue.path, (issue as { code?: string }).code])).toEqual([[['quantity'], 'type']])
  })

  // A large invalid value must not cost a list of every failure: the first is all a caller gets.
  it('reports the first issue only', () => {
    const result = run($t.Object({ ids: $t.Array($t.Integer()) }), { ids: ['x', 'y', 'z'] })

    expect(result).toEqual({
      issues: [{ path: ['ids', '0'], message: 'Expected integer', code: 'type' }],
    })
  })

  it('reports text a codec cannot read as an issue on its field', () => {
    const result = run($t.Object({ db: $t.JSON($t.Object({ host: $t.String() })) }), { db: '{not json' })

    expect(result).toEqual({
      issues: [{ path: ['db'], message: 'The value is not valid JSON', code: 'decode' }],
    })
  })

  it('names the keyword broken and the segments leading to it', () => {
    const result = run($t.Object({ items: $t.Array($t.Object({ name: $t.String({ minLength: 2 }) })) }), {
      items: [{ name: 'a' }],
    })

    expect((result.issues?.[0] as { code?: string } | undefined)?.code).toBe('minLength')
    expect(result.issues?.[0].path).toEqual(['items', '0', 'name'])
  })

  it('keeps a key holding a slash as one segment', () => {
    const result = run($t.Object({ 'a/b': $t.Number() }), { 'a/b': 'x' })

    expect(result.issues?.[0].path).toEqual(['a/b'])
  })

  it('reports a codec that cannot decode its text with the code decode', () => {
    const result = run($t.JSON($t.Object({ a: $t.Number() })), '{')

    expect((result.issues?.[0] as { code?: string } | undefined)?.code).toBe('decode')
  })

  it('works on the value it is handed rather than a copy', () => {
    const input = { page: '2' }

    const result = run($t.Object({ page: $t.Integer() }), input)

    expect(result.issues).toBeUndefined()
    expect('value' in result && result.value).toBe(input)
    expect(input).toEqual({ page: 2 })
  })

  // As Ajv's `removeAdditional`, which validates HTTP requests: a key goes only where its object forbids it.
  it('drops an undeclared key only where its object forbids undeclared keys', () => {
    const schema = $t.Object(
      {
        open: $t.Object({ a: $t.String() }),
        closed: $t.Object({ a: $t.String() }, { additionalProperties: false }),
        either: $t.Nullable($t.Object({ a: $t.String() }, { additionalProperties: false })),
      },
      { additionalProperties: false },
    )

    expect(
      run(schema, { open: { a: 'x', more: 1 }, closed: { a: 'y', more: 2 }, either: { a: 'z', more: 3 }, extra: true }),
    ).toEqual({
      value: { open: { a: 'x', more: 1 }, closed: { a: 'y' }, either: { a: 'z' } },
    })
  })

  // As Ajv's `removeAdditional`: wherever a closed object is reached, through an array, a tuple, a record or a schema
  // for undeclared keys, and nowhere a schema says nothing about.
  it('drops an undeclared key in every closed object a value reaches, and none in a value left unchecked', () => {
    const Closed = $t.Object({ a: $t.String() }, { additionalProperties: false })
    const schema = $t.Object({
      list: $t.Array(Closed),
      pair: $t.Tuple([Closed, $t.Integer()]),
      named: $t.Record($t.String(), Closed),
      extra: $t.Object({}, { additionalProperties: Closed }),
      either: $t.Union([$t.Null(), Closed]),
      any: $t.Unknown(),
    })

    expect(
      run(schema, {
        list: [{ a: 'l', more: 1 }],
        pair: [{ a: 'p', more: 2 }, '3'],
        named: { k: { a: 'n', more: 4 } },
        extra: { k: { a: 'e', more: 5 } },
        either: { a: 'u', more: 6 },
        any: [{ more: 7 }],
      }),
    ).toEqual({
      value: {
        list: [{ a: 'l' }],
        pair: [{ a: 'p' }, 3],
        named: { k: { a: 'n' } },
        extra: { k: { a: 'e' } },
        either: { a: 'u' },
        any: [{ more: 7 }],
      },
    })
  })

  // TypeBox calls it twice for each property it fills and keeps the second; a default that counts or draws an ID runs
  // once here.
  it('calls a function default once for each missing property', () => {
    let calls = 0
    const schema = $t.Object({ n: $t.Integer({ default: () => ++calls }) })

    expect(run(schema, {})).toEqual({ value: { n: 1 } })
    expect(calls).toBe(1)
  })

  it('drops an undeclared key in a closed object inside an array inside a nullable', () => {
    const schema = $t.Object({
      list: $t.Nullable($t.Array($t.Object({ a: $t.String() }, { additionalProperties: false }))),
    })

    expect(run(schema, { list: [{ a: 'x', more: 1 }] })).toEqual({ value: { list: [{ a: 'x' }] } })
  })

  it('names the whole path of a pattern key that fails under a closed object', () => {
    const schema = $t.Object(
      { list: $t.Array($t.Object({}, { patternProperties: { '^x-': $t.String() } })) },
      { additionalProperties: false },
    )

    const [issue] = run(schema, { list: [{ 'x-a': 'ok' }, { 'x-b': { id: 1 } }] }).issues ?? []

    expect(issue?.path).toEqual(['list', '1', 'x-b'])
    expect((issue as { code?: string } | undefined)?.code).toBe('type')
  })

  // As Ajv: which branch a union takes decides what it would drop, so nothing is dropped there, and TypeBox refuses
  // the key the closed branch does not allow.
  it('drops nothing from an object inside a union, which is then refused', () => {
    const schema = $t.Union([$t.Object({ a: $t.String() }, { additionalProperties: false }), $t.Integer()])

    const result = run(schema, { a: 'x', more: 1 })

    expect('value' in result).toBe(false)
    expect((result.issues?.[0] as { code?: string } | undefined)?.code).toBe('anyOf')
  })

  it('keeps what an open object under a nullable and a tuple hold, while their closed parent drops its own extra key', () => {
    const schema = $t.Object(
      { maybe: $t.Nullable($t.Object({ a: $t.String() })), pair: $t.Tuple([$t.String(), $t.Integer()]) },
      { additionalProperties: false },
    )

    expect(run(schema, { maybe: { a: 'x', more: 1 }, pair: ['p', '2'], extra: true })).toEqual({
      value: { maybe: { a: 'x', more: 1 }, pair: ['p', 2] },
    })
  })

  // Below an object with patterns, the closed objects it reaches are walked as anywhere else.
  it('drops undeclared keys in every closed object below an object with patterns', () => {
    const Closed = $t.Object({ a: $t.String() }, { additionalProperties: false })
    const schema = $t.Object(
      {
        list: $t.Array(Closed),
        pair: $t.Tuple([Closed, $t.Integer()]),
        maybe: $t.Nullable(Closed),
        named: $t.Object({}, { additionalProperties: Closed }),
      },
      { patternProperties: { '^x-': $t.String() } },
    )

    expect(
      run(schema, {
        list: [{ a: 'l', more: 1 }],
        pair: [{ a: 'p', more: 2 }, '3'],
        maybe: { a: 'm', more: 3 },
        named: { k: { a: 'n', more: 4 } },
        'x-a': 's',
      }),
    ).toEqual({
      value: { list: [{ a: 'l' }], pair: [{ a: 'p' }, 3], maybe: { a: 'm' }, named: { k: { a: 'n' } }, 'x-a': 's' },
    })
  })

  // An item past a tuple's end has no schema to walk it with: the tuple's check refuses it, and nothing fails before.
  it('refuses a tuple longer than declared below an object with patterns', () => {
    const schema = $t.Object(
      { pair: $t.Tuple([$t.Object({ a: $t.String() }, { additionalProperties: false })]) },
      { patternProperties: { '^x-': $t.String() } },
    )

    const result = run(schema, { pair: [{ a: 'p', more: 1 }, 'extra'] })

    expect('value' in result).toBe(false)
    expect((result.issues?.[0] as { code?: string } | undefined)?.code).toBe('items')
  })

  it('names the whole path of a pattern key that fails in an array below an object with patterns', () => {
    const schema = $t.Object(
      { list: $t.Array($t.Object({}, { patternProperties: { '^x-': $t.String() } })) },
      { patternProperties: { '^y-': $t.String() } },
    )

    const [issue] = run(schema, { list: [{ 'x-a': 'ok' }, { 'x-b': { id: 1 } }] }).issues ?? []

    expect(issue?.path).toEqual(['list', '1', 'x-b'])
  })

  // TypeBox's error list checks a union interpreted, which can find nothing wrong with a value its compiled check
  // refuses: a number a pattern matches. The value is refused, never handed on, and never a crash.
  it('refuses with one issue a value its check refuses and its error list does not explain', () => {
    const result = run($t.Union([$t.String(), $t.RegExp(/^1$/)]), 1)

    expect('value' in result).toBe(false)
    expect(result.issues).toHaveLength(1)
    expect((result.issues?.[0] as { code?: string } | undefined)?.code).toBe('type')
    expect(result.issues?.[0].path).toBe(undefined)
  })

  it('throws as TypeBox does when it cannot drop an undeclared key', () => {
    const schema = $t.Object({ a: $t.Optional($t.String()) }, { additionalProperties: false })

    expect(() => run(schema, Object.freeze({ more: 1 }))).toThrow(TypeError)
  })

  // The first issue only is reported: the first in the value's own order, whatever order the schema declares.
  it('reports the failing key the value lists first', () => {
    const Tagged = $t.Object({}, { patternProperties: { '^x-': $t.String() } })
    const schema = $t.Object({ first: Tagged, second: Tagged })

    const [issue] = run(schema, { second: { 'x-b': { id: 1 } }, first: { 'x-a': { id: 2 } } }).issues ?? []

    expect(issue?.path).toEqual(['second', 'x-b'])
  })
})

describe('compileValidator with a Standard Schema', () => {
  it('returns the very schema it is handed, so its own library validates', () => {
    const schema = z.object({ a: z.string() })

    expect(compileValidator(schema)).toBe(schema)
  })

  it('runs the library, so its refinements and transforms apply', () => {
    const schema = z.object({
      email: z.string().refine(v => v.includes('@'), 'must be an email'),
      name: z.string().transform(v => v.trim()),
    })

    expect(run(schema, { email: 'a@b.c', name: '  cat ' })).toEqual({ value: { email: 'a@b.c', name: 'cat' } })
    expect(run(schema, { email: 'nope', name: 'cat' })).toMatchObject({
      issues: [{ path: ['email'], message: 'must be an email' }],
    })
  })

  it('settles with the library when it validates asynchronously', async () => {
    const schema = z.object({ name: z.string().refine(async v => v !== 'taken', 'is taken') })
    const validate = compileValidator(schema)['~standard'].validate

    await expect(validate({ name: 'taken' })).resolves.toMatchObject({
      issues: [{ path: ['name'], message: 'is taken' }],
    })
    await expect(validate({ name: 'free' })).resolves.toEqual({ value: { name: 'free' } })
  })
})

// TypeBox's object check ignores `patternProperties`; Ajv, which validates HTTP requests, honours them.
describe('compileValidator with patternProperties', () => {
  const Body = $t.Object(
    { ttl: $t.Duration(), name: $t.String() },
    { additionalProperties: false, patternProperties: { '^x-': $t.String() } },
  )

  it('keeps a key a pattern allows, and drops one nothing allows where undeclared keys are forbidden', () => {
    expect(run(Body, { ttl: '1m', name: 'cat', 'x-trace': '1', admin: true })).toEqual({
      value: { ttl: 60000, name: 'cat', 'x-trace': '1' },
    })
  })

  it("checks a key a pattern allows against that pattern's schema", () => {
    expect(run(Body, { ttl: '1m', name: 'cat', 'x-trace': { id: 1 } })).toEqual({
      issues: [{ path: ['x-trace'], message: 'Expected string', code: 'type' }],
    })
  })

  // A key only a pattern allows is not in the object's type: it is converted and checked, never decoded, so it reaches
  // the handler as it was sent, whatever else the route holds.
  it("converts a key's value as its pattern's schema says, and leaves a codec there undecoded", () => {
    const schema = $t.Object({}, { patternProperties: { '^t-': $t.Duration(), '^n-': $t.Integer() } })

    expect(run(schema, { 't-wait': '5s', 'n-count': '3', other: true })).toEqual({
      value: { 't-wait': '5s', 'n-count': 3, other: true },
    })
  })

  // As Ajv: every pattern a key matches checks it, and none is handed what another made of it.
  it('checks a key two patterns allow against each of them', () => {
    const schema = $t.Object(
      { ttl: $t.Duration() },
      { patternProperties: { '^t-': $t.Duration(), '^t-w': $t.Duration() } },
    )

    expect(run(schema, { ttl: '1m', 't-wait': '5s' })).toEqual({ value: { ttl: 60000, 't-wait': '5s' } })
  })

  // As on an object without patterns, where TypeBox decodes the keys its additionalProperties schema checks.
  it('checks and decodes a key no pattern allows against an additionalProperties schema', () => {
    const schema = $t.Object({}, { additionalProperties: $t.Duration(), patternProperties: { '^x-': $t.String() } })

    expect(run(schema, { 'x-a': 's', wait: '5s' })).toEqual({ value: { 'x-a': 's', wait: 5000 } })
    expect(run(schema, { 'x-a': 's', wait: 'z' })).toMatchObject({ issues: [{ path: ['wait'] }] })
  })

  it('checks a key a pattern allows in an object nested in an array, naming where it failed', () => {
    const schema = $t.Array($t.Object({}, { patternProperties: { '^x-': $t.String() } }))

    expect(run(schema, [{ 'x-a': 'ok' }, { 'x-b': { id: 1 } }])).toEqual({
      issues: [{ path: ['1', 'x-b'], message: 'Expected string', code: 'type' }],
    })
  })
})

// TypeBox refuses every value of a format it does not know, until one is registered under its name.
describe('registerFormat', () => {
  it('replaces the check of a name, for validators compiled afterwards', () => {
    registerFormat('x-even', s => s.length % 2 === 0)
    const schema = $t.String({ format: 'x-even' })

    expect(run(schema, 'a').issues).toHaveLength(1)

    registerFormat('x-even', () => true)

    expect(run(schema, 'a')).toEqual({ value: 'a' })
  })
})

describe('hasFormat', () => {
  it('tells whether a check is registered under a name', () => {
    expect(hasFormat('x-never-registered')).toBe(false)

    registerFormat('x-never-registered', () => true)

    expect(hasFormat('x-never-registered')).toBe(true)
  })
})

describe('compileEncoder', () => {
  it('builds an encoder for a codec at any depth, and none for a schema without one', () => {
    expect(
      compileEncoder($t.Object({ filter: $t.Object({ ttl: $t.Optional($t.Nullable($t.Duration())) }) })),
    ).toBeTypeOf('function')
    expect(compileEncoder($t.Object({ id: $t.Integer(), tags: $t.Array($t.String()) }))).toBe(undefined)
    expect(compileEncoder(z.object({ name: z.string().transform(v => v.trim()) }))).toBe(undefined)
  })

  it('runs codecs the other way, back to the text they read', () => {
    const encode = compileEncoder($t.Object({ ttl: $t.Duration(), size: $t.Bytes() }))

    expect(encode?.({ ttl: 5000, size: 2048 })).toEqual({ ttl: '5s', size: '2kb' })
  })

  it('leaves the value it is handed untouched', () => {
    const value = { ttl: 5000 }

    compileEncoder($t.Object({ ttl: $t.Duration() }))?.(value)

    expect(value).toEqual({ ttl: 5000 })
  })
})

describe('toSchemaIssue', () => {
  it('turns a Standard Schema issue into a dotted path and its message', () => {
    expect(toSchemaIssue({ message: 'm', path: ['items', { key: 0 }, 'qty'] })).toStrictEqual({
      path: 'items.0.qty',
      message: 'm',
    })
    expect(toSchemaIssue({ message: 'm' })).toStrictEqual({ path: '', message: 'm' })
  })
})
