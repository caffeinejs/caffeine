import { token } from '@caffeinejs/di'

import type { KafkaListenerContainer } from './consumer/consumer.js'
import type { HandlerObject } from './consumer/handlers.js'
import type { KafkaTemplate } from './template.js'

/** The default instance name used when a kafka integration is declared without an explicit name. */
export const DEFAULT_INSTANCE = 'default'

/**
 * Wire header names stamped on a record as it travels through the non-blocking retry topics. These are data on
 * the message (RFC-style `x-` tokens), read by the retry consumers to resume the retry journey — kept literal
 * (not acronym-cased identifiers) because they are the on-the-wire contract.
 *
 * - `ORIGINAL_TOPIC` — the source topic a retry record originated from (routing key on retry topics).
 * - `ATTEMPT` — the 1-based delivery attempt the retry consumer should treat this record as.
 * - `NOT_BEFORE` — epoch-ms floor; the retry consumer blocks until this time before invoking (the delay tier).
 */
export const RetryHeaders = {
  ORIGINAL_TOPIC: 'x-original-topic',
  ATTEMPT: 'x-retry-attempt',
  NOT_BEFORE: 'x-retry-not-before',
} as const

/**
 * The DI key of the `KafkaTemplate` for a named instance. The default instance's template is also bound under
 * the `KafkaTemplate` class itself (this symbol is a name alias on it), so default users may inject either.
 * Named-instance users inject via this key: `@Inject(kafkaTemplate('orders'))`.
 */
export function kafkaTemplate(name: string = DEFAULT_INSTANCE) {
  return token<KafkaTemplate>(Symbol.for(`@caffeinejs/kafka:template:${name}`))
}

/** Internal: the name every `@KafkaHandler` answers to. */
export const kHandler = token<HandlerObject>(Symbol.for('@caffeinejs/kafka:handlers'))

/** Internal: the name every instance's `KafkaListenerContainer` answers to. */
export const kListenerContainer = token<KafkaListenerContainer>(Symbol.for('@caffeinejs/kafka:containers'))

/**
 * The DI key of the `KafkaListenerContainer` for a named instance. The default instance's container is also bound
 * under the `KafkaListenerContainer` class itself, so default users may inject either.
 *
 * A container depends on its handlers, so a `@KafkaHandler` takes its own one lazily:
 * `@KafkaHandler([$i.provide(kafkaListenerContainer('orders'))], { instance: 'orders' })`.
 */
export function kafkaListenerContainer(name: string = DEFAULT_INSTANCE) {
  return token<KafkaListenerContainer>(Symbol.for(`@caffeinejs/kafka:engine:${name}`))
}

/** Internal: the `KafkaTemplate` method that sends a record's key and value as the bytes already in hand. */
export const kSendBytes = Symbol('@caffeinejs/kafka:send-bytes')

/** Internal: sends a record as given, unwrapped and never reported to `onSendError`. The engine forwards with it. */
export const kSend = Symbol('@caffeinejs/kafka:send')
