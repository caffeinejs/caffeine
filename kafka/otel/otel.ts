import {
  type Attributes,
  context,
  type MeterProvider,
  metrics,
  type ObservableCallback,
  propagation,
  type Span,
  trace,
} from '@opentelemetry/api'
import { type Consumer, consumerLagChannel } from '@platformatic/kafka'
import { consumerProcessesChannel, processWithTracing } from '@platformatic/kafka-opentelemetry'

import type { KafkaMessage } from '../config.js'
import {
  errorType,
  KafkaClientOwner,
  type KafkaFailure,
  type KafkaRecordEvent,
} from '../observability/observability.js'
import { kOnFailure } from '../symbols.js'

/**
 * For `KafkaBuilder.wrap`: has the `KafkaInstrumentation` of `@platformatic/kafka-opentelemetry` trace and count what
 * the instance's listeners process. It records nothing until that instrumentation is registered, and needs a
 * registered context manager.
 *
 * Every record has its own process span, a child of the send span its headers carry, with its consumer group and
 * offset. The listener's call for a batch of several records runs in the span of the first and with the baggage of
 * none. A failed attempt adds a `kafka.failure` event to the span of each record it is about, and a record that goes
 * to recovery ends its span, and is counted, as failed.
 *
 * The instrumentation writes the key of a record, and the message of an error, on its spans. Its
 * `producedKeySerializer` and `consumedKeySerializer` options replace the key; the first gets it as a `Buffer` for a
 * record forwarded to a retry or dead-letter topic.
 *
 * @example
 * registerInstrumentations({ instrumentations: [new KafkaInstrumentation()] })
 * createApplication().install(Kafka(k => k.brokers('localhost:9092').wrap(traceDelivery)))
 *
 * @example
 * // An instance has one wrapper: one of the application's own goes inside.
 * const origin = new AsyncLocalStorage<string>()
 * k.wrap((event, fn) => traceDelivery(event, () => origin.run(event.topic, fn)))
 */
export function traceDelivery<T>(event: KafkaRecordEvent, fn: () => T): T {
  if (!consumerProcessesChannel.start.hasSubscribers) {
    return fn()
  }

  const spans = new Map<KafkaMessage, Span | undefined>()
  const failed = new Map<KafkaMessage, unknown>()

  Object.assign(event, {
    [kOnFailure]({ records, stage, attempt, error }: KafkaFailure): void {
      for (const record of records) {
        spans.get(record)?.addEvent('kafka.failure', {
          'kafka.failure.stage': stage,
          'kafka.failure.attempt': attempt,
          'error.type': errorType(error),
        })
        if (stage !== 'retry') {
          failed.set(record, error)
        }
      }
    },
  })

  // The library takes the outcome of a record from the promise it is given, so the span of a recovered record gets one
  // that rejects. What it returns decides nothing: the delivery's own promise goes back to the engine.
  function traceRecord(record: KafkaMessage, deliver: () => unknown): void {
    // It calls `toString()` on any key but `undefined`: on null too, and on what stands for a key that could not be read.
    const key = typeof record.key === 'string' ? record.key : undefined
    processWithTracing({ ...record, key }, () => {
      const span = trace.getActiveSpan()
      spans.set(record, span)
      span?.setAttributes({
        'messaging.consumer.group.name': event.groupID,
        'messaging.kafka.offset': Number(record.offset),
      })
      return Promise.resolve(deliver())
        .catch((error: unknown) => failed.set(record, error))
        .then(() => {
          if (failed.has(record)) {
            // One can reject with nothing, which the library takes for a success.
            throw failed.get(record) ?? new Error(errorType(undefined))
          }
        })
    }).catch(() => undefined)
  }

  let delivery!: T
  const others = event.records.slice(1)
  for (const record of others) {
    // Started first, so its span covers the whole delivery, which starts below.
    traceRecord(record, () => Promise.resolve().then(() => delivery))
  }
  // What the baggage of one record says, such as a tenant, may be wrong for the others.
  const run = others.length === 0 ? fn : () => context.with(propagation.deleteBaggage(context.active()), fn)
  traceRecord(event.record, () => (delivery = run()))
  return delivery
}

/**
 * Exports the lag of each partition the consumers of this process read, the records its group has not committed yet, as
 * the `kafka.consumer.lag` gauge. Returns the function that stops it, after which nothing new is recorded.
 *
 * Only an instance that sets `lagInterval` measures it, and a value stands until the next measurement: a consumer that
 * failed keeps its values until it is back, and one that was stopped keeps them for good. A partition that a running
 * consumer no longer reads is reported as 0, so the sum over the processes of a group is its lag while they consume.
 */
export function observeLag(meterProvider: MeterProvider = metrics.getMeterProvider()): () => void {
  const points = new Map<string, { consumer: Consumer; lag: number; attributes: Attributes }>()

  const onLag = (message: unknown): void => {
    const { client: consumer, lag } = message as { client: Consumer; lag: Map<string, bigint[]> }
    const owner = consumer.context
    if (!(owner instanceof KafkaClientOwner)) {
      return
    }
    // A sample taken as a rebalance ends has no value yet for a partition the consumer still holds.
    const holds = (topic: string, partition: number): boolean =>
      consumer.assignments?.some(held => held.topic === topic && held.partitions.includes(partition)) === true

    for (const [topic, partitions] of lag) {
      for (const [partition, value] of partitions.entries()) {
        const key = JSON.stringify([owner.instance, owner.groupID, topic, partition])
        const point = points.get(key)
        if (value >= 0n) {
          const attributes = {
            'kafka.instance': owner.instance,
            'messaging.consumer.group.name': owner.groupID,
            'messaging.destination.name': topic,
            'messaging.destination.partition.id': String(partition),
          }
          points.set(key, { consumer, lag: Number(value), attributes })
        } else if ((point?.consumer === consumer || point?.consumer.closed) && !holds(topic, partition)) {
          // Neither this consumer nor the closed one it stands in for reads the partition any more. An SDK may go on
          // exporting the last value of a point that is left out, so it stays, as 0.
          point.lag = 0
        }
      }
    }
  }
  const observe: ObservableCallback = result => {
    for (const { lag, attributes } of points.values()) {
      result.observe(lag, attributes)
    }
  }

  const gauge = meterProvider.getMeter('@caffeinejs/kafka').createObservableGauge('kafka.consumer.lag', {
    unit: '{message}',
    description: 'Records of a partition the consumer group has not committed yet',
  })
  consumerLagChannel.subscribe(onLag)
  gauge.addCallback(observe)
  return () => {
    consumerLagChannel.unsubscribe(onLag)
    gauge.removeCallback(observe)
  }
}
