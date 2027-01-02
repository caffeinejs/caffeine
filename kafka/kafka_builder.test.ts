import { generateKeyPairSync } from 'node:crypto'
import { subscribe, unsubscribe } from 'node:diagnostics_channel'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { inspect } from 'node:util'

import { newConfiguration, createApplication } from '@caffeinejs/application'
import { ErrConfigValidation, type InferConfig } from '@caffeinejs/application/config'
import { EnvConfigSource } from '@caffeinejs/application/config/env'
import { InlineConfigSource } from '@caffeinejs/application/config/inline'
import { $t, isSecretSchema } from '@caffeinejs/application/schema'
import { $i, type Container, Injectable, type OnDestroy, Profile, type Provider, Scopes } from '@caffeinejs/di'
import { GiB, MiB } from '@caffeinejs/std/bytes'
import { Day, MAX_TIMER_DELAY, Millisecond, Minute, Second } from '@caffeinejs/std/duration'
import { Admin, ConfluentSchemaRegistry, type CreationEvent, instancesChannel, UserError } from '@platformatic/kafka'
import { describe, expect, it, vi } from 'vitest'

import { KafkaConfigSchema } from './_spectypes/index.js'
import { KafkaAdmin } from './admin.js'
import { deferred, FakeBroker, KafkaWithClients } from './broker.testkit.js'
import { defaultDeserializers, defaultSerializers } from './clients.js'
import type { ConsumerClient, KafkaClients, KafkaConfig, LibraryProducer, ResolvedKafkaConfig } from './config.js'
import { KafkaListenerContainer } from './consumer/consumer.js'
import { KafkaHandler } from './decorators/kafka_handler.js'
import { KafkaListener } from './decorators/kafka_listener.js'
import { ErrKafkaInvalidDuration } from './errors.js'
import type { KafkaConfigurer } from './feature.js'
import type { KafkaBuilder } from './kafka_builder.js'
import { RecordingLogger } from './log.testkit.js'
import { startRegistry } from './schema_registry.testkit.js'
import { IKafkaAdmin, IKafkaProducer } from './symbols.js'

// The application owns the schema: it declares one block per kafka instance — by importing the feature's own
// schema rather than restating it — and each `.extend` points its instance at the matching block.
// The feature's own schema, given a default so a block a test never configures still materializes.
const instanceSchema = $t.Object(KafkaConfigSchema.properties, { default: {} })
const rootSchema = $t.Object({
  kafka: $t.Object({ default: instanceSchema, orders: instanceSchema }, { default: {} }),
})

// The configuration each producer was created with.
const configs = new WeakMap<LibraryProducer, ResolvedKafkaConfig>()

function noopClients(): KafkaClients {
  const consumer: ConsumerClient = {
    consume: () =>
      Promise.resolve(Object.assign({ async *[Symbol.asyncIterator]() {} }, { close: () => Promise.resolve() })),
    close: () => Promise.resolve(),
  }
  return {
    createProducer: config => {
      const producer = { send: () => Promise.resolve({}), close: () => Promise.resolve() } as unknown as LibraryProducer
      configs.set(producer, config)
      return producer
    },
    createConsumer: () => consumer,
  }
}

function configOf(container: Container, instance: string): ResolvedKafkaConfig {
  return configs.get(container.get(IKafkaProducer(instance)).producer())!
}

const env = (values: Record<string, string>) => new EnvConfigSource({ env: values })

