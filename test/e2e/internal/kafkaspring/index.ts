import { PORTS } from '../settings.js'

const SPRING_URL = `http://localhost:${PORTS.kafkaSpring}`
// Longer than the 20 s the application waits for a record, so its own answer comes first.
const TIMEOUT = 25_000

/** The value of every record exchanged with the Spring application (test/services/kafka/spring). */
export interface Order {
  id: string
  note: string
  /** The application's listener fails on 0. */
  quantity: number
}

/** What the application's listener was given for one record. */
export interface SpringReceived {
  key: string | null
  value: Order | null
  /** Each header as Spring mapped it, with its Java class. A `[B`, which is a `byte[]`, has its value in base64. */
  headers: Record<string, { type: string; value: unknown }>
  traceID: string
}

/** True when the Spring application answers its health check within 2 s. */
export async function springReachable(): Promise<boolean> {
  try {
    const response = await fetch(`${SPRING_URL}/actuator/health`, { signal: AbortSignal.timeout(2000) })
    return response.ok
  } catch {
    return false
  }
}

async function call(method: 'GET' | 'POST', path: string, query: Record<string, string>, order?: Order) {
  const response = await fetch(`${SPRING_URL}/${path}?${new URLSearchParams(query)}`, {
    method,
    headers: { 'content-type': 'application/json' },
    body: order === undefined ? undefined : JSON.stringify(order),
    signal: AbortSignal.timeout(TIMEOUT),
  })
  if (!response.ok) {
    throw new Error(`The Spring application answered ${path} with HTTP ${response.status}: ${await response.text()}`)
  }
  return response
}

/**
 * Has the application send `order`, or a null value without one, with five headers: `tenant` (a class of its own),
 * `source` (a `String`), `priority` (an `Integer`), `tags` (a `List`) and `signature` (a `byte[]`).
 */
export async function springSend(
  topic: string,
  key: string,
  order?: Order,
): Promise<{ partition: number; traceID: string }> {
  const response = await call('POST', 'orders', { topic, key }, order)
  return (await response.json()) as { partition: number; traceID: string }
}

/** Has the application send `order` compressed with `codec`. */
export async function springSendCompressed(topic: string, codec: string, order: Order): Promise<void> {
  await call('POST', 'compressed', { topic, codec }, order)
}

/** Has the application write `order` in a transaction, and abort it. */
export async function springSendAborted(topic: string, order: Order): Promise<void> {
  await call('POST', 'aborted', { topic }, order)
}

/** Has the application send `order` as a request, with a `ReplyingKafkaTemplate`, and resolves with the reply. */
export async function springRequest(topic: string, replyTopic: string, order: Order): Promise<Order> {
  const response = await call('POST', 'requests', { topic, replyTopic }, order)
  return (await response.json()) as Order
}

/** Takes what the application's listener was given from `topic`, once there are `count` records, or fewer after 20 s. */
export async function springReceived(topic: string, count: number): Promise<SpringReceived[]> {
  const response = await call('GET', 'received', { topic, count: String(count) })
  return (await response.json()) as SpringReceived[]
}
