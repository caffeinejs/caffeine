import { Console } from 'node:console'
import { generateKeyPairSync } from 'node:crypto'
import { subscribe, unsubscribe } from 'node:diagnostics_channel'
import { EventEmitter, once } from 'node:events'
import { type AddressInfo, connect, createServer, type Socket } from 'node:net'
import { PassThrough, type Readable } from 'node:stream'
import { createSecureContext, createServer as createTLSServer, type TLSSocket } from 'node:tls'
import { inspect } from 'node:util'

import { KiB, MiB } from '@caffeinejs/std/bytes'
import { Millisecond, Second } from '@caffeinejs/std/duration'
import { testTLS, testTLSCertificate } from '@caffeinejs/testing/tls'
import {
  Admin,
  AuthenticationError,
  BufferFullError,
  type ClusterMetadata,
  ConfluentSchemaRegistry,
  Consumer,
  findErrorBy,
  type GroupOptions,
  kOptions,
  instancesChannel,
  MessagesStream,
  MultipleErrors,
  NetworkError,
  noopSerializer,
  ProtocolError,
  ResponseError,
  stringDeserializer,
  stringSerializer,
  TimeoutError,
  UserError,
} from '@platformatic/kafka'
import { afterEach, describe, expect, it, type TestContext, vi } from 'vitest'

import {
  authenticationFailure,
  connectionOptions,
  consumerOptions,
  defaultDeserializers,
  defaultKafkaClients,
  defaultSerializers,
  headerValueDeserializer,
  headerValueSerializer,
  produceOptions,
  producerOptions,
  sendFailure,
} from './clients.js'
import { type KafkaClientOptions, type KafkaFallbackMode, type KafkaSettings, resolveConfig } from './config.js'
import { ErrKafkaAuthentication, ErrKafkaSchemaFetch, ErrKafkaTopicProvisioning } from './errors.js'
import { KafkaClientOwner } from './observability/observability.js'

const PASSWORD = 'clients-test-password'
const PASSPHRASE = 'clients-test-passphrase'

// An encrypted EC key: a real one, since the TLS key is loaded, not passed on as text.
const KEY = generateKeyPairSync('ec', {
  namedCurve: 'prime256v1',
  privateKeyEncoding: { type: 'pkcs8', format: 'pem', cipher: 'aes-256-cbc', passphrase: PASSPHRASE },
  publicKeyEncoding: { type: 'spki', format: 'pem' },
}).privateKey
const KEY_BODY = KEY.split('\n')[1]!

// What `console.dir` prints, with Node's defaults: it skips a custom inspection hook.
function dir(value: unknown): string {
  const out = new PassThrough()
  let printed = ''
  out.on('data', chunk => (printed += String(chunk)))
  new Console(out).dir(value, { depth: Infinity })
  return printed
}

const resolve = (settings: Omit<KafkaSettings, 'brokers'> = {}) =>
  resolveConfig(
    { brokers: '127.0.0.1:9092', ...settings },
    { serializers: defaultSerializers, deserializers: defaultDeserializers },
  )

const config = resolve()

// An instance with a schema registry: its object makes no request until a record names a schema.
const registered = resolve({ schemaRegistry: new ConfluentSchemaRegistry({ url: 'http://127.0.0.1:1' }) })

// The real library consumer, with only its `consume` watched: what matters is the options the adapter hands it.
const consumeWith = async (
  autocommit: boolean | number | undefined,
  { settings = config, fallbackMode = 'earliest' }: { settings?: typeof config; fallbackMode?: KafkaFallbackMode } = {},
) => {
  const consume = vi
    .spyOn(Consumer.prototype, 'consume')
    .mockImplementation(((_options: unknown, callback: (error: null, stream: object) => void) =>
      callback(null, {})) as never)
  const client = defaultKafkaClients.createConsumer(settings, 'clients-test', 'default')
  try {
    await client.consume({ topics: ['t'], autocommit, fallbackMode })
  } finally {
    await client.close(true)
  }
  return consume
}

// The adapter's client and the library consumer it built, which the library announces as it creates it.
function trackedConsumer(settings = config) {
  const created: Array<{ type: string; instance: unknown }> = []
  const collect = (event: unknown): void => {
    created.push(event as (typeof created)[number])
  }
  subscribe(instancesChannel.name, collect)
  let client: ReturnType<typeof defaultKafkaClients.createConsumer>
  try {
    client = defaultKafkaClients.createConsumer(settings, 'clients-test', 'default')
  } finally {
    unsubscribe(instancesChannel.name, collect)
  }
  const consumers = created.filter(event => event.type === 'consumer')
  expect(consumers).toHaveLength(1)
  return { client, consumer: consumers[0]!.instance as EventEmitter & Pick<Consumer, 'assignments' | 'generationId'> }
}

