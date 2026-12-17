import { createServer } from 'node:http'
import type { AddressInfo } from 'node:net'

import type { TestContext } from 'vitest'

/** A stub of a schema registry: what it holds, what it was asked, and how to make it fail. */
export interface StubRegistry {
  readonly url: string
  /** What the registry holds, by id. A test may add to it. */
  readonly schemas: Map<number, { schemaType?: 'PROTOBUF' | 'JSON'; schema: string }>
  /** The path of each request, in order. */
  readonly requests: string[]
  /** When it returns a value, that is the answer instead. */
  answer?: (id: number) => { status: number; body: string } | undefined
  /** Stops the server and its connections. Also runs when the test finishes; a second call does nothing. */
  close(): Promise<void>
}

const SCHEMA_PATH = /^\/schemas\/ids\/(\d+)$/

/**
 * Starts a registry on port 0 of `127.0.0.1` that answers `GET /schemas/ids/{id}`, or 404 with `error_code` 40403 for an
 * id it does not hold. It is closed when the test finishes.
 */
export async function startRegistry(context: Pick<TestContext, 'onTestFinished'>): Promise<StubRegistry> {
  const schemas: StubRegistry['schemas'] = new Map()
  const requests: string[] = []
  const server = createServer((request, response) => {
    const path = request.url ?? ''
    requests.push(path)
    const id = SCHEMA_PATH.exec(path)?.[1]
    const answer = id === undefined ? undefined : stub.answer?.(Number(id))
    const held = id === undefined ? undefined : schemas.get(Number(id))
    const reply =
      answer ??
      (held === undefined
        ? { status: 404, body: JSON.stringify({ error_code: 40403, message: 'Schema not found' }) }
        : { status: 200, body: JSON.stringify(held) })
    response.writeHead(reply.status, { 'content-type': 'application/json' })
    response.end(reply.body)
  })
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject)
    server.listen(0, '127.0.0.1', resolve)
  })

  let closing: Promise<void> | undefined
  const stub: StubRegistry = {
    url: `http://127.0.0.1:${(server.address() as AddressInfo).port}`,
    schemas,
    requests,
    close() {
      closing ??= new Promise<void>((resolve, reject) => {
        server.close(error => (error === undefined ? resolve() : reject(error)))
        server.closeAllConnections()
      })
      return closing
    },
  }
  context.onTestFinished(() => stub.close())
  return stub
}

/** A zero byte, the id, then the JSON text: what a JSON-schema producer writes. */
export function encodeJSON(id: number, value: unknown): Buffer {
  const prefix = Buffer.alloc(5)
  prefix.writeInt32BE(id, 1)
  return Buffer.concat([prefix, Buffer.from(JSON.stringify(value))])
}
