import {
  ConfluentSchemaRegistry,
  type ConfluentSchemaRegistryOptions,
  MultipleErrors,
  UserError,
} from '@platformatic/kafka'
import { describe, expect, it } from 'vitest'

import { ErrKafkaSchemaFetch, ErrKafkaSchemaFormat } from './errors.js'
import { type RegistrySerde, registrySerde } from './schema_registry.js'
import { encodeJSON, startRegistry, type StubRegistry } from './schema_registry.testkit.js'

const AVRO = JSON.stringify({
  type: 'record',
  name: 'OrderPlaced',
  fields: [
    { name: 'id', type: 'string' },
    { name: 'amount', type: 'int' },
  ],
})

const PROTOBUF = `syntax = "proto3"; package caffeine.test;
message Envelope { string note = 1; }
message OrderPlaced { string id = 1; int32 amount = 2; }`

const JSON_SCHEMA = JSON.stringify({
  type: 'object',
  properties: { id: { type: 'string' }, amount: { type: 'integer' } },
  required: ['id', 'amount'],
})

const FORMATS = {
  avro: { schema: AVRO },
  protobuf: { schemaType: 'PROTOBUF' as const, schema: PROTOBUF },
  json: { schemaType: 'JSON' as const, schema: JSON_SCHEMA },
}

const ORDER = { id: 'o-1', amount: 5 }

// Stands for the instance's own key serializer. What it writes cannot be taken for the key as text.
const ownKeySerializer = (key?: string): Buffer | undefined =>
  key === undefined ? undefined : Buffer.from(`own:${key}`)

// The registry object the application would hand to the builder. The Protobuf mapper names the message to use: the
// library's default, `<topic>-value`, is not a name a `.proto` file can hold.
function registryOn(stub: StubRegistry, options: Partial<ConfluentSchemaRegistryOptions> = {}): RegistrySerde {
  return registrySerde(
    new ConfluentSchemaRegistry({
      url: stub.url,
      retries: 0,
      protobufTypeMapper: () => 'caffeine.test.OrderPlaced',
      ...options,
    }),
    ownKeySerializer,
    true,
  )
}

type Hook = (payload: never, type: never, message: never, callback: (error?: Error | null) => void) => void

// The hook of a consumer that reads keys and values with the registry.
function hookOf(serde: RegistrySerde): Hook {
  return serde.beforeDeserialization({ key: serde.keyDeserializer, value: serde.deserializer }) as Hook
}

// What the library's stream or producer does with a hook: waits for its callback, and takes the first one only.
function settle(hook: Hook, payload: unknown, type: string, message: unknown): Promise<Error | null | undefined> {
  return new Promise(resolve => {
    hook(payload as never, type as never, message as never, resolve)
  })
}

// A value sent: the hook fetches its schema, then the serializer writes it.
async function write(serde: RegistrySerde, value: unknown, id?: number): Promise<Buffer | undefined> {
  const message = { topic: 'orders', value, metadata: { schemas: { value: id } } }
  const error = await settle(serde.beforeSerialization as Hook, value, 'value', message)
  if (error) {
    throw error
  }
  return serde.serializer(value as never, undefined as never, message as never) as Buffer | undefined
}

// A value consumed: the hook fetches the schema its bytes name, then the deserializer reads them.
async function read(serde: RegistrySerde, bytes: Buffer): Promise<{ value: unknown; metadata: unknown }> {
  const message: { metadata?: unknown } = {}
  const error = await settle(hookOf(serde), bytes, 'value', message)
  if (error) {
    throw error
  }
  const value = serde.deserializer(bytes as never, new Map() as never, message as never)
  return { value, metadata: message.metadata }
}

function thrownBy(run: () => unknown): unknown {
  try {
    run()
  } catch (error) {
    return error
  }
  throw new Error('it did not throw')
}