describe('defaultKafkaClients consumer', () => {
  afterEach(() => {
    vi.restoreAllMocks()
  })

  it('hands the library a whole-millisecond autocommit interval, rounded up', async () => {
    const consume = await consumeWith(100.5 * Millisecond)

    expect(consume).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ autocommit: 101 }), expect.any(Function))
  })

  it('hands the library a boolean autocommit as given', async () => {
    const consume = await consumeWith(false)

    expect(consume).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ autocommit: false }),
      expect.any(Function),
    )
  })

  it('hands the library a whole-millisecond commit linger when autocommit is off, and none when it is on', async () => {
    const settings = resolve({ consumer: { commitLinger: 100.5 * Millisecond } })

    const consume = await consumeWith(false, { settings })
    expect(consume.mock.lastCall?.[0]).toHaveProperty('commitLinger', 101)

    await consumeWith(true, { settings })
    expect(consume.mock.lastCall?.[0]).not.toHaveProperty('commitLinger')

    await consumeWith(5 * Second, { settings })
    expect(consume.mock.lastCall?.[0]).not.toHaveProperty('commitLinger')

    // Left out, autocommit is on in the library, and a linger given to its constructor would reach every stream.
    await consumeWith(undefined, { settings })
    expect(consume.mock.lastCall?.[0]).not.toHaveProperty('commitLinger')
    expect(consumerOptions(settings, 'g')).not.toHaveProperty('commitLinger')
  })

  it('hands the library a whole-millisecond fallback duration with the duration mode only', async () => {
    const settings = resolve({ fallbackMode: 'duration', fallbackDuration: 1.5 * Millisecond })

    const consume = await consumeWith(false, { settings, fallbackMode: 'duration' })
    expect(consume.mock.lastCall?.[0]).toHaveProperty('fallbackDuration', 2)

    await consumeWith(false, { settings, fallbackMode: 'earliest' })
    expect(consume.mock.lastCall?.[0]).not.toHaveProperty('fallbackDuration')
  })

  it('starts the library lag monitoring on the topics, with a whole-millisecond interval rounded up', () => {
    const start = vi.spyOn(Consumer.prototype, 'startLagMonitoring').mockReturnValue(undefined)
    const client = defaultKafkaClients.createConsumer(config, 'clients-test', 'default')

    client.startLagMonitoring?.(['t'], 100.5 * Millisecond)

    expect(start).toHaveBeenCalledExactlyOnceWith({ topics: ['t'] }, 101)
    return client.close(true)
  })

  it.each(['consumer:heartbeat:end', 'consumer:group:join', 'consumer:lag:error'] as const)(
    'forwards %s from the consumer under that name, with the group id and the payload as detail',
    event => {
      const { client, consumer } = trackedConsumer()
      const seen: Array<{ groupID: string; detail?: unknown }> = []
      client.on?.(event, payload => seen.push(payload))
      const detail = { groupId: 'clients-test', memberId: 'm1', generationId: 2 }

      consumer.emit(event, detail)

      expect(seen).toHaveLength(1)
      expect(seen[0]!.groupID).toBe('clients-test')
      expect(seen[0]!.detail).toBe(detail)
      return client.close(true)
    },
  )

  it('forwards consumer:rejoin, which the library emits without a payload, with an undefined detail', () => {
    const { client, consumer } = trackedConsumer()
    const seen: unknown[] = []
    client.on?.('consumer:rejoin', payload => seen.push(payload))

    consumer.emit('consumer:rejoin')

    expect(seen).toStrictEqual([{ groupID: 'clients-test', detail: undefined }])
    return client.close(true)
  })

  it.each(['offsetRecovered', 'partitionError', 'fetchError', 'topicDeleted'] as const)(
    'forwards %s from the stream the consumer opens, and subscribes to it on no consumer',
    async event => {
      const stream = new EventEmitter()
      vi.spyOn(Consumer.prototype, 'consume').mockImplementation(((
        _options: unknown,
        callback: (error: null, stream: object) => void,
      ) => callback(null, stream)) as never)
      const { client, consumer } = trackedConsumer()
      const seen: Array<{ groupID: string; detail?: unknown }> = []
      const detail = { event }
      let onConsumer: number

      try {
        client.on?.(event, payload => seen.push(payload))
        await client.consume({ topics: ['t'], fallbackMode: 'earliest' })
        stream.emit(event, detail)
        onConsumer = consumer.listenerCount(event)
      } finally {
        await client.close(true)
      }

      expect(seen).toHaveLength(1)
      expect(seen[0]!.groupID).toBe('clients-test')
      expect(seen[0]!.detail).toBe(detail)
      expect(onConsumer).toBe(0)
    },
  )

  it('reports a lost group membership from the group-lost event and from the consumer error event', () => {
    // The library's own consumer, as it announces every client it creates.
    const created: Array<{ type: string; instance: unknown }> = []
    const collect = (event: unknown): void => {
      created.push(event as (typeof created)[number])
    }
    subscribe(instancesChannel.name, collect)
    let client: ReturnType<typeof defaultKafkaClients.createConsumer>
    try {
      client = defaultKafkaClients.createConsumer(config, 'clients-test', 'default')
    } finally {
      unsubscribe(instancesChannel.name, collect)
    }
    const consumers = created.filter(event => event.type === 'consumer')
    expect(consumers).toHaveLength(1)
    const consumer = consumers[0]!.instance as EventEmitter
    const seen: Array<{ groupID: string; error?: unknown }> = []
    client.on?.('lost', payload => seen.push(payload))
    const lost = new Error('join failed')
    const raised = new Error('heartbeat rejoin failed')

    consumer.emit('consumer:group:lost', {
      groupId: 'clients-test',
      memberId: null,
      generationId: 3,
      error: lost,
      operation: 'joinGroup',
    })
    consumer.emit('error', raised)

    expect(seen).toHaveLength(2)
    expect(seen.map(payload => payload.groupID)).toEqual(['clients-test', 'clients-test'])
    expect(seen[0]!.error).toBe(lost)
    expect(seen[1]!.error).toBe(raised)
    return client.close(true)
  })

  it('reports what the consumer is assigned at each rebalance, which the library event leaves out', () => {
    const { client, consumer } = trackedConsumer()
    const seen: unknown[] = []
    client.on?.('assignments', payload => seen.push(payload))
    const assignments = [{ topic: 't', partitions: [1] }]
    Object.assign(consumer, { generationId: 2, assignments })

    consumer.emit('consumer:group:rebalance', { groupId: 'clients-test' })

    expect(seen).toEqual([{ groupID: 'clients-test', detail: { generationId: 2, assignments } }])
    return client.close(true)
  })

  const brokerAssigned = resolve({ consumer: { groupProtocol: 'consumer' } })
  const gained = [{ topic: 't', partitions: [1] }]
  const atEpoch = (epoch: number) => vi.spyOn(Consumer.prototype, 'memberEpoch', 'get').mockReturnValue(epoch)

  it('reports a new assignment of the consumer protocol once, when the heartbeat that follows it starts', () => {
    atEpoch(7)
    const { client, consumer } = trackedConsumer(brokerAssigned)
    const seen: unknown[] = []
    client.on?.('assignments', payload => seen.push(payload))

    consumer.assignments = gained
    consumer.emit('consumer:heartbeat:start')
    consumer.emit('consumer:heartbeat:start')

    expect(seen).toEqual([{ groupID: 'clients-test', detail: { generationId: 7, assignments: gained } }])

    consumer.assignments = []
    consumer.emit('consumer:heartbeat:start')

    expect(seen).toHaveLength(2)
    expect(seen[1]).toEqual({ groupID: 'clients-test', detail: { generationId: 7, assignments: [] } })
    return client.close(true)
  })

  it('reports nothing at the rebalance event of the consumer protocol, whose assignments are still the old ones', () => {
    const { client, consumer } = trackedConsumer(brokerAssigned)
    const seen: unknown[] = []
    client.on?.('assignments', payload => seen.push(payload))

    consumer.assignments = gained
    consumer.emit('consumer:group:rebalance', { groupId: 'clients-test' })

    expect(seen).toEqual([])
    return client.close(true)
  })

  it('reports an assignment when the stream has its offsets, before it reads the partition', async () => {
    atEpoch(7)
    const stream = new EventEmitter()
    vi.spyOn(Consumer.prototype, 'consume').mockImplementation(((
      _options: unknown,
      callback: (error: null, stream: object) => void,
    ) => callback(null, stream)) as never)
    const { client, consumer } = trackedConsumer(brokerAssigned)
    const seen: unknown[] = []

    try {
      client.on?.('assignments', payload => seen.push(payload))
      await client.consume({ topics: ['t'], fallbackMode: 'earliest' })
      consumer.assignments = gained
      stream.emit('offsets')
      // What the library stamps on the first record it reads next.
      expect(consumer.generationId).toBe(7)
    } finally {
      await client.close(true)
    }

    expect(seen).toEqual([{ groupID: 'clients-test', detail: { generationId: 7, assignments: gained } }])
  })

  it('has the library stamp the records of the consumer protocol with the member epoch', () => {
    const epoch = atEpoch(7)
    const { client, consumer } = trackedConsumer(brokerAssigned)
    const seen: unknown[] = []
    client.on?.('assignments', payload => seen.push(payload))

    consumer.assignments = gained
    consumer.emit('consumer:heartbeat:start')

    expect(consumer.generationId).toBe(7)

    epoch.mockReturnValue(8)
    consumer.emit('consumer:heartbeat:start')

    expect(consumer.generationId).toBe(8)
    expect(seen).toHaveLength(1)
    return client.close(true)
  })

  it.each(['UNKNOWN_MEMBER_ID', 'FENCED_INSTANCE_ID'])(
    'reports a consumer-protocol member the broker refuses with %s as lost',
    id => {
      const { client, consumer } = trackedConsumer(brokerAssigned)
      const seen: Array<{ groupID: string; error?: unknown }> = []
      client.on?.('lost', payload => seen.push(payload))
      const error = new ProtocolError(id)

      consumer.emit('consumer:heartbeat:error', { error })
      // The library joins again by itself from this one.
      consumer.emit('consumer:heartbeat:error', { error: new ProtocolError('FENCED_MEMBER_EPOCH') })

      expect(seen).toHaveLength(1)
      expect(seen[0]!.groupID).toBe('clients-test')
      expect(seen[0]!.error).toBe(error)
      return client.close(true)
    },
  )

  it.each([
    ['UNKNOWN_MEMBER_ID', 25],
    ['FENCED_INSTANCE_ID', 82],
  ])('finds %s inside the response error of a refused heartbeat', (_id, code) => {
    const { client, consumer } = trackedConsumer(brokerAssigned)
    const seen: Array<{ groupID: string; error?: unknown }> = []
    client.on?.('lost', payload => seen.push(payload))
    const error = new ResponseError(68, 1, { '/': [code, null] }, { errorCode: code })

    consumer.emit('consumer:heartbeat:error', { error })

    expect(seen).toHaveLength(1)
    expect(seen[0]!.error).toBe(error)
    return client.close(true)
  })

  it('leaves a heartbeat that failed on the network to the library', () => {
    const { client, consumer } = trackedConsumer(brokerAssigned)
    const seen: unknown[] = []
    client.on?.('lost', payload => seen.push(payload))

    consumer.emit('consumer:heartbeat:error', { error: new MultipleErrors('failed', [new NetworkError('reset')]) })
    consumer.emit('consumer:heartbeat:error', { error: new Error('of the application') })

    expect(seen).toEqual([])
    return client.close(true)
  })

  it('reports a partition the consumer protocol takes away and gives back, at the epoch it came back in', () => {
    const epoch = atEpoch(0)
    const { client, consumer } = trackedConsumer(brokerAssigned)
    const seen: unknown[] = []
    client.on?.('assignments', payload => seen.push(payload.detail))

    // The heartbeat that joins the group: nothing is known of its assignment yet.
    consumer.emit('consumer:heartbeat:start')
    expect(seen).toEqual([])

    for (const [memberEpoch, assignments] of [
      [5, gained],
      [0, []],
      [7, [{ topic: 't', partitions: [1] }]],
    ] as const) {
      epoch.mockReturnValue(memberEpoch)
      consumer.assignments = assignments as unknown as Consumer['assignments']
      consumer.emit('consumer:heartbeat:start')
    }

    expect(seen).toEqual([
      { generationId: 5, assignments: gained },
      { generationId: 0, assignments: [] },
      { generationId: 7, assignments: gained },
    ])
    expect(consumer.generationId).toBe(7)
    return client.close(true)
  })

  it('leaves a refused heartbeat to the library with the classic protocol', () => {
    const { client, consumer } = trackedConsumer()
    const seen: unknown[] = []
    client.on?.('lost', payload => seen.push(payload))

    consumer.emit('consumer:heartbeat:error', { error: new ProtocolError('UNKNOWN_MEMBER_ID') })
    consumer.emit('consumer:heartbeat:error', { error: new ProtocolError('FENCED_INSTANCE_ID') })

    expect(seen).toEqual([])
    return client.close(true)
  })

  it('consumes with the fixed header codec, whatever the key and value deserializers', async () => {
    const consume = await consumeWith(false)

    const [options] = consume.mock.calls[0] as [{ deserializers: Record<string, unknown> }]
    expect(options.deserializers.headerValue).toBe(headerValueDeserializer)
  })

  it('hands the library the registry hook of the instance, with the header codec unchanged', async () => {
    const consume = vi
      .spyOn(Consumer.prototype, 'consume')
      .mockImplementation(((_options: unknown, callback: (error: null, stream: object) => void) =>
        callback(null, {})) as never)
    const client = defaultKafkaClients.createConsumer(registered, 'clients-test', 'default')
    const hook = registered.registry!.beforeDeserialization(registered.deserializers)!
    try {
      await client.consume({
        topics: ['t'],
        beforeDeserialization: hook,
        fallbackMode: 'earliest',
      })
    } finally {
      await client.close(true)
    }

    const [options] = consume.mock.calls[0] as [
      { beforeDeserialization: unknown; deserializers: Record<string, unknown> },
    ]
    expect(options.beforeDeserialization).toBe(hook)
    expect(options.deserializers.headerKey).toBe(stringDeserializer)
    expect(options.deserializers.headerValue).toBe(headerValueDeserializer)
  })

  it('hands the library no hook when the listener gives none', async () => {
    const consume = await consumeWith(false)

    const [options] = consume.mock.calls[0] as [object]
    expect(options).not.toHaveProperty('beforeDeserialization')
  })

  it('rejects with the error the library gives when it cannot consume', async () => {
    const refused = new NetworkError('Connection to 127.0.0.1:9092 failed.')
    vi.spyOn(Consumer.prototype, 'consume').mockImplementation(((_options: unknown, callback: (error: Error) => void) =>
      callback(refused)) as never)
    const client = defaultKafkaClients.createConsumer(config, 'clients-test', 'default')

    try {
      await expect(client.consume({ topics: ['t'], fallbackMode: 'earliest' })).rejects.toBe(refused)
    } finally {
      await client.close(true)
    }
  })

  // Calls the assigner of the consumer's options, as the library does for the leader of a group.
  const assign = (consumer: Consumer): unknown =>
    (consumer[kOptions] as GroupOptions).partitionAssigner!('m', new Map(), new Set(), {} as ClusterMetadata)

  it('fails the consumer with what its partition assigner throws while it joins, and closes the stream', async () => {
    const thrown = new Error('the assigner broke')
    const settings = resolve({
      consumer: {
        partitionAssigner: () => {
          throw thrown
        },
      },
    })
    const close = vi.fn(() => Promise.resolve())
    vi.spyOn(Consumer.prototype, 'consume').mockImplementation(function (
      this: Consumer,
      _options: unknown,
      callback: (error: null, stream: object) => void,
    ) {
      expect(assign(this)).toEqual([])
      callback(null, { on: () => undefined, close })
    } as never)
    const client = defaultKafkaClients.createConsumer(settings, 'clients-test', 'default')

    await expect(client.consume({ topics: ['t'], fallbackMode: 'earliest' })).rejects.toBe(thrown)

    expect(close).toHaveBeenCalledOnce()
    await client.close(true)
  })

  it('fails the stream it reads with what its partition assigner throws during a rebalance', async () => {
    const thrown = new Error('the assigner broke')
    const assignments = [{ memberId: 'm', assignments: new Map() }]
    let broken = false
    const settings = resolve({
      consumer: {
        partitionAssigner: () => {
          if (broken) {
            throw thrown
          }
          return assignments
        },
      },
    })
    const destroy = vi.fn()
    const consume = vi.spyOn(Consumer.prototype, 'consume').mockImplementation(function (
      this: Consumer,
      _options: unknown,
      callback: (error: null, stream: object) => void,
    ) {
      expect(assign(this)).toBe(assignments)
      callback(null, { on: () => undefined, destroy })
    } as never)
    const client = defaultKafkaClients.createConsumer(settings, 'clients-test', 'default')
    await client.consume({ topics: ['t'], fallbackMode: 'earliest' })
    expect(destroy).not.toHaveBeenCalled()

    broken = true

    expect(assign(consume.mock.contexts[0] as Consumer)).toEqual([])
    expect(destroy).toHaveBeenCalledOnce()
    expect(destroy.mock.calls[0]![0]).toBe(thrown)
    await client.close(true)
  })

  it('ends without an error the stream of a consumer closed while it joined its group', async () => {
    // The library's race: a stop closes the consumer during its group join, and the join still hands over a stream.
    vi.spyOn(Consumer.prototype, 'consume').mockImplementation(function (
      this: Consumer,
      options: unknown,
      callback?: (error: Error | null, stream: unknown) => void,
    ) {
      void this.close(true)
      const stream = new MessagesStream(this, options as never)
      if (callback === undefined) {
        return Promise.resolve(stream)
      }
      callback(null, stream)
      return undefined
    } as never)
    const client = defaultKafkaClients.createConsumer(config, 'clients-test', 'default')

    const stream = (await client.consume({ topics: ['t'], fallbackMode: 'earliest' })) as unknown as Readable
    if (!stream.closed) {
      await once(stream, 'close')
    }

    expect(stream.errored).toBe(null)
  })
})

