import { fc, it } from '@fast-check/vitest'
import { describe, expect } from 'vitest'

import { newClient } from '../client_builder.js'
import { API, GET } from '../decorators/index.js'
import { noop } from '../noop.js'
import { fakeJSONResponse, TestTransportFactory } from '../transport.testkit.js'

const segment = fc.stringMatching(/^[a-z0-9]{1,6}$/)
interface Written {
  text: string
  segs: string[]
}

// A path as one of the five spellings: none, a lone slash, and segments bare, led by a slash, or led and trailed by one.
const written = fc.oneof(
  fc.constantFrom<Written>({ text: '', segs: [] }, { text: '/', segs: [] }),
  fc
    .tuple(fc.array(segment, { minLength: 1, maxLength: 3 }), fc.constantFrom('bare', 'lead', 'both'))
    .map(([segs, shape]): Written => {
      const joined = segs.join('/')

      return { text: shape === 'bare' ? joined : shape === 'lead' ? `/${joined}` : `/${joined}/`, segs }
    }),
)

describe('URL assembly (property)', () => {
  // However the base, the class path and the method path are written, the request goes to one path with single slashes,
  // and a trailing slash the last path writes is sent: a server may route `/users/` apart from `/users`.
  it.prop([fc.array(segment, { maxLength: 3 }), fc.boolean(), written, written])(
    'joins the base URL, the class path and the method path with single slashes, keeping a written trailing slash',
    async (baseSegs, trailing, cls, method) => {
      const base = `http://api.test${baseSegs.map(s => `/${s}`).join('')}${trailing ? '/' : ''}`

      @API(cls.text)
      class SubjectAPI {
        @GET(method.text)
        get(): Promise<unknown> {
          return noop()
        }
      }

      const factory = new TestTransportFactory()
      const api = newClient().baseURL(base).transportFactory(factory).build().create(SubjectAPI)
      factory.transports[0].willRespond(fakeJSONResponse(200, {}))

      await api.get()

      // The last path written decides the trailing slash, as written. A class path of `/` alone writes no path.
      const segs = [...baseSegs, ...cls.segs, ...method.segs]
      const last = method.text !== '' ? method.text : cls.text === '/' ? '' : cls.text
      const expected = segs.length === 0 ? '/' : `/${segs.join('/')}${last.endsWith('/') ? '/' : ''}`

      expect(factory.transports[0].lastRequest?.path).toBe(expected)
    },
  )
})
