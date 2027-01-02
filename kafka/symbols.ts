import { type NamedToken, token } from '@caffeinejs/di'

import type { KafkaAdmin } from './admin.js'
import type { KafkaHeaderValue } from './config.js'
import type { KafkaListenerContainer } from './consumer/consumer.js'
import type { KafkaProducer } from './producer.js'

/** The default instance name used when a kafka integration is declared without an explicit name. */
export const DEFAULT_INSTANCE = 'default'

/**
 * Headers of a record on a retry topic: its source topic, its 1-based attempt, and the epoch milliseconds until which
 * it waits.
 */
export const RetryHeaders = {
  ORIGINAL_TOPIC: 'x-original-topic',
  ATTEMPT: 'x-retry-attempt',
  NOT_BEFORE: 'x-retry-not-before',
} as const

export type IKafkaProducer<HeaderValue = KafkaHeaderValue, Key = string> = KafkaProducer<HeaderValue, Key>

/**
 * The key of an instance's `KafkaProducer`, the default instance's when left out:
 * `@KafkaHandler([IKafkaProducer('orders')])`, for an `IKafkaProducer` parameter. The default instance's `KafkaProducer` is
 * also bound under the `KafkaProducer` class.
 */
export function IKafkaProducer<HeaderValue = KafkaHeaderValue, Key = string>(
  name: string = DEFAULT_INSTANCE,
): NamedToken<KafkaProducer<HeaderValue, Key>> {
  return token<KafkaProducer<HeaderValue, Key>>(Symbol.for(`@caffeinejs/kafka:producer:${name}`))
}

export type IKafkaAdmin = KafkaAdmin

/**
 * The key of an instance's `KafkaAdmin`, the default instance's when left out: `@Injectable([IKafkaAdmin('orders')])`,
 * for an `IKafkaAdmin` parameter. The default instance's admin is also bound under the `KafkaAdmin` class.
 */
export function IKafkaAdmin(name: string = DEFAULT_INSTANCE): NamedToken<KafkaAdmin> {
  return token<KafkaAdmin>(Symbol.for(`@caffeinejs/kafka:admin:${name}`))
}

/** Internal: the label every `@KafkaHandler` carries. */
export const kHandler = Symbol.for('@caffeinejs/kafka:handlers')

/** Internal: the name every instance's `KafkaListenerContainer` answers to. */
export const kListenerContainer = token<KafkaListenerContainer>(Symbol.for('@caffeinejs/kafka:containers'))

export type IKafkaListenerContainer = KafkaListenerContainer

/**
 * The key of an instance's `KafkaListenerContainer`, the default instance's when left out. The default instance's
 * container is also bound under the `KafkaListenerContainer` class.
 */
export function IKafkaListenerContainer(name: string = DEFAULT_INSTANCE): NamedToken<KafkaListenerContainer> {
  return token<KafkaListenerContainer>(Symbol.for(`@caffeinejs/kafka:engine:${name}`))
}

/** Internal: the `KafkaProducer` method that sends a record's key and value as the bytes already in hand. */
export const kSendBytes = Symbol('@caffeinejs/kafka:send-bytes')

/** Internal: sends a record as given, with a failure neither wrapped nor reported to `onSendError`. */
export const kSend = Symbol('@caffeinejs/kafka:send')

/** Internal: where `wrap` leaves, on the event it was given, a function that hears each failure of that delivery. */
export const kOnFailure = Symbol('@caffeinejs/kafka:on-failure')
