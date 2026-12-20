import { $t } from '@caffeinejs/application/schema'
import { expectTypeOf } from 'vitest'

import { KafkaListener } from '../index.js'

/**
 * What `@KafkaListener` takes when it reads the application configuration. Nothing at run time checks it, so
 * `npx tsc --build kafka/tsconfig.json` is the test.
 */

interface AppConfig {
  topics: { orders: string; all: string[] }
}

class Orders {
  @KafkaListener({ topic: 'orders' })
  onPlain(): void {}

  @KafkaListener<AppConfig>((o, { config }) => {
    o.topic = config.topics.orders
  })
  onTyped(): void {}

  @KafkaListener<AppConfig>((o, { config }) => {
    o.topics = config.topics.all
  })
  onList(): void {}

  @KafkaListener<AppConfig>((o, { config }) => {
    // @ts-expect-error — a key the configuration lacks.
    o.topic = config.topics.missing
  })
  onMissing(): void {}

  @KafkaListener<AppConfig>((o, { config }) => {
    // @ts-expect-error — an option the listener does not have.
    o.topc = config.topics.orders
  })
  onMisspelled(): void {}

  // @ts-expect-error — a callback is synchronous: nothing waits on a promise.
  @KafkaListener<AppConfig>(async (o, { config }) => {
    o.topic = config.topics.orders
  })
  async onAsync(): Promise<void> {}

  @KafkaListener((o, { config }) => {
    // @ts-expect-error — the configuration's type is unknown until the decorator names it.
    o.topic = config.topics.orders
  })
  onUnnamed(): void {}

  @KafkaListener({ topic: 'orders', schema: { value: $t.Object({ qty: $t.Integer() }) } })
  onSchema(): void {}

  @KafkaListener({
    topic: 'orders',
    schema: { value: { '~standard': { version: 1, vendor: 'test', validate: (value: unknown) => ({ value }) } } },
  })
  onStandardSchema(): void {}

  @KafkaListener({ topic: 'orders', schema: { value: $t.Object({ qty: $t.Integer() }), tombstones: true } })
  onTombstones(): void {}

  // @ts-expect-error — tombstones is a boolean
  @KafkaListener({ topic: 'orders', schema: { value: $t.Object({ qty: $t.Integer() }), tombstones: 'yes' } })
  onTombstonesNotABoolean(): void {}

  // @ts-expect-error — a schema needs value
  @KafkaListener({ topic: 'orders', schema: {} })
  onSchemaWithoutValue(): void {}

  // @ts-expect-error — not a schema
  @KafkaListener({ topic: 'orders', schema: { value: 'orders' } })
  onNotASchema(): void {}

  // The callback is handed the configuration alone: not the container, nor the store.
  @KafkaListener<AppConfig>((_options, kit) => {
    expectTypeOf<keyof typeof kit>().toEqualTypeOf<'config'>()
  })
  onKit(): void {}
}

void Orders
