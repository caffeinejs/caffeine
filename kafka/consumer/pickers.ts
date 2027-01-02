import type { ParameterPicker, ParameterPickOptions } from '@caffeinejs/application/framework'

import type { KafkaMessage } from '../config.js'

/**
 * The picks `@KafkaParams` offers, one per handler argument. On a batch listener each yields an array, one entry per
 * record, except `context()`, which yields a `KafkaBatchContext`.
 */
export interface KafkaPickers {
  /** The deserialized message value (payload). */
  value(): ParameterPickOptions<KafkaMessage>
  key(): ParameterPickOptions<KafkaMessage>
  /** The whole header map. */
  headers(): ParameterPickOptions<KafkaMessage>
  /**
   * A single header: what the header mapper made of it, or its bytes decoded as UTF-8; `undefined` when absent or null.
   * Use headerBytes() for binary values.
   */
  header(name: string): ParameterPickOptions<KafkaMessage>
  /** A single header as the bytes sent; `undefined` when absent or null. */
  headerBytes(name: string): ParameterPickOptions<KafkaMessage>
  topic(): ParameterPickOptions<KafkaMessage>
  partition(): ParameterPickOptions<KafkaMessage>
  offset(): ParameterPickOptions<KafkaMessage>
  timestamp(): ParameterPickOptions<KafkaMessage>
  /** The whole {@link KafkaMessage} envelope (headers, topic, key, value, partition, offset, commit). */
  message(): ParameterPickOptions<KafkaMessage>
  /** The {@link KafkaContext} for this delivery (ack/nack, metadata, send). */
  context(): ParameterPickOptions<KafkaMessage>
  /** What `fn` takes from the record. Set `async` when `fn` returns a promise. */
  pick<HeaderValue = Buffer, Key = string>(
    fn: (message: KafkaMessage<unknown, HeaderValue, Key>) => unknown | Promise<unknown>,
    opts?: { async?: boolean },
  ): ParameterPickOptions<KafkaMessage>
}

/** The picks a listener declares, one per handler argument: what `@KafkaParams` takes. */
export type Picks = ParameterPickOptions<KafkaMessage>[]

function value(): ParameterPickOptions<KafkaMessage> {
  return { type: 'kafka:value' }
}

function key(): ParameterPickOptions<KafkaMessage> {
  return { type: 'kafka:key' }
}

function headers(): ParameterPickOptions<KafkaMessage> {
  return { type: 'kafka:headers' }
}

function header(name: string): ParameterPickOptions<KafkaMessage> {
  return { name, type: 'kafka:header' }
}

function headerBytes(name: string): ParameterPickOptions<KafkaMessage> {
  return { name, type: 'kafka:header-bytes' }
}

function topic(): ParameterPickOptions<KafkaMessage> {
  return { type: 'kafka:topic' }
}

function partition(): ParameterPickOptions<KafkaMessage> {
  return { type: 'kafka:partition' }
}

function offset(): ParameterPickOptions<KafkaMessage> {
  return { type: 'kafka:offset' }
}

function timestamp(): ParameterPickOptions<KafkaMessage> {
  return { type: 'kafka:timestamp' }
}

function message(): ParameterPickOptions<KafkaMessage> {
  return { type: 'kafka:message' }
}

function context(): ParameterPickOptions<KafkaMessage> {
  return { type: 'kafka:context' }
}

function pick<HeaderValue = Buffer, Key = string>(
  fn: (message: KafkaMessage<unknown, HeaderValue, Key>) => unknown | Promise<unknown>,
  opts?: { async?: boolean },
): ParameterPickOptions<KafkaMessage> {
  return { type: 'custom', picker: fn as unknown as ParameterPicker<KafkaMessage>, async: opts?.async }
}

export const $k: KafkaPickers = {
  value,
  key,
  headers,
  header,
  headerBytes,
  topic,
  partition,
  offset,
  timestamp,
  message,
  context,
  pick,
}
