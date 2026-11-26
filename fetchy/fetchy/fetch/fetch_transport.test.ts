import { createServer, type IncomingHttpHeaders, type Server } from 'node:http'
import type { AddressInfo } from 'node:net'

import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'

import { OtherBlob, OtherFormData } from '../formdata.testkit.js'
import {
  API,
  Body,
  ErrFetchyInvalidMultipartBody,
  newClient,
  Param,
  Params,
  PUT,
  RawRequestBodyConverter,
  UseRequestBodyConverter,
} from '../index.js'
import type * as Fetchy from '../index.js'

interface Received {
  headers: IncomingHttpHeaders
  body: Buffer
}

let server: Server
let baseURL: string
const received: Received[] = []

beforeAll(async () => {
  server = createServer((req, res) => {
    const chunks: Buffer[] = []

    req.on('data', (chunk: Buffer) => chunks.push(chunk))
    req.on('end', () => {
      received.push({ headers: req.headers, body: Buffer.concat(chunks) })
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end('{}')
    })
  })

  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))
  baseURL = `http://127.0.0.1:${(server.address() as AddressInfo).port}`
})

afterAll(async () => {
  server.closeAllConnections()
  await new Promise(resolve => server.close(resolve))
})

beforeEach(() => {
  received.length = 0
})

// Parses a recorded request as a server does: by the boundary its content-type names.
function partsOf(request: Received) {
  return new Response(request.body, { headers: { 'content-type': request.headers['content-type']! } }).formData()
}

// The body as the caller built it, converted by nothing: what reaches the transport is the caller's own FormData.
@API('/documents')
class DocumentsAPI {
  @PUT('/{id}')
  @UseRequestBodyConverter(RawRequestBodyConverter)
  @Params([Param('id'), Body()])
  replace!: (id: string, body: unknown) => Promise<unknown>
}

describe('FetchTransport on a FormData', () => {
  // As fetch does, a File named '' gets no filename, and a server reads the part as a field holding the file's text.
  it("sends a File named '' as a text part", async () => {
    const form = new OtherFormData()
    form.append('note', new File(['hello'], '', { type: 'text/plain' }))
    const api = newClient().baseURL(baseURL).build().create(DocumentsAPI)

    await api.replace('1', form)

    expect((await partsOf(received[0])).get('note')).toBe('hello')
  })

  // A copy would hold a Blob of another implementation as the text "[object Blob]", which a server stores without
  // complaint. The message tells the caller how to copy it into a global Blob.
  it('rejects a Blob of another implementation, telling the caller to copy it into a global Blob, and sends nothing', async () => {
    const form = new OtherFormData()
    form.append('file', new OtherBlob())
    const api = newClient().baseURL(baseURL).build().create(DocumentsAPI)

    const error = await api.replace('1', form).catch((caught: unknown) => caught)

    expect(error).toBeInstanceOf(ErrFetchyInvalidMultipartBody)
    expect((error as Error).message.split('\n')[0]).toBe(
      'Cannot add part "file" to the multipart body: it is a Blob of another implementation, which would be sent as the text "[object Blob]"',
    )
    expect((error as Error).message).toContain(
      'Copy it into a global Blob: new Blob([await part.arrayBuffer()], { type: part.type })',
    )
    expect(received).toEqual([])
  })
})

// Bun and the browsers have a fetch that is not undici's, and it encodes a FormData itself. The transport detects the
// runtime when it loads, so this suite loads a copy of fetchy that finds no undici.
describe("FetchTransport where fetch is not undici's", () => {
  const undici = Object.getOwnPropertyDescriptor(process.versions, 'undici')!
  let fresh: typeof Fetchy
  let api: { replace(id: string, body: unknown): Promise<unknown> }

  beforeAll(async () => {
    delete (process.versions as Record<string, string | undefined>).undici
    vi.resetModules()
    fresh = await import('../index.js')

    @fresh.API('/documents')
    class FreshDocumentsAPI {
      @fresh.PUT('/{id}')
      @fresh.UseRequestBodyConverter(fresh.RawRequestBodyConverter)
      @fresh.Params([fresh.Param('id'), fresh.Body()])
      replace!: (id: string, body: unknown) => Promise<unknown>
    }

    api = fresh.newClient().baseURL(baseURL).build().create(FreshDocumentsAPI)
  })

  afterAll(() => {
    Object.defineProperty(process.versions, 'undici', undici)
    vi.resetModules()
  })

  // fetch encodes a FormData of its own class only, and sends one of any other as the text "[object FormData]".
  it('sends every part of a FormData of another implementation', async () => {
    const form = new OtherFormData()
    form.append('title', 'Q3 report')
    form.append('file', new File(['%PDF-1.7'], 'report.pdf', { type: 'application/pdf' }))

    await api.replace('1', form)

    const parts = await partsOf(received[0])
    const file = parts.get('file') as File

    expect(parts.get('title')).toBe('Q3 report')
    expect(file.name).toBe('report.pdf')
    expect(await file.text()).toBe('%PDF-1.7')
  })

  it('sends every part of a global FormData', async () => {
    const form = new FormData()
    form.append('title', 'Q3 report')
    form.append('file', new File(['%PDF-1.7'], 'report.pdf', { type: 'application/pdf' }))

    await api.replace('1', form)

    const parts = await partsOf(received[0])

    expect(parts.get('title')).toBe('Q3 report')
    expect(await (parts.get('file') as File).text()).toBe('%PDF-1.7')
  })

  // A copy would hold the number as the text "42" and a Blob of another implementation as "[object Blob]".
  it.each([
    [
      'a number',
      42,
      'Cannot add part "file" to the multipart body: expected a string, number, boolean, bigint, Blob or File, got number',
    ],
    [
      'a Blob of another implementation',
      new OtherBlob(),
      'Cannot add part "file" to the multipart body: it is a Blob of another implementation, which would be sent as the text "[object Blob]"',
    ],
  ])('rejects a part that is %s, and sends nothing', async (_label, part, firstLine) => {
    const form = new OtherFormData()
    form.append('file', part)

    const error = await api.replace('1', form).catch((caught: unknown) => caught)

    expect(error).toBeInstanceOf(fresh.ErrFetchyInvalidMultipartBody)
    expect((error as Error).message.split('\n')[0]).toBe(firstLine)
    expect(received).toEqual([])
  })
})