describe('kafka configuration', () => {
  it('reads brokers from the configuration tree with no builder call at all', async () => {
    const kfk = <C>(configure?: KafkaConfigurer<C>, i?: string) =>
      i === undefined ? KafkaWithClients(noopClients(), configure) : KafkaWithClients(noopClients(), i, configure)
    const conf = newConfiguration(rootSchema)
      .source(new InlineConfigSource({ kafka: { default: { brokers: ['from-config:9092'], groupId: 'from-config' } } }))
      .build().config
    const app = createApplication({ config: conf }).install(kfk((k, { config }) => k.config(config.kafka.default)))

    const built = app
    await built.bootstrap()

    expect(configOf(built.container, 'default').brokers).toEqual(['from-config:9092'])
    expect(configOf(built.container, 'default').groupId).toBe('from-config')

    await built.close()
  })

  it("keeps a builder-set broker list over the environment's", async () => {
    const kfk = <C>(configure?: KafkaConfigurer<C>, i?: string) =>
      i === undefined ? KafkaWithClients(noopClients(), configure) : KafkaWithClients(noopClients(), i, configure)
    const conf = newConfiguration(rootSchema)
      .source(env({ KAFKA__DEFAULT__BROKERS: 'prod-1:9092,prod-2:9092' }))
      .build().config
    const app = createApplication({ config: conf }).install(
      kfk((k, { config }) => k.config(config.kafka.default).brokers('localhost:9092').groupID('svc')),
    )

    const built = app
    await built.bootstrap()

    expect(configOf(built.container, 'default').brokers).toEqual(['localhost:9092'])
    expect(configOf(built.container, 'default').groupId).toBe('svc')

    await built.close()
  })

  it('keeps named instances apart, the unnamed one at kafka.default', async () => {
    const kfk = <C>(configure?: KafkaConfigurer<C>, i?: string) =>
      i === undefined ? KafkaWithClients(noopClients(), configure) : KafkaWithClients(noopClients(), i, configure)
    // `GROUP_ID`, not `GROUPID`: the env provider folds underscores *within* a segment into camelCase, so an
    // all-uppercase run has no word boundary to find and `GROUPID` would resolve to `groupid`.
    const conf = newConfiguration(rootSchema)
      .source(env({ KAFKA__ORDERS__GROUP_ID: 'orders-canary' }))
      .build().config
    const app = createApplication({ config: conf })
      .install(kfk((k, { config }) => k.config(config.kafka.default).brokers('b1:9092').groupID('svc')))
      .install(kfk((k, { config }) => k.config(config.kafka.orders).brokers('b2:9092'), 'orders'))

    const built = app
    await built.bootstrap()

    expect(configOf(built.container, 'default').brokers).toEqual(['b1:9092'])
    expect(configOf(built.container, 'default').groupId).toBe('svc')
    expect(configOf(built.container, 'orders').brokers).toEqual(['b2:9092'])
    expect(configOf(built.container, 'orders').groupId).toBe('orders-canary')

    await built.close()
  })

  it('fills in from configuration what the builder leaves unset', async () => {
    const conf = newConfiguration(rootSchema)
      .source(env({ KAFKA__DEFAULT__GROUP_ID: 'from-env' }))
      .build().config
    const app = createApplication({ config: conf }).install(
      KafkaWithClients(noopClients(), (k, { config }) => k.config(config.kafka.default).brokers('b:9092')),
    )
    await app.bootstrap()

    expect(configOf(app.container, 'default').groupId).toBe('from-env')

    await app.close()
  })

  it('re-points reads and code-set defaults together via the constructor-supplied config', async () => {
    const schema = $t.Object({
      app: $t.Object({
        events: $t.Object({
          brokers: $t.Optional($t.List($t.String())),
          groupId: $t.Optional($t.String()),
        }),
      }),
    })

    const kfk = <C>(configure?: KafkaConfigurer<C>, i?: string) =>
      i === undefined ? KafkaWithClients(noopClients(), configure) : KafkaWithClients(noopClients(), i, configure)
    const conf = newConfiguration(schema)
      .source(new InlineConfigSource({ app: { events: { groupId: 'from-moved-path' } } }))
      .build().config
    const app = createApplication({ config: conf })
      // No annotation on the selector: the config type is recovered from the builder.
      .install(kfk((k, { config }) => k.config(config.app.events).brokers('moved:9092')))

    const built = app
    await built.bootstrap()

    expect(configOf(built.container, 'default').brokers).toEqual(['moved:9092'])
    expect(configOf(built.container, 'default').groupId).toBe('from-moved-path')
    // Nothing was written at the default namespace — `kafka` is not a key of the tree the application declared.
    expect(Object.keys(built.container.get(conf.configToken))).not.toContain('kafka')

    await built.close()
  })

  it('still delivers the members a config tree cannot carry', async () => {
    const serializers = { key: () => Buffer.from('k') }
    const handler = (): void => undefined

    const kfk = <C>(configure?: KafkaConfigurer<C>, i?: string) =>
      i === undefined ? KafkaWithClients(noopClients(), configure) : KafkaWithClients(noopClients(), i, configure)
    const conf = newConfiguration(rootSchema)
      .source(env({ KAFKA__DEFAULT__BROKERS: 'from-env:9092' }))
      .build().config
    const app = createApplication({ config: conf }).install(
      kfk((k, { config }) => k.config(config.kafka.default).serializers(serializers).onFailure(handler)),
    )

    const built = app
    await built.bootstrap()

    const config = configOf(built.container, 'default')
    expect(config.brokers).toEqual(['from-env:9092'])
    expect(config.serializers.key).toBe(serializers.key)
    expect(config.onFailure).toBe(handler)

    await built.close()
  })

  it('puts the onSendError hook on the resolved config', async () => {
    const handler = (): void => undefined

    const config = await resolveWith(k => k.brokers('b').onSendError(handler))

    expect(config.onSendError).toBe(handler)
  })

  it('puts the header mapper on the resolved config', async () => {
    const mapper = { read: (headers: Map<string, Buffer | undefined>) => headers }

    const config = await resolveWith(k => k.brokers('b').headerMapper(mapper))

    expect(config.headerMapper).toBe(mapper)
  })

  it('puts the last wrap given on the resolved config', async () => {
    const first: Parameters<KafkaBuilder['wrap']>[0] = (_event, fn) => fn()
    const second: Parameters<KafkaBuilder['wrap']>[0] = (_event, fn) => fn()

    const config = await resolveWith(k => k.brokers('b').wrap(first).wrap(second))

    expect(config.wrap).toBe(second)
  })

  // `deadLetter` is a boolean in config and an object in code; the object cannot travel, so code wins.
  it('prefers the code-set dead-letter options over the configured boolean', async () => {
    const topic = (): string => 'custom.DLT'

    const kfk = <C>(configure?: KafkaConfigurer<C>, i?: string) =>
      i === undefined ? KafkaWithClients(noopClients(), configure) : KafkaWithClients(noopClients(), i, configure)
    const conf = newConfiguration(rootSchema)
      .source(new InlineConfigSource({ kafka: { default: { brokers: ['b:9092'], deadLetter: true } } }))
      .build().config
    const app = createApplication({ config: conf }).install(
      kfk((k, { config }) => k.config(config.kafka.default).deadLetter({ topic })),
    )

    const built = app
    await built.bootstrap()

    expect(configOf(built.container, 'default').deadLetter).toEqual({ topic })

    await built.close()
  })

  it('honours a configured deadLetter: false when code set no object', async () => {
    const kfk = <C>(configure?: KafkaConfigurer<C>, i?: string) =>
      i === undefined ? KafkaWithClients(noopClients(), configure) : KafkaWithClients(noopClients(), i, configure)
    const conf = newConfiguration(rootSchema)
      .source(new InlineConfigSource({ kafka: { default: { brokers: ['b:9092'], deadLetter: false } } }))
      .build().config
    const app = createApplication({ config: conf }).install(
      kfk((k, { config }) => k.config(config.kafka.default).brokers('b:9092')),
    )

    const built = app
    await built.bootstrap()

    expect(configOf(built.container, 'default').deadLetter).toBe(false)

    await built.close()
  })

  // `.deadLetter(false)` is an explicit disable, not an unset scalar that configuration may turn back on.
  it('keeps an explicit deadLetter(false) against a configured true', async () => {
    const kfk = <C>(configure?: KafkaConfigurer<C>, i?: string) =>
      i === undefined ? KafkaWithClients(noopClients(), configure) : KafkaWithClients(noopClients(), i, configure)
    const conf = newConfiguration(rootSchema)
      .source(new InlineConfigSource({ kafka: { default: { brokers: ['b:9092'], deadLetter: true } } }))
      .build().config
    const app = createApplication({ config: conf }).install(
      kfk((k, { config }) => k.config(config.kafka.default).deadLetter(false)),
    )

    const built = app
    await built.bootstrap()

    expect(configOf(built.container, 'default').deadLetter).toBe(false)

    await built.close()
  })

  // The block is data: a parsed object that smuggles dead-letter options in must not reach the recoverer.
  it('uses only a boolean deadLetter from the configuration block', async () => {
    const app = createApplication({}).install(
      KafkaWithClients(noopClients(), k =>
        k.config(JSON.parse('{"brokers":"b:9092","deadLetter":{"stackTrace":true}}') as Partial<KafkaConfig>),
      ),
    )
    await app.bootstrap()

    expect(configOf(app.container, 'default').deadLetter).toBeUndefined()

    await app.close()
  })

  // Activation is the builder call, never the tree.
  it('configures nothing for an instance the application never declared', async () => {
    const kfk = <C>(configure?: KafkaConfigurer<C>, i?: string) =>
      i === undefined ? KafkaWithClients(noopClients(), configure) : KafkaWithClients(noopClients(), i, configure)
    const conf = newConfiguration(rootSchema)
      .source(new InlineConfigSource({ kafka: { ghost: { brokers: ['nobody:9092'] } } }))
      .build().config
    const app = createApplication({ config: conf }).install(
      kfk((k, { config }) => k.config(config.kafka.default).brokers('real:9092')),
    )

    const built = app
    await built.bootstrap()

    expect(built.container.getOptional(IKafkaProducer('ghost'))).toBeUndefined()

    await built.close()
  })

  it('reads fallbackMode and drainTimeout from the configuration tree', async () => {
    const conf = newConfiguration(rootSchema)
      .source(env({ KAFKA__DEFAULT__FALLBACK_MODE: 'latest', KAFKA__DEFAULT__DRAIN_TIMEOUT: '5s' }))
      .build().config
    const app = createApplication({ config: conf }).install(
      KafkaWithClients(noopClients(), (k, { config }) => k.config(config.kafka.default).brokers('b:9092')),
    )
    await app.bootstrap()

    const config = configOf(app.container, 'default')
    expect(config.fallbackMode).toBe('latest')
    expect(config.drainTimeout).toBe(5 * Second)

    await app.close()
  })

  it('reads the duration fallback mode and its duration from the environment', async () => {
    const conf = newConfiguration(rootSchema)
      .source(env({ KAFKA__DEFAULT__FALLBACK_MODE: 'duration', KAFKA__DEFAULT__FALLBACK_DURATION: '7d' }))
      .build().config
    const app = createApplication({ config: conf }).install(
      KafkaWithClients(noopClients(), (k, { config }) => k.config(config.kafka.default).brokers('b:9092')),
    )
    await app.bootstrap()

    const config = configOf(app.container, 'default')
    expect(config.fallbackMode).toBe('duration')
    expect(config.fallbackDuration).toBe(7 * Day)

    await app.close()
  })

  it('reads backoff durations from text in configuration', async () => {
    const conf = newConfiguration(rootSchema)
      .source(
        env({
          KAFKA__DEFAULT__RETRY__ATTEMPTS: '3',
          KAFKA__DEFAULT__RETRY__BACKOFF__TYPE: 'fixed',
          KAFKA__DEFAULT__RETRY__BACKOFF__DELAY: '250ms',
        }),
      )
      .build().config
    const app = createApplication({ config: conf }).install(
      KafkaWithClients(noopClients(), (k, { config }) => k.config(config.kafka.default).brokers('b:9092')),
    )
    await app.bootstrap()

    expect(configOf(app.container, 'default').retry?.backoff?.delay).toBe(250 * Millisecond)

    await app.close()
  })

  it('reads exponential backoff durations from text in configuration', async () => {
    const conf = newConfiguration(rootSchema)
      .source(
        env({
          KAFKA__DEFAULT__RETRY__ATTEMPTS: '3',
          KAFKA__DEFAULT__RETRY__BACKOFF__TYPE: 'exponential',
          KAFKA__DEFAULT__RETRY__BACKOFF__DELAY: '250ms',
          KAFKA__DEFAULT__RETRY__BACKOFF__MAX: '2s',
        }),
      )
      .build().config
    const app = createApplication({ config: conf }).install(
      KafkaWithClients(noopClients(), (k, { config }) => k.config(config.kafka.default).brokers('b:9092')),
    )
    await app.bootstrap()

    expect(configOf(app.container, 'default').retry?.backoff).toMatchObject({
      type: 'exponential',
      delay: 250 * Millisecond,
      max: 2 * Second,
    })

    await app.close()
  })

  it('refuses a bare-number backoff delay in configuration', async () => {
    const conf = newConfiguration(rootSchema)
      .source(
        env({
          KAFKA__DEFAULT__RETRY__ATTEMPTS: '3',
          KAFKA__DEFAULT__RETRY__BACKOFF__TYPE: 'fixed',
          KAFKA__DEFAULT__RETRY__BACKOFF__DELAY: '250',
        }),
      )
      .build().config
    const app = createApplication({ config: conf }).install(
      KafkaWithClients(noopClients(), (k, { config }) => k.config(config.kafka.default).brokers('b:9092')),
    )

    await expect(app.bootstrap()).rejects.toBeInstanceOf(ErrConfigValidation)

    await app.close()
  })

  it('refuses an out-of-range configured backoff at bootstrap', async () => {
    const conf = newConfiguration(rootSchema)
      .source(
        new InlineConfigSource({
          kafka: { default: { retry: { attempts: 2, backoff: { type: 'fixed', delay: '2147483648ms' } } } },
        }),
      )
      .build().config
    const app = createApplication({ config: conf }).install(
      KafkaWithClients(noopClients(), (k, { config }) => k.config(config.kafka.default).brokers('b:9092')),
    )

    const error = await app.bootstrap().catch((reason: unknown) => reason)
    expect(error).toBeInstanceOf(ErrKafkaInvalidDuration)
    expect(error).toMatchObject({ code: 'ERR_KAFKA_INVALID_DURATION' })

    await app.close()
  })

  it('refuses an out-of-range backoff set in code at bootstrap', async () => {
    const app = createApplication({}).install(
      KafkaWithClients(noopClients(), k =>
        k.brokers('b').retry({ attempts: 2, backoff: { type: 'fixed', delay: MAX_TIMER_DELAY + 1 } }),
      ),
    )

    const error = await app.bootstrap().catch((reason: unknown) => reason)
    expect(error).toBeInstanceOf(ErrKafkaInvalidDuration)
    expect(error).toMatchObject({ code: 'ERR_KAFKA_INVALID_DURATION' })

    await app.close()
  })

  it('keeps every setter over the configuration block', async () => {
    const app = createApplication({}).install(
      KafkaWithClients(noopClients(), k =>
        k
          .brokers('code:9092')
          .clientID('code')
          .groupID('code')
          .ackMode('manual')
          .fallbackMode('latest')
          .drainTimeout(5 * Second)
          .retry({ attempts: 2 })
          .topicProvisioning({ autoCreate: false })
          .maxRecoveryFailures(3)
          .config({
            brokers: 'cfg:9092',
            clientId: 'cfg',
            groupId: 'cfg',
            ackMode: 'auto',
            fallbackMode: 'fail',
            drainTimeout: 9 * Second,
            retry: { attempts: 7 },
            topicProvisioning: { autoCreate: true },
            maxRecoveryFailures: 9,
          }),
      ),
    )
    await app.bootstrap()

    const config = configOf(app.container, 'default')
    expect(config.brokers).toEqual(['code:9092'])
    expect(config.clientId).toBe('code')
    expect(config.groupId).toBe('code')
    expect(config.ackMode).toBe('manual')
    expect(config.fallbackMode).toBe('latest')
    expect(config.drainTimeout).toBe(5 * Second)
    expect(config.retry).toEqual({ attempts: 2 })
    expect(config.topicProvisioning.autoCreate).toBe(false)
    expect(config.maxRecoveryFailures).toBe(3)

    await app.close()
  })

  it('defaults to record, earliest and a 20 second drain, so delivery is at least once', async () => {
    const app = createApplication({}).install(KafkaWithClients(noopClients(), k => k.brokers('b:9092')))
    await app.bootstrap()

    const config = configOf(app.container, 'default')
    expect(config.ackMode).toBe('record')
    expect(config.fallbackMode).toBe('earliest')
    expect(config.drainTimeout).toBe(20 * Second)

    await app.close()
  })

  it.each([0, -1, Number.NaN, Number.POSITIVE_INFINITY, 2_147_483_648])(
    'refuses a drainTimeout of %s, which no timer can wait',
    async drainTimeout => {
      const app = createApplication({}).install(
        KafkaWithClients(noopClients(), k => k.brokers('b:9092').drainTimeout(drainTimeout)),
      )

      await expect(app.bootstrap()).rejects.toMatchObject({ code: 'ERR_KAFKA_INVALID_DURATION' })

      await app.close()
    },
  )

  it.each([0, -1, 1.5, Number.NaN, Number.POSITIVE_INFINITY])(
    'refuses a maxRecoveryFailures of %s, which is not a positive integer',
    async count => {
      const app = createApplication({}).install(
        KafkaWithClients(noopClients(), k => k.brokers('b:9092').maxRecoveryFailures(count)),
      )

      await expect(app.run()).rejects.toMatchObject({ code: 'ERR_KAFKA_INVALID_OPTION' })

      await app.close()
    },
  )

  it('reads maxRecoveryFailures from the configuration tree, and leaves it unset otherwise', async () => {
    const conf = newConfiguration(rootSchema)
      .source(env({ KAFKA__DEFAULT__MAX_RECOVERY_FAILURES: '3' }))
      .build().config
    const app = createApplication({ config: conf }).install(
      KafkaWithClients(noopClients(), (k, { config }) => k.config(config.kafka.default).brokers('b:9092')),
    )
    const unset = createApplication({}).install(KafkaWithClients(noopClients(), k => k.brokers('b:9092')))
    await app.bootstrap()
    await unset.bootstrap()

    expect(configOf(app.container, 'default').maxRecoveryFailures).toBe(3)
    expect(configOf(unset.container, 'default').maxRecoveryFailures).toBeUndefined()

    await app.close()
    await unset.close()
  })

  for (const option of ['concurrency', 'maxBuffered'] as const) {
    it.each([0, -1, 1.5, Number.NaN, Number.POSITIVE_INFINITY])(
      `refuses a ${option} of %s, which is not a positive integer`,
      async value => {
        const app = createApplication({}).install(
          KafkaWithClients(noopClients(), k => k.brokers('b:9092')[option](value)),
        )

        await expect(app.run()).rejects.toMatchObject({ code: 'ERR_KAFKA_INVALID_OPTION' })

        await app.close()
      },
    )
  }

  it('defaults concurrency to 1 and maxBuffered to 1024, and keeps what the builder sets', async () => {
    const defaults = createApplication({}).install(KafkaWithClients(noopClients(), k => k.brokers('b:9092')))
    const set = createApplication({}).install(
      KafkaWithClients(noopClients(), k => k.brokers('b:9092').concurrency(4).maxBuffered(2048)),
    )
    await defaults.bootstrap()
    await set.bootstrap()

    expect(configOf(defaults.container, 'default').concurrency).toBe(1)
    expect(configOf(defaults.container, 'default').maxBuffered).toBe(1024)
    expect(configOf(set.container, 'default').concurrency).toBe(4)
    expect(configOf(set.container, 'default').maxBuffered).toBe(2048)

    await defaults.close()
    await set.close()
  })

  it("keeps the builder's concurrency and maxBuffered over the configuration tree", async () => {
    const conf = newConfiguration(rootSchema)
      .source(env({ KAFKA__DEFAULT__CONCURRENCY: '3', KAFKA__DEFAULT__MAX_BUFFERED: '50' }))
      .build().config
    const app = createApplication({ config: conf }).install(
      KafkaWithClients(noopClients(), (k, { config }) =>
        k.config(config.kafka.default).brokers('b:9092').concurrency(7).maxBuffered(70),
      ),
    )
    await app.bootstrap()

    expect(configOf(app.container, 'default').concurrency).toBe(7)
    expect(configOf(app.container, 'default').maxBuffered).toBe(70)

    await app.close()
  })
})

