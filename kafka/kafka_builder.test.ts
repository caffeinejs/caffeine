import { newConfiguration, createApplication } from '@caffeinejs/application'
import { ErrConfigValidation, type InferConfig } from '@caffeinejs/application/config'
import { EnvConfigSource } from '@caffeinejs/application/config/env'
import { InlineConfigSource } from '@caffeinejs/application/config/inline'
import { $t } from '@caffeinejs/application/schema'
import type { Container } from '@caffeinejs/di'
import { MAX_TIMER_DELAY, Millisecond, Second } from '@caffeinejs/std/duration'
import { describe, expect, it } from 'vitest'

import { KafkaConfigSchema } from './_spectypes/index.js'
import { KafkaWithClients } from './broker.testkit.js'
import type { ConsumerClient, KafkaClients, KafkaConfig, ProducerClient, ResolvedKafkaConfig } from './config.js'
import { ErrKafkaInvalidBackOff } from './errors.js'
import type { KafkaConfigurer } from './feature.js'
import type { KafkaRuntime } from './runtime.js'
import { runtimeKey } from './symbols.js'

// The application owns the schema: it declares one block per kafka instance — by importing the feature's own
// schema rather than restating it — and each `.extend` points its instance at the matching block.
// The feature's own schema, given a default so a block a test never configures still materializes.
const instanceSchema = $t.Object(KafkaConfigSchema.properties, { default: {} })
const rootSchema = $t.Object({
  kafka: $t.Object({ default: instanceSchema, orders: instanceSchema }, { default: {} }),
})

function noopClients(): KafkaClients {
  const producer: ProducerClient = { send: () => Promise.resolve(), close: () => Promise.resolve() }
  const consumer: ConsumerClient = {
    consume: () =>
      Promise.resolve(Object.assign({ async *[Symbol.asyncIterator]() {} }, { close: () => Promise.resolve() })),
    close: () => Promise.resolve(),
  }
  return { createProducer: () => producer, createConsumer: () => consumer }
}

function configOf(container: Container, instance: string): ResolvedKafkaConfig {
  return (container.get(runtimeKey(instance)) as KafkaRuntime).config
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
      kfk((k, { config }) => k.config(config.kafka.default).brokers('localhost:9092').groupId('svc')),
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
      .install(kfk((k, { config }) => k.config(config.kafka.default).brokers('b1:9092').groupId('svc')))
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
    const onError = (): void => undefined

    const kfk = <C>(configure?: KafkaConfigurer<C>, i?: string) =>
      i === undefined ? KafkaWithClients(noopClients(), configure) : KafkaWithClients(noopClients(), i, configure)
    const conf = newConfiguration(rootSchema)
      .source(env({ KAFKA__DEFAULT__BROKERS: 'from-env:9092' }))
      .build().config
    const app = createApplication({ config: conf }).install(
      kfk((k, { config }) => k.config(config.kafka.default).serializers(serializers).onError(onError)),
    )

    const built = app
    await built.bootstrap()

    const config = configOf(built.container, 'default')
    expect(config.brokers).toEqual(['from-env:9092'])
    expect(config.serializers.key).toBe(serializers.key)
    expect(config.onError).toBe(onError)

    await built.close()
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

    expect(built.container.getOptional(runtimeKey('ghost'))).toBeUndefined()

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
    expect(error).toBeInstanceOf(ErrKafkaInvalidBackOff)
    expect(error).toMatchObject({ code: 'ERR_KAFKA_INVALID_BACK_OFF' })

    await app.close()
  })

  it('refuses an out-of-range backoff set in code at bootstrap', async () => {
    const app = createApplication({}).install(
      KafkaWithClients(noopClients(), k =>
        k.brokers('b').retry({ attempts: 2, backoff: { type: 'fixed', delay: MAX_TIMER_DELAY + 1 } }),
      ),
    )

    const error = await app.bootstrap().catch((reason: unknown) => reason)
    expect(error).toBeInstanceOf(ErrKafkaInvalidBackOff)
    expect(error).toMatchObject({ code: 'ERR_KAFKA_INVALID_BACK_OFF' })

    await app.close()
  })

  it('keeps every setter over the configuration block', async () => {
    const app = createApplication({}).install(
      KafkaWithClients(noopClients(), k =>
        k
          .brokers('code:9092')
          .clientId('code')
          .groupId('code')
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

      await expect(app.bootstrap()).rejects.toMatchObject({ code: 'ERR_KAFKA_INVALID_DRAIN_TIMEOUT' })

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
