import { createHash, randomBytes } from 'node:crypto'
import { openAsBlob } from 'node:fs'
import { mkdtemp, rm, unlink, writeFile } from 'node:fs/promises'
import { createServer, type IncomingHttpHeaders, type Server } from 'node:http'
import type { AddressInfo } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { Millisecond } from '@caffeinejs/std/duration'
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'

import { OtherBlob, OtherFile, OtherFormData } from '../formdata.testkit.js'
import {
  API,
  type Authenticator,
  Body,
  ContentType,
  ErrFetchyInvalidMultipartBody,
  GET,
  Multipart,
  newClient,
  noop,
  Param,
  Params,
  Part,
  POST,
  PUT,
  RawRequestBodyConverter,
  Signal,
  UseRequestBodyConverter,
} from '../index.js'
import type * as Fetchy from '../index.js'
import { Retry, RetryInterceptor } from '../retry/index.js'

/**
 * The default transport, `fetch`, against a server that records every request it reads. Each request is read whole
 * before it is answered, so a retry or a follow-up is sent only after the first attempt arrived complete.
 */

interface Received {
  method: string
  url: string
  headers: IncomingHttpHeaders
  body: Buffer
}

interface Reply {
  status: number
  headers?: Record<string, string>
  body?: string
  /** The server reads the request, then answers only once this settles. */
  hold?: Promise<void>
  /** Called once the server has read the whole request. */
  arrived?: () => void
  /** Called when the connection closes, with whether the response had been written whole by then. */
  closed?: (finished: boolean) => void
}

const OK: Reply = { status: 200, headers: { 'content-type': 'application/json' }, body: '{}' }

let server: Server
let baseURL: string
const received: Received[] = []
const replies: Reply[] = []

