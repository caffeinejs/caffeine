import { createServer, type Server } from 'node:http'
import type { AddressInfo } from 'node:net'

import { fc, it } from '@fast-check/vitest'
import { afterAll, beforeAll, describe, expect } from 'vitest'

import { OtherFormData } from '../formdata.testkit.js'
import { FetchyHeaders } from '../headers.js'
import { FetchyRequest } from '../request.js'
import { FetchTransport } from './fetch_transport.js'

type Part = { name: string; value: string } | { name: string; bytes: Uint8Array; filename: string; type: string }

interface Received {
  contentType: string | undefined
  body: Buffer
}

let server: Server
let origin: string
let received: Received

beforeAll(async () => {
  server = createServer((req, res) => {
    const chunks: Buffer[] = []

    req.on('data', (chunk: Buffer) => chunks.push(chunk))
    req.on('end', () => {
      received = { contentType: req.headers['content-type'], body: Buffer.concat(chunks) }
      res.writeHead(200).end()
    })
  })
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))
  origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`
})

afterAll(async () => {
  server.closeAllConnections()
  await new Promise(resolve => server.close(resolve))
})

const text = fc.string({
  unit: fc.oneof(
    fc.constantFrom('\r', '\n', '"', '%', ';', '='),
    fc.string({ unit: 'grapheme', minLength: 1, maxLength: 1 }),
  ),
  maxLength: 12,
})
const bytes = fc.uint8Array({ maxLength: 32 })
const part: fc.Arbitrary<Part> = fc.oneof(
  fc.record({ name: text, value: text }),
  fc.record({
    name: text,
    bytes,
    filename: text,
    type: fc.constantFrom('', 'text/plain', 'application/pdf'),
  }),
)

function append(form: FormData | OtherFormData, parts: Part[]): void {
  for (const p of parts) {
    form.append(p.name, 'value' in p ? p.value : new File([p.bytes], p.filename, { type: p.type }))
  }
}

async function entriesOf(form: Awaited<ReturnType<Request['formData']>>): Promise<unknown[]> {
  const entries: unknown[] = []

  for (const [name, value] of form.entries()) {
    entries.push(
      typeof value === 'string'
        ? [name, value]
        : [name, value.name, value.type, [...new Uint8Array(await value.arrayBuffer())]],
    )
  }

  return entries
}

async function sendAndRead(form: FormData | OtherFormData): Promise<unknown[]> {
  const headers = new FetchyHeaders({ 'content-type': 'application/json', 'content-length': '3' })
  const response = await new FetchTransport().send(new FetchyRequest('POST', origin, '/', headers, form as FormData))
  await response.arrayBuffer()

  expect(received.contentType).toMatch(/^multipart\/form-data; boundary=/)

  return entriesOf(
    await new Request(origin, {
      method: 'POST',
      headers: { 'content-type': received.contentType! },
      body: received.body,
    }).formData(),
  )
}

describe('FetchTransport multipart encoding (property)', () => {
  // The transport encodes a FormData itself; a server must read the same parts fetch's own encoding would send, whatever
  // content-type or content-length an interceptor set before.
  it.prop([fc.array(part, { maxLength: 6 })], { numRuns: 50 })(
    "sends parts that read back as fetch's own encoding does, under any header an interceptor set",
    async parts => {
      const global = new FormData()
      const other = new OtherFormData()
      append(global, parts)
      append(other, parts)

      const expected = await entriesOf(await new Request(origin, { method: 'POST', body: global }).formData())

      expect(await sendAndRead(global)).toEqual(expected)
      expect(await sendAndRead(other)).toEqual(expected)
    },
  )
})
