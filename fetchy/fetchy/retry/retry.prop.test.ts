import { fc, it } from '@fast-check/vitest'
import { describe, expect } from 'vitest'

import { newClient } from '../client_builder.js'
import { API, GET, Param, Params, RawResponse } from '../decorators/index.js'
import type { FetchyRequest } from '../request.js'
import type { Transport } from '../transport.js'
import { fakeJSONResponse, TestTransportFactory, undiciFailure } from '../transport.testkit.js'
import { Retry, RetryInterceptor } from './index.js'

@API('/users')
class UsersAPI {
  @GET('/{id}')
  @Retry({ backoff: 0, maxAttempts: 5 })
  @Params([Param('id')])
  get!: (id: string) => Promise<unknown>
}

@API('/items')
class FilesAPI {
  @GET('/file')
  @Retry({ backoff: 0, maxAttempts: 5, resumeBody: true })
  @RawResponse()
  file!: () => Promise<Response>
}

describe('RetryInterceptor budget (property)', () => {
  // During an outage the retries of every call share one budget, so the load on a failing server stays bounded.
  it.prop([fc.double({ min: 0.5, max: 10, noNaN: true }), fc.integer({ min: 1, max: 8 })])(
    'an outage costs exactly ceil(maxTokens / 2) - 1 retries across every call',
    async (maxTokens, k) => {
      const factory = new TestTransportFactory()
      const api = newClient()
        .baseURL('http://example.test')
        .transportFactory(factory)
        .addInterceptor(new RetryInterceptor({ budget: { maxTokens } }))
        .build()
        .create(UsersAPI)
      const transport = factory.transports[0]

      for (let i = 0; i < 5 * k; i++) {
        transport.willRespond(fakeJSONResponse(503, {}))
      }

      for (let i = 0; i < k; i++) {
        await expect(api.get('1')).rejects.toMatchObject({ status: 503 })
      }

      expect(transport.sendCount).toBe(k + Math.ceil(maxTokens / 2) - 1)
    },
  )
})

const resumable = fc
  .uint8Array({ minLength: 2, maxLength: 1024 })
  .chain(body =>
    fc
      .uniqueArray(fc.integer({ min: 1, max: body.length - 1 }), { minLength: 1, maxLength: 4 })
      .map(cuts => ({ body, cuts: cuts.sort((a, b) => a - b) })),
  )

// A body that sends `chunk`, then ends the way the connection did: dropped, or closed after the last byte.
function stream(chunk: Uint8Array, drop: boolean): ReadableStream<Uint8Array> {
  let sent = false

  return new ReadableStream<Uint8Array>({
    pull(controller) {
      if (!sent) {
        sent = true
        controller.enqueue(chunk)
      } else if (drop) {
        controller.error(undiciFailure('ECONNRESET'))
      } else {
        controller.close()
      }
    },
  })
}

describe('RetryInterceptor resumeBody (property)', () => {
  // A connection dropped mid-body must resume from the byte reached, on the same entity, so the caller reads the exact
  // bytes however many times and wherever it dropped.
  it.prop([resumable])('reads the exact body whatever byte each connection drops at', async ({ body, cuts }) => {
    const length = body.length
    const requests: { range: string | null; ifMatch: string | null }[] = []
    let sends = 0
    const transport: Transport = {
      send(request: FetchyRequest) {
        const index = sends++

        if (index === 0) {
          return Promise.resolve(
            new Response(stream(body.subarray(0, cuts[0]), true), {
              status: 200,
              headers: { etag: '"v1"', 'accept-ranges': 'bytes', 'content-length': String(length) },
            }),
          )
        }

        requests.push({ range: request.headers.get('range'), ifMatch: request.headers.get('if-match') })

        const start = cuts[index - 1]
        const last = index === cuts.length
        const end = last ? length : cuts[index]

        return Promise.resolve(
          new Response(stream(body.subarray(start, end), !last), {
            status: 206,
            headers: { etag: '"v1"', 'content-range': `bytes ${start}-${length - 1}/${length}` },
          }),
        )
      },
    }
    const api = newClient()
      .baseURL('http://example.test')
      .transportFactory({ provide: () => transport })
      .addInterceptor(RetryInterceptor.INSTANCE)
      .build()
      .create(FilesAPI)

    const read = new Uint8Array(await (await api.file()).arrayBuffer())

    expect([...read]).toEqual([...body])
    expect(requests.map(r => r.range)).toEqual(cuts.map(c => `bytes=${c}-`))
    expect(requests.map(r => r.ifMatch)).toEqual(cuts.map(() => '"v1"'))
  })
})