describe('client options', () => {
  const secured = resolve({
    sasl: { mechanism: 'SCRAM-SHA-256', username: 'u', password: PASSWORD },
    tls: { ca: 'ca-text' },
    clientId: 'svc',
  })

  it('tags each consumer with its instance and its group', async () => {
    const created: Array<{ type: string; instance: { context: unknown } }> = []
    const collect = (event: unknown): void => {
      created.push(event as (typeof created)[number])
    }
    subscribe(instancesChannel.name, collect)
    try {
      const consumer = defaultKafkaClients.createConsumer(config, 'g1', 'orders')
      await consumer.close(true)
    } finally {
      unsubscribe(instancesChannel.name, collect)
    }

    const consumers = created.filter(event => event.type === 'consumer')
    expect(consumers).toHaveLength(1)
    expect(consumers[0]!.instance.context).toBeInstanceOf(KafkaClientOwner)
    expect(consumers[0]!.instance.context).toStrictEqual(new KafkaClientOwner('orders', 'g1'))
  })

  it('shares one connection shape across producer, consumer and admin', () => {
    const shared = connectionOptions(secured)

    expect(shared).toMatchObject({
      clientId: 'svc',
      bootstrapBrokers: ['127.0.0.1:9092'],
      sasl: { mechanism: 'SCRAM-SHA-256', username: 'u' },
      tls: { ca: 'ca-text' },
    })
    for (const options of [producerOptions(secured), consumerOptions(secured, 'g')]) {
      expect(options.sasl).toBe(shared.sasl)
      expect(options.tls).toBe(shared.tls)
    }
  })

  it('hands the producer the send hook of the registry, and none without one', () => {
    expect(producerOptions(registered).beforeSerialization).toBe(registered.registry!.beforeSerialization)
    expect(producerOptions(config)).not.toHaveProperty('beforeSerialization')
  })

  it('keeps the header codec of the producer when the instance has a registry', () => {
    const { serializers } = producerOptions(registered)

    expect(serializers?.headerKey).toBe(stringSerializer)
    expect(serializers?.headerValue).toBe(headerValueSerializer)
    expect(serializers?.key).toBe(registered.serializers.key)
    expect(serializers?.value).toBe(registered.registry!.serializer)
  })

  it('rounds durations up to whole milliseconds', () => {
    const tuned = resolve({
      producer: { linger: 100.5 * Millisecond },
      consumer: {
        heartbeatInterval: 100.5 * Millisecond,
        sessionTimeout: 200.5 * Millisecond,
        rebalanceTimeout: 300.5 * Millisecond,
        fetchMaxWait: 400.5 * Millisecond,
      },
    })

    expect(producerOptions(tuned).linger).toBe(101)
    expect(consumerOptions(tuned, 'g')).toMatchObject({
      heartbeatInterval: 101,
      sessionTimeout: 201,
      rebalanceTimeout: 301,
      maxWaitTime: 401,
    })
  })

  it('hands the library durations in milliseconds', () => {
    expect(consumerOptions(resolve({ consumer: { sessionTimeout: 45 * Second } }), 'g')).toMatchObject({
      sessionTimeout: 45_000,
    })
  })

  it.each([
    ['neither is set', {}, {}],
    ['fetchMaxWait is set', { fetchMaxWait: 200 * Second }, { maxWaitTime: 200_000 }],
    ['rebalanceTimeout is set', { rebalanceTimeout: 200 * Second }, { rebalanceTimeout: 200_000 }],
    [
      'both are set',
      { fetchMaxWait: 200 * Second, rebalanceTimeout: 200 * Second },
      { maxWaitTime: 200_000, rebalanceTimeout: 200_000 },
    ],
  ])(
    'leaves the request timeout to the library, which adds the broker wait to a fetch and a join itself, when %s',
    (_case, consumer, expected) => {
      const options = consumerOptions(resolve({ consumer }), 'g')

      expect(options).toMatchObject(expected)
      expect(Object.keys(options)).not.toContain('requestTimeout')
    },
  )

  it('still hands the clients every secret: the password through a function, the key in a secure context', () => {
    const keyed = connectionOptions(
      resolve({
        sasl: { mechanism: 'PLAIN', username: 'u', password: PASSWORD },
        tls: { key: KEY, passphrase: PASSPHRASE },
      }),
    )

    const password = keyed.sasl?.password
    expect(typeof password).toBe('function')
    expect((password as () => string)()).toBe(PASSWORD)
    expect(keyed.tls?.secureContext).toBeDefined()
  })

  const bundle = testTLS()
  const tlsInputs = [
    ['a key and its passphrase', { key: KEY, passphrase: PASSPHRASE }, [PASSPHRASE, KEY_BODY]],
    [
      'a secure context given beside the key, its passphrase and a pfx',
      {
        secureContext: createSecureContext({ key: KEY, passphrase: PASSPHRASE }),
        key: KEY,
        passphrase: PASSPHRASE,
        pfx: Buffer.from('pfx-marker'),
      },
      [PASSPHRASE, KEY_BODY, 'pfx-marker'],
    ],
    [
      'a PEM bundle given as both key and cert',
      { key: `${bundle.key}\n${bundle.cert}`, cert: `${bundle.key}\n${bundle.cert}` },
      [bundle.key.split('\n')[1]!],
    ],
  ] as const

  it.each(tlsInputs)(
    'prints no secret from the producer the KafkaProducer exposes, even with console.dir, given %s',
    async (_name, tls, secrets) => {
      const keyed = resolve({ sasl: { mechanism: 'PLAIN', username: 'u', password: PASSWORD }, tls })
      const producer = defaultKafkaClients.createProducer(keyed)
      try {
        for (const printed of [dir(producer), inspect(producer, { depth: Infinity, showHidden: true })]) {
          expect(printed).not.toContain(PASSWORD)
          for (const secret of secrets) {
            expect(printed).not.toContain(secret)
          }
        }
      } finally {
        await producer.close(true)
      }
    },
  )

  it('passes sizes as bytes', () => {
    const tuned = resolve({
      producer: { maxBatchSize: 64 * KiB },
      consumer: { fetchMinSize: 1 * KiB, fetchMaxSize: 8 * MiB, fetchMaxPartitionSize: 2 * MiB },
    })

    expect(producerOptions(tuned).batchMaxBytes).toBe(65_536)
    expect(consumerOptions(tuned, 'g')).toMatchObject({
      minBytes: 1024,
      maxBytes: 8_388_608,
      maxBytesPerPartition: 2_097_152,
    })
  })

  it('hands the producer its retries, and its retry delay and send timeout in whole milliseconds', () => {
    const tuned = resolve({
      producer: { retries: 7, retryDelay: 100.5 * Millisecond, sendTimeout: 2000.5 * Millisecond },
    })

    expect(producerOptions(tuned)).toMatchObject({ retries: 7, retryDelay: 101, sendTimeout: 2001 })
  })

  it.each([true, false])('hands the library a boolean retries as it is: %s', retries => {
    expect(producerOptions(resolve({ producer: { retries } })).retries).toBe(retries)
  })

  it("builds the producer with the instance's acks", () => {
    expect(producerOptions(resolve({ producer: { acks: 'leader', idempotent: false } })).acks).toBe(1)
    expect(producerOptions(config).acks).toBe(-1)
  })

  it("produceOptions converts each option it is given, acks to the library's number and sendTimeout to whole milliseconds rounded up", () => {
    expect(
      produceOptions({
        acks: 'leader',
        compression: 'gzip',
        sendTimeout: 1.5 * Millisecond,
        autocreateTopics: true,
        repeatOnStaleMetadata: false,
        idempotent: false,
      }),
    ).toEqual({
      acks: 1,
      compression: 'gzip',
      sendTimeout: 2,
      autocreateTopics: true,
      repeatOnStaleMetadata: false,
      idempotent: false,
    })
  })

  it('produceOptions leaves out what is not set', () => {
    expect(produceOptions({})).toStrictEqual({})
  })

  it('hands a consumer its topic creation, fetch recovery, isolation level, buffer, stall and leave settings, and the producer none', () => {
    const settings = {
      autocreateTopics: true,
      fetchErrorBackoff: 250.5 * Millisecond,
      recoverFetchErrors: true,
      isolationLevel: 'read_uncommitted',
      highWaterMark: 256,
      heartbeatStallTimeout: 30_000.5 * Millisecond,
      leaveGroupTimeout: 0,
    } as const
    const tuned = resolve({ consumer: settings })

    expect(consumerOptions(tuned, 'g')).toMatchObject({
      autocreateTopics: true,
      fetchErrorBackoff: 251,
      recoverFetchErrors: true,
      isolationLevel: 0,
      highWaterMark: 256,
      heartbeatStallTimeout: 30_001,
      leaveGroupTimeout: 0,
    })
    for (const key of Object.keys(settings)) {
      expect(Object.keys(producerOptions(tuned))).not.toContain(key)
    }
    expect(consumerOptions(resolve({ consumer: { isolationLevel: 'read_committed' } }), 'g').isolationLevel).toBe(1)
  })

  it('rounds a leave timeout under a millisecond up, so only 0 skips the leave request', () => {
    const options = consumerOptions(resolve({ consumer: { leaveGroupTimeout: 0.5 * Millisecond } }), 'g')

    expect(options.leaveGroupTimeout).toBe(1)
  })

  it('hands a consumer its rebalance settings, and the producer none', () => {
    const tuned = resolve({ consumer: { keepPositionsOnRebalance: true, waitForPendingCommitsOnRebalance: true } })

    expect(consumerOptions(tuned, 'g')).toMatchObject({
      keepPositionsOnRebalance: true,
      waitForPendingCommitsOnRebalance: true,
    })
    expect(Object.keys(producerOptions(tuned))).not.toContain('keepPositionsOnRebalance')
    expect(Object.keys(producerOptions(tuned))).not.toContain('waitForPendingCommitsOnRebalance')
  })

  it('keeps a rebalance that waits for commits within the session, unless rebalanceTimeout is set', () => {
    const rebalanceTimeoutWith = (settings: { sessionTimeout?: number; rebalanceTimeout?: number }) =>
      consumerOptions(resolve({ consumer: { waitForPendingCommitsOnRebalance: true, ...settings } }), 'g')
        .rebalanceTimeout

    expect(rebalanceTimeoutWith({})).toBe(60_000)
    expect(rebalanceTimeoutWith({ sessionTimeout: 45 * Second })).toBe(45_000)
    expect(rebalanceTimeoutWith({ rebalanceTimeout: 90 * Second })).toBe(90_000)
  })

  it('hands a consumer its group membership settings, and the producer none', () => {
    const functions = {
      partitionAssigner: () => [],
      partitionAssignerTopicsSelector: () => [],
      protocolsMetadata: () => Buffer.alloc(0),
    }
    const assignmentUserData = Buffer.from('rack-1')
    const protocols = [
      { name: 'cooperative-sticky', version: 3 },
      { name: 'roundrobin', version: 1, metadata: 'rack-1' },
    ]
    const tuned = resolve({
      consumer: {
        groupInstanceId: 'pod-0',
        protocols,
        ...functions,
        assignmentUserData,
        groupLostRejoinDelay: 250.5 * Millisecond,
      },
    })

    const options = consumerOptions(tuned, 'g')

    expect(options).toMatchObject({ groupInstanceId: 'pod-0', groupLostRejoinDelay: 251 })
    // The library types these on one side of a union of the two group protocols.
    const classic = options as GroupOptions
    expect(classic.protocols).toEqual(protocols)
    expect(classic.partitionAssigner).toBe(functions.partitionAssigner)
    expect(classic.partitionAssignerTopicsSelector).toBe(functions.partitionAssignerTopicsSelector)
    expect(classic.protocolsMetadata).toBe(functions.protocolsMetadata)
    expect(classic.assignmentUserData).toBe(assignmentUserData)
    for (const key of Object.keys(tuned.consumer)) {
      expect(Object.keys(producerOptions(tuned))).not.toContain(key)
    }
  })

  it.each([false, true])('refuses an empty instance id when it creates a consumer, with strict %s', strict => {
    const empty = resolve({ client: { strict }, consumer: { groupInstanceId: '' } })

    expect(() => defaultKafkaClients.createConsumer(empty, 'g', 'default')).toThrow(UserError)
  })

  it('hands the consumers and the admin client the client retries, and the producer its own', () => {
    const tuned = resolve({ client: { retries: 7, retryDelay: 250.5 * Millisecond } })

    expect(consumerOptions(tuned, 'g')).toMatchObject({ retries: 7, retryDelay: 251 })
    expect(connectionOptions(tuned)).toMatchObject({ retries: 7, retryDelay: 251 })
    expect(producerOptions(tuned)).toMatchObject({ retries: 3, retryDelay: 251 })

    const own = resolve({
      client: { retries: 7, retryDelay: 250.5 * Millisecond },
      producer: { retryDelay: 100 * Millisecond },
    })
    expect(producerOptions(own).retryDelay).toBe(100)
  })

  it('leaves unset tuning to the library', () => {
    const producer = producerOptions(config)
    const consumer = consumerOptions(config, 'g')

    expect(Object.keys(producer)).not.toContain('linger')
    expect(Object.keys(producer)).not.toContain('batchMaxBytes')
    expect(Object.keys(producer)).not.toContain('retryDelay')
    expect(Object.keys(producer)).not.toContain('sendTimeout')
    for (const key of [
      'sessionTimeout',
      'rebalanceTimeout',
      'heartbeatInterval',
      'maxWaitTime',
      'minBytes',
      'keepPositionsOnRebalance',
      'waitForPendingCommitsOnRebalance',
      'commitLinger',
    ]) {
      expect(Object.keys(consumer)).not.toContain(key)
    }
    expect(Object.keys(consumer)).not.toContain('retries')
    expect(Object.keys(consumer)).not.toContain('retryDelay')
    for (const key of [
      'autocreateTopics',
      'fetchErrorBackoff',
      'recoverFetchErrors',
      'isolationLevel',
      'highWaterMark',
      'heartbeatStallTimeout',
      'leaveGroupTimeout',
      'repeatOnStaleMetadata',
      'maxBufferedMessages',
      'maxBufferedBytes',
      'orderedSends',
      'clientRack',
      'checkCrcs',
      'timeout',
      'connectTimeout',
      'requestTimeout',
      'maxInflights',
      'maxResponseBytes',
      'keepAlive',
      'connectionsMaxIdle',
      'handleBackPressure',
      'metadataMaxAge',
      'knownBrokersMaxAge',
      'maxAbsentKnownBrokers',
      'maxRetryErrors',
      'strict',
      'socketFactory',
      'metrics',
      'apiVersions',
      'tlsServerName',
      'groupInstanceId',
      'protocols',
      'partitionAssigner',
      'partitionAssignerTopicsSelector',
      'protocolsMetadata',
      'assignmentUserData',
      'groupLostRejoinDelay',
      'groupProtocol',
      'groupRemoteAssignor',
    ]) {
      expect(Object.keys(producer)).not.toContain(key)
      expect(Object.keys(consumer)).not.toContain(key)
    }
  })

  it("hands every client the shared settings under the library's names, in whole milliseconds", () => {
    const socketFactory: NonNullable<KafkaClientOptions['socketFactory']> = () => new PassThrough()
    const metrics = {} as NonNullable<KafkaClientOptions['metrics']>
    const apiVersions = { 0: 9 }
    const tuned = resolve({
      client: {
        timeout: 100.5 * Millisecond,
        connectTimeout: 200.5 * Millisecond,
        requestTimeout: 300.5 * Millisecond,
        maxInflights: 2,
        maxResponseSize: 8 * MiB,
        keepAlive: { initialDelay: 30 * Second, interval: 1700.5 * Millisecond, count: 3 },
        connectionsMaxIdle: 400.5 * Millisecond,
        handleBackPressure: true,
        metadataMaxAge: 500.5 * Millisecond,
        knownBrokersMaxAge: 600.5 * Millisecond,
        maxAbsentKnownBrokers: 4,
        maxRetryErrors: 6,
        strict: true,
        socketFactory,
        metrics,
        apiVersions,
      },
    })
    const expected = {
      timeout: 101,
      connectTimeout: 201,
      requestTimeout: 301,
      maxInflights: 2,
      maxResponseBytes: 8_388_608,
      keepAlive: { initialDelay: 30_000, interval: 1701, count: 3 },
      connectionsMaxIdle: 401,
      handleBackPressure: true,
      metadataMaxAge: 501,
      knownBrokersMaxAge: 601,
      maxAbsentKnownBrokers: 4,
      maxRetryErrors: 6,
      strict: true,
    }

    for (const options of [producerOptions(tuned), consumerOptions(tuned, 'g'), connectionOptions(tuned)]) {
      expect(options).toMatchObject(expected)
      expect(options.socketFactory).toBe(socketFactory)
      expect(options.metrics).toBe(metrics)
      expect(options.apiVersions).toBe(apiVersions)
    }
  })

  it('hands the producer its topic creation, buffer and ordering settings', () => {
    const tuned = resolve({
      producer: {
        autocreateTopics: true,
        repeatOnStaleMetadata: false,
        maxBufferedMessages: 100,
        maxBufferedSize: 4 * MiB,
        orderedSends: true,
      },
    })

    expect(producerOptions(tuned)).toMatchObject({
      autocreateTopics: true,
      repeatOnStaleMetadata: false,
      maxBufferedMessages: 100,
      maxBufferedBytes: 4_194_304,
      orderedSends: true,
    })
  })

  it('hands a consumer its rack and its checksum check, and the producer neither', () => {
    const tuned = resolve({ consumer: { clientRack: 'rack-1', checkCrcs: true } })

    expect(consumerOptions(tuned, 'g')).toMatchObject({ clientRack: 'rack-1', checkCrcs: true })
    expect(Object.keys(producerOptions(tuned))).not.toContain('clientRack')
    expect(Object.keys(producerOptions(tuned))).not.toContain('checkCrcs')
  })

  it('hands a consumer its group protocol and remote assignor, and the producer neither', () => {
    const tuned = resolve({ consumer: { groupProtocol: 'consumer', groupRemoteAssignor: 'range' } })

    expect(consumerOptions(tuned, 'g')).toMatchObject({ groupProtocol: 'consumer', groupRemoteAssignor: 'range' })
    expect(Object.keys(producerOptions(tuned))).not.toContain('groupProtocol')
    expect(Object.keys(producerOptions(tuned))).not.toContain('groupRemoteAssignor')
  })

  it('creates a consumer of the consumer protocol in strict mode', async () => {
    const strict = resolve({
      client: { strict: true },
      consumer: { groupProtocol: 'consumer', groupRemoteAssignor: 'range' },
    })

    const { client, consumer } = trackedConsumer(strict)

    expect((consumer as Consumer)[kOptions]).toMatchObject({
      strict: true,
      groupProtocol: 'consumer',
      groupRemoteAssignor: 'range',
    })
    await client.close(true)
  })

  it('refuses a group protocol the library does not have', () => {
    const unknown = resolve({ consumer: { groupProtocol: 'next' as never } })

    expect(() => defaultKafkaClients.createConsumer(unknown, 'g', 'default')).toThrow(UserError)
  })

  it.each(['kafka.internal', false])('hands every client the TLS server name %s', tlsServerName => {
    const named = resolve({ tls: true, tlsServerName })

    for (const options of [producerOptions(named), consumerOptions(named, 'g'), connectionOptions(named)]) {
      expect(options.tlsServerName).toBe(tlsServerName)
    }
  })

  it('creates a consumer and an admin client in strict mode', async () => {
    const strict = resolve({
      client: { strict: true, keepAlive: { initialDelay: 30 * Second }, retries: 2, retryDelay: 1 * Second },
      consumer: {
        clientRack: 'rack-1',
        checkCrcs: true,
        autocreateTopics: true,
        fetchErrorBackoff: 250 * Millisecond,
        recoverFetchErrors: true,
        isolationLevel: 'read_uncommitted',
        highWaterMark: 256,
        heartbeatStallTimeout: 30 * Second,
        leaveGroupTimeout: 5 * Second,
        keepPositionsOnRebalance: true,
        waitForPendingCommitsOnRebalance: true,
        groupInstanceId: 'pod-0',
        protocols: [{ name: 'cooperative-sticky', version: 3 }],
        partitionAssigner: () => [],
        partitionAssignerTopicsSelector: () => [],
        protocolsMetadata: () => Buffer.alloc(0),
        assignmentUserData: Buffer.from('rack-1'),
        groupLostRejoinDelay: 5 * Second,
      },
    })
    const consumer = defaultKafkaClients.createConsumer(strict, 'g', 'default')
    const admin = defaultKafkaClients.createAdmin!(strict)
    await consumer.close(true)
    await admin.close()

    // Past the start-up check, only the library's strict mode refuses a client id with a space.
    const refused = { ...resolve({ client: { strict: true } }), clientId: 'two words' }
    expect(() => defaultKafkaClients.createConsumer(refused, 'g', 'default')).toThrow(UserError)
    expect(() => defaultKafkaClients.createAdmin!(refused)).toThrow(UserError)
  })

  it('sends a record in strict mode, which refuses only one without a value', async () => {
    const strict = resolveConfig(
      {
        brokers: '127.0.0.1:1',
        client: { strict: true, connectTimeout: 200 * Millisecond },
        producer: { idempotent: false, retries: 0 },
      },
      { serializers: { key: stringSerializer, value: noopSerializer }, deserializers: defaultDeserializers },
    )
    const producer = defaultKafkaClients.createProducer(strict)
    const send = (value: Buffer | undefined) =>
      producer.send({ messages: [{ topic: 't', value, key: undefined, headers: undefined }], acks: 1 })
    try {
      const unreachable = await send(Buffer.from('v')).catch((error: unknown) => error)
      expect(findErrorBy(unreachable as Error, 'code', 'PLT_KFK_NETWORK')).not.toBe(null)
      expect(findErrorBy(unreachable as Error, 'code', 'PLT_KFK_USER')).toBe(null)

      await expect(send(undefined)).rejects.toMatchObject({ code: 'PLT_KFK_USER' })
    } finally {
      await producer.close(true)
    }
  })

  it('gives the idempotent producer three retries, so a send in an outage rejects', () => {
    expect(producerOptions(config)).toMatchObject({ idempotent: true, retries: 3, compression: 'none' })
  })

  it('puts a keyed record on the partition the Java client picks', () => {
    // The Java client's own test gives murmur2("21") as -973932308, and toPositive of it is this number. The library's
    // default partitioner answers 3321034988.
    const partition = producerOptions(config).partitioner!({ topic: 't' }, Buffer.from('21'), { metadata: undefined })

    expect(partition).toBe(1_173_551_340)
  })

  it("spreads records without a key over a topic's partitions, each topic and each producer from its own start", () => {
    const a = producerOptions(config).partitioner!
    const b = producerOptions(config).partitioner!
    const context = { metadata: undefined }

    expect([a({ topic: 't' }, undefined, context), a({ topic: 't' }, undefined, context)]).toEqual([0, 1])
    expect(a({ topic: 't' }, undefined, context)).toBe(2)
    expect(a({ topic: 'u' }, undefined, context)).toBe(0)
    expect(b({ topic: 't' }, undefined, context)).toBe(0)
  })

  it('writes header keys as text and values with the header codec', () => {
    const { serializers } = producerOptions(config)

    expect(serializers?.headerValue).toBe(headerValueSerializer)
  })
})