// An encrypted EC key: a real one, since the TLS key is loaded into a secure context, not passed on as text.
const KEY_PASSPHRASE = 'printed-passphrase'
const KEY = generateKeyPairSync('ec', {
  namedCurve: 'prime256v1',
  privateKeyEncoding: { type: 'pkcs8', format: 'pem', cipher: 'aes-256-cbc', passphrase: KEY_PASSPHRASE },
  publicKeyEncoding: { type: 'spki', format: 'pem' },
}).privateKey

// The SASL settings a resolved configuration hands the library: the password is a function it calls.
function saslOf(config: ResolvedKafkaConfig): { mechanism?: string; username?: unknown; password?: unknown } {
  const sasl = config.connection.options().sasl
  return {
    mechanism: sasl?.mechanism,
    username: sasl?.username,
    password: typeof sasl?.password === 'function' ? sasl.password() : sasl?.password,
  }
}

// Bootstraps one default instance on clients that never connect, and hands back what it resolved, or why it failed.
async function resolveWith(configure: KafkaConfigurer<unknown>): Promise<ResolvedKafkaConfig> {
  const app = createApplication({}).install(KafkaWithClients(noopClients(), configure))
  try {
    await app.bootstrap()
    return configOf(app.container, 'default')
  } finally {
    await app.close()
  }
}

async function refusalOf(configure: KafkaConfigurer<unknown>): Promise<unknown> {
  return resolveWith(configure).then(
    () => undefined,
    (reason: unknown) => reason,
  )
}