describe('registrySerde', () => {
  it.for(Object.entries(FORMATS))(
    'round-trips a value with a %s schema, written with a zero byte and the schema id',
    async ([, schema], { onTestFinished }) => {
      const stub = await startRegistry({ onTestFinished })
      stub.schemas.set(42, schema)
      const serde = registryOn(stub)

      const bytes = await write(serde, ORDER, 42)
      const decoded = await read(serde, bytes!)

      expect(bytes!.subarray(0, 5)).toEqual(Buffer.from([0, 0, 0, 0, 42]))
      expect(decoded.value).toEqual(ORDER)
      expect(decoded.metadata).toMatchObject({ schemas: { value: 42 } })
    },
  )

  it('writes the Protobuf message index of the second message in the schema, as the Confluent format has it', async ({
    onTestFinished,
  }) => {
    const stub = await startRegistry({ onTestFinished })
    stub.schemas.set(7, FORMATS.protobuf)

    const bytes = await write(registryOn(stub), ORDER, 7)

    // A count of one index, zigzag 1, then the index 1, zigzag 2: both bytes are 2.
    expect(bytes!.subarray(5, 7)).toEqual(Buffer.from([2, 2]))
  })

  it.for([undefined, 0, Number.NaN])(
    'writes a value sent with no schema id (%s) as JSON, with no request',
    async (id, { onTestFinished }) => {
      const stub = await startRegistry({ onTestFinished })

      const bytes = await write(registryOn(stub), ORDER, id)

      expect(bytes).toEqual(Buffer.from(JSON.stringify(ORDER)))
      expect(stub.requests).toEqual([])
    },
  )

  it('writes a null or undefined value as a tombstone, and reads an absent value as undefined', async ({
    onTestFinished,
  }) => {
    const stub = await startRegistry({ onTestFinished })
    stub.schemas.set(42, FORMATS.avro)
    const serde = registryOn(stub)
    // The schema is cached: only the tombstone rule keeps the library from encoding the null.
    await write(serde, ORDER, 42)

    expect(await write(serde, null, 42)).toBe(undefined)
    expect(await write(serde, undefined, 42)).toBe(undefined)
    expect(serde.deserializer(undefined as never, new Map() as never, {} as never)).toBe(undefined)
    expect(stub.requests).toEqual(['/schemas/ids/42'])
  })

  it.for([0, '', false])('writes %j with its schema, not as a tombstone', async (value, { onTestFinished }) => {
    const stub = await startRegistry({ onTestFinished })
    stub.schemas.set(42, { schemaType: 'JSON', schema: '{}' })
    const serde = registryOn(stub)

    const bytes = await write(serde, value, 42)

    expect(bytes).toEqual(encodeJSON(42, value))
    expect((await read(serde, bytes!)).value).toBe(value)
  })

  // Confluent's serializers put no length before a value whose whole schema is `bytes`. The payload starts with a byte
  // that is a valid Avro length too, so a reader or a writer that expects one gives other bytes.
  describe('with an Avro schema that is only bytes', () => {
    const PAYLOAD = Buffer.from([4, 0x68, 0x69])
    const IN_WIRE_FORMAT = Buffer.from([0, 0, 0, 0, 42, 4, 0x68, 0x69])
    const BYTES_SCHEMAS = [
      '"bytes"',
      '{"type":"bytes"}',
      '{"type":"bytes","logicalType":"decimal","precision":4,"scale":2}',
    ]

    it.for(BYTES_SCHEMAS)('writes a value with no length before it: %s', async (schema, { onTestFinished }) => {
      const stub = await startRegistry({ onTestFinished })
      stub.schemas.set(42, { schema })

      expect(await write(registryOn(stub), PAYLOAD, 42)).toEqual(IN_WIRE_FORMAT)
    })

    it.for(BYTES_SCHEMAS)(
      'reads all that follows the schema id as the value: %s',
      async (schema, { onTestFinished }) => {
        const stub = await startRegistry({ onTestFinished })
        stub.schemas.set(42, { schema })
        const serde = registryOn(stub)
        const record = Buffer.from(IN_WIRE_FORMAT)

        // The first read fetches the schema, the second finds it cached.
        for (const { value, metadata } of [await read(serde, record), await read(serde, record)]) {
          expect(value).toEqual(PAYLOAD)
          expect(metadata).toEqual({ schemas: { value: 42 }, lengths: { value: 8 } })
          ;(value as Buffer).fill(0)
          expect(record).toEqual(IN_WIRE_FORMAT)
        }
        expect(stub.requests).toEqual(['/schemas/ids/42'])
      },
    )

    it('keeps an empty value apart from a tombstone', async ({ onTestFinished }) => {
      const stub = await startRegistry({ onTestFinished })
      stub.schemas.set(42, { schema: '"bytes"' })
      const serde = registryOn(stub)

      const bytes = await write(serde, Buffer.alloc(0), 42)

      expect(bytes).toEqual(Buffer.from([0, 0, 0, 0, 42]))
      expect((await read(serde, bytes!)).value).toEqual(Buffer.alloc(0))
    })

    it('refuses to write a value that is not a Buffer', async ({ onTestFinished }) => {
      const stub = await startRegistry({ onTestFinished })
      stub.schemas.set(42, { schema: '"bytes"' })

      // A Uint8Array too: joining it to the prefix would work, so only the library's own check refuses it.
      for (const value of ['hi', Uint8Array.of(0x68, 0x69)]) {
        await expect(write(registryOn(stub), value, 42)).rejects.toBeInstanceOf(Error)
      }
    })
  })

  it.for([
    // The second branch of the union, zigzag 1, then the length, zigzag 3.
    ['a union', ['null', 'bytes'], (value: Buffer) => value, [2, 6]],
    [
      'a record',
      { type: 'record', name: 'Scan', fields: [{ name: 'page', type: 'bytes' }] },
      (page: Buffer) => ({ page }),
      [6],
    ],
  ] as const)(
    'keeps the length of bytes inside %s, as Confluent writes it',
    async ([, schema, wrap, before], { onTestFinished }) => {
      const stub = await startRegistry({ onTestFinished })
      stub.schemas.set(42, { schema: JSON.stringify(schema) })
      const serde = registryOn(stub)
      const content = Buffer.from([4, 0x68, 0x69])

      const bytes = await write(serde, wrap(content), 42)

      expect(bytes).toEqual(Buffer.from([0, 0, 0, 0, 42, ...before, ...content]))
      expect((await read(serde, bytes!)).value).toEqual(wrap(content))
    },
  )

  // 2 ** 53 + 1 as an Avro `long`, such as a 64-bit id a Java application writes: a number cannot hold it.
  it('fails a record whose Avro long a number cannot hold, rather than rounding it', async ({ onTestFinished }) => {
    const stub = await startRegistry({ onTestFinished })
    stub.schemas.set(42, { schema: '"long"' })
    const serde = registryOn(stub)
    const bytes = Buffer.from([0, 0, 0, 0, 42, 0x82, 0x80, 0x80, 0x80, 0x80, 0x80, 0x80, 0x20])

    expect(await settle(hookOf(serde), bytes, 'value', {})).toBe(null)

    expect(thrownBy(() => serde.deserializer(bytes as never, new Map() as never, {} as never))).toBeInstanceOf(Error)
    expect((await read(serde, (await write(serde, Number.MAX_SAFE_INTEGER - 1, 42))!)).value).toBe(
      Number.MAX_SAFE_INTEGER - 1,
    )
    await expect(write(serde, 2 ** 60, 42)).rejects.toBeInstanceOf(Error)
  })

  it.for([
    ['plain JSON', Buffer.from(JSON.stringify(ORDER))],
    ['two bytes', Buffer.from([0, 1])],
    ['a zero byte and an id cut short', Buffer.from([0, 0, 0, 42])],
    ['an empty buffer', Buffer.alloc(0)],
    ['a magic byte of 1', Buffer.from([1, 0, 0, 0, 42, 1, 2])],
  ] as const)('refuses %s as not in the wire format, with no request', async ([, bytes], { onTestFinished }) => {
    const stub = await startRegistry({ onTestFinished })
    stub.schemas.set(42, FORMATS.avro)
    const serde = registryOn(stub)

    expect(await settle(hookOf(serde), bytes, 'value', {})).toBe(null)
    const error = thrownBy(() => serde.deserializer(bytes as never, new Map() as never, {} as never))

    expect(error).toBeInstanceOf(ErrKafkaSchemaFormat)
    expect((error as ErrKafkaSchemaFormat).code).toBe('ERR_KAFKA_SCHEMA_FORMAT')
    expect(stub.requests).toEqual([])
  })

  // Bytes that happen to start with a zero byte name any id, a negative one included.
  it.for([999, -1])(
    'leaves an id the registry does not know (%s) to the deserializer, which fails that record only',
    async (id, { onTestFinished }) => {
      const stub = await startRegistry({ onTestFinished })
      const serde = registryOn(stub)
      const bytes = encodeJSON(id, ORDER)

      expect(await settle(hookOf(serde), bytes, 'value', {})).toBe(null)
      const error = thrownBy(() => serde.deserializer(bytes as never, new Map() as never, {} as never))

      expect(error).toBeInstanceOf(UserError)
      expect(error).toMatchObject({ missingSchema: id })
      expect(stub.requests).toEqual([`/schemas/ids/${id}`])
    },
  )

  it('leaves the id 0, which no registry gives, to the deserializer, with no request', async ({ onTestFinished }) => {
    const stub = await startRegistry({ onTestFinished })
    const serde = registryOn(stub)
    const bytes = encodeJSON(0, ORDER)

    expect(await settle(hookOf(serde), bytes, 'value', {})).toBe(null)

    expect(thrownBy(() => serde.deserializer(bytes as never, new Map() as never, {} as never))).toBeInstanceOf(Error)
    expect(stub.requests).toEqual([])
  })

  it.for([
    [
      'a Protobuf schema that uses an imported type',
      `syntax = "proto3"; package caffeine.test; import "google/protobuf/timestamp.proto";
       message OrderPlaced { string id = 1; google.protobuf.Timestamp at = 2; }`,
    ],
    [
      'a Protobuf schema without the message the mapper names',
      'syntax = "proto3"; package caffeine.test; message Other {}',
    ],
  ] as const)(
    'leaves %s to the deserializer, which fails each of its records only',
    async ([, schema], { onTestFinished }) => {
      const stub = await startRegistry({ onTestFinished })
      stub.schemas.set(42, { schemaType: 'PROTOBUF', schema })
      const serde = registryOn(stub)
      // The first message of the schema, then its field 1 with the text `a`.
      const bytes = Buffer.from([0, 0, 0, 0, 42, 0, 10, 1, 0x61])

      expect(await settle(hookOf(serde), bytes, 'value', {})).toBe(null)

      const error = thrownBy(() => serde.deserializer(bytes as never, new Map() as never, {} as never))

      expect(error).toBeInstanceOf(Error)
      // The schema was read: decoding with it is what failed.
      expect(error).not.toHaveProperty('missingSchema')
    },
  )

  it('takes an id as unknown from the last attempt, when the registry answered 503 before its 404', async ({
    onTestFinished,
  }) => {
    const stub = await startRegistry({ onTestFinished })
    let asked = 0
    stub.answer = () => (++asked === 1 ? { status: 503, body: '{}' } : undefined)
    const serde = registryOn(stub, { retries: 1, retryDelay: 0 })
    const bytes = encodeJSON(999, ORDER)

    expect(await settle(hookOf(serde), bytes, 'value', {})).toBe(null)
    const error = thrownBy(() => serde.deserializer(bytes as never, new Map() as never, {} as never))

    expect(error).toMatchObject({ missingSchema: 999 })
    expect(stub.requests).toEqual(['/schemas/ids/999', '/schemas/ids/999'])
  })

  // JSON schemas that Ajv's strict mode, the default of the library, does not compile.
  const STRICT_REFUSES = [
    ['a format', { type: 'object', properties: { at: { type: 'string', format: 'date-time' } } }],
    ['an unknown keyword', { type: 'object', javaType: 'Order' }],
    ['two types for one value', { type: 'object', properties: { note: { type: ['string', 'integer'] } } }],
    ['a required property it does not define', { type: 'object', required: ['at'] }],
  ] as const

  const HEADERS_FAILURE = new Error('credentials unavailable')
  const NOT_FOUND = '{"error_code":40403}'

  interface Failure {
    readonly name: string
    /** Sets the stub up, and may return what the registry object is built with. */
    arrange(stub: StubRegistry, id: number): Partial<ConfluentSchemaRegistryOptions> | undefined | Promise<undefined>
    /** Whether `cause` is the library's own error for it. */
    isCause(cause: unknown): boolean
  }

  const answering = (name: string, status: number, body: string, isCause: Failure['isCause']): Failure => ({
    name,
    arrange(stub) {
      stub.answer = () => ({ status, body })
      return undefined
    },
    isCause,
  })
  const isUserError = (cause: unknown): boolean => cause instanceof UserError

  const FAILURES: Failure[] = [
    answering('a 401', 401, '{"error_code":40101}', isUserError),
    answering('a 500', 500, '{"error_code":50001}', isUserError),
    {
      name: 'a 503 to each attempt',
      arrange(stub) {
        stub.answer = () => ({ status: 503, body: '{}' })
        return { retries: 1, retryDelay: 0 }
      },
      isCause: cause => cause instanceof MultipleErrors && cause.errors.length === 2,
    },
    answering('a 401 with the not found code in its body', 401, NOT_FOUND, isUserError),
    answering('a 501 with the not found code in its body', 501, NOT_FOUND, isUserError),
    answering('a 503 with the not found code in its body', 503, NOT_FOUND, isUserError),
    answering('a 404 with another code in its body', 404, '{"error_code":40401}', isUserError),
    answering('a 404 with an HTML body, as a proxy gives', 404, '<html>not found</html>', isUserError),
    answering('a 200 with an HTML body', 200, '<html>welcome</html>', cause => cause instanceof SyntaxError),
    {
      name: 'a schema type the library does not know, which it skips without an error',
      arrange(stub, id) {
        stub.schemas.set(id, { schemaType: 'XML' as never, schema: '<order/>' })
        return undefined
      },
      isCause: cause => cause === undefined,
    },
    {
      name: 'an Avro schema with an unresolved reference',
      arrange(stub, id) {
        const fields = [{ name: 'b', type: 'caffeine.Missing' }]
        stub.schemas.set(id, { schema: JSON.stringify({ type: 'record', name: 'A', fields }) })
        return undefined
      },
      isCause: cause => cause instanceof Error,
    },
    ...STRICT_REFUSES.map(([name, schema]): Failure => ({
      name: `a JSON schema with ${name}, by default`,
      arrange(stub, id) {
        stub.schemas.set(id, { schemaType: 'JSON', schema: JSON.stringify(schema) })
        return undefined
      },
      isCause: cause => cause instanceof Error,
    })),
    {
      name: 'a headers function that throws',
      arrange(stub, id) {
        stub.schemas.set(id, FORMATS.avro)
        return {
          headers: () => {
            throw HEADERS_FAILURE
          },
        }
      },
      isCause: cause => cause === HEADERS_FAILURE,
    },
    {
      name: 'a server that is closed',
      async arrange(stub) {
        await stub.close()
        return undefined
      },
      isCause: cause => cause instanceof Error,
    },
  ]

  it.for(FAILURES)('fails the stream, not the record, on $name', async ({ arrange, isCause }, { onTestFinished }) => {
    const stub = await startRegistry({ onTestFinished })
    const id = 321
    const options = await arrange(stub, id)
    const serde = registryOn(stub, options ?? {})

    const error = await settle(hookOf(serde), encodeJSON(id, ORDER), 'value', {})

    expect(error).toBeInstanceOf(ErrKafkaSchemaFetch)
    expect((error as ErrKafkaSchemaFetch).code).toBe('ERR_KAFKA_SCHEMA_FETCH')
    expect((error as ErrKafkaSchemaFetch).schemaID).toBe(id)
    expect(isCause((error as ErrKafkaSchemaFetch).cause)).toBe(true)
  })

  it('reads a JSON schema with a nullable field by default', async ({ onTestFinished }) => {
    const stub = await startRegistry({ onTestFinished })
    const properties = { note: { type: ['string', 'null'] } }
    stub.schemas.set(42, { schemaType: 'JSON', schema: JSON.stringify({ type: 'object', properties }) })
    const serde = registryOn(stub)

    for (const value of [{ note: null }, { note: 'n' }]) {
      expect((await read(serde, encodeJSON(42, value))).value).toEqual(value)
    }
  })

  describe('with jsonAjvOptions', () => {
    it.for(STRICT_REFUSES)('strict: false reads a schema with %s', async ([, schema], { onTestFinished }) => {
      const stub = await startRegistry({ onTestFinished })
      stub.schemas.set(42, { schemaType: 'JSON', schema: JSON.stringify(schema) })
      const value = { at: 'not a date', note: 7 }

      const serde = registryOn(stub, { jsonAjvOptions: { strict: false } })

      expect((await read(serde, encodeJSON(42, value))).value).toEqual(value)
    })

    it('formats checks a format, and fails the record that breaks it', async ({ onTestFinished }) => {
      const stub = await startRegistry({ onTestFinished })
      stub.schemas.set(42, { schemaType: 'JSON', schema: JSON.stringify(STRICT_REFUSES[0][1]) })
      const serde = registryOn(stub, { jsonAjvOptions: { formats: { 'date-time': /^\d{4}-\d{2}-\d{2}T/ } } })
      const valid = { at: '2026-12-17T10:00:00Z' }
      const broken = encodeJSON(42, { at: 'not a date' })

      expect((await read(serde, encodeJSON(42, valid))).value).toEqual(valid)
      expect(await settle(hookOf(serde), broken, 'value', {})).toBe(null)
      const error = thrownBy(() => serde.deserializer(broken as never, new Map() as never, {} as never))

      expect(error).toMatchObject({ schemaId: 42, phase: 'deserialization' })
    })

    it('addUsedSchema: false reads two versions with one $id, and without it the second fails the stream', async ({
      onTestFinished,
    }) => {
      const stub = await startRegistry({ onTestFinished })
      const version = (required: string[]) =>
        JSON.stringify({ $id: 'https://caffeine.test/order.json', ...JSON.parse(JSON_SCHEMA), required })
      stub.schemas.set(1, { schemaType: 'JSON', schema: version(['id']) })
      stub.schemas.set(2, { schemaType: 'JSON', schema: version(['id', 'amount']) })
      const byDefault = registryOn(stub)
      const allowing = registryOn(stub, { jsonAjvOptions: { addUsedSchema: false } })

      await read(byDefault, encodeJSON(1, ORDER))
      const refused = await settle(hookOf(byDefault), encodeJSON(2, ORDER), 'value', {})

      expect(refused).toBeInstanceOf(ErrKafkaSchemaFetch)
      expect((await read(allowing, encodeJSON(1, { id: 'o-1' }))).value).toEqual({ id: 'o-1' })
      expect((await read(allowing, encodeJSON(2, ORDER))).value).toEqual(ORDER)
      // Each id keeps its own version: what the first one allows breaks the second.
      await expect(read(allowing, encodeJSON(2, { id: 'o-1' }))).rejects.toMatchObject({ schemaId: 2 })
    })
  })

  it.for([
    [
      'a failed fetch',
      (stub: StubRegistry) => {
        stub.answer = () => ({ status: 503, body: '{}' })
      },
    ],
    ['an unknown id', () => undefined],
  ] as const)(
    'asks again for the next record after %s, and decodes once the registry knows the id',
    async ([_name, arrange], { onTestFinished }) => {
      const stub = await startRegistry({ onTestFinished })
      arrange(stub)
      const serde = registryOn(stub)
      const bytes = encodeJSON(5, ORDER)
      await settle(hookOf(serde), bytes, 'value', {})
      expect(stub.requests).toEqual(['/schemas/ids/5'])

      stub.answer = undefined
      stub.schemas.set(5, FORMATS.json)
      const next = await read(serde, bytes)

      expect(stub.requests).toEqual(['/schemas/ids/5', '/schemas/ids/5'])
      expect(next.value).toEqual(ORDER)
    },
  )

  it('makes no request for a header, whatever schema id is set for it', async ({ onTestFinished }) => {
    const stub = await startRegistry({ onTestFinished })
    stub.schemas.set(42, FORMATS.avro)
    const serde = registryOn(stub)
    const bytes = encodeJSON(42, ORDER)
    const message = { topic: 'orders', metadata: { schemas: { headerKey: 42, headerValue: 42 } } }

    for (const type of ['headerKey', 'headerValue']) {
      expect(await settle(serde.beforeSerialization as Hook, ORDER, type, message)).toBe(null)
      expect(await settle(hookOf(serde), bytes, type, {})).toBe(null)
    }

    expect(stub.requests).toEqual([])
  })

  it('makes no request for a null value to send or to read', async ({ onTestFinished }) => {
    const stub = await startRegistry({ onTestFinished })
    stub.schemas.set(42, FORMATS.avro)
    const serde = registryOn(stub)

    for (const payload of [null, undefined]) {
      const message = { topic: 'orders', metadata: { schemas: { value: 42 } } }
      expect(await settle(serde.beforeSerialization as Hook, payload, 'value', message)).toBe(null)
    }
    expect(await settle(hookOf(serde), null, 'value', {})).toBe(null)

    expect(stub.requests).toEqual([])
  })

  it('fails a send whose schema id the registry does not hold, naming that id', async ({ onTestFinished }) => {
    const stub = await startRegistry({ onTestFinished })
    const serde = registryOn(stub)
    const message = { topic: 'orders', value: ORDER, metadata: { schemas: { value: 999 } } }

    const error = await settle(serde.beforeSerialization as Hook, ORDER, 'value', message)

    expect(error).toBeInstanceOf(ErrKafkaSchemaFetch)
    expect((error as ErrKafkaSchemaFetch).schemaID).toBe(999)
    expect((error as ErrKafkaSchemaFetch).cause).toBeInstanceOf(UserError)
  })

  it('returns no promise from either hook, which the library would settle the record with a second time', async ({
    onTestFinished,
  }) => {
    const stub = await startRegistry({ onTestFinished })
    stub.schemas.set(42, FORMATS.avro)
    const serde = registryOn(stub)
    const returned: unknown[] = []
    const spied =
      (hook: Hook): Hook =>
      (...args) =>
        void returned.push(hook(...args))
    const message = { topic: 'orders', value: ORDER, metadata: { schemas: { value: 42 } } }

    // The first call fetches the schema, the second finds it.
    for (let call = 0; call < 2; call++) {
      await settle(spied(serde.beforeSerialization as Hook), ORDER, 'value', message)
      await settle(spied(hookOf(serde)), encodeJSON(42, ORDER), 'value', {})
    }

    expect(returned).toEqual([undefined, undefined, undefined, undefined])
  })

  it('throws on bytes cut short', async ({ onTestFinished }) => {
    const stub = await startRegistry({ onTestFinished })
    stub.schemas.set(42, FORMATS.avro)
    const serde = registryOn(stub)
    const bytes = (await write(serde, ORDER, 42))!

    for (const cut of [bytes.subarray(0, bytes.length - 1), bytes.subarray(0, 5)]) {
      expect(await settle(hookOf(serde), cut, 'value', {})).toBe(null)
      expect(thrownBy(() => serde.deserializer(cut as never, new Map() as never, {} as never))).toBeInstanceOf(Error)
    }
  })

  it('throws on a value that breaks its JSON schema', async ({ onTestFinished }) => {
    const stub = await startRegistry({ onTestFinished })
    stub.schemas.set(42, FORMATS.json)
    const serde = registryOn(stub)
    const bytes = encodeJSON(42, { id: 'o-1' })

    expect(await settle(hookOf(serde), bytes, 'value', {})).toBe(null)
    const error = thrownBy(() => serde.deserializer(bytes as never, new Map() as never, {} as never))

    expect(error).toBeInstanceOf(UserError)
    expect(error).toMatchObject({ schemaId: 42, phase: 'deserialization' })
  })

  describe('keys', () => {
    const PROTOBUF_KEYS = `syntax = "proto3"; package caffeine.test;
message Envelope { string note = 1; }
message OrderKey { string tenant = 1; int32 id = 2; }`

    const KEY_JSON = JSON.stringify({
      type: 'object',
      properties: { tenant: { type: 'string' }, id: { type: 'integer' } },
      required: ['id'],
    })

    const ORDER_KEY = { tenant: 'a', id: 42 }

    // A key sent: the hook fetches its schema, then the serializer writes it.
    async function writeKey(serde: RegistrySerde, key: unknown, id?: number): Promise<Buffer | undefined> {
      const message = { topic: 'orders', key, metadata: { schemas: { key: id } } }
      const error = await settle(serde.beforeSerialization as Hook, key, 'key', message)
      if (error) {
        throw error
      }
      return serde.keySerializer(key as never, undefined as never, message as never)
    }

    // A key consumed: the hook fetches the schema its bytes name, then the deserializer reads them.
    async function readKey(serde: RegistrySerde, bytes: Buffer): Promise<{ key: unknown; metadata: unknown }> {
      const message: { metadata?: unknown } = {}
      const error = await settle(hookOf(serde), bytes, 'key', message)
      if (error) {
        throw error
      }
      const key = serde.keyDeserializer!(bytes as never, new Map() as never, message as never)
      return { key, metadata: message.metadata }
    }

    it.for([
      [
        'an Avro record',
        {
          schema: JSON.stringify({
            type: 'record',
            name: 'OrderKey',
            fields: [
              { name: 'tenant', type: 'string' },
              { name: 'id', type: 'long' },
            ],
          }),
        },
        ORDER_KEY,
        '026154',
      ],
      ['an Avro string', { schema: '"string"' }, 'o-1', '066f2d31'],
      ['an Avro long', { schema: '"long"' }, 42, '54'],
      ['Avro bytes', { schema: '"bytes"' }, Buffer.from([4, 0x68, 0x69]), '046869'],
      [
        'a JSON object',
        { schemaType: 'JSON', schema: KEY_JSON },
        ORDER_KEY,
        Buffer.from(JSON.stringify(ORDER_KEY)).toString('hex'),
      ],
      ['a Protobuf message', { schemaType: 'PROTOBUF', schema: PROTOBUF_KEYS }, ORDER_KEY, '02020a0161102a'],
    ] as const)(
      'writes %s behind a zero byte and the schema id, as Confluent does, and reads it back',
      async ([, schema, key, payload], { onTestFinished }) => {
        const stub = await startRegistry({ onTestFinished })
        stub.schemas.set(42, schema)
        const serde = registryOn(stub, {
          protobufTypeMapper: (_id, part) => (part === 'key' ? 'caffeine.test.OrderKey' : 'caffeine.test.Envelope'),
        })

        const bytes = (await writeKey(serde, key, 42))!
        const decoded = await readKey(serde, bytes)

        expect(bytes.toString('hex')).toBe(`000000002a${payload}`)
        expect(decoded).toEqual({ key, metadata: { schemas: { key: 42 }, lengths: { key: bytes.length } } })
        expect(stub.requests).toEqual(['/schemas/ids/42'])
      },
    )

    it.for([undefined, 0, Number.NaN])(
      "writes a key sent with no schema id (%s) with the instance's own serializer, with no request",
      async (id, { onTestFinished }) => {
        const stub = await startRegistry({ onTestFinished })

        const bytes = await writeKey(registryOn(stub), 'o-1', id)

        expect(bytes).toEqual(Buffer.from('own:o-1'))
        expect(stub.requests).toEqual([])
      },
    )

    it('writes a null or undefined key as none, and reads an absent key as undefined, with no request', async ({
      onTestFinished,
    }) => {
      const stub = await startRegistry({ onTestFinished })
      stub.schemas.set(42, { schema: '"string"' })
      const serde = registryOn(stub)

      expect(await writeKey(serde, null, 42)).toBe(undefined)
      expect(await writeKey(serde, undefined, 42)).toBe(undefined)
      // The library hands the hook `null` for an absent key, and the deserializer `undefined`.
      expect(await settle(hookOf(serde), null, 'key', {})).toBe(null)
      expect(serde.keyDeserializer!(undefined as never, new Map() as never, {} as never)).toBe(undefined)
      expect(stub.requests).toEqual([])
    })

    it.for([
      ['text', Buffer.from('order-1')],
      ['an empty key', Buffer.alloc(0)],
      ['a zero byte and an id cut short', Buffer.from([0, 0, 0, 42])],
      ['the Java Long 42, whose id reads as 0', Buffer.from([0, 0, 0, 0, 0, 0, 0, 42])],
    ] as const)(
      'refuses %s as a key not in the wire format, with no request',
      async ([, bytes], { onTestFinished }) => {
        const stub = await startRegistry({ onTestFinished })
        const serde = registryOn(stub)

        expect(await settle(hookOf(serde), bytes, 'key', {})).toBe(null)
        const error = thrownBy(() => serde.keyDeserializer!(bytes as never, new Map() as never, {} as never))

        expect(error).toBeInstanceOf(ErrKafkaSchemaFormat)
        expect(stub.requests).toEqual([])
      },
    )

    it('fails the record on an id the registry does not know, and the stream when the registry cannot answer', async ({
      onTestFinished,
    }) => {
      const stub = await startRegistry({ onTestFinished })
      const serde = registryOn(stub)

      await expect(readKey(serde, encodeJSON(999, 1))).rejects.toMatchObject({ missingSchema: 999 })

      stub.answer = () => ({ status: 503, body: '{}' })
      const error = await settle(hookOf(serde), encodeJSON(7, 1), 'key', {})

      expect(error).toBeInstanceOf(ErrKafkaSchemaFetch)
      expect(error).toMatchObject({ schemaID: 7 })
    })

    it('fails a send whose key schema the registry does not hold, naming its id', async ({ onTestFinished }) => {
      const stub = await startRegistry({ onTestFinished })

      const sent = writeKey(registryOn(stub), 'o-1', 999)

      await expect(sent).rejects.toBeInstanceOf(ErrKafkaSchemaFetch)
      await expect(sent).rejects.toMatchObject({ schemaID: 999 })
    })

    it('fails a key that breaks its JSON schema, as the key of its record', async ({ onTestFinished }) => {
      const stub = await startRegistry({ onTestFinished })
      stub.schemas.set(42, { schemaType: 'JSON', schema: KEY_JSON })

      await expect(readKey(registryOn(stub), encodeJSON(42, {}))).rejects.toMatchObject({
        schemaId: 42,
        payloadType: 'key',
      })
    })

    it("leaves the application's registry object as it was, after a key that decodes and one that does not", async ({
      onTestFinished,
    }) => {
      const stub = await startRegistry({ onTestFinished })
      stub.schemas.set(42, { schemaType: 'JSON', schema: KEY_JSON })
      const registry = new ConfluentSchemaRegistry({ url: stub.url, retries: 0 })
      const serde = registrySerde(registry, ownKeySerializer, true)

      await readKey(serde, encodeJSON(42, { id: 1 }))
      await expect(readKey(serde, encodeJSON(42, {}))).rejects.toBeInstanceOf(UserError)

      expect(Object.hasOwn(registry, 'getSchemaId')).toBe(false)
      expect(registry.getSchemaId(encodeJSON(42, 1), 'key')).toBe(undefined)

      const own = (): undefined => undefined
      registry.getSchemaId = own
      const decoded = await readKey(serde, encodeJSON(42, { id: 1 }))

      expect(decoded.key).toEqual({ id: 1 })
      expect(registry.getSchemaId).toBe(own)
    })

    it('answers a mapper that asks the registry about another message while a key is decoded', async ({
      onTestFinished,
    }) => {
      const stub = await startRegistry({ onTestFinished })
      stub.schemas.set(42, { schemaType: 'PROTOBUF', schema: PROTOBUF_KEYS })
      const answers: unknown[] = []
      const registry: ConfluentSchemaRegistry = new ConfluentSchemaRegistry({
        url: stub.url,
        retries: 0,
        protobufTypeMapper: () => {
          const other = { topic: 'orders', metadata: { schemas: { key: 8, value: 7 } } }
          answers.push(registry.getSchemaId(other as never, 'key'), registry.getSchemaId(other as never, 'value'))
          return 'caffeine.test.OrderKey'
        },
      })
      const serde = registrySerde(registry, ownKeySerializer, true)

      const { key } = await readKey(serde, Buffer.from('000000002a02020a0161102a', 'hex'))

      expect(key).toEqual(ORDER_KEY)
      expect(answers).toEqual([8, 7])
    })

    it.for([
      ['neither', { key: (): string => 'k', value: (): string => 'v' }, []],
      ['the key', { value: (): string => 'v' }, [1]],
      ['the value', { key: (): string => 'k' }, [2]],
      ['both', {}, [1, 2]],
    ] as const)(
      'asks for the schemas of what it reads with the registry alone: %s',
      async ([, own, ids], { onTestFinished }) => {
        const stub = await startRegistry({ onTestFinished })
        stub.schemas.set(1, { schema: '"string"' })
        stub.schemas.set(2, { schema: '"string"' })
        const serde = registryOn(stub)

        const hook = serde.beforeDeserialization({
          key: serde.keyDeserializer,
          value: serde.deserializer,
          ...own,
        } as never)

        expect(hook === undefined).toBe(ids.length === 0)
        if (hook !== undefined) {
          await settle(hook as Hook, encodeJSON(1, 'x'), 'key', {})
          await settle(hook as Hook, encodeJSON(2, 'x'), 'value', {})
        }
        expect(stub.requests).toEqual(ids.map(id => `/schemas/ids/${id}`))
      },
    )
  })
})
