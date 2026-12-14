import type { ParameterPickOptions } from '@caffeinejs/application/framework'

import type { KafkaMessage } from '../config.js'
import { ErrKafkaInvalidParameter } from '../errors.js'
import type { KafkaBatchContext } from './batch.js'
import type { KafkaContext } from './context.js'

type Extractor = (message: KafkaMessage, context: KafkaContext) => unknown

// Whether the descriptor picks the context rather than a part of the record: a custom picker always reads the record.
function picksContext(p: ParameterPickOptions<KafkaMessage>): boolean {
  return p.picker === undefined && p.type === 'kafka:context'
}

// Turns one descriptor into an extractor over the Kafka message (and, for `kafka:context`, the context).
// Mirrors HTTP's buildPicker; the two-arg shape parallels HTTP's `(req, res)` pickers.
function buildPicker(p: ParameterPickOptions<KafkaMessage>): Extractor {
  if (picksContext(p)) {
    return (_message, context) => context
  }
  return recordPicker(p)
}

// Turns one descriptor into an extractor over the Kafka message alone: every pick but `kafka:context`.
function recordPicker(p: ParameterPickOptions<KafkaMessage>): (message: KafkaMessage) => unknown {
  if (p.picker !== undefined) {
    const picker = p.picker as (message: KafkaMessage) => unknown
    return message => picker(message)
  }

  const name = p.name

  switch (p.type) {
    case 'kafka:message':
      return message => message
    case 'kafka:value':
      return message => message.value
    case 'kafka:key':
      return message => message.key
    case 'kafka:headers':
      return message => message.headers
    case 'kafka:header':
      return message => message.headers.get(name as string)?.toString('utf8')
    case 'kafka:header-bytes':
      return message => message.headers.get(name as string)
    case 'kafka:topic':
      return message => message.topic
    case 'kafka:partition':
      return message => message.partition
    case 'kafka:offset':
      return message => message.offset
    case 'kafka:timestamp':
      return message => message.timestamp
    default:
      throw new ErrKafkaInvalidParameter(p.type)
  }
}

/**
 * Compiles the ordered picker descriptors into a function producing the handler's argument list. With no
 * descriptors the handler receives the whole {@link KafkaMessage} (equivalent to `[k.message()]`).
 */
export function compileArgs(
  params: ParameterPickOptions<KafkaMessage>[] | undefined,
): (message: KafkaMessage, context: KafkaContext) => unknown[] | Promise<unknown[]> {
  if (params === undefined || params.length === 0) {
    return message => [message]
  }

  const extractors = params.map(buildPicker)
  const hasAsync = params.some(p => p.async === true)

  // Async: a pick that throws at once rejects, so the ones already pending are still awaited.
  return hasAsync
    ? (message, context) => Promise.all(extractors.map(async extract => extract(message, context)))
    : (message, context) => extractors.map(extract => extract(message, context))
}

/**
 * Compiles the ordered picker descriptors into a function producing a batch listener's argument list. Every pick but
 * `kafka:context` yields a new array with one entry per record, in order. With no descriptors the listener receives a
 * new array of the records.
 */
export function compileBatchArgs(
  params: ParameterPickOptions<KafkaMessage>[] | undefined,
): (messages: readonly KafkaMessage[], context: KafkaBatchContext) => unknown[] | Promise<unknown[]> {
  if (params === undefined || params.length === 0) {
    return messages => [[...messages]]
  }

  const extractors = params.map((p): ((messages: readonly KafkaMessage[], context: KafkaBatchContext) => unknown) => {
    if (picksContext(p)) {
      return (_messages, context) => context
    }
    const pick = recordPicker(p)
    // Async, here and below: a pick that throws at once rejects, so the ones already pending are still awaited.
    return p.async === true
      ? messages => Promise.all(messages.map(async message => pick(message)))
      : messages => messages.map(message => pick(message))
  })
  const hasAsync = params.some(p => p.async === true)

  return hasAsync
    ? (messages, context) => Promise.all(extractors.map(async extract => extract(messages, context)))
    : (messages, context) => extractors.map(extract => extract(messages, context))
}