// A broker that takes connections and never answers a request.
async function silentBroker({ onTestFinished }: Pick<TestContext, 'onTestFinished'>) {
  const sockets: Socket[] = []
  const server = createServer(socket => sockets.push(socket.on('error', () => undefined)))
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  onTestFinished(() => {
    for (const socket of sockets) {
      socket.destroy()
    }
    server.close()
  })
  return { server, port: (server.address() as AddressInfo).port }
}

// A TLS broker for `localhost` that closes every connection once its handshake is done, and the names it was asked for.
async function tlsBroker({ onTestFinished }: Pick<TestContext, 'onTestFinished'>) {
  const names: Array<string | false> = []
  const server = createTLSServer(testTLS(), socket => {
    names.push((socket as TLSSocket & { servername: string | false }).servername)
    socket.on('error', () => undefined).destroy()
  })
  server.on('tlsClientError', () => undefined)
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  onTestFinished(() => {
    server.close()
  })
  return { server, names, port: (server.address() as AddressInfo).port }
}

describe('client settings on a connection', () => {
  const unretried = { idempotent: false, retries: 0 }
  const record = { topic: 't', value: { id: 1 }, key: undefined, headers: undefined }

  // Resolves the error of one send, after the producer closed; `settled` gets it as soon as the send rejects.
  const sendWith = async (
    settings: Omit<KafkaSettings, 'brokers'>,
    broker: string,
    settled?: (error: unknown) => void,
  ): Promise<unknown> => {
    const producer = defaultKafkaClients.createProducer(
      resolveConfig(
        { producer: unretried, ...settings, brokers: broker },
        { serializers: defaultSerializers, deserializers: defaultDeserializers },
      ),
    )
    try {
      return await producer.send({ messages: [record], acks: 1 }).catch((error: unknown) => {
        settled?.(error)
        return error
      })
    } finally {
      await producer.close(true)
    }
  }

  describe('with a driven clock', () => {
    afterEach(() => {
      vi.useRealTimers()
    })

    it('fails a send the broker never answers once client.requestTimeout has passed, not before', async context => {
      const { server, port } = await silentBroker(context)
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
      const asked = once(server, 'connection').then(([socket]) => once(socket as Socket, 'data'))
      let outcome: unknown
      const sending = sendWith({ client: { requestTimeout: 2 * Second } }, `127.0.0.1:${port}`, error => {
        outcome = error
      })
      await asked

      await vi.advanceTimersByTimeAsync(1999)
      expect(outcome).toBe(undefined)
      await vi.advanceTimersByTimeAsync(1)
      expect(outcome).toBeInstanceOf(TimeoutError)

      await sending
    })

    it.each([
      ['maxBufferedMessages', { maxBufferedMessages: 1 }],
      // The record's value is 8 bytes.
      ['maxBufferedSize', { maxBufferedSize: 15 }],
    ])('refuses a send past producer.%s, and takes one again once the record held is gone', async (_option, limit) => {
      const socketFactory = vi.fn(() => new PassThrough().resume())
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
      const producer = defaultKafkaClients.createProducer(
        resolve({ producer: { ...unretried, ...limit }, client: { requestTimeout: 2 * Second, socketFactory } }),
      )
      const send = () => producer.send({ messages: [record], acks: 1 }).catch((error: unknown) => error)
      try {
        const held = send()

        expect(await send()).toBeInstanceOf(BufferFullError)
        await vi.advanceTimersByTimeAsync(2 * Second)
        expect(await held).not.toBeInstanceOf(BufferFullError)

        const next = send()
        await vi.advanceTimersByTimeAsync(2 * Second)
        expect(await next).not.toBeInstanceOf(BufferFullError)
        expect(socketFactory).toHaveBeenCalledTimes(2)
      } finally {
        await producer.close(true)
      }
    })

    it.for([
      ['TLS', { tls: true }],
      ['SASL', { sasl: { mechanism: 'PLAIN', username: 'u', password: PASSWORD } }],
    ] as const)(
      'counts the %s handshake in client.connectTimeout, so a stalled one fails the send',
      async ([, security], context) => {
        const { server, port } = await silentBroker(context)
        // Already connected: Node puts a real timer of its own on a socket it connects itself.
        const socketFactory = async () => {
          const socket = connect(port, '127.0.0.1')
          await once(socket, 'connect')
          return socket
        }
        vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
        const asked = once(server, 'connection').then(([socket]) => once(socket as Socket, 'data'))
        let outcome: unknown
        const sending = sendWith(
          { ...security, client: { connectTimeout: 2 * Second, requestTimeout: 60 * Second, socketFactory } },
          `127.0.0.1:${port}`,
          error => {
            outcome = error
          },
        )
        await asked

        await vi.advanceTimersByTimeAsync(1999)
        expect(outcome).toBe(undefined)
        await vi.advanceTimersByTimeAsync(1)
        expect(findErrorBy(outcome as Error, 'code', 'PLT_KFK_NETWORK')).not.toBe(null)

        await sending
      },
    )
  })

  it.for([
    [
      'sends the name set in place of the host, and accepts a certificate for it',
      '127.0.0.1',
      'localhost',
      ['localhost'],
    ],
    ['sends none for false, and accepts a certificate for the host', 'localhost', false, [false]],
  ] as const)('tlsServerName: %s', async ([, host, tlsServerName, expected], context) => {
    const { names, port } = await tlsBroker(context)

    const error = await sendWith({ tls: { ca: testTLSCertificate() }, tlsServerName }, `${host}:${port}`)

    expect(names).toEqual(expected)
    // The broker hangs up after the handshake, so the send fails, but not for the certificate.
    expect(error).toBeInstanceOf(Error)
    expect(findErrorBy(error as Error, 'code', 'ERR_TLS_CERT_ALTNAME_INVALID')).toBe(null)
  })

  it.for([
    ['the name set', 'localhost', 'other.internal'],
    ['the host when no name is sent', '127.0.0.2', false],
  ] as const)('refuses a broker whose certificate does not cover %s', async ([, host, tlsServerName], context) => {
    const { port } = await tlsBroker(context)

    const error = await sendWith(
      {
        tls: { ca: testTLSCertificate() },
        tlsServerName,
        client: { socketFactory: () => connect(port, '127.0.0.1') },
      },
      `${host}:${port}`,
    )

    expect(findErrorBy(error as Error, 'code', 'ERR_TLS_CERT_ALTNAME_INVALID')).not.toBe(null)
  })

  it('registers the metrics of producers and consumers in one registry, and counts a closed one out', async () => {
    const values = new Map<string, number>()
    const names = new Map<string, object>()
    class Metric {
      readonly labelNames: string[] = []
      readonly #name: string
      constructor({ name }: { name: string }) {
        if (names.has(name)) {
          throw new Error(`metric ${name} is already registered`)
        }
        names.set(name, this)
        this.#name = name
      }
      labels() {
        const add = (by: number) => values.set(this.#name, (values.get(this.#name) ?? 0) + by)
        return { inc: (by = 1) => add(by), dec: (by = 1) => add(-by), observe: () => undefined }
      }
    }
    const metrics = {
      client: { Gauge: Metric, Counter: Metric, Histogram: Metric },
      registry: { getSingleMetric: (name: string) => names.get(name) },
    } as unknown as NonNullable<KafkaClientOptions['metrics']>
    const measured = resolve({ client: { metrics, strict: true } })
    const producers = [1, 2].map(() => defaultKafkaClients.createProducer(measured))
    const consumer = defaultKafkaClients.createConsumer(measured, 'g', 'default')

    expect(values.get('kafka_producers')).toBe(2)
    expect(values.get('kafka_consumers')).toBe(1)

    await Promise.all([...producers.map(producer => producer.close(true)), consumer.close(true)])
    expect(values.get('kafka_producers')).toBe(0)
    expect(values.get('kafka_consumers')).toBe(0)
  })

  it('opens the connections of every client through socketFactory, TLS on top', async context => {
    const { server, names, port } = await tlsBroker(context)
    const asked: string[] = []
    const proxied = resolveConfig(
      {
        brokers: 'kafka.internal:9093',
        producer: unretried,
        tls: { ca: testTLSCertificate() },
        tlsServerName: 'localhost',
        client: {
          socketFactory: ({ host, port: wanted }) => {
            asked.push(`${host}:${wanted}`)
            return connect(port, '127.0.0.1')
          },
        },
      },
      { serializers: defaultSerializers, deserializers: defaultDeserializers },
    )
    const producer = defaultKafkaClients.createProducer(proxied)
    const consumer = defaultKafkaClients.createConsumer(proxied, 'g', 'default')
    const admin = defaultKafkaClients.createAdmin!(proxied)

    for (const [use, close] of [
      [() => producer.send({ messages: [record], acks: 1 }), () => producer.close(true)],
      [() => consumer.consume({ topics: ['t'], fallbackMode: 'earliest' }), () => consumer.close(true)],
      [() => admin.partitionCounts!(['t']), () => admin.close()],
    ] as const) {
      const secured = once(server, 'secureConnection').then(() => 'secured')
      const used = use().then(
        () => 'done',
        (error: unknown) => error,
      )
      try {
        // The broker hangs up after the handshake, so a use that settles first never got there.
        expect(await Promise.race([secured, used])).toBe('secured')
      } finally {
        await close()
      }
    }

    expect(names).toEqual(['localhost', 'localhost', 'localhost'])
    expect(asked).toEqual(['kafka.internal:9093', 'kafka.internal:9093', 'kafka.internal:9093'])
  })

  it('strict mode takes every call the container makes, up to opening a connection', async () => {
    let reached: () => void = () => undefined
    const strict = resolve({
      schemaRegistry: new ConfluentSchemaRegistry({ url: 'http://127.0.0.1:1' }),
      client: {
        strict: true,
        socketFactory: () => {
          reached()
          return new PassThrough()
        },
      },
    })
    const reach = async (use: () => Promise<unknown>, close: () => Promise<unknown>) => {
      const connected = new Promise<'connected'>(resolve => {
        reached = () => resolve('connected')
      })
      const used = use().then(
        () => 'done',
        (error: unknown) => error,
      )
      expect(await Promise.race([connected, used])).toBe('connected')
      await close()
    }

    for (const autocommit of [undefined, true, false, 100 * Millisecond]) {
      for (const fallbackMode of ['earliest', 'latest', 'fail'] as const) {
        const consumer = defaultKafkaClients.createConsumer(strict, 'g', 'default')
        consumer.startLagMonitoring?.(['t'], 5 * Second)
        await reach(
          () =>
            consumer.consume({
              topics: ['t'],
              autocommit,
              fallbackMode,
              deserializers: strict.deserializers,
              beforeDeserialization: strict.registry!.beforeDeserialization(strict.deserializers),
            }),
          () => consumer.close(true),
        )
      }
    }
    const timed = resolve({
      client: strict.client,
      fallbackMode: 'duration',
      fallbackDuration: 1.5 * Millisecond,
      consumer: { commitLinger: 1.5 * Millisecond },
    })
    const lingering = defaultKafkaClients.createConsumer(timed, 'g', 'default')
    await reach(
      () => lingering.consume({ topics: ['t'], autocommit: false, fallbackMode: 'duration' }),
      () => lingering.close(true),
    )
    for (const replicas of [undefined, 1]) {
      const admin = defaultKafkaClients.createAdmin!(strict)
      await reach(
        () => admin.createTopics([{ topic: 't', partitions: 1, replicas }]),
        () => admin.close(),
      )
    }
    const admin = defaultKafkaClients.createAdmin!(strict)
    await reach(
      () => admin.partitionCounts!(['t']),
      () => admin.close(),
    )
    // An idempotent producer asks for its id first, with the options of the send.
    const producer = defaultKafkaClients.createProducer(resolve({ client: strict.client }))
    await reach(
      () => producer.send({ messages: [{ ...record, headers: new Map([['h', undefined]]) }], acks: -1 }),
      () => producer.close(true),
    )
  })
})

describe('header codec', () => {
  it('encodes a string header as UTF-8 and passes a Buffer through', () => {
    const bytes = Buffer.from([0, 255])

    expect(headerValueSerializer('é')).toEqual(Buffer.from('é', 'utf8'))
    expect(headerValueSerializer(bytes)).toBe(bytes)
    expect(headerValueSerializer(undefined)).toBe(undefined)
  })

  it.each([
    ['null', null],
    ['a Uint8Array', new Uint8Array([0, 255])],
  ])('passes %s through, which the library writes', (_name, value) => {
    expect(headerValueSerializer(value as never)).toBe(value)
  })

  it.each([
    ['a list', ['gift', 'express']],
    ['an object', { id: 't1' }],
    ['a number', 3],
    ['a boolean', true],
  ])('refuses %s, which is neither text nor bytes', (_name, value) => {
    expect(() => headerValueSerializer(value as never)).toThrow(TypeError)
  })

  it('copies a consumed header value', () => {
    const bytes = Buffer.from([1, 2, 3])

    const copy = headerValueDeserializer(bytes)
    // The fetch buffer the bytes came from is reused: the copy keeps what was read.
    bytes.fill(0)

    expect(copy).toEqual(Buffer.from([1, 2, 3]))
    expect(headerValueDeserializer(undefined)).toBe(undefined)
  })
})

describe('default key serializer', () => {
  const write = defaultSerializers.key as (key: unknown) => Buffer | undefined

  it('writes text as UTF-8, an empty one included, and a missing key as none', () => {
    expect(write('é')).toEqual(Buffer.from('é', 'utf8'))
    expect(write('')).toEqual(Buffer.alloc(0))
    expect(write(null)).toBe(undefined)
    expect(write(undefined)).toBe(undefined)
  })

  it.each([42, { id: 1 }, ['a'], Buffer.from('k')])('refuses %j, which would leave the record without its key', key => {
    expect(() => write(key)).toThrow(TypeError)
  })
})

describe('default value serializer', () => {
  const write = defaultSerializers.value!

  it.each([null, undefined])('writes %s as no value, so that a compacted topic deletes the key', value => {
    expect(write(value)).toBe(undefined)
  })

  it.each([0, '', false, { id: null }])('writes %j as JSON, not as a missing value', value => {
    expect(write(value)).toEqual(Buffer.from(JSON.stringify(value)))
  })

  it("leaves null and undefined to an application's own value serializer", () => {
    const { serializers } = producerOptions(resolve({ serializers: { value: value => Buffer.from(String(value)) } }))

    expect(serializers?.value?.(null)).toEqual(Buffer.from('null'))
    expect(serializers?.value?.(undefined)).toEqual(Buffer.from('undefined'))
  })
})

describe('default value deserializer', () => {
  const read = (text: string): unknown =>
    (defaultDeserializers.value as (data?: Buffer) => unknown)(Buffer.from(text, 'utf8'))

  it('reads JSON, a text that mentions proto, holds an escape or a constructor holding prototype included', () => {
    expect(read('{"qty":3,"tags":["a"]}')).toStrictEqual({ qty: 3, tags: ['a'] })
    expect(read(String.raw`{"protocol":"h2","note":"\u0041"}`)).toStrictEqual({ protocol: 'h2', note: 'A' })
    // `toStrictEqual` would read the `constructor` key as the object's class.
    expect(JSON.stringify(read('{"constructor":{"prototype":"v1"}}'))).toBe('{"constructor":{"prototype":"v1"}}')
    expect((defaultDeserializers.value as (data?: Buffer) => unknown)(undefined)).toBe(undefined)
  })

  // A key that becomes a prototype lets a producer give the value properties its schema never sees.
  it.each([
    ['a __proto__ key', '{"opts":{"__proto__":{"admin":true}}}'],
    ['an escaped __proto__ key', String.raw`{"__pr\u006fto__":{"admin":true}}`],
  ])('refuses %s', (_name, text) => {
    expect(() => read(text)).toThrow(SyntaxError)
  })

  it('refuses a value starting with a byte order mark, as JSON.parse does', () => {
    expect(() => read('\uFEFF{"protocol":"h2"}')).toThrow(SyntaxError)
  })
})

describe('sendFailure', () => {
  // The reason a failed send gives in its first line: never the error's own message, which may quote a record.
  it.each([
    ['a broker error', new MultipleErrors('produce failed 4 times.', [new ProtocolError(6)]), 'NOT_LEADER_OR_FOLLOWER'],
    ['an unreachable broker', new NetworkError('Connection to 127.0.0.1:9092 failed.'), 'the broker cannot be reached'],
    ['a full producer buffer', new BufferFullError('full'), 'the send would exceed the producer buffer limit'],
    ['any other error', new UserError('cannot write secret-value'), 'the producer rejected the records'],
  ])('names %s without its message', (_case, error, expected) => {
    expect(sendFailure(error)).toBe(expected)
  })

  it('does not blame an unreachable broker for a connection that could not authenticate', () => {
    const cause = new AuthenticationError('The broker refused the token.')
    const refused = new NetworkError('Connection to 127.0.0.1:9092 failed.', { cause })

    expect(sendFailure(refused)).toBe('the client could not authenticate')
  })

  it("names the broker's error for credentials it refused", () => {
    const cause = new AuthenticationError('SASL authentication failed.', {
      cause: new ProtocolError('SASL_AUTHENTICATION_FAILED'),
    })

    expect(sendFailure(new NetworkError('Connection to 127.0.0.1:9092 failed.', { cause }))).toBe(
      'SASL_AUTHENTICATION_FAILED',
    )
  })

  it('names the schema that could not be read, not the broker, whatever the registry failure was', () => {
    const cause = new NetworkError('Failed to fetch a schema.')

    expect(sendFailure(new ErrKafkaSchemaFetch(42, { cause }))).not.toBe(sendFailure(cause))
    expect(sendFailure(new ErrKafkaSchemaFetch(42, { cause }))).toContain('42')
  })
})

describe('defaultKafkaClients admin', () => {
  afterEach(() => {
    vi.restoreAllMocks()
  })

  const withAdmin = async (
    run: (admin: ReturnType<NonNullable<typeof defaultKafkaClients.createAdmin>>) => unknown,
  ) => {
    const admin = defaultKafkaClients.createAdmin!(config)
    try {
      return await run(admin)
    } finally {
      await admin.close()
    }
  }

  it('ignores a topic that already exists', async () => {
    vi.spyOn(Admin.prototype, 'createTopics').mockRejectedValue(
      new MultipleErrors('Creating topics failed.', [new ProtocolError(36)]),
    )

    await withAdmin(admin =>
      expect(admin.createTopics([{ topic: 't', partitions: 1, replicas: 1 }])).resolves.toBeUndefined(),
    )
  })

  it('reports a topic the client may not create', async () => {
    const failure = new MultipleErrors('Creating topics failed.', [new ProtocolError(29)])
    vi.spyOn(Admin.prototype, 'createTopics').mockRejectedValue(failure)

    const error = await withAdmin(admin =>
      admin.createTopics([{ topic: 't', partitions: 1, replicas: 1 }]).catch((reason: unknown) => reason),
    )

    expect(error).toBeInstanceOf(ErrKafkaTopicProvisioning)
    expect(error).toMatchObject({ code: 'ERR_KAFKA_TOPIC_PROVISIONING', cause: failure })
    expect((error as Error).cause).toBe(failure)
  })

  it('rethrows a refused SASL handshake as it came, for start-up to report', async () => {
    const refused = new NetworkError('Connection to 127.0.0.1:9094 failed.', {
      cause: new AuthenticationError('SASL authentication failed.'),
    })
    vi.spyOn(Admin.prototype, 'createTopics').mockRejectedValue(refused)
    vi.spyOn(Admin.prototype, 'metadata').mockRejectedValue(refused)

    const created = await withAdmin(admin =>
      admin.createTopics([{ topic: 't', partitions: 1 }]).catch((reason: unknown) => reason),
    )
    const counted = await withAdmin(admin => admin.partitionCounts!(['t']).catch((reason: unknown) => reason))

    expect(created).toBe(refused)
    expect(counted).toBe(refused)
  })

  it.each([
    [
      'the library message, without its period',
      new NetworkError('Connection to 127.0.0.1:9092 failed.'),
      'Connection to 127.0.0.1:9092 failed',
    ],
    ['a thrown value that is not an error', 'refused', 'refused'],
  ])('names %s when no broker error id says what failed', async (_name, failure, reason) => {
    vi.spyOn(Admin.prototype, 'createTopics').mockRejectedValue(failure)

    const error = await withAdmin(admin =>
      admin.createTopics([{ topic: 't', partitions: 1 }]).catch((thrown: unknown) => thrown),
    )

    expect(error).toBeInstanceOf(ErrKafkaTopicProvisioning)
    // The reason is only observable in the first line.
    expect((error as Error).message.split('\n')[0]).toBe(`Cannot create Kafka topic "t": ${reason}`)
  })

  it('leaves out a topic the metadata answer does not list', async () => {
    vi.spyOn(Admin.prototype, 'metadata').mockResolvedValue({ topics: new Map() } as never)

    const counts = await withAdmin(admin => admin.partitionCounts!(['t']))

    expect(counts).toEqual(new Map())
  })

  it('leaves the replication factor to the broker when unset', async () => {
    const create = vi.spyOn(Admin.prototype, 'createTopics').mockResolvedValue([])

    await withAdmin(admin => admin.createTopics([{ topic: 't', partitions: 2 }]))

    expect(create).toHaveBeenCalledExactlyOnceWith({ topics: ['t'], partitions: 2 })
  })

  it('creates a topic with the configured replication factor', async () => {
    const create = vi.spyOn(Admin.prototype, 'createTopics').mockResolvedValue([])

    await withAdmin(admin => admin.createTopics([{ topic: 't', partitions: 2, replicas: 3 }]))

    expect(create).toHaveBeenCalledExactlyOnceWith({ topics: ['t'], partitions: 2, replicas: 3 })
  })

  it('reads the partition count of each topic, skipping unknown ones', async () => {
    vi.spyOn(Admin.prototype, 'metadata').mockImplementation((async (options: { topics: string[] }) => {
      if (options.topics[0] === 'missing') {
        throw new UserError('Unknown topic missing.')
      }
      return { topics: new Map([['known', { partitionsCount: 6 }]]) }
    }) as never)

    const counts = await withAdmin(admin => admin.partitionCounts!(['known', 'missing']))

    expect(counts).toEqual(new Map([['known', 6]]))
  })

  it.each([
    ['a user error other than an unknown topic', new UserError('Something else.')],
    ['a topic whose metadata it may not read', new MultipleErrors('Metadata failed.', [new ProtocolError(29)])],
  ])('reports %s', async (_name, failure) => {
    vi.spyOn(Admin.prototype, 'metadata').mockRejectedValue(failure)

    const error = await withAdmin(admin => admin.partitionCounts!(['t']).catch((reason: unknown) => reason))

    expect(error).toBeInstanceOf(ErrKafkaTopicProvisioning)
    expect((error as Error).cause).toBe(failure)
  })

  // Let every promise chain that can run, run: the second topic's failure has landed after it.
  const settle = (): Promise<void> => new Promise(resolve => setImmediate(resolve))

  it('creates every topic and reports the first failure in topic order, not in completion order', async () => {
    const first = Promise.withResolvers<never>()
    const create = vi
      .spyOn(Admin.prototype, 'createTopics')
      .mockImplementation(((options: { topics: string[] }) =>
        options.topics[0] === 'first'
          ? first.promise
          : Promise.reject(new MultipleErrors('Creating topics failed.', [new ProtocolError(29)]))) as never)

    const error = await withAdmin(async admin => {
      let settled = false
      const outcome = admin
        .createTopics([
          { topic: 'first', partitions: 1 },
          { topic: 'second', partitions: 1 },
        ])
        .catch((reason: unknown) => reason)
        .finally(() => (settled = true))
      await settle()
      // Both requests are out at once; the second failed first, and nothing is reported while the first is pending.
      expect(create).toHaveBeenCalledTimes(2)
      expect(settled).toBe(false)
      first.reject(new MultipleErrors('Creating topics failed.', [new ProtocolError(31)]))
      return outcome
    })

    expect(error).toBeInstanceOf(ErrKafkaTopicProvisioning)
    // The topic and the reason are only observable in the first line.
    expect((error as Error).message.split('\n')[0]).toBe(
      'Cannot create Kafka topic "first": CLUSTER_AUTHORIZATION_FAILED',
    )
    expect(create).toHaveBeenCalledTimes(2)
  })

  it('reads every partition count and reports the first failure in topic order, not in completion order', async () => {
    const first = Promise.withResolvers<never>()
    const metadata = vi
      .spyOn(Admin.prototype, 'metadata')
      .mockImplementation(((options: { topics: string[] }) =>
        options.topics[0] === 'first'
          ? first.promise
          : Promise.reject(new MultipleErrors('Metadata failed.', [new ProtocolError(29)]))) as never)

    const error = await withAdmin(async admin => {
      let settled = false
      const outcome = admin.partitionCounts!(['first', 'second'])
        .catch((reason: unknown) => reason)
        .finally(() => (settled = true))
      await settle()
      expect(metadata).toHaveBeenCalledTimes(2)
      expect(settled).toBe(false)
      first.reject(new MultipleErrors('Metadata failed.', [new ProtocolError(31)]))
      return outcome
    })

    expect(error).toBeInstanceOf(ErrKafkaTopicProvisioning)
    expect((error as Error).message.split('\n')[0]).toBe(
      'Cannot read the partition count of Kafka topic "first": CLUSTER_AUTHORIZATION_FAILED',
    )
    expect(metadata).toHaveBeenCalledTimes(2)
  })
})

describe('authenticationFailure', () => {
  const sasl = resolve({ sasl: { mechanism: 'PLAIN', username: 'u', password: PASSWORD } })
  const refused = new NetworkError('Connection to 127.0.0.1:9094 failed.', {
    cause: new AuthenticationError('SASL authentication failed.'),
  })

  it('maps a refused SASL handshake to ErrKafkaAuthentication, naming no credential', () => {
    const error = authenticationFailure(refused, sasl)

    expect(error).toBeInstanceOf(ErrKafkaAuthentication)
    expect(error).toMatchObject({ code: 'ERR_KAFKA_AUTHENTICATION' })
    expect((error as Error).cause).toBe(refused)
    expect((error as Error).message).not.toContain(PASSWORD)
    expect((error as Error).message).not.toContain('"u"')
  })

  it('leaves a non-authentication error unchanged', () => {
    const other = new NetworkError('Connection to 127.0.0.1:9094 failed.')

    expect(authenticationFailure(other, sasl)).toBe(other)
  })

  it('leaves an error unchanged when the instance uses no SASL', () => {
    expect(authenticationFailure(refused, config)).toBe(refused)
  })
})