describe('connection and producer options', () => {
  it('defaults to an idempotent producer with acks all and no compression', async () => {
    const config = await resolveWith(k => k.brokers('b'))

    expect(config.producer).toEqual({
      acks: -1,
      idempotent: true,
      compression: 'none',
      linger: undefined,
      maxBatchSize: undefined,
      retries: 3,
      retryDelay: undefined,
      sendTimeout: undefined,
      autocreateTopics: undefined,
      repeatOnStaleMetadata: undefined,
      maxBufferedMessages: undefined,
      maxBufferedSize: undefined,
      orderedSends: undefined,
    })
    expect(config.consumer).toEqual({})
    expect(config.client).toEqual({})
    expect(config.connection.options()).toEqual({})
  })

  it('leaves replicas to the broker when unset', async () => {
    const config = await resolveWith(k => k.brokers('b'))

    expect(config.topicProvisioning.replicas).toBe(undefined)
  })

  it('keeps the connection, producer and consumer setters over the configuration block', async () => {
    const config = await resolveWith(k =>
      k
        .brokers('b')
        .sasl({ mechanism: 'SCRAM-SHA-512', username: 'code', password: 'code-pw' })
        .tls({ ca: 'code-ca' })
        .tlsServerName('code-name')
        .producer({ compression: 'zstd' })
        .consumer({ fetchMaxWait: 100 * Millisecond })
        .client({ connectTimeout: 1 * Second })
        .config({
          sasl: { mechanism: 'PLAIN', username: 'cfg', password: 'cfg-pw' },
          tls: { ca: 'cfg-ca' },
          tlsServerName: 'cfg-name',
          producer: { compression: 'gzip' },
          consumer: { fetchMaxWait: 900 * Millisecond },
          client: { connectTimeout: 9 * Second, maxInflights: 4 },
        }),
    )

    expect(saslOf(config)).toEqual({ mechanism: 'SCRAM-SHA-512', username: 'code', password: 'code-pw' })
    expect(config.connection.options().tls).toEqual({ ca: 'code-ca' })
    expect(config.connection.options().tlsServerName).toBe('code-name')
    expect(config.producer.compression).toBe('zstd')
    expect(config.consumer.fetchMaxWait).toBe(100 * Millisecond)
    expect(config.client).toEqual({ connectTimeout: 1 * Second })
  })

  it('lets tlsServerName(false) in code turn off the name a block sets', async () => {
    const config = await resolveWith(k =>
      k.brokers('b').tlsServerName(false).config({ tls: true, tlsServerName: 'cfg' }),
    )

    expect(config.connection.options().tlsServerName).toBe(false)
  })

  it.each(['leader', 'none'] as const)('refuses acks %s on an idempotent producer', async acks => {
    const error = await refusalOf(k => k.brokers('b').producer({ acks }))

    expect(error).toMatchObject({ code: 'ERR_KAFKA_IDEMPOTENT_ACKS' })
  })

  it.each([
    ['leader', 1],
    ['none', 0],
  ] as const)('accepts acks %s with idempotence off', async (acks, number) => {
    const config = await resolveWith(k => k.brokers('b').producer({ acks, idempotent: false }))

    expect(config.producer.acks).toBe(number)
  })

  it("keeps the producer's retries, retry delay and send timeout as set", async () => {
    const config = await resolveWith(k =>
      k.brokers('b').producer({ retries: 10, retryDelay: 500 * Millisecond, sendTimeout: 2 * Minute }),
    )

    expect(config.producer).toMatchObject({ retries: 10, retryDelay: 500 * Millisecond, sendTimeout: 2 * Minute })
  })

  it.each([true, false])(
    'keeps producer.retries %s on an idempotent producer: the library retries without end, or never',
    async retries => {
      const config = await resolveWith(k => k.brokers('b').producer({ retries }))

      expect(config.producer.retries).toBe(retries)
    },
  )

  it('reads a boolean producer.retries from the configuration tree', async () => {
    const conf = newConfiguration(rootSchema)
      .source(new InlineConfigSource({ kafka: { default: { brokers: ['b:9092'], producer: { retries: false } } } }))
      .build().config
    const app = createApplication({ config: conf }).install(
      KafkaWithClients(noopClients(), (k, { config }) => k.config(config.kafka.default)),
    )
    await app.bootstrap()

    expect(configOf(app.container, 'default').producer.retries).toBe(false)

    await app.close()
  })

  it.each([
    ['1', 1],
    ['0', 0],
    ['true', 1],
    ['false', 0],
  ])('reads producer.retries %s from the environment as the number %s, never as a boolean', async (text, retries) => {
    const conf = newConfiguration(rootSchema)
      .source(
        env({
          KAFKA__DEFAULT__BROKERS: 'b:9092',
          KAFKA__DEFAULT__PRODUCER__IDEMPOTENT: 'false',
          KAFKA__DEFAULT__PRODUCER__RETRIES: text,
        }),
      )
      .build().config
    const app = createApplication({ config: conf }).install(
      KafkaWithClients(noopClients(), (k, { config }) => k.config(config.kafka.default)),
    )
    await app.bootstrap()

    expect(configOf(app.container, 'default').producer.retries).toBe(retries)

    await app.close()
  })

  it.each([-1, 1.5, Number.NaN])('refuses producer.retries %s', async retries => {
    const error = await refusalOf(k => k.brokers('b').producer({ retries, idempotent: false }))

    expect(error).toMatchObject({ code: 'ERR_KAFKA_INVALID_OPTION' })
  })

  it.each([-1, 1.5, Number.NaN])('refuses client.retries %s', async retries => {
    const error = await refusalOf(k => k.brokers('b').client({ retries }))

    expect(error).toMatchObject({ code: 'ERR_KAFKA_INVALID_OPTION' })
  })

  it.each([0, 1.5, Number.NaN])('refuses consumer.highWaterMark %s', async highWaterMark => {
    const error = await refusalOf(k => k.brokers('b').consumer({ highWaterMark }))

    expect(error).toMatchObject({ code: 'ERR_KAFKA_INVALID_OPTION' })
  })

  it.each([true, false, 0, 7])('accepts client.retries %s', async retries => {
    const config = await resolveWith(k => k.brokers('b').client({ retries }))

    expect(config.client).toEqual({ retries })
  })

  it.each([0, 1])(
    'refuses %s retries on an idempotent producer, which the library would retry without end',
    async retries => {
      const error = await refusalOf(k => k.brokers('b').producer({ retries }))

      expect(error).toMatchObject({ code: 'ERR_KAFKA_INVALID_OPTION' })
    },
  )

  it.each([0, 1])('accepts %s retries with idempotence off', async retries => {
    const config = await resolveWith(k => k.brokers('b').producer({ retries, idempotent: false }))

    expect(config.producer.retries).toBe(retries)
  })

  it.each([
    ['producer.linger', { producer: { linger: -0.5 } }],
    ['producer.linger', { producer: { linger: MAX_TIMER_DELAY + 1 } }],
    ['producer.retryDelay', { producer: { retryDelay: -1 } }],
    ['producer.sendTimeout', { producer: { sendTimeout: 0 } }],
    ['producer.sendTimeout', { producer: { sendTimeout: MAX_TIMER_DELAY + 1 } }],
    ['retry.backoff.delay', { retry: { attempts: 2, backoff: { type: 'fixed' as const, delay: -0.5 } } }],
    ['consumer.sessionTimeout', { consumer: { sessionTimeout: 0 } }],
    ['consumer.rebalanceTimeout', { consumer: { rebalanceTimeout: Number.NaN } }],
    ['consumer.heartbeatInterval', { consumer: { heartbeatInterval: -1 } }],
    ['consumer.rebalanceTimeout', { consumer: { rebalanceTimeout: MAX_TIMER_DELAY + 1 } }],
    ['consumer.fetchMaxWait', { consumer: { fetchMaxWait: MAX_TIMER_DELAY + 1 } }],
    ['client.retryDelay', { client: { retryDelay: -1 } }],
    ['client.retryDelay', { client: { retryDelay: MAX_TIMER_DELAY + 1 } }],
    ['consumer.fetchErrorBackoff', { consumer: { fetchErrorBackoff: -1 } }],
    ['consumer.fetchErrorBackoff', { consumer: { fetchErrorBackoff: MAX_TIMER_DELAY + 1 } }],
    ['consumer.heartbeatStallTimeout', { consumer: { heartbeatStallTimeout: -1 } }],
    ['consumer.heartbeatStallTimeout', { consumer: { heartbeatStallTimeout: MAX_TIMER_DELAY + 1 } }],
    ['consumer.leaveGroupTimeout', { consumer: { leaveGroupTimeout: -1 } }],
    ['consumer.leaveGroupTimeout', { consumer: { leaveGroupTimeout: MAX_TIMER_DELAY + 1 } }],
    ['consumer.commitLinger', { consumer: { commitLinger: -1 } }],
    ['consumer.commitLinger', { consumer: { commitLinger: MAX_TIMER_DELAY + 1 } }],
    ['consumer.groupLostRejoinDelay', { consumer: { groupLostRejoinDelay: -1 } }],
    ['consumer.groupLostRejoinDelay', { consumer: { groupLostRejoinDelay: MAX_TIMER_DELAY + 1 } }],
    ['fallbackDuration', { fallbackMode: 'duration' as const, fallbackDuration: -1 }],
    ['fallbackDuration', { fallbackMode: 'duration' as const, fallbackDuration: Number.NaN }],
    ['fallbackDuration', { fallbackMode: 'duration' as const, fallbackDuration: Number.POSITIVE_INFINITY }],
    ['client.timeout', { client: { timeout: 0 } }],
    ['client.connectTimeout', { client: { connectTimeout: 0 } }],
    ['client.requestTimeout', { client: { requestTimeout: MAX_TIMER_DELAY + 1 } }],
    ['client.connectionsMaxIdle', { client: { connectionsMaxIdle: -1 } }],
    ['client.keepAlive.initialDelay', { client: { keepAlive: { initialDelay: -1 } } }],
    ['client.keepAlive.interval', { client: { keepAlive: { interval: -1 } } }],
    ['client.metadataMaxAge', { client: { metadataMaxAge: -1 } }],
    ['client.knownBrokersMaxAge', { client: { knownBrokersMaxAge: Number.NaN } }],
    ['client.knownBrokersMaxAge', { client: { knownBrokersMaxAge: Number.POSITIVE_INFINITY } }],
  ])('refuses %s out of range', async (_option, settings) => {
    const error = await refusalOf(k => k.brokers('b').config(settings))

    expect(error).toMatchObject({ code: 'ERR_KAFKA_INVALID_DURATION' })
  })

  it.each([
    ['client.maxInflights', 0, { client: { maxInflights: 0 } }],
    ['client.maxInflights', 1.5, { client: { maxInflights: 1.5 } }],
    ['client.maxRetryErrors', 0, { client: { maxRetryErrors: 0 } }],
    ['client.maxAbsentKnownBrokers', -1, { client: { maxAbsentKnownBrokers: -1 } }],
    ['client.keepAlive.count', 0, { client: { keepAlive: { count: 0 } } }],
    ['producer.maxBufferedMessages', 0, { producer: { maxBufferedMessages: 0 } }],
  ])('refuses %s of %s', async (_option, _value, settings) => {
    const error = await refusalOf(k => k.brokers('b').config(settings))

    expect(error).toMatchObject({ code: 'ERR_KAFKA_INVALID_OPTION' })
  })

  it.each([
    ['client.maxResponseSize', 0, { client: { maxResponseSize: 0 } }],
    ['client.maxResponseSize', 2_147_483_648, { client: { maxResponseSize: 2_147_483_648 } }],
    ['producer.maxBufferedSize', 0, { producer: { maxBufferedSize: 0 } }],
    ['producer.maxBufferedSize', 1.5, { producer: { maxBufferedSize: 1.5 } }],
  ])('refuses %s of %s bytes', async (_option, _value, settings) => {
    const error = await refusalOf(k => k.brokers('b').config(settings))

    expect(error).toMatchObject({ code: 'ERR_KAFKA_INVALID_SIZE' })
  })

  it.each(['initialDelay', 'interval'] as const)(
    'refuses a keepAlive %s under 1 second in strict mode, where the library would fail every send',
    async option => {
      const error = await refusalOf(k =>
        k.brokers('b').client({ strict: true, keepAlive: { [option]: 500 * Millisecond } }),
      )

      expect(error).toMatchObject({ code: 'ERR_KAFKA_INVALID_DURATION' })
    },
  )

  it.each([
    ['0 in strict mode, which keeps the system default', true, 0],
    ['1 second in strict mode', true, 1 * Second],
    ['one that rounds up to 1 second in strict mode', true, 999.5 * Millisecond],
    ['one under 1 second outside strict mode', false, 500 * Millisecond],
  ])('accepts a keepAlive span of %s', async (_case, strict, span) => {
    const client = { strict, keepAlive: { initialDelay: span, interval: span } }

    expect((await resolveWith(k => k.brokers('b').client(client))).client).toEqual(client)
  })

  it.each(['order service', 'orders\n', ''])(
    'refuses the client id %j in strict mode, where the library would fail every send',
    async clientID => {
      const error = await refusalOf(k => k.brokers('b').clientID(clientID).client({ strict: true }))

      expect(error).toMatchObject({ code: 'ERR_KAFKA_INVALID_OPTION' })
    },
  )

  it('accepts a client id with a space outside strict mode', async () => {
    expect((await resolveWith(k => k.brokers('b').clientID('order service'))).clientId).toBe('order service')
  })

  it('accepts a known-broker age past the longest timer, and a buffer past 2 GiB', async () => {
    const config = await resolveWith(k =>
      k
        .brokers('b')
        .client({ knownBrokersMaxAge: 30 * Day })
        .producer({ maxBufferedSize: 4 * GiB }),
    )

    expect(config.client.knownBrokersMaxAge).toBe(30 * Day)
    expect(config.producer.maxBufferedSize).toBe(4 * GiB)
  })

  it('reads the client settings and the TLS server name from the environment', async () => {
    const conf = newConfiguration(rootSchema)
      .source(
        env({
          KAFKA__DEFAULT__BROKERS: 'b:9092',
          KAFKA__DEFAULT__CLIENT__CONNECT_TIMEOUT: '2s',
          KAFKA__DEFAULT__CLIENT__KEEP_ALIVE__INITIAL_DELAY: '30s',
          KAFKA__DEFAULT__CLIENT__MAX_RESPONSE_SIZE: '100mb',
          KAFKA__DEFAULT__TLS_SERVER_NAME: 'kafka.internal',
          KAFKA__DEFAULT__PRODUCER__AUTOCREATE_TOPICS: 'true',
        }),
      )
      .build().config
    const app = createApplication({ config: conf }).install(
      KafkaWithClients(noopClients(), (k, { config }) => k.config(config.kafka.default)),
    )
    await app.bootstrap()

    const config = configOf(app.container, 'default')
    expect(config.client).toEqual({
      connectTimeout: 2 * Second,
      keepAlive: { initialDelay: 30 * Second },
      maxResponseSize: 100 * MiB,
    })
    expect(config.connection.options().tlsServerName).toBe('kafka.internal')
    expect(config.producer.autocreateTopics).toBe(true)

    await app.close()
  })

  it('reads the fetch, stall, leave and retry settings from the environment', async () => {
    const conf = newConfiguration(rootSchema)
      .source(
        env({
          KAFKA__DEFAULT__BROKERS: 'b:9092',
          KAFKA__DEFAULT__CONSUMER__AUTOCREATE_TOPICS: 'true',
          KAFKA__DEFAULT__CONSUMER__FETCH_ERROR_BACKOFF: '250ms',
          KAFKA__DEFAULT__CONSUMER__RECOVER_FETCH_ERRORS: 'true',
          KAFKA__DEFAULT__CONSUMER__ISOLATION_LEVEL: 'read_uncommitted',
          KAFKA__DEFAULT__CONSUMER__HIGH_WATER_MARK: '256',
          KAFKA__DEFAULT__CONSUMER__HEARTBEAT_STALL_TIMEOUT: '30s',
          KAFKA__DEFAULT__CONSUMER__LEAVE_GROUP_TIMEOUT: '5s',
          KAFKA__DEFAULT__CONSUMER__COMMIT_LINGER: '100ms',
          KAFKA__DEFAULT__CONSUMER__KEEP_POSITIONS_ON_REBALANCE: 'true',
          KAFKA__DEFAULT__CONSUMER__WAIT_FOR_PENDING_COMMITS_ON_REBALANCE: 'true',
          KAFKA__DEFAULT__CONSUMER__GROUP_PROTOCOL: 'consumer',
          KAFKA__DEFAULT__CONSUMER__GROUP_REMOTE_ASSIGNOR: 'range',
          KAFKA__DEFAULT__CONSUMER__GROUP_INSTANCE_ID: 'pod-0',
          KAFKA__DEFAULT__CONSUMER__GROUP_LOST_REJOIN_DELAY: '5s',
          KAFKA__DEFAULT__CONSUMER__PROTOCOLS__0__NAME: 'cooperative-sticky',
          KAFKA__DEFAULT__CONSUMER__PROTOCOLS__0__VERSION: '3',
          KAFKA__DEFAULT__CONSUMER__PROTOCOLS__1__NAME: 'roundrobin',
          KAFKA__DEFAULT__CONSUMER__PROTOCOLS__1__VERSION: '1',
          KAFKA__DEFAULT__CONSUMER__PROTOCOLS__1__METADATA: 'rack-1',
          KAFKA__DEFAULT__CLIENT__RETRIES: '5',
          KAFKA__DEFAULT__CLIENT__RETRY_DELAY: '2s',
        }),
      )
      .build().config
    const app = createApplication({ config: conf }).install(
      KafkaWithClients(noopClients(), (k, { config }) => k.config(config.kafka.default)),
    )
    await app.bootstrap()

    const config = configOf(app.container, 'default')
    expect(config.consumer).toEqual({
      autocreateTopics: true,
      fetchErrorBackoff: 250 * Millisecond,
      recoverFetchErrors: true,
      isolationLevel: 'read_uncommitted',
      highWaterMark: 256,
      heartbeatStallTimeout: 30 * Second,
      leaveGroupTimeout: 5 * Second,
      commitLinger: 100 * Millisecond,
      keepPositionsOnRebalance: true,
      waitForPendingCommitsOnRebalance: true,
      groupProtocol: 'consumer',
      groupRemoteAssignor: 'range',
      groupInstanceId: 'pod-0',
      groupLostRejoinDelay: 5 * Second,
      protocols: [
        { name: 'cooperative-sticky', version: 3 },
        { name: 'roundrobin', version: 1, metadata: 'rack-1' },
      ],
    })
    expect(config.client).toEqual({ retries: 5, retryDelay: 2 * Second })

    await app.close()
  })

  it('refuses heartbeatInterval equal to sessionTimeout, which the library refuses too', async () => {
    const error = await refusalOf(k =>
      k.brokers('b').consumer({ sessionTimeout: 10 * Second, heartbeatInterval: 10 * Second }),
    )

    expect(error).toMatchObject({ code: 'ERR_KAFKA_INVALID_DURATION' })
  })

  it('refuses heartbeatInterval equal to the default sessionTimeout', async () => {
    const error = await refusalOf(k => k.brokers('b').consumer({ heartbeatInterval: 60 * Second }))

    expect(error).toMatchObject({ code: 'ERR_KAFKA_INVALID_DURATION' })
  })

  it('refuses rebalanceTimeout shorter than sessionTimeout', async () => {
    const error = await refusalOf(k =>
      k.brokers('b').consumer({ sessionTimeout: 30 * Second, rebalanceTimeout: 20 * Second }),
    )

    expect(error).toMatchObject({ code: 'ERR_KAFKA_INVALID_DURATION' })
  })

  it('refuses timeouts that become equal once rounded up to whole milliseconds', async () => {
    const error = await refusalOf(k =>
      k.brokers('b').consumer({ sessionTimeout: 10_000.9, heartbeatInterval: 10_000.2 }),
    )

    expect(error).toMatchObject({ code: 'ERR_KAFKA_INVALID_DURATION' })
  })

  it('accepts fractional timeouts in order', async () => {
    const config = await resolveWith(k =>
      k.brokers('b').consumer({ heartbeatInterval: 100.5, sessionTimeout: 200.5, rebalanceTimeout: 300.5 }),
    )

    expect(config.consumer).toEqual({ heartbeatInterval: 100.5, sessionTimeout: 200.5, rebalanceTimeout: 300.5 })
  })

  const sizes = ['producer.maxBatchSize', 'consumer.fetchMaxSize', 'consumer.fetchMaxPartitionSize'] as const
  const sizeSettings = (option: string, value: number) => {
    const [group, field] = option.split('.') as ['producer' | 'consumer', string]
    return { [group]: { [field]: value } }
  }

  it.each([
    ...[...sizes, 'consumer.fetchMinSize'].flatMap(option => [
      [option, -1],
      [option, 1.5],
      [option, 2_147_483_648],
    ]),
    ...sizes.map(option => [option, 0]),
  ] as Array<[string, number]>)('refuses %s of %s bytes', async (option, value) => {
    const error = await refusalOf(k => k.brokers('b').config(sizeSettings(option, value)))

    expect(error).toMatchObject({ code: 'ERR_KAFKA_INVALID_SIZE' })
  })

  it('accepts each size at its bounds', async () => {
    const config = await resolveWith(k =>
      k
        .brokers('b')
        .producer({ maxBatchSize: 2_147_483_647 })
        .consumer({ fetchMinSize: 0, fetchMaxSize: 2_147_483_647, fetchMaxPartitionSize: 2_147_483_647 }),
    )

    expect(config.producer.maxBatchSize).toBe(2_147_483_647)
    expect(config.consumer).toEqual({
      fetchMinSize: 0,
      fetchMaxSize: 2_147_483_647,
      fetchMaxPartitionSize: 2_147_483_647,
    })
  })

  it.each([
    [{ replicas: 0 }],
    [{ replicas: 32_768 }],
    [{ replicas: 1.5 }],
    [{ partitions: 0 }],
    [{ partitions: 2_147_483_648 }],
  ])('refuses topic counts out of range: %j', async provisioning => {
    const error = await refusalOf(k => k.brokers('b').topicProvisioning(provisioning))

    expect(error).toMatchObject({ code: 'ERR_KAFKA_INVALID_OPTION' })
  })

  it('accepts replicas 32767, the most the wire carries', async () => {
    const config = await resolveWith(k => k.brokers('b').topicProvisioning({ replicas: 32_767 }))

    expect(config.topicProvisioning.replicas).toBe(32_767)
  })

  it('drops tls keys a configuration block may not carry', async () => {
    const config = await resolveWith(k =>
      k.brokers('b').config({ tls: { ca: 'cfg-ca', rejectUnauthorized: false } as never }),
    )

    expect(config.connection.options().tls).toEqual({ ca: 'cfg-ca' })
  })

  it('keeps a Buffer key given with k.tls()', async () => {
    const key = Buffer.from(KEY)

    const config = await resolveWith(k =>
      k.brokers('b').tls({ key, passphrase: KEY_PASSPHRASE, rejectUnauthorized: false }),
    )

    // Loaded into a secure context, with the Node option kept beside it.
    expect(config.connection.options().tls?.secureContext).toBeDefined()
    expect(config.connection.options().tls?.key).toBe(undefined)
    expect(config.connection.options().tls?.rejectUnauthorized).toBe(false)
  })

  it('replaces the whole OAUTHBEARER block with what k.sasl was given, a token function included', async () => {
    const token = (): string => 'code-token'

    const config = await resolveWith(k =>
      k
        .brokers('b')
        .sasl({ mechanism: 'OAUTHBEARER', token })
        .config({ sasl: { mechanism: 'OAUTHBEARER', token: 'cfg-token', reauthFraction: 0.5 } }),
    )

    expect(config.connection.options().sasl?.token).toBe(token)
    expect(config.connection.options().sasl?.reauthFraction).toBe(undefined)
  })

  it.each([
    ['PLAIN', { mechanism: 'PLAIN', username: 'u', password: 'printed-password' }],
    ['OAUTHBEARER', { mechanism: 'OAUTHBEARER', token: 'printed-token' }],
  ] as const)('prints no secret from the resolved configuration, with %s', async (_mechanism, sasl) => {
    const config = await resolveWith(k => k.brokers('b').sasl(sasl).tls({ key: KEY, passphrase: KEY_PASSPHRASE }))

    const printing = [
      JSON.stringify(config),
      inspect(config, { depth: Infinity }),
      inspect(config, { depth: Infinity, customInspect: false, showHidden: true }),
    ]
    for (const printed of printing) {
      expect(printed).not.toContain('printed-password')
      expect(printed).not.toContain('printed-token')
      expect(printed).not.toContain(KEY.split('\n')[1]!)
      expect(printed).not.toContain(KEY_PASSPHRASE)
    }
  })

  it.each([-1 * Millisecond, MAX_TIMER_DELAY + 1])('refuses a sasl.reauthLeadTime of %s', async reauthLeadTime => {
    const error = await refusalOf(k =>
      k.brokers('b').sasl({ mechanism: 'PLAIN', username: 'u', password: 'p', reauthLeadTime }),
    )

    expect(error).toMatchObject({ code: 'ERR_KAFKA_INVALID_DURATION' })
  })

  it('accepts a sasl.reauthLeadTime of 0', async () => {
    const config = await resolveWith(k =>
      k.brokers('b').sasl({ mechanism: 'PLAIN', username: 'u', password: 'p', reauthLeadTime: 0 }),
    )

    expect(config.connection.options().sasl?.reauthLeadTime).toBe(0)
  })

  it.each([0, -0.1, 80, Number.NaN])(
    'refuses a sasl.reauthFraction of %s, which logs in again in a loop or only after the session ends',
    async reauthFraction => {
      const error = await refusalOf(k =>
        k.brokers('b').sasl({ mechanism: 'PLAIN', username: 'u', password: 'p', reauthFraction }),
      )

      expect(error).toMatchObject({ code: 'ERR_KAFKA_INVALID_OPTION' })
    },
  )

  it('accepts a sasl.reauthFraction of 1, the whole session', async () => {
    const config = await resolveWith(k =>
      k.brokers('b').sasl({ mechanism: 'PLAIN', username: 'u', password: 'p', reauthFraction: 1 }),
    )

    expect(config.connection.options().sasl?.reauthFraction).toBe(1)
  })

  it('marks the password and the token of a sasl block as secrets, for what shows the configuration to mask', () => {
    const [password, token] = KafkaConfigSchema.properties.sasl.anyOf

    expect(isSecretSchema(password.properties.password)).toBe(true)
    expect(isSecretSchema(token.properties.token)).toBe(true)
  })

  it('reads an OAUTHBEARER block with its re-authentication settings', async () => {
    const sasl = {
      mechanism: 'OAUTHBEARER',
      token: 'block-token',
      oauthBearerExtensions: { traceId: 't-1' },
      reauthFraction: 0.5,
      reauthLeadTime: '10s',
      lazyReauthentication: true,
    }
    const conf = newConfiguration(rootSchema)
      .source(new InlineConfigSource({ kafka: { default: { brokers: ['b:9092'], sasl } } }))
      .build().config
    const app = createApplication({ config: conf }).install(
      KafkaWithClients(noopClients(), (k, { config }) => k.config(config.kafka.default)),
    )
    await app.bootstrap()

    const resolved = configOf(app.container, 'default').connection.options().sasl
    expect(resolved).toMatchObject({
      mechanism: 'OAUTHBEARER',
      oauthBearerExtensions: { traceId: 't-1' },
      reauthFraction: 0.5,
      reauthLeadTime: 10_000,
      lazyReauthentication: true,
    })
    expect((resolved!.token as () => string)()).toBe('block-token')

    await app.close()
  })

  it.each([
    ['OAUTHBEARER without a token', { mechanism: 'OAUTHBEARER' }],
    ['PLAIN without a password', { mechanism: 'PLAIN', username: 'u' }],
    ['GSSAPI, which only code can set', { mechanism: 'GSSAPI' }],
  ])('refuses a configured sasl block of %s', async (_case, sasl) => {
    const conf = newConfiguration(rootSchema)
      .source(new InlineConfigSource({ kafka: { default: { brokers: ['b:9092'], sasl } } }))
      .build().config
    const app = createApplication({ config: conf }).install(
      KafkaWithClients(noopClients(), (k, { config }) => k.config(config.kafka.default)),
    )

    await expect(app.bootstrap()).rejects.toBeInstanceOf(ErrConfigValidation)

    await app.close()
  })

  it('accepts fetchMaxWait 0, an immediate answer', async () => {
    const config = await resolveWith(k => k.brokers('b').consumer({ fetchMaxWait: 0 }))

    expect(config.consumer.fetchMaxWait).toBe(0)
  })

  it('accepts 0 for the fetch backoff, the stall timeout, the leave timeout, the commit linger and the rejoin delay', async () => {
    const consumer = {
      fetchErrorBackoff: 0,
      heartbeatStallTimeout: 0,
      leaveGroupTimeout: 0,
      commitLinger: 0,
      groupLostRejoinDelay: 0,
    }

    const config = await resolveWith(k => k.brokers('b').consumer(consumer))

    expect(config.consumer).toEqual(consumer)
  })

  it('refuses fallbackMode duration without a duration, before any consumer joins', async () => {
    const error = await refusalOf(k => k.brokers('b').config({ fallbackMode: 'duration' }))

    expect(error).toMatchObject({ code: 'ERR_KAFKA_INVALID_OPTION' })
  })

  it('refuses a fallbackDuration under another mode', async () => {
    const error = await refusalOf(k => k.brokers('b').config({ fallbackMode: 'latest', fallbackDuration: 7 * Day }))

    expect(error).toMatchObject({ code: 'ERR_KAFKA_INVALID_OPTION' })
  })

  it('accepts a fallback duration past the longest timer', async () => {
    const config = await resolveWith(k => k.brokers('b').fallbackMode('duration', 60 * Day))

    expect(config.fallbackDuration).toBe(60 * Day)
  })

  it('takes the fallback mode and its duration from the same place', async () => {
    const block = { fallbackMode: 'duration' as const, fallbackDuration: 7 * Day }

    const latest = await resolveWith(k => k.brokers('b').config(block).fallbackMode('latest'))
    const shorter = await resolveWith(k =>
      k
        .brokers('b')
        .config(block)
        .fallbackMode('duration', 1 * Day),
    )

    expect(latest.fallbackMode).toBe('latest')
    expect(latest.fallbackDuration).toBeUndefined()
    expect(shorter.fallbackDuration).toBe(1 * Day)
  })

  it('drops the duration of an earlier fallbackMode call when a later one sets another mode', async () => {
    const config = await resolveWith(k =>
      k
        .brokers('b')
        .fallbackMode('duration', 7 * Day)
        .fallbackMode('latest'),
    )

    expect(config.fallbackMode).toBe('latest')
    expect(config.fallbackDuration).toBeUndefined()
  })

  it('accepts a session longer than the default rebalance timeout when a rebalance waits for commits', async () => {
    const consumer = { sessionTimeout: 2 * Minute, waitForPendingCommitsOnRebalance: true }

    const config = await resolveWith(k => k.brokers('b').consumer(consumer))

    expect(config.consumer).toEqual(consumer)
  })

  it('refuses a session longer than the default rebalance timeout when a rebalance does not wait', async () => {
    const error = await refusalOf(k => k.brokers('b').consumer({ sessionTimeout: 2 * Minute }))

    expect(error).toMatchObject({ code: 'ERR_KAFKA_INVALID_DURATION' })
  })

  it.each([0, MAX_TIMER_DELAY])('accepts client.retryDelay %s', async retryDelay => {
    const config = await resolveWith(k => k.brokers('b').client({ retryDelay }))

    expect(config.client).toEqual({ retryDelay })
  })

  it.each([
    ['fetchMaxWait', { fetchMaxWait: MAX_TIMER_DELAY }],
    ['rebalanceTimeout', { rebalanceTimeout: MAX_TIMER_DELAY }],
    ['fetchErrorBackoff', { fetchErrorBackoff: MAX_TIMER_DELAY }],
    ['heartbeatStallTimeout', { heartbeatStallTimeout: MAX_TIMER_DELAY }],
    ['leaveGroupTimeout', { leaveGroupTimeout: MAX_TIMER_DELAY }],
    ['commitLinger', { commitLinger: MAX_TIMER_DELAY }],
    ['groupLostRejoinDelay', { groupLostRejoinDelay: MAX_TIMER_DELAY }],
  ])('accepts %s up to the longest timer', async (_option, consumer) => {
    const config = await resolveWith(k => k.brokers('b').consumer(consumer))

    expect(config.consumer).toEqual(consumer)
  })

  it('reads tls true from the environment', async () => {
    const conf = newConfiguration(rootSchema)
      .source(env({ KAFKA__DEFAULT__TLS: 'true' }))
      .build().config
    const app = createApplication({ config: conf }).install(
      KafkaWithClients(noopClients(), (k, { config }) => k.config(config.kafka.default).brokers('b:9092')),
    )
    await app.bootstrap()

    expect(configOf(app.container, 'default').connection.options().tls).toEqual({})

    await app.close()
  })

  it('reads a tls file, sasl and producer settings from the environment', async ({ onTestFinished }) => {
    const dir = await mkdtemp(join(tmpdir(), 'kafka-builder-'))
    onTestFinished(() => rm(dir, { recursive: true, force: true }))
    const caFile = join(dir, 'ca.pem')
    await writeFile(caFile, 'ca-from-file')
    const conf = newConfiguration(rootSchema)
      .source(
        env({
          KAFKA__DEFAULT__TLS__CA_FILE: caFile,
          KAFKA__DEFAULT__SASL__MECHANISM: 'SCRAM-SHA-256',
          KAFKA__DEFAULT__SASL__USERNAME: 'u',
          KAFKA__DEFAULT__SASL__PASSWORD: 'p',
          KAFKA__DEFAULT__PRODUCER__COMPRESSION: 'zstd',
          KAFKA__DEFAULT__PRODUCER__LINGER: '5ms',
          KAFKA__DEFAULT__PRODUCER__IDEMPOTENT: 'false',
          KAFKA__DEFAULT__PRODUCER__MAX_BATCH_SIZE: '16kb',
          KAFKA__DEFAULT__PRODUCER__RETRIES: '5',
          KAFKA__DEFAULT__PRODUCER__RETRY_DELAY: '250ms',
          KAFKA__DEFAULT__PRODUCER__SEND_TIMEOUT: '2m',
        }),
      )
      .build().config
    const app = createApplication({ config: conf }).install(
      KafkaWithClients(noopClients(), (k, { config }) => k.config(config.kafka.default).brokers('b:9092')),
    )
    await app.bootstrap()

    const config = configOf(app.container, 'default')
    expect(saslOf(config)).toEqual({ mechanism: 'SCRAM-SHA-256', username: 'u', password: 'p' })
    expect(config.connection.options().tls).toEqual({ ca: 'ca-from-file' })
    expect(config.producer).toEqual({
      acks: -1,
      idempotent: false,
      compression: 'zstd',
      linger: 5 * Millisecond,
      maxBatchSize: 16_384,
      retries: 5,
      retryDelay: 250 * Millisecond,
      sendTimeout: 2 * Minute,
    })

    await app.close()
  })
})

