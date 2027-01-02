import { headerValueDeserializer } from './clients.js'
import type { KafkaHeaderValue, KafkaOutboundMessage } from './config.js'

/** Maps all the headers of a record at once, so that it can add, drop and rename them. */
export interface KafkaHeaderMapper<HeaderValue = unknown> {
  /**
   * Makes the headers a listener sees from those of a consumed record, whoever wrote them. When it throws, the record
   * goes to recovery with `ErrKafkaDeserialization`.
   */
  read?: (headers: Map<string, Buffer | undefined>) => Map<string, HeaderValue | undefined>
  /** Makes the headers a record is sent with from those the application gave. Retry and dead-letter forwards skip it. */
  write?: (
    headers: Map<string, HeaderValue | KafkaHeaderValue | undefined>,
  ) => Map<string, KafkaHeaderValue | undefined>
}

/** What the mapper's `read` makes of a record's headers; it gets a copy of them and of their bytes. */
export function readHeaders(
  mapper: KafkaHeaderMapper<any>,
  headers: ReadonlyMap<string, Buffer | undefined>,
): Map<string, unknown> {
  return mapper.read!(new Map(Array.from(headers, ([name, bytes]) => [name, headerValueDeserializer(bytes)])))
}

/** The records with the headers the mapper's `write` makes, or as given without one. */
export function writeHeaders(
  mapper: KafkaHeaderMapper<any> | undefined,
  records: readonly KafkaOutboundMessage[],
): readonly KafkaOutboundMessage[] {
  if (mapper?.write === undefined) {
    return records
  }
  return records.map(record => {
    const given = record.headers instanceof Map ? record.headers : Object.entries(record.headers ?? {})
    return { ...record, headers: mapper.write!(new Map(given)) }
  })
}