beforeAll(async () => {
  server = createServer((req, res) => {
    const chunks: Buffer[] = []

    req.on('data', (chunk: Buffer) => chunks.push(chunk))
    req.on('end', () => {
      received.push({ method: req.method!, url: req.url!, headers: req.headers, body: Buffer.concat(chunks) })

      const reply = replies.shift() ?? OK
      const respond = (): void => {
        if (res.destroyed) {
          return
        }

        res.writeHead(reply.status, reply.headers)
        res.end(reply.body)
      }

      if (reply.closed) {
        res.on('close', () => reply.closed!(res.writableFinished))
      }

      reply.arrived?.()

      if (reply.hold) {
        void reply.hold.then(respond)
      } else {
        respond()
      }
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
  replies.length = 0
})

// Parses a recorded request as a server does: by the boundary its content-type names.
function partsOf(request: Received) {
  return new Response(request.body, { headers: { 'content-type': request.headers['content-type']! } }).formData()
}

function sha256(bytes: ArrayBuffer | Uint8Array): string {
  return createHash('sha256').update(new Uint8Array(bytes)).digest('hex')
}

@API('/documents')
class DocumentsAPI {
  @GET('/{id}')
  @Params([Param('id'), Signal()])
  get(_id: string, _signal?: AbortSignal): Promise<{ id: string }> {
    return noop()
  }

  @POST('/')
  @Multipart()
  @Params([Part('title'), Part('file')])
  upload(_title: string, _file: Blob): Promise<unknown> {
    return noop()
  }
}

@API('/documents')
class ReplaceDocumentsAPI {
  @PUT('/{id}')
  @Multipart()
  @Params([Param('id'), Part('title'), Part('file')])
  replace(_id: string, _title: string, _file: Blob): Promise<unknown> {
    return noop()
  }
}

@API('/documents')
class RetryDocumentsAPI {
  @PUT('/{id}')
  @Retry({ backoff: 1 * Millisecond })
  @Multipart()
  @Params([Param('id'), Part('title'), Part('file')])
  replace(_id: string, _title: string, _file: Blob): Promise<unknown> {
    return noop()
  }
}

// The body as the caller built it, converted by nothing: what reaches the transport is the caller's own FormData.
@API('/documents')
class RawDocumentsAPI {
  @PUT('/{id}')
  @UseRequestBodyConverter(RawRequestBodyConverter)
  @Params([Param('id'), Body()])
  replace!: (id: string, body: unknown) => Promise<unknown>
}

@API('/documents')
@ContentType('application/json')
class JSONByDefaultAPI {
  @POST('/')
  @Params([Body()])
  create(_body: unknown): Promise<unknown> {
    return noop()
  }
}

describe('FetchTransport on a call in flight', () => {
  // The signal aborts after the server has the request and before it answers: the call ends with the signal's reason, and
  // the connection does not stay open for a response nobody reads.
  it('rejects with the reason of a call aborted in flight, and closes the connection', async () => {
    const { promise: held, resolve: release } = Promise.withResolvers<void>()
    const arrived = Promise.withResolvers<void>()
    const closed = Promise.withResolvers<boolean>()
    replies.push({ ...OK, hold: held, arrived: arrived.resolve, closed: closed.resolve })
    const api = newClient().baseURL(baseURL).build().create(DocumentsAPI)
    const controller = new AbortController()
    const reason = new Error('navigated away')
    const outcome = api.get('1', controller.signal).then(
      () => undefined,
      (caught: unknown) => caught,
    )

    try {
      await arrived.promise
      controller.abort(reason)

      expect(await outcome).toBe(reason)
      expect(await closed.promise).toBe(false)
    } finally {
      release()
    }

    expect(received).toHaveLength(1)
  })
})

describe('FetchTransport on a redirected multipart upload', () => {
  // fetch follows a 307 or a 308 by sending the same request again, body included, at the Location. The transport
  // encodes the parts once, so both requests carry the same bytes under the same boundary.
  it.each([307, 308])(
    'replays a multipart PUT at the Location of a %i with the same parts under the same boundary',
    async status => {
      const bytes = randomBytes(256 * 1024)
      replies.push({ status, headers: { location: '/moved/1' } }, OK)
      const api = newClient().baseURL(baseURL).build().create(ReplaceDocumentsAPI)

      await api.replace('1', 'Q3 report', new File([bytes], 'report.bin', { type: 'application/octet-stream' }))

      expect(received.map(request => [request.method, request.url])).toEqual([
        ['PUT', '/documents/1'],
        ['PUT', '/moved/1'],
      ])

      for (const request of received) {
        expect(request.headers['content-type']).toMatch(/^multipart\/form-data; boundary=/)
        expect(Number(request.headers['content-length'])).toBe(request.body.length)

        const parts = await partsOf(request)
        const file = parts.get('file') as File

        expect([...parts.keys()]).toEqual(['title', 'file'])
        expect(parts.get('title')).toBe('Q3 report')
        expect(file.name).toBe('report.bin')
        expect(sha256(await file.arrayBuffer())).toBe(sha256(bytes))
      }

      expect(received[1].headers['content-type']).toBe(received[0].headers['content-type'])
      expect(received[1].body.equals(received[0].body)).toBe(true)
    },
  )
})

describe('FetchTransport on a FormData', () => {
  // As fetch does, a File named '' gets no filename, and a server reads the part as a field holding the file's text.
  it("sends a File named '' as a text part", async () => {
    const form = new OtherFormData()
    form.append('note', new File(['hello'], '', { type: 'text/plain' }))
    const api = newClient().baseURL(baseURL).build().create(RawDocumentsAPI)

    await api.replace('1', form)

    expect((await partsOf(received[0])).get('note')).toBe('hello')
  })

  // A copy would hold a Blob of another implementation as the text "[object Blob]", which a server stores without
  // complaint. The message tells the caller how to copy it into a global Blob.
  it('rejects a Blob of another implementation, telling the caller to copy it into a global Blob, and sends nothing', async () => {
    const form = new OtherFormData()
    form.append('file', new OtherBlob())
    const api = newClient().baseURL(baseURL).build().create(RawDocumentsAPI)

    const error = await api.replace('1', form).catch((caught: unknown) => caught)

    expect(error).toBeInstanceOf(ErrFetchyInvalidMultipartBody)
    const lines = (error as Error).message.split('\n')

    expect(lines[0]).toBe(
      'Cannot add part "file" to the multipart body: it is a Blob of another implementation, which would be sent as the text "[object Blob]"',
    )
    expect(lines.slice(1, 3)).toEqual([
      'Possible Solutions:',
      '  - Copy it into a global Blob: new Blob([await part.arrayBuffer()], { type: part.type })',
    ])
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

describe('FetchTransport', () => {
  it('sends through fetch when the builder names no transport', async () => {
    replies.push({ status: 200, headers: { 'content-type': 'application/json' }, body: '{"id":"1"}' })
    const api = newClient().baseURL(baseURL).build().create(DocumentsAPI)

    await expect(api.get('1')).resolves.toEqual({ id: '1' })
    expect(received[0].url).toBe('/documents/1')
  })

  it('rejects with the reason of an aborted call', async () => {
    const api = newClient().baseURL(baseURL).build().create(DocumentsAPI)
    const reason = new Error('navigated away')

    await expect(api.get('1', AbortSignal.abort(reason))).rejects.toBe(reason)
  })
})

describe('FetchTransport on a multipart upload', () => {
  let dir: string

  beforeAll(async () => {
    dir = await mkdtemp(join(tmpdir(), 'fetchy-upload-'))
  })

  afterAll(() => rm(dir, { recursive: true, force: true }))

  // A file from disk is the usual upload, and fetchy hands it on untouched: every byte arrives, under its name.
  it('delivers a file-backed Blob byte for byte', async () => {
    const bytes = randomBytes(3 * 1024 * 1024)
    const path = join(dir, 'report.bin')
    await writeFile(path, bytes)
    const file = new File([await openAsBlob(path)], 'report.bin', { type: 'application/octet-stream' })
    const api = newClient().baseURL(baseURL).build().create(DocumentsAPI)

    await api.upload('Q3 report', file)

    const parts = await partsOf(received[0])
    const sent = parts.get('file') as File

    expect(Number(received[0].headers['content-length'])).toBe(received[0].body.length)
    expect(parts.get('title')).toBe('Q3 report')
    expect(sent.name).toBe('report.bin')
    expect(sha256(await sent.arrayBuffer())).toBe(sha256(bytes))
  })

  // An interceptor that labels every request JSON is common, and fetch would keep its label over the boundary. No length
  // set before the parts are encoded is theirs either, and fetch sends the one it is given: too short, the call never
  // ends.
  it('replaces the content-type and content-length an interceptor set on a FormData', async () => {
    const api = newClient()
      .baseURL(baseURL)
      .addInterceptor(chain => {
        const request = chain.request()
        request.headers.set('content-type', 'application/json')
        request.headers.set('content-length', '2')
        return chain.proceed(request)
      })
      .build()
      .create(DocumentsAPI)

    await api.upload('Q3 report', new File(['%PDF-1.7'], 'report.pdf', { type: 'application/pdf' }))

    expect(received[0].headers['content-type']).toMatch(/^multipart\/form-data; boundary=/)
    expect(Number(received[0].headers['content-length'])).toBe(received[0].body.length)
    expect((await partsOf(received[0])).get('title')).toBe('Q3 report')
  })

  // Node's fetch encodes a FormData of its own class only, and sent undici's as the text "[object FormData]". Copied
  // part by part into one fetch encodes, every part arrives.
  it('sends every part of a FormData of another implementation', async () => {
    const form = new OtherFormData()
    form.append('title', 'Q3 report')
    form.append('file', new File(['%PDF-1.7'], 'report.pdf', { type: 'application/pdf' }))
    const api = newClient().baseURL(baseURL).build().create(RawDocumentsAPI)

    await api.replace('1', form)

    const parts = await partsOf(received[0])
    const file = parts.get('file') as File

    expect(parts.get('title')).toBe('Q3 report')
    expect(file.name).toBe('report.pdf')
    expect(file.type).toBe('application/pdf')
    expect(await file.text()).toBe('%PDF-1.7')
  })

  // A copy holds a File of another implementation as the text "[object File]", which a server stores without complaint.
  it('rejects a FormData of another implementation holding a File of another, and sends nothing', async () => {
    const form = new OtherFormData()
    form.append('file', new OtherFile('report.pdf'))
    const api = newClient().baseURL(baseURL).build().create(RawDocumentsAPI)

    const error = await api.replace('1', form).catch((caught: unknown) => caught)

    expect(error).toBeInstanceOf(ErrFetchyInvalidMultipartBody)
    expect((error as Error).message.split('\n')[0]).toBe(
      'Cannot add part "file" to the multipart body: it is a File of another implementation, which would be sent as the text "[object File]"',
    )
    expect(received).toEqual([])
  })

  // FormData names a Blob that is not a File "blob", and a server reads the part as a file by that name. Without one, the
  // part would read as a field.
  it('names a bare Blob of a FormData of another implementation "blob"', async () => {
    const form = new OtherFormData()
    form.append('file', new Blob(['%PDF-1.7'], { type: 'application/pdf' }))
    const api = newClient().baseURL(baseURL).build().create(RawDocumentsAPI)

    await api.replace('1', form)

    const file = (await partsOf(received[0])).get('file') as File

    expect(file.name).toBe('blob')
    expect(await file.text()).toBe('%PDF-1.7')
  })

  // A file may make its bytes as it is read, as a generated upload does: what goes out is what its own stream gives,
  // not the bytes it was built with.
  it('sends a file that makes its own bytes by its own stream', async () => {
    const file = Object.defineProperties(new File([], 'generated.txt', { type: 'text/plain' }), {
      size: { value: 'generated'.length },
      stream: { value: () => new Blob(['generated']).stream() },
    }) as File
    const api = newClient().baseURL(baseURL).build().create(DocumentsAPI)

    await api.upload('Q3 report', file)

    expect(await ((await partsOf(received[0])).get('file') as File).text()).toBe('generated')
  })

  // A file deleted or changed after it was opened cannot be read. Node's fetch left such a call pending forever and the
  // error unhandled, which ends a Node process.
  it('rejects when a file part cannot be read, and leaves no rejection unhandled', async () => {
    const path = join(dir, 'removed.bin')
    await writeFile(path, randomBytes(1024))
    const blob = await openAsBlob(path)
    await unlink(path)
    const api = newClient().baseURL(baseURL).build().create(DocumentsAPI)
    const unhandled = vi.fn()
    process.on('unhandledRejection', unhandled)

    try {
      await expect(api.upload('Q3 report', new File([blob], 'removed.bin'))).rejects.toMatchObject({
        name: 'ErrFetchyTransport',
        cause: { name: 'TypeError', cause: { name: 'NotReadableError' } },
      })
      await new Promise(resolve => setImmediate(resolve))

      expect(unhandled).not.toHaveBeenCalled()
    } finally {
      process.off('unhandledRejection', unhandled)
    }
  })

  it('sends a FormData a server can parse though the class declares JSON', async () => {
    const api = newClient().baseURL(baseURL).build().create(JSONByDefaultAPI)
    const form = new FormData()
    form.append('title', 'Q3 report')

    await api.create(form)

    expect((await partsOf(received[0])).get('title')).toBe('Q3 report')
  })

  // The parts are read again for each attempt: the retry sends the whole file, not what is left of it.
  it('resends every part on a retried PUT', async () => {
    const bytes = randomBytes(256 * 1024)
    replies.push({ status: 503 }, OK)
    const api = newClient().baseURL(baseURL).addInterceptor(RetryInterceptor.INSTANCE).build().create(RetryDocumentsAPI)

    await api.replace('1', 'Q3 report', new File([bytes], 'report.bin'))

    expect(received).toHaveLength(2)

    for (const attempt of received) {
      const parts = await partsOf(attempt)

      expect(parts.get('title')).toBe('Q3 report')
      expect(sha256(await (parts.get('file') as File).arrayBuffer())).toBe(sha256(bytes))
    }
  })

  it('resends every part on an authentication follow-up', async () => {
    const bytes = randomBytes(256 * 1024)
    replies.push({ status: 401, headers: { 'www-authenticate': 'Bearer' } }, OK)
    const authenticator: Authenticator = {
      authenticate(request) {
        const next = request.clone()
        next.headers.set('authorization', 'Bearer token')
        return Promise.resolve(next)
      },
    }
    const api = newClient().baseURL(baseURL).authenticator(authenticator).build().create(DocumentsAPI)

    await api.upload('Q3 report', new File([bytes], 'report.bin'))

    expect(received).toHaveLength(2)
    expect(received[1].headers.authorization).toBe('Bearer token')

    for (const attempt of received) {
      expect(sha256(await ((await partsOf(attempt)).get('file') as File).arrayBuffer())).toBe(sha256(bytes))
    }
  })
})