@KafkaHandler()
@Profile('kb-log')
class LoggedConsumer {
  @KafkaListener({ topics: 'kb-log', groupID: 'kb-log' })
  on(): void {}
}

@KafkaHandler({ instance: 'orders' })
@Profile('kb-log-orders')
class LoggedOrdersConsumer {
  @KafkaListener({ topics: 'kb-log-orders', groupID: 'kb-log-orders' })
  on(): void {}
}

const kbOwnContainer = deferred<KafkaListenerContainer>()

@KafkaHandler([$i.provide(KafkaListenerContainer)])
@Profile('kb-own')
class OwnContainerConsumer {
  readonly #container: Provider<KafkaListenerContainer>

  constructor(container: Provider<KafkaListenerContainer>) {
    this.#container = container
  }

  @KafkaListener({ topics: 'kb-own', groupID: 'kb-own' })
  on(): void {
    kbOwnContainer.resolve(this.#container.get())
  }
}

const kbOwnContainerDirect = deferred<KafkaListenerContainer>()

@KafkaHandler([KafkaListenerContainer])
@Profile('kb-own-direct')
class OwnContainerDirectConsumer {
  constructor(readonly container: KafkaListenerContainer) {}

  @KafkaListener({ topics: 'kb-own-direct', groupID: 'kb-own-direct' })
  on(): void {
    kbOwnContainerDirect.resolve(this.container)
  }
}

describe("a handler that uses its instance's listener container", () => {
  it('reaches it through a provider', async ({ onTestFinished }) => {
    const broker = new FakeBroker()
    const app = createApplication({ profiles: ['kb-own'] }).install(
      KafkaWithClients(broker.clients(), k => k.brokers('b:9092')),
    )
    onTestFinished(() => app.close())
    await app.run()

    broker.produce({ topic: 'kb-own', value: 'v' })

    expect(await kbOwnContainer.promise).toBe(app.container.get(KafkaListenerContainer))
  })

  it('reaches it injected directly', async ({ onTestFinished }) => {
    const broker = new FakeBroker()
    const app = createApplication({ profiles: ['kb-own-direct'] }).install(
      KafkaWithClients(broker.clients(), k => k.brokers('b:9092')),
    )
    onTestFinished(() => app.close())
    await app.run()

    broker.produce({ topic: 'kb-own-direct', value: 'v' })

    expect(await kbOwnContainerDirect.promise).toBe(app.container.get(KafkaListenerContainer))
  })
})

describe('instance logger', () => {
  // The record the engine writes when its start finished: the only one with a `consumers` field.
  const started = (log: RecordingLogger) => log.at('info').filter(record => 'consumers' in record.fields)

  it('writes through a child of the application logger named kafka', async ({ onTestFinished }) => {
    const rec = new RecordingLogger()
    const app = createApplication({ profiles: ['kb-log'], logger: rec }).install(
      KafkaWithClients(new FakeBroker().clients(), k => k.brokers('b:9092')),
    )
    onTestFinished(() => app.close())

    await app.run()

    const records = started(rec)
    expect(records).toHaveLength(1)
    expect(records[0]!.fields).toStrictEqual({ consumers: 1 })
    expect(records[0]!.bindings).toStrictEqual({ name: 'kafka' })
  })

  it('names a named instance kafka:<name>', async ({ onTestFinished }) => {
    const rec = new RecordingLogger()
    const app = createApplication({ profiles: ['kb-log-orders'], logger: rec }).install(
      KafkaWithClients(new FakeBroker().clients(), 'orders', k => k.brokers('b:9092')),
    )
    onTestFinished(() => app.close())

    await app.run()

    const records = started(rec)
    expect(records).toHaveLength(1)
    expect(records[0]!.fields).toStrictEqual({ consumers: 1 })
    expect(records[0]!.bindings).toStrictEqual({ name: 'kafka:orders' })
  })

  it('uses the logger k.logger() gives as it is, with no child binding', async ({ onTestFinished }) => {
    const rec = new RecordingLogger()
    const own = new RecordingLogger()
    const app = createApplication({ profiles: ['kb-log'], logger: rec }).install(
      KafkaWithClients(new FakeBroker().clients(), k => k.brokers('b:9092').logger(own)),
    )
    onTestFinished(() => app.close())

    await app.run()

    const records = started(own)
    expect(records).toHaveLength(1)
    expect(records[0]!.fields).toStrictEqual({ consumers: 1 })
    expect(records[0]!.bindings).toStrictEqual({})
    expect(started(rec)).toHaveLength(0)
  })

  it('writes no record of its own with k.logger(false)', async ({ onTestFinished }) => {
    const rec = new RecordingLogger()
    const app = createApplication({ profiles: ['kb-log'], logger: rec }).install(
      KafkaWithClients(new FakeBroker().clients(), k => k.brokers('b:9092').logger(false)),
    )
    onTestFinished(() => app.close())

    await app.run()

    expect(started(rec)).toHaveLength(0)
    expect(rec.records.filter(record => String(record.bindings.name).startsWith('kafka'))).toHaveLength(0)
  })
})

describe('errorDetail', () => {
  it('defaults to message', async () => {
    const app = createApplication({}).install(KafkaWithClients(noopClients(), k => k.brokers('b:9092')))
    await app.bootstrap()

    expect(configOf(app.container, 'default').errorDetail).toBe('message')

    await app.close()
  })

  it.each(['minimal', 'message', 'debug'] as const)('reads %s from the configuration tree', async errorDetail => {
    const conf = newConfiguration(rootSchema)
      .source(new InlineConfigSource({ kafka: { default: { errorDetail } } }))
      .build().config
    const app = createApplication({ config: conf }).install(
      KafkaWithClients(noopClients(), (k, { config }) => k.config(config.kafka.default).brokers('b:9092')),
    )
    await app.bootstrap()

    expect(configOf(app.container, 'default').errorDetail).toBe(errorDetail)

    await app.close()
  })

  it('keeps the setter over the configuration block', async () => {
    const app = createApplication({}).install(
      KafkaWithClients(noopClients(), k => k.brokers('b:9092').errorDetail('minimal').config({ errorDetail: 'debug' })),
    )
    await app.bootstrap()

    expect(configOf(app.container, 'default').errorDetail).toBe('minimal')

    await app.close()
  })

  it('resolves a value that is not a level to minimal, the least data', async () => {
    const app = createApplication({}).install(
      KafkaWithClients(noopClients(), k => k.brokers('b:9092').config({ errorDetail: 'loud' as never })),
    )
    await app.bootstrap()

    expect(configOf(app.container, 'default').errorDetail).toBe('minimal')

    await app.close()
  })

  it('refuses a configured value that is not a level', async () => {
    const conf = newConfiguration(rootSchema)
      .source(new InlineConfigSource({ kafka: { default: { errorDetail: 'loud' } } }))
      .build().config
    const app = createApplication({ config: conf }).install(
      KafkaWithClients(noopClients(), (k, { config }) => k.config(config.kafka.default).brokers('b:9092')),
    )

    await expect(app.bootstrap()).rejects.toBeInstanceOf(ErrConfigValidation)

    await app.close()
  })
})

describe('lagInterval', () => {
  it('is left unset by default', async () => {
    const app = createApplication({}).install(KafkaWithClients(noopClients(), k => k.brokers('b:9092')))
    await app.bootstrap()

    expect(configOf(app.container, 'default').lagInterval).toBeUndefined()

    await app.close()
  })

  it('reads it from the configuration tree as text', async () => {
    const conf = newConfiguration(rootSchema)
      .source(new InlineConfigSource({ kafka: { default: { lagInterval: '30s' } } }))
      .build().config
    const app = createApplication({ config: conf }).install(
      KafkaWithClients(noopClients(), (k, { config }) => k.config(config.kafka.default).brokers('b:9092')),
    )
    await app.bootstrap()

    expect(configOf(app.container, 'default').lagInterval).toBe(30 * Second)

    await app.close()
  })

  it('keeps the setter over the configuration block', async () => {
    const app = createApplication({}).install(
      KafkaWithClients(noopClients(), k =>
        k
          .brokers('b:9092')
          .lagInterval(5 * Second)
          .config({ lagInterval: 9 * Second }),
      ),
    )
    await app.bootstrap()

    expect(configOf(app.container, 'default').lagInterval).toBe(5 * Second)

    await app.close()
  })

  it.each([0, -1, Number.NaN, Number.POSITIVE_INFINITY, 2_147_483_648])(
    'refuses a lagInterval of %s, which no timer can wait',
    async lagInterval => {
      const app = createApplication({}).install(
        KafkaWithClients(noopClients(), k => k.brokers('b:9092').lagInterval(lagInterval)),
      )

      const error = await app.bootstrap().then(
        () => undefined,
        (caught: unknown) => caught,
      )

      expect(error).toBeInstanceOf(ErrKafkaInvalidDuration)
      expect(error).toMatchObject({ code: 'ERR_KAFKA_INVALID_DURATION' })

      await app.close()
    },
  )
})

describe('health', () => {
  it('defaults the disconnect grace to 10 seconds, with or without readiness', async () => {
    const app = createApplication({}).install(KafkaWithClients(noopClients(), k => k.brokers('b:9092')))
    await app.bootstrap()

    expect(configOf(app.container, 'default').disconnectGrace).toBe(10 * Second)

    await app.close()
  })

  it('takes the disconnect grace health() is given', async () => {
    const app = createApplication({}).install(
      KafkaWithClients(noopClients(), k => k.brokers('b:9092').health({ disconnectGrace: 3 * Second })),
    )
    await app.bootstrap()

    expect(configOf(app.container, 'default').disconnectGrace).toBe(3 * Second)

    await app.close()
  })

  it.each([-1, Number.NaN, 2_147_483_648])('refuses a disconnect grace of %s', async disconnectGrace => {
    const app = createApplication({}).install(
      KafkaWithClients(noopClients(), k => k.brokers('b:9092').health({ disconnectGrace })),
    )

    const error = await app.bootstrap().then(
      () => undefined,
      (caught: unknown) => caught,
    )

    expect(error).toBeInstanceOf(ErrKafkaInvalidDuration)
    expect(error).toMatchObject({ code: 'ERR_KAFKA_INVALID_DURATION' })

    await app.close()
  })
})

describe('schemaRegistry', () => {
  const registry = () => new ConfluentSchemaRegistry({ url: 'http://127.0.0.1:1' })

  it.each([
    ['serializers', (k: KafkaBuilder) => k.serializers({ value: () => Buffer.from('v') })],
    ['deserializers', (k: KafkaBuilder) => k.deserializers({ value: () => 'v' })],
  ] as const)('refuses a registry together with a value in %s', async (_option, set) => {
    const error = await refusalOf(k => set(k.brokers('b').schemaRegistry(registry())))

    expect(error).toMatchObject({ code: 'ERR_KAFKA_SCHEMA_REGISTRY_CONFLICT' })
  })

  it('refuses a value serializer whichever call comes first', async () => {
    const error = await refusalOf(k =>
      k
        .brokers('b')
        .serializers({ value: () => Buffer.from('v') })
        .schemaRegistry(registry()),
    )

    expect(error).toMatchObject({ code: 'ERR_KAFKA_SCHEMA_REGISTRY_CONFLICT' })
  })

  it('refuses keys: true together with a key deserializer of the instance', async () => {
    const error = await refusalOf(k =>
      k
        .brokers('b')
        .deserializers({ key: () => 'k' })
        .schemaRegistry(registry(), { keys: true }),
    )

    expect(error).toMatchObject({ code: 'ERR_KAFKA_SCHEMA_REGISTRY_CONFLICT' })
  })

  it('keeps a custom key serializer and deserializer, and takes the value ones from the registry', async () => {
    const key = () => Buffer.from('k')
    const readKey = () => 'k'

    const config = await resolveWith(k =>
      k.brokers('b').serializers({ key }).deserializers({ key: readKey }).schemaRegistry(registry()),
    )

    expect(config.serializers.key!('x', undefined, { topic: 't' } as never)).toEqual(Buffer.from('k'))
    expect(config.deserializers.key).toBe(readKey)
    expect(config.serializers.value).toBe(config.registry!.serializer)
    expect(config.deserializers.value).toBe(config.registry!.deserializer)
  })

  it.each([undefined, {}, { keys: false }])('reads keys as text unless keys is on: %j', async options => {
    const config = await resolveWith(k => k.brokers('b').schemaRegistry(registry(), options))

    expect(config.deserializers.key).toBe(defaultDeserializers.key)
  })

  it('reads keys with the registry when keys is on', async () => {
    const config = await resolveWith(k => k.brokers('b').schemaRegistry(registry(), { keys: true }))

    expect(config.registry!.keyDeserializer).toBeTypeOf('function')
    expect(config.deserializers.key).toBe(config.registry!.keyDeserializer)
  })

  it.each([
    ['without a registry', (k: KafkaBuilder) => k],
    ['with one', (k: KafkaBuilder) => k.schemaRegistry(registry())],
  ])('takes a key serializer given as undefined for none, so that only text is a key, %s', async (_name, set) => {
    const config = await resolveWith(k => set(k.brokers('b').serializers({ key: undefined })))
    const write = (key: unknown) => config.serializers.key!(key as string, undefined, { topic: 't' } as never)

    expect(write('o-1')).toEqual(Buffer.from('o-1'))
    expect(() => write(Buffer.from('o-1'))).toThrow(TypeError)
  })

  it('leaves an instance without a registry with the JSON value codec and no registry', async () => {
    const config = await resolveWith(k => k.brokers('b'))

    expect(config.registry).toBe(undefined)
    expect(config.serializers.value).toBe(defaultSerializers.value)
    expect(config.deserializers.value).toBe(defaultDeserializers.value)
  })

  it('keeps the registry of each named instance apart', async ({ onTestFinished }) => {
    const stub = await startRegistry({ onTestFinished })
    stub.schemas.set(1, { schema: JSON.stringify({ type: 'string' }) })
    const known = new ConfluentSchemaRegistry({ url: stub.url, retries: 0 })
    const other = new ConfluentSchemaRegistry({ url: stub.url, retries: 0 })
    await known.fetchSchema(1, () => undefined)
    const app = createApplication({})
      .install(KafkaWithClients(noopClients(), k => k.brokers('b').schemaRegistry(known)))
      .install(KafkaWithClients(noopClients(), 'orders', k => k.brokers('b').schemaRegistry(other)))
      .install(KafkaWithClients(noopClients(), 'plain', k => k.brokers('b')))
    await app.bootstrap()
    onTestFinished(() => app.close())
    const write = (instance: string) => () =>
      configOf(app.container, instance).serializers.value!(
        'text' as never,
        undefined as never,
        { topic: 't', metadata: { schemas: { value: 1 } } } as never,
      )

    expect(write('default')()).toBeInstanceOf(Buffer)
    expect(write('orders')).toThrow(UserError)
    expect(configOf(app.container, 'plain').registry).toBe(undefined)
  })
})

@Injectable([IKafkaAdmin('orders')])
@Profile('kb-admin')
class OrdersAdminUser {
  constructor(readonly admin: IKafkaAdmin) {}
}

@Injectable([KafkaAdmin])
@Profile('kb-admin-destroy')
class AdminDestroyUser implements OnDestroy {
  adminOpenOnDestroy: boolean | undefined

  constructor(readonly admin: KafkaAdmin) {}

  onDestroy(): void {
    this.adminOpenOnDestroy = !this.admin.closed
  }
}

@Injectable([$i.provide(KafkaAdmin)])
@Profile('kb-admin-late')
class LateAdminUser implements OnDestroy {
  admin: KafkaAdmin | undefined

  constructor(readonly provider: Provider<KafkaAdmin>) {}

  onDestroy(): void {
    this.admin = this.provider.get()
  }
}

describe('admin client', () => {
  const orders = (broker: FakeBroker) =>
    KafkaWithClients(broker.clients(), 'orders', k => k.brokers('b:9092').clientID('orders-svc'))

  it("injects the default instance's admin by class and by key", async ({ onTestFinished }) => {
    const broker = new FakeBroker()
    const app = createApplication().install(
      KafkaWithClients(broker.clients(), k => k.brokers('b:9092').clientID('svc')),
    )
    onTestFinished(() => app.close())
    await app.bootstrap()

    const admin = app.container.get(KafkaAdmin)

    expect(app.container.get(IKafkaAdmin())).toBe(admin)
    expect(admin).toBeInstanceOf(Admin)
  })

  it("builds the admin from the instance's client id", async ({ onTestFinished }) => {
    const broker = new FakeBroker()
    const app = createApplication().install(
      KafkaWithClients(broker.clients(), k => k.brokers('b:9092').clientID('svc')),
    )
    onTestFinished(() => app.close())
    await app.bootstrap()

    const admin = app.container.get(KafkaAdmin)

    expect(admin.clientId).toBe('svc')
  })

  it("opens the admin's connections with the instance's client settings, on the first request only", async ({
    onTestFinished,
  }) => {
    const asked: string[] = []
    const broker = new FakeBroker()
    const app = createApplication().install(
      KafkaWithClients(broker.clients(), k =>
        k.brokers('b:9092').client({
          retries: 0,
          socketFactory: ({ host, port }) => {
            asked.push(`${host}:${port}`)
            throw new Error('no network in this test')
          },
        }),
      ),
    )
    onTestFinished(() => app.close())
    await app.bootstrap()

    const admin = app.container.get(KafkaAdmin)
    expect(asked).toEqual([])

    await expect(admin.metadata({ topics: [] })).rejects.toThrow()
    expect(asked).toEqual(['b:9092'])
  })

  it('gives a named instance an admin of its own, under its name only', async ({ onTestFinished }) => {
    const broker = new FakeBroker()
    const app = createApplication()
      .install(KafkaWithClients(broker.clients(), k => k.brokers('b:9092').clientID('svc')))
      .install(orders(broker))
    onTestFinished(() => app.close())
    await app.bootstrap()

    const named = app.container.get(IKafkaAdmin('orders'))

    expect(named).not.toBe(app.container.get(KafkaAdmin))
    expect(named.clientId).toBe('orders-svc')
    expect(app.container.get(IKafkaAdmin('orders'))).toBe(named)
  })

  it('binds no KafkaAdmin when only a named instance is installed', async ({ onTestFinished }) => {
    const broker = new FakeBroker()
    const app = createApplication().install(orders(broker))
    onTestFinished(() => app.close())
    await app.bootstrap()

    expect(app.container.has(KafkaAdmin)).toBe(false)
    expect(app.container.has(IKafkaAdmin())).toBe(false)
    expect(app.container.get(IKafkaAdmin('orders'))).toBeInstanceOf(KafkaAdmin)
  })

  it("keeps each admin a singleton when the container's default scope is transient", async ({ onTestFinished }) => {
    const broker = new FakeBroker()
    const app = createApplication({ container: { defaultScopeID: Scopes.TRANSIENT } })
      .install(KafkaWithClients(broker.clients(), k => k.brokers('b:9092')))
      .install(orders(broker))
    onTestFinished(() => app.close())
    await app.bootstrap()

    const admin = app.container.get(KafkaAdmin)

    expect(app.container.get(KafkaAdmin)).toBe(admin)
    expect(app.container.get(IKafkaAdmin())).toBe(admin)
    expect(app.container.get(IKafkaAdmin('orders'))).toBe(app.container.get(IKafkaAdmin('orders')))
  })

  it("hands the named instance's admin to a class that names its key", async ({ onTestFinished }) => {
    const broker = new FakeBroker()
    const app = createApplication({ profiles: ['kb-admin'] }).install(orders(broker))
    onTestFinished(() => app.close())
    await app.bootstrap()

    expect(app.container.get(OrdersAdminUser).admin).toBe(app.container.get(IKafkaAdmin('orders')))
  })

  it("builds each instance's admin once, at start-up", async ({ onTestFinished }) => {
    const admins: unknown[] = []
    const collect = (event: unknown): void => {
      const { type, instance } = event as CreationEvent<unknown>
      if (type === 'admin') {
        admins.push(instance)
      }
    }
    subscribe(instancesChannel.name, collect)
    onTestFinished(() => {
      unsubscribe(instancesChannel.name, collect)
    })
    const broker = new FakeBroker()
    const app = createApplication()
      .install(KafkaWithClients(broker.clients(), k => k.brokers('b:9092')))
      .install(orders(broker))
    onTestFinished(() => app.close())
    await app.bootstrap()

    expect(admins).toHaveLength(2)
    expect(admins).toContain(app.container.get(KafkaAdmin))
    expect(admins).toContain(app.container.get(IKafkaAdmin('orders')))
  })

  it.for(['default', 'orders'])(
    "closes the %s instance's admin with the application, and waits for the close to finish",
    async instance => {
      const broker = new FakeBroker()
      const app = createApplication().install(KafkaWithClients(broker.clients(), instance, k => k.brokers('b:9092')))
      await app.bootstrap()
      const admin = app.container.get(IKafkaAdmin(instance))
      const asked = deferred<void>()
      const finish = deferred<void>()
      const close = admin.close.bind(admin) as () => Promise<void>
      vi.spyOn(admin as { close(): Promise<void> }, 'close').mockImplementation(async () => {
        asked.resolve()
        await finish.promise
        await close()
      })

      const closing = app.close().then(() => 'closed')
      await asked.promise
      const early = await Promise.race([closing, new Promise(resolve => setImmediate(() => resolve('pending')))])
      finish.resolve()

      expect(early).toBe('pending')
      expect(await closing).toBe('closed')
      expect(admin.closed).toBe(true)
    },
  )

  it("closes a named instance's admin with the application", async () => {
    const broker = new FakeBroker()
    const app = createApplication().install(orders(broker))
    await app.bootstrap()
    const admin = app.container.get(IKafkaAdmin('orders'))

    await app.close()

    expect(admin.closed).toBe(true)
  })

  it('closes the application when the application closed the admin itself first', async () => {
    const broker = new FakeBroker()
    const app = createApplication().install(KafkaWithClients(broker.clients(), k => k.brokers('b:9092')))
    await app.bootstrap()
    const admin = app.container.get(KafkaAdmin)
    await admin.close()

    await expect(app.close()).resolves.toBe(undefined)
    expect(admin.closed).toBe(true)
  })

  it('closes an admin a component first asks for in its own destroy hook', async () => {
    const broker = new FakeBroker()
    const app = createApplication({ profiles: ['kb-admin-late'] }).install(
      KafkaWithClients(broker.clients(), k => k.brokers('b:9092')),
    )
    await app.run()
    const user = app.container.get(LateAdminUser)

    await app.close()

    expect(user.admin).toBeInstanceOf(KafkaAdmin)
    expect(user.admin!.closed).toBe(true)
  })

  it('keeps the admin open for the destroy hook of a component that injects it', async () => {
    const broker = new FakeBroker()
    const app = createApplication({ profiles: ['kb-admin-destroy'] }).install(
      KafkaWithClients(broker.clients(), k => k.brokers('b:9092')),
    )
    await app.run()
    const user = app.container.get(AdminDestroyUser)

    await app.close()

    expect(user.adminOpenOnDestroy).toBe(true)
    expect(user.admin.closed).toBe(true)
  })
})
